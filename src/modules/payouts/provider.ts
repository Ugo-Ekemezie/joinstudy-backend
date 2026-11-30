import crypto from 'crypto';
import AppError from '../../error-helpers/appError';
import logger from '../../config/logger';
import { config, env } from '../../config/env';
import { flw } from '../../utils/flutterwave';
import { COUNTRY_CODE, MOBILE_MONEY_CODES, type PayoutMethod } from './options';

/**
 * Participant Stage 6: the payout provider checks accounts and sends the money.
 *
 * Flutterwave (PAYOUT_PROVIDER=flutterwave): account names come from its resolve endpoint, rates from its transfer
 * rates, and cash-outs go out together once a week as one bulk transfer, paid from the FLW_PAYOUT_DEBIT_CURRENCY
 * balance. The account number is kept encrypted (AES-256-GCM) until that transfer: joinStudy shows only the last 4.
 *
 * The test provider stands in outside production and refuses to run in production.
 * Test accounts: an account ending in 00 belongs to "CHIDI OKAFOR" (a name that won't match);
 * one ending in 99 resolves, but transfers to it are turned down ("the account is closed").
 */
export interface Bank { code: string; name: string }
export type TransferState = { state: 'processing' | 'sent' | 'failed'; reason?: string };
export interface PayoutProvider {
  name: string;
  banks(country: string): Promise<Bank[]>;
  /** Checks the account and returns the holder's name and an opaque `ref` to pay it later. */
  resolve(input: { country: string; method: PayoutMethod; code: string; account: string; ownerName: string }): Promise<{ accountName: string; ref: string; nameChecked: boolean }>;
  /** How much of `currency` one unit of DEFAULT_CURRENCY (US dollars) buys today. */
  rate(currency: string): Promise<number>;
  sendBatch(items: { ref: string; amount: number; currency: string; reference: string }[], title: string): Promise<{ batchId: string }>;
  /** How each transfer of a batch is doing, by our reference. */
  batchStatus(batchId: string): Promise<Record<string, TransferState>>;
  /** One transfer, by the provider's id (webhooks). Returns our reference and its state. */
  transfer(id: string): Promise<{ reference: string } & TransferState>;
  /** What's available in a balance, or null if the provider can't say. */
  balance(currency: string): Promise<number | null>;
}

// ---- The account details kept until the transfer, encrypted ----

const key = () => crypto.createHash('sha256').update(config.payoutKey).digest();
type Account = { c: string; b: string; a: string; n: string };

export function sealAccount(a: Account) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(a), 'utf8'), c.final()]);
  return `acc1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${data.toString('base64url')}`;
}

export function openAccount(ref: string): Account {
  const [v, iv, tag, data] = String(ref || '').split('.');
  if (v !== 'acc1' || !iv || !tag || !data) throw new AppError('Add your payout account again.', 409, 'account_unreadable');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8'));
}

// ---- Flutterwave ----

const bankCache = new Map<string, { at: number; list: Bank[] }>();
/** Tests only: forget the cached bank lists. */
export const clearBankCache = () => bankCache.clear();
const rateCache = new Map<string, { at: number; rate: number }>();
const DAY = 864e5;

/** Flutterwave can resolve Nigerian and Ghanaian accounts (and Ghanaian mobile money); Kenyan ones it can't. */
const canResolve = (country: string) => country === 'Nigeria' || country === 'Ghana';

export const flutterwavePayouts: PayoutProvider = {
  name: 'flutterwave',
  async banks(country) {
    const cc = COUNTRY_CODE[country];
    if (!cc) return [];
    const hit = bankCache.get(cc);
    if (hit && Date.now() - hit.at < DAY) return hit.list;
    const r = await flw(`banks/${cc}`);
    const seen = new Set<string>();
    const list: Bank[] = (r.data || [])
      .map((b: any) => ({ code: String(b.code), name: String(b.name).trim() }))
      .filter((b: Bank) => b.code && b.name && !seen.has(b.name) && seen.add(b.name))
      .sort((a: Bank, b: Bank) => a.name.localeCompare(b.name));
    bankCache.set(cc, { at: Date.now(), list });
    return list;
  },
  async resolve({ country, code, account, ownerName }) {
    let accountName = ownerName.toUpperCase();
    let nameChecked = false;
    if (canResolve(country)) {
      try {
        const r = await flw('accounts/resolve', { body: { account_number: account, account_bank: code } });
        accountName = String(r.data?.account_name || '').trim();
        nameChecked = true;
      } catch {
        throw new AppError('We couldn’t find that account. Check the number and the bank.', 400, 'account_not_found');
      }
      if (!accountName) throw new AppError('We couldn’t find that account. Check the number and the bank.', 400, 'account_not_found');
    }
    return { accountName, nameChecked, ref: sealAccount({ c: country, b: code, a: account, n: accountName }) };
  },
  async rate(currency) {
    const from = env.DEFAULT_CURRENCY.toUpperCase();
    if (currency.toUpperCase() === from) return 1;
    const hit = rateCache.get(currency);
    if (hit && Date.now() - hit.at < 10 * 60e3) return hit.rate;
    // Flutterwave: how much `from` it takes to send 1,000 `currency`.
    const r = await flw('transfers/rates', { query: { amount: 1000, destination_currency: currency, source_currency: from } });
    const source = Number(r.data?.source?.amount);
    if (!(source > 0)) throw new AppError(`We can’t pay out in ${currency} right now.`, 503, 'rate_unavailable');
    const rate = Math.round((1000 / source) * 10000) / 10000;
    rateCache.set(currency, { at: Date.now(), rate });
    return rate;
  },
  async sendBatch(items, title) {
    const bulk = items.map((i) => {
      const a = openAccount(i.ref);
      return {
        bank_code: a.b,
        account_number: a.a,
        amount: i.amount,
        currency: i.currency,
        debit_currency: env.FLW_PAYOUT_DEBIT_CURRENCY,
        narration: `joinStudy ${i.reference}`,
        reference: i.reference,
        beneficiary_name: a.n,
      };
    });
    const r = await flw('bulk-transfers', { body: { title, bulk_data: bulk } });
    return { batchId: String(r.data?.id) };
  },
  async batchStatus(batchId) {
    const out: Record<string, TransferState> = {};
    for (let page = 1; page <= 20; page++) {
      const r = await flw('transfers', { query: { batch_id: batchId, page } });
      for (const t of r.data || []) out[String(t.reference)] = flwState(t);
      const info = r.meta?.page_info;
      if (!info || page >= Number(info.total_pages || 1)) break;
    }
    return out;
  },
  async transfer(id) {
    const r = await flw(`transfers/${encodeURIComponent(id)}`);
    return { reference: String(r.data?.reference || ''), ...flwState(r.data) };
  },
  async balance(currency) {
    try {
      const r = await flw(`balances/${encodeURIComponent(currency)}`);
      const n = Number(r.data?.available_balance);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  },
};

/** One Flutterwave transfer → our state. */
export function flwState(t: any): TransferState {
  const s = String(t?.status || '').toUpperCase();
  if (s === 'SUCCESSFUL') return { state: 'sent' };
  if (s === 'FAILED') return { state: 'failed', reason: String(t?.complete_message || 'The bank turned it down.') };
  return { state: 'processing' };
}

// ---- Test ----

const notInProduction = () => {
  if (env.NODE_ENV === 'production') throw new AppError('Cash-outs aren’t set up yet. Your balance is safe; please try again later.', 503, 'payouts_unavailable');
};
const TEST_RATES: Record<string, number> = { NGN: 1550, GHS: 15.5, KES: 129 };
const TEST_BANKS: Record<string, Bank[]> = {
  Nigeria: [{ code: '044', name: 'Access Bank' }, { code: '058', name: 'GTBank' }, { code: '999992', name: 'OPay' }, { code: '50515', name: 'Moniepoint' }, { code: '057', name: 'Zenith Bank' }],
  Ghana: [{ code: 'GH280100', name: 'GCB Bank' }, { code: 'GH130100', name: 'Ecobank Ghana' }],
  Kenya: [{ code: '68', name: 'Equity Bank' }, { code: '01', name: 'KCB Bank' }],
};
const testBatches = new Map<string, string[]>();

export const testPayouts: PayoutProvider = {
  name: 'test',
  async banks(country) {
    return TEST_BANKS[country] || [];
  },
  async resolve({ country, code, account, ownerName }) {
    notInProduction();
    const accountName = account.endsWith('00') ? 'CHIDI OKAFOR' : ownerName.toUpperCase();
    return { accountName, nameChecked: true, ref: sealAccount({ c: country, b: code, a: account, n: accountName }) };
  },
  async rate(currency) {
    notInProduction();
    const r = TEST_RATES[currency];
    if (!r) throw new AppError(`We can’t pay out in ${currency} yet.`, 400, 'currency_unsupported');
    return r;
  },
  async sendBatch(items) {
    notInProduction();
    const batchId = `test_batch_${crypto.randomUUID().slice(0, 8)}`;
    testBatches.set(batchId, items.map((i) => `${i.reference}|${openAccount(i.ref).a.slice(-2)}`));
    for (const i of items) logger.info({ reference: i.reference, amount: i.amount, currency: i.currency }, `💸 Payout ${i.reference} (test provider, not sent)`);
    return { batchId };
  },
  async batchStatus(batchId) {
    const out: Record<string, TransferState> = {};
    for (const x of testBatches.get(batchId) || []) {
      const [ref, last2] = x.split('|');
      out[ref] = last2 === '99' ? { state: 'failed', reason: 'The account is closed.' } : { state: 'sent' };
    }
    return out;
  },
  async transfer() {
    return { reference: '', state: 'processing' as const };
  },
  async balance() {
    return null;
  },
};

export function payoutProvider(): PayoutProvider {
  if (env.PAYOUT_PROVIDER === 'flutterwave' && env.FLW_SECRET_KEY) return flutterwavePayouts;
  if (env.PAYOUT_PROVIDER === 'flutterwave' && env.NODE_ENV === 'production') {
    throw new AppError('Cash-outs aren’t set up yet. Your balance is safe; please try again later.', 503, 'payouts_unavailable');
  }
  return testPayouts;
}
