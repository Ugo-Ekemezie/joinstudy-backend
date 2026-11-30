import {it, expect, describe} from 'vitest'
import http from 'http';
import crypto from 'crypto';
import { AddressInfo } from 'net';
import { env } from '../../src/config/env';
import { cardPaymentStatus, createCardPayment, flwRef, refundCard } from '../../src/modules/billing/provider';
import { flutterwaveWebhookOk } from '../../src/utils/flutterwave';
import { flutterwavePayouts, openAccount, sealAccount } from '../../src/modules/payouts/provider';
import { lastPayoutAt, localRound, nextPayoutAt } from '../../src/modules/payouts/payouts.service';
import { canonicalJson, diditIdentity, diditSignatureOk, methodFor, parseDecision, parseNinLookup } from '../../src/modules/verification/providers';
import { birthMatches, nameOnId } from '../../src/modules/verification/verification.service';

/**
 * Flutterwave (cards and payouts) and Didit (identity) against a fake server that answers like they do:
 * what we send, and how we read what comes back. No database needed.
 */

type Call = { method: string; path: string; body: any; headers: http.IncomingHttpHeaders };
const calls: Call[] = [];
let answer: (c: Call) => { status?: number; body: any } = () => ({ body: { status: 'success', data: {} } });
let server: http.Server;
const saved = { ...env };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const c: Call = { method: req.method!, path: req.url!, body: raw ? JSON.parse(raw) : null, headers: req.headers };
      calls.push(c);
      const a = answer(c);
      res.writeHead(a.status || 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(env, {
    FLW_BASE_URL: base, FLW_SECRET_KEY: 'FLWSECK_TEST-x', FLW_SECRET_HASH: 'a-long-random-hash', PAYMENT_PROVIDER: 'flutterwave',
    DIDIT_BASE_URL: base, DIDIT_API_KEY: 'didit-key', DIDIT_WEBHOOK_SECRET: 'didit-secret', DIDIT_WORKFLOW_NIN: 'wf-nin', DIDIT_WORKFLOW_ID: 'wf-id',
    FRONTEND_URL: 'https://joinstudy.io', DEFAULT_CURRENCY: 'USD', FLW_PAYOUT_DEBIT_CURRENCY: 'USD',
  });
});
afterAll(() => {
  Object.assign(env, saved);
  server.close();
});
beforeEach(() => {
  calls.length = 0;
});

describe('Flutterwave card payments', () => {
  it('opens a hosted checkout for the exact amount, card only, and comes back to the study', async () => {
    answer = () => ({ body: { status: 'success', message: 'Hosted Link', data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/abc' } } });
    const r = await createCardPayment({ amount: 512.4, currency: 'usd', fundingId: 'f1', surveyId: 's1', email: 'ada@ufl.edu', name: 'Ada Lovelace', description: 'joinStudy: Sleep study', returnPath: '/dashboard/researcher/studies/s1/launch/status' });
    expect(r).toMatchObject({ provider: 'flutterwave', providerRef: 'JSPAY-f1', checkoutUrl: 'https://checkout.flutterwave.com/v3/hosted/pay/abc' });
    const c = calls[0];
    expect(c).toMatchObject({ method: 'POST', path: '/v3/payments' });
    expect(c.headers.authorization).toBe('Bearer FLWSECK_TEST-x');
    expect(c.body).toMatchObject({
      tx_ref: 'JSPAY-f1', amount: 512.4, currency: 'USD', payment_options: 'card',
      redirect_url: 'https://joinstudy.io/dashboard/researcher/studies/s1/launch/status',
      customer: { email: 'ada@ufl.edu', name: 'Ada Lovelace' }, meta: { fundingId: 'f1', surveyId: 's1' },
    });
  });

  it('counts a payment only when Flutterwave says successful for the amount and currency we asked', async () => {
    const tx = (over: any) => () => ({ body: { status: 'success', data: { id: 9001, tx_ref: 'JSPAY-f1', status: 'successful', amount: 512.4, currency: 'USD', card: { last_4digits: '4242' }, ...over } } });
    answer = tx({});
    expect(await cardPaymentStatus(flwRef('f1'), { amount: 512.4, currency: 'USD' })).toEqual({ status: 'succeeded', last4: '4242', providerTxId: '9001' });
    expect(calls[0].path).toBe('/v3/transactions/verify_by_reference?tx_ref=JSPAY-f1');
    answer = tx({ amount: 5.12 });
    expect((await cardPaymentStatus(flwRef('f1'), { amount: 512.4, currency: 'USD' }))!.status).toBe('failed');
    answer = tx({ currency: 'NGN' });
    expect((await cardPaymentStatus(flwRef('f1'), { amount: 512.4, currency: 'USD' }))!.status).toBe('failed');
    answer = tx({ status: 'pending' });
    expect((await cardPaymentStatus(flwRef('f1'), { amount: 512.4, currency: 'USD' }))!.status).toBe('pending');
    answer = () => ({ status: 400, body: { status: 'error', message: 'No transaction was found for this id' } });
    expect((await cardPaymentStatus(flwRef('f1'), { amount: 512.4, currency: 'USD' }))!.status).toBe('pending');
  });

  it('refunds to the card through the charge id', async () => {
    answer = () => ({ body: { status: 'success', data: { id: 77 } } });
    await refundCard('JSPAY-f1', 100.5, '9001');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v3/transactions/9001/refund', body: { amount: 100.5 } });
  });

  it('trusts a webhook only with the secret hash', () => {
    expect(flutterwaveWebhookOk('a-long-random-hash')).toBe(true);
    expect(flutterwaveWebhookOk('a-long-random-hasX')).toBe(false);
    expect(flutterwaveWebhookOk(undefined)).toBe(false);
  });
});

describe('Flutterwave payouts', () => {
  it('keeps the account encrypted; a changed byte is refused', () => {
    const ref = sealAccount({ c: 'Nigeria', b: '058', a: '0123456789', n: 'AMAKA EZE' });
    expect(ref).not.toContain('0123456789');
    expect(openAccount(ref)).toEqual({ c: 'Nigeria', b: '058', a: '0123456789', n: 'AMAKA EZE' });
    const bad = ref.slice(0, -2) + (ref.endsWith('A') ? 'BB' : 'AA');
    expect(() => openAccount(bad)).toThrow();
  });

  it('lists banks, resolves the holder’s name, and gets the rate', async () => {
    answer = (c) =>
      c.path.startsWith('/v3/banks/NG')
        ? { body: { status: 'success', data: [{ id: 1, code: '058', name: 'GTBank Plc' }, { id: 2, code: '999992', name: 'OPay' }, { id: 3, code: '058', name: 'GTBank Plc' }] } }
        : c.path === '/v3/accounts/resolve'
          ? { body: { status: 'success', data: { account_number: '0123456789', account_name: 'EZE AMAKA GRACE' } } }
          : { body: { status: 'success', data: { rate: 0.000645, source: { currency: 'USD', amount: 0.645 }, destination: { currency: 'NGN', amount: 1000 } } } };
    expect(await flutterwavePayouts.banks('Nigeria')).toEqual([{ code: '058', name: 'GTBank Plc' }, { code: '999992', name: 'OPay' }]);
    const r = await flutterwavePayouts.resolve({ country: 'Nigeria', method: 'bank', code: '058', account: '0123456789', ownerName: 'Amaka Eze' });
    expect(r).toMatchObject({ accountName: 'EZE AMAKA GRACE', nameChecked: true });
    expect(calls.find((c) => c.path === '/v3/accounts/resolve')!.body).toEqual({ account_number: '0123456789', account_bank: '058' });
    expect(await flutterwavePayouts.rate('NGN')).toBe(1550.3876);
    expect(calls[calls.length - 1].path).toBe('/v3/transfers/rates?amount=1000&destination_currency=NGN&source_currency=USD');
  });

  it('a wrong account number is refused', async () => {
    answer = () => ({ status: 400, body: { status: 'error', message: 'Sorry, recipient account could not be validated' } });
    await expect(flutterwavePayouts.resolve({ country: 'Nigeria', method: 'bank', code: '058', account: '0000000000', ownerName: 'Amaka Eze' })).rejects.toThrow(/couldn’t find that account/);
  });

  it('sends the week’s cash-outs as one bulk transfer from the USD balance, and reads each result back', async () => {
    answer = (c) =>
      c.path === '/v3/bulk-transfers'
        ? { body: { status: 'success', message: 'Bulk transfer queued', data: { id: 9145 } } }
        : { body: { status: 'success', meta: { page_info: { total_pages: 1 } }, data: [
            { id: 1, reference: 'JS-PO-000001-aaaa', status: 'SUCCESSFUL' },
            { id: 2, reference: 'JS-PO-000002-bbbb', status: 'FAILED', complete_message: 'Account resolve failed' },
            { id: 3, reference: 'JS-PO-000003-cccc', status: 'PENDING' },
          ] } };
    const ref = sealAccount({ c: 'Nigeria', b: '058', a: '0123456789', n: 'AMAKA EZE' });
    const { batchId } = await flutterwavePayouts.sendBatch([{ ref, amount: 19375, currency: 'NGN', reference: 'JS-PO-000001-aaaa' }], 'joinStudy payouts 2026-11-27');
    expect(batchId).toBe('9145');
    expect(calls[0].body).toEqual({
      title: 'joinStudy payouts 2026-11-27',
      bulk_data: [{ bank_code: '058', account_number: '0123456789', amount: 19375, currency: 'NGN', debit_currency: 'USD', narration: 'joinStudy JS-PO-000001-aaaa', reference: 'JS-PO-000001-aaaa', beneficiary_name: 'AMAKA EZE' }],
    });
    expect(await flutterwavePayouts.batchStatus('9145')).toEqual({
      'JS-PO-000001-aaaa': { state: 'sent' },
      'JS-PO-000002-bbbb': { state: 'failed', reason: 'Account resolve failed' },
      'JS-PO-000003-cccc': { state: 'processing' },
    });
    expect(calls[1].path).toBe('/v3/transfers?batch_id=9145&page=1');
  });

  it('pays out on Fridays at 20:00 UTC', () => {
    const wed = new Date('2026-11-25T10:00:00Z');
    expect(nextPayoutAt(wed).toISOString()).toBe('2026-11-27T20:00:00.000Z');
    expect(nextPayoutAt(new Date('2026-11-27T19:59:00Z')).toISOString()).toBe('2026-11-27T20:00:00.000Z');
    expect(nextPayoutAt(new Date('2026-11-27T20:00:00Z')).toISOString()).toBe('2026-12-04T20:00:00.000Z');
    expect(lastPayoutAt(new Date('2026-11-28T09:00:00Z')).toISOString()).toBe('2026-11-27T20:00:00.000Z');
    expect(lastPayoutAt(wed).toISOString()).toBe('2026-11-20T20:00:00.000Z');
  });

  it('rounds local amounts down: whole naira and shillings, cedis to the pesewa', () => {
    expect(localRound(19375.99, 'NGN')).toBe(19375);
    expect(localRound(12.349, 'GHS')).toBe(12.34);
  });
});

describe('Didit identity checks', () => {
  it('Nigerians use their NIN; everyone else an ID document', () => {
    expect(methodFor('Nigeria')).toBe('nin');
    expect(methodFor('Ghana')).toBe('document');
    expect(methodFor(null)).toBe('document');
  });

  it('opens a session with the right workflow and comes back to joinStudy', async () => {
    answer = () => ({ status: 201, body: { session_id: 'sess-1', url: 'https://verify.didit.me/session/abc', status: 'Not Started' } });
    const r = await diditIdentity.start({ participantId: 'p1', method: 'nin', returnUrl: 'https://joinstudy.io/participate/verify?back=1', email: 'amaka@example.com', firstName: 'Amaka', lastName: 'Eze' });
    expect(r).toEqual({ sessionId: 'sess-1', url: 'https://verify.didit.me/session/abc' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v3/session/', body: { workflow_id: 'wf-nin', vendor_data: 'p1', callback: 'https://joinstudy.io/participate/verify?back=1', expected_details: { id_country: 'NGA' } } });
    expect(calls[0].headers['x-api-key']).toBe('didit-key');
    await diditIdentity.start({ participantId: 'p2', method: 'document', returnUrl: 'x' });
    expect(calls[1].body.workflow_id).toBe('wf-id');
  });

  it('reads the NIN from a database validation, and the number from a document', () => {
    const nin = parseDecision({ status: 'Approved', database_validations: [{ status: 'Approved', issuing_state: 'NGA', screened_data: { document_number: '123 4567 8901', first_name: 'AMAKA', last_name: 'EZE', date_of_birth: '1994-05-02' } }] }, 'nin');
    expect(nin).toMatchObject({ status: 'Approved', method: 'nin', number: '12345678901', issuingState: 'NGA', firstName: 'AMAKA', lastName: 'EZE', dateOfBirth: '1994-05-02', flags: [] });
    const doc = parseDecision({ status: 'Approved', id_verifications: [{ status: 'Approved', document_number: 'g1234567', issuing_state: 'GHA', first_name: 'Ama', last_name: 'Mensah' }], liveness_checks: [{ warnings: [{ risk: 'POSSIBLE_DUPLICATED_USER' }] }] }, 'document');
    expect(doc).toMatchObject({ number: 'G1234567', issuingState: 'GHA', flags: ['POSSIBLE_DUPLICATED_USER'] });
  });

  it('accepts a webhook only with a valid signature from the last 5 minutes', () => {
    const body = { session_id: 'sess-1', status: 'Approved', vendor_data: 'p1', decision: { score: 1.0, name: 'Adaeze Ọkọ' } };
    const raw = Buffer.from(JSON.stringify(body));
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    const v2 = crypto.createHmac('sha256', 'didit-secret').update(canonicalJson(JSON.parse(raw.toString()))).digest('hex');
    const v1 = crypto.createHmac('sha256', 'didit-secret').update(raw).digest('hex');
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 'é' } })).toBe('{"a":{"c":"é","d":[2,{"y":2,"z":1}]},"b":1}');
    expect(diditSignatureOk(raw, { 'x-signature-v2': v2, 'x-timestamp': ts }, now)).toBe(true);
    expect(diditSignatureOk(raw, { 'x-signature': v1, 'x-timestamp': ts }, now)).toBe(true);
    expect(diditSignatureOk(raw, { 'x-signature-v2': v2.replace(/.$/, '0'), 'x-timestamp': ts }, now)).toBe(false);
    expect(diditSignatureOk(raw, { 'x-signature-v2': v2, 'x-timestamp': String(Number(ts) - 600) }, now)).toBe(false);
    expect(diditSignatureOk(raw, {}, now)).toBe(false);
  });

  it('the surname and birth date on the ID must match the account', () => {
    const p = { firstName: 'Amaka', lastName: 'Eze', profile: { birthYear: 1994, birthMonth: 5 } };
    expect(nameOnId(p, { firstName: 'AMAKA GRACE', lastName: 'EZE' })).toBe(true);
    expect(nameOnId(p, { firstName: 'CHIDI', lastName: 'OKAFOR' })).toBe(false);
    expect(birthMatches(p, '1994-05-02')).toBe(true);
    expect(birthMatches(p, '1990-05-02')).toBe(false);
    expect(birthMatches(p, null)).toBe(true);
  });
});

describe('NIN lookup with NIMC (Didit Database Validation)', () => {
  const answer = (code: string, extra: any = {}) => ({ request_id: 'r', database_validation: { status: code === 'NO_MATCH' ? 'Declined' : 'Approved', issuing_state: 'NGA', validations: [{ service_id: 'nga_national_id', outcome_code: code, ...extra }] } });
  it('MATCH with the full name: a match, with the record to compare', () => {
    const r = parseNinLookup(answer('MATCH', { validation: { full_name: 'full_match', date_of_birth: 'full_match', identification_number: 'full_match' }, source_data: { first_name: 'JOHN', last_name: 'DOE', middle_name: 'MICHAEL', date_of_birth: '1990-01-01', identification_number: '11111111111' } }));
    expect(r).toMatchObject({ outcome: 'match', nameMatch: 'full_match', lastName: 'DOE', dateOfBirth: '1990-01-01' });
  });
  it('a partly matching name, or PARTIAL_MATCH (birth date differs), is "looks off"', () => {
    expect(parseNinLookup(answer('MATCH', { validation: { full_name: 'partial_match' }, source_data: {} })).outcome).toBe('partial');
    expect(parseNinLookup(answer('PARTIAL_MATCH', { validation: { full_name: 'full_match', date_of_birth: 'no_match' }, source_data: { identification_number: '1' } })).outcome).toBe('partial');
  });
  it('NO_MATCH is not found; registry trouble is "try later"', () => {
    expect(parseNinLookup(answer('NO_MATCH', { source_data: { name_match_score: '0.000' } })).outcome).toBe('no_match');
    expect(parseNinLookup(answer('REGISTRY_UNAVAILABLE')).outcome).toBe('unavailable');
    expect(parseNinLookup(answer('INVALID_INPUT')).outcome).toBe('invalid');
  });
});
