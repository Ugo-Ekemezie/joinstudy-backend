import { track } from '../../utils/analytics';
import crypto from 'crypto';
import { isValidObjectId, Types } from 'mongoose';
import AppError from '../../error-helpers/appError';
import { config, env } from '../../config/env';
import logger from '../../config/logger';
import { sendMail } from '../../utils/mailer';
import { opsAlert } from '../../utils/opsAlert';
import { ParticipantModel } from '../user/models/participant.model';
import { TransactionModel } from '../wallet/transaction.model';
import { WalletService } from '../wallet/wallet.service';
import { SurveyModel } from '../survey/survey.model';
import { LOCAL_CURRENCY, METHODS, MOBILE_MONEY_CODES, normalisePhone, type MethodOption, type PayoutMethod } from './options';
import { openAccount, payoutProvider, type TransferState } from './provider';
import { PayoutBatchModel, PayoutLockModel, PayoutQuoteModel } from './quote.model';
import { closedRecently } from '../account/settings.service';

/**
 * Participant Stage 6: get paid (canvas 6.1–6.4).
 * One payout account per person, checked with Flutterwave (the name must be theirs). Payouts go out together once
 * a week (PAYOUT_DAY at PAYOUT_HOUR UTC, Fridays 20:00 by default), as Flutterwave bulk transfers converted at
 * that day's rate.
 * PAYOUT_MODE=auto (default): there's no cash-out button. The run pays every participant's whole approved balance
 * (from MIN_PAYOUT_AMOUNT) to their saved account. PAYOUT_MODE=request: a cash-out request waits for the run.
 * Only PAYOUT_COUNTRIES (Nigeria by default) are paid; elsewhere the balance waits. Failures come back to the
 * balance and the person is told.
 */

const HOLD_AFTER_CHANGE_MS = 48 * 3600e3;
const QUOTE_MS = 10 * 60e3;
const LOCK_MS = 60e3;
const RETRY_MS = 30 * 60e3;
const MAX_TRIES = 12;
const CHUNK = 100;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** Whole naira and shillings; cedis to the pesewa. Always rounded down, never more than the balance covers. */
export const localRound = (n: number, currency: string) => (['NGN', 'KES'].includes(currency) ? Math.floor(n) : Math.floor(n * 100) / 100);
const wallet = new WalletService();
const site = () => env.FRONTEND_URL.replace(/\/$/, '');
const reviewInbox = () => env.REVIEW_INBOX || env.LEADS_INBOX;
const money = (n: number, cur: string) => {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol' }).format(n);
  } catch {
    return `${cur} ${n.toFixed(2)}`;
  }
};

// ---- The weekly payout time ----

/** The first payout run after `now` (the one a cash-out asked for now goes out in). */
export function nextPayoutAt(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), config.payoutHour));
  d.setUTCDate(d.getUTCDate() + ((config.payoutDay - d.getUTCDay() + 7) % 7));
  if (d <= now) d.setUTCDate(d.getUTCDate() + 7);
  return d;
}

/** The latest payout run at or before `now`. */
export function lastPayoutAt(now = new Date()) {
  return new Date(nextPayoutAt(now).getTime() - 7 * 864e5);
}

// ---- The participant and their account ----

async function me(participantId: string) {
  const p: any = await ParticipantModel.findById(participantId).select('+payout.accountHash');
  if (!p) throw new AppError('Account not found.', 404);
  return p;
}
const countryOf = (p: any) => p.country || p.profile?.countryOfResidence || 'Nigeria';
/**
 * Today's rate from US dollars to the person's own currency (naira, cedis, shillings), for "about ₦7,750" next to
 * dollar amounts. An estimate only: the payout uses the rate on payout day. Null if the rate can't be read now.
 */
export async function localEstimate(country: string): Promise<{ localCurrency: string | null; localRate: number | null }> {
  const localCurrency = LOCAL_CURRENCY[country] || null;
  if (!localCurrency) return { localCurrency, localRate: null };
  try {
    return { localCurrency, localRate: await payoutProvider().rate(localCurrency) };
  } catch {
    return { localCurrency, localRate: null };
  }
}

/** Whether we pay out to this country yet (PAYOUT_COUNTRIES). */
export const paysOutTo = (country: string) => config.payoutCountries.includes(country);
const automatic = () => env.PAYOUT_MODE === 'auto';

/** Names match when the account holds both their first and last name, in any order (middle names are fine). */
export function namesMatch(ours: string, theirs: string) {
  const tokens = (s: string) => String(s || '').toUpperCase().replace(/[^A-Z\s'-]/g, ' ').split(/[\s'-]+/).filter((t) => t.length > 1);
  const want = tokens(ours);
  const have = new Set(tokens(theirs));
  return want.length > 0 && want.every((t) => have.has(t));
}

/** Only accounts Flutterwave can pay count (older airtime or PayPal choices have to be replaced). */
const methodView = (p: any) =>
  ['bank', 'mobile-money'].includes(p.payout?.method) && p.payout?.institutionCode
    ? { method: p.payout.method, institution: p.payout.institution || '', last4: p.payout.last4, accountName: p.payout.accountName, savedAt: p.payout.savedAt }
    : null;

/** The ways to be paid in a country, with the bank list from the provider. */
/**
 * The ways to be paid in a country, with the bank list from the provider. If the list can't be loaded (Flutterwave
 * refusing our key, or not answering), the team is emailed and the page says so instead of showing an empty list.
 */
async function methodsFor(country: string): Promise<MethodOption[] & { banksUnavailable?: boolean }> {
  const base = paysOutTo(country) ? METHODS[country] || [] : [];
  if (!base.some((o) => o.method === 'bank')) return base;
  let banks: string[] = [];
  let why = '';
  try {
    banks = (await payoutProvider().banks(country)).map((b) => b.name);
    if (!banks.length) why = 'Flutterwave returned an empty bank list.';
  } catch (err: any) {
    why = err?.message || String(err);
  }
  const out: MethodOption[] & { banksUnavailable?: boolean } = base.map((o) => (o.method === 'bank' ? { ...o, institutions: banks } : o));
  if (why) {
    out.banksUnavailable = true;
    await opsAlert(
      `banks-${country}`,
      `Participants can't add a bank in ${country}`,
      `Loading the ${country} bank list from Flutterwave failed: ${why}\n\nUsual causes: FLW_SECRET_KEY missing or a test key on the live server, PAYOUT_PROVIDER not flutterwave, or the Flutterwave account not approved for transfers yet. Run: npm run check-setup`
    );
  }
  return out;
}

async function institutionCode(country: string, method: PayoutMethod, institution: string) {
  if (method === 'mobile-money') return MOBILE_MONEY_CODES[country]?.[institution] || null;
  const bank = (await payoutProvider().banks(country)).find((b) => b.name === institution);
  return bank?.code || null;
}

function cleanAccount(country: string, method: PayoutMethod, raw: string) {
  const v = String(raw || '').trim();
  if (method === 'bank') {
    const digits = v.replace(/\D/g, '');
    if (country === 'Nigeria' ? digits.length !== 10 : digits.length < 6 || digits.length > 20) {
      throw new AppError(country === 'Nigeria' ? 'Nigerian account numbers have 10 digits.' : 'Check the account number.', 400, 'bad_account');
    }
    return { key: digits, last4: digits.slice(-4) };
  }
  const phone = normalisePhone(v, country);
  return { key: phone, last4: phone.slice(-4) };
}

/** Canvas 6.2: the methods for their country, and what's saved. */
export async function payoutMethod(participantId: string) {
  const p = await me(participantId);
  const country = countryOf(p);
  const options = await methodsFor(country);
  return { country, currency: LOCAL_CURRENCY[country] || null, payoutsOpen: paysOutTo(country), automatic: automatic(), banksUnavailable: Boolean(options.banksUnavailable), options: [...options], current: methodView(p), holdUntil: p.payoutHoldUntil && p.payoutHoldUntil > new Date() ? p.payoutHoldUntil : null, nextPayoutAt: nextPayoutAt() };
}

/** Canvas 6.2: checks the account with the provider. The name must be theirs; one account per person. */
export async function savePayoutMethod(participantId: string, input: { method: PayoutMethod; institution?: string; account: string }) {
  const p = await me(participantId);
  const country = countryOf(p);
  const option = (await methodsFor(country)).find((o) => o.method === input.method);
  if (!paysOutTo(country)) throw new AppError(`Payouts to ${country} aren’t open yet. Your balance stays safe until they are.`, 400, 'country_closed');
  if (!option) throw new AppError(`That way of being paid isn’t available in ${country}.`, 400, 'method_unavailable');
  const institution = option.institutions.length === 1 ? option.institutions[0] : String(input.institution || '');
  if (option.institutionLabel && !option.institutions.includes(institution)) throw new AppError(`Choose your ${option.institutionLabel.toLowerCase()}.`, 400, 'institution_required');
  const code = await institutionCode(country, input.method, institution);
  if (!code) throw new AppError(`Choose your ${(option.institutionLabel || 'bank').toLowerCase()} again.`, 400, 'institution_required');
  const { key, last4 } = cleanAccount(country, input.method, input.account);
  const accountHash = crypto.createHmac('sha256', config.phoneHashSecret).update(`payout|${country}|${input.method}|${code}|${key}`).digest('hex');
  if (await ParticipantModel.exists({ _id: { $ne: p._id }, 'payout.accountHash': accountHash })) {
    throw new AppError('This account is already used for payouts by another joinStudy account. Each person can use their own account only. If it’s yours, contact us.', 409, 'account_taken');
  }
  if (await closedRecently('payout', accountHash)) {
    throw new AppError('This account was used by a joinStudy account closed in the last 12 months, so it can’t be used yet. If it’s yours, contact us.', 409, 'account_closed');
  }
  const ownName = `${p.firstName || ''} ${p.lastName || ''}`.trim();
  const found = await payoutProvider().resolve({ country, method: input.method, code, account: key, ownerName: ownName });
  if (found.nameChecked && !namesMatch(ownName, found.accountName)) {
    throw new AppError(`The account name is ${found.accountName}, which doesn’t match your name (${ownName}). Payouts can only go to an account in your own name.`, 400, 'name_mismatch', { accountName: found.accountName });
  }
  const changing = !!p.payout?.method && p.payout.accountHash !== accountHash;
  p.set('payout', { method: input.method, institution, institutionCode: code, last4, accountName: found.accountName, providerRef: found.ref, accountHash, country, nameChecked: found.nameChecked, savedAt: new Date() });
  if (changing) p.payoutHoldUntil = new Date(Date.now() + HOLD_AFTER_CHANGE_MS);
  await p.save();
  if (changing) {
    await sendMail({
      to: p.email,
      subject: 'Your joinStudy payout method changed',
      text: `Your payouts now go to ${institution || option.label} ending ${last4}. For your safety, payouts are paused for 48 hours.\n\nIf you didn't make this change, reply to this email or contact hello@joinstudy.io straight away.`,
    });
  }
  return payoutMethod(participantId);
}

// ---- The money page ----

/** queued = waiting for the weekly payout; sending = given to Flutterwave; sent; failed (money back in the balance). */
const lineStatus = (t: any) => (t.status === 'paid' ? 'sent' : t.status === 'failed' ? 'failed' : t.payout?.submittedAt || t.payout?.submittingAt ? 'sending' : 'queued');

/** Canvas 6.1: the balance, where it goes, and the statement. */
export async function moneyView(participantId: string) {
  const p = await me(participantId);
  const s = await wallet.participantSummary(participantId);
  const owner = new Types.ObjectId(participantId);
  const lines: any[] = await TransactionModel.find({ ownerId: owner, $or: [{ kind: 'earning', status: { $in: ['available', 'paid'] } }, { kind: 'payout' }] }).sort({ createdAt: -1 }).limit(200);
  const titles = new Map(
    (await SurveyModel.find({ _id: { $in: lines.map((l) => l.surveyId).filter(Boolean) } }).select('plan.basics.title surveyName')).map((x: any) => [String(x._id), x.plan?.basics?.title || x.surveyName])
  );
  const country = countryOf(p);
  return {
    currency: s.currency,
    ready: s.available,
    waiting: s.pending,
    waitingCount: await TransactionModel.countDocuments({ ownerId: owner, kind: 'earning', status: 'pending' }),
    onWay: s.processing,
    minPayout: config.minPayoutAmount,
    automatic: automatic(),
    payoutsOpen: paysOutTo(country),
    country,
    ...(await localEstimate(country)),
    method: methodView(p),
    holdUntil: p.payoutHoldUntil && p.payoutHoldUntil > new Date() ? p.payoutHoldUntil : null,
    nextPayoutAt: nextPayoutAt(),
    lines: lines.map((l) =>
      l.kind === 'earning'
        ? { id: String(l._id), kind: 'earning', title: titles.get(String(l.surveyId)) || 'Study', surveyId: l.surveyId ? String(l.surveyId) : null, amount: l.amount, currency: l.currency, at: l.updatedAt }
        : {
            id: String(l._id),
            kind: 'payout',
            title: `${l.description === 'Weekly payout' ? 'Payout' : 'Cash out'} to ${l.payout?.institution || 'your account'} ••${l.payout?.last4 || l.payoutDetails?.accountNumberLast4 || ''}`,
            status: lineStatus(l),
            amount: l.amount,
            currency: l.currency,
            localAmount: l.payout?.localAmount ?? null,
            localCurrency: l.payout?.localCurrency ?? null,
            queuedFor: l.payout?.queuedFor || null,
            reason: l.payout?.failReason || '',
            reference: l.payout?.reference || '',
            at: l.createdAt,
          }
    ),
  };
}

function cashOutBlock(p: any, view: { ready: number; onWay: number }, amount: number) {
  if (automatic()) return `There’s nothing to ask for: your approved balance is paid out automatically every week (${nextPayoutAt().toUTCString().slice(0, 16)}, ${String(config.payoutHour).padStart(2, '0')}:00 UTC is next).`;
  if (!paysOutTo(countryOf(p))) return `Payouts to ${countryOf(p)} aren’t open yet. Your balance stays safe until they are.`;
  if (!methodView(p)) return 'Add where to send your money first.';
  if (p.payoutHoldUntil && p.payoutHoldUntil > new Date()) return `Cash-outs are paused until ${p.payoutHoldUntil.toUTCString().slice(0, 22)} because your payout method changed.`;
  if (view.onWay > 0) return 'You already have a cash-out waiting for the next payout. You can ask again once it’s sent.';
  if (amount <= 0 || view.ready <= 0) return 'You have nothing ready to cash out yet.';
  if (amount > view.ready + 1e-9) return `That’s more than you have ready (${money(view.ready, env.DEFAULT_CURRENCY)}).`;
  if (amount < config.minPayoutAmount) return `You can cash out from ${money(config.minPayoutAmount, env.DEFAULT_CURRENCY)}.`;
  return null;
}

/**
 * Canvas 6.3: today's estimate of the local amount. The money is converted when the weekly payout goes out, at
 * that day's rate, so the final amount can differ a little. Held for 10 minutes.
 */
export async function quote(participantId: string, input: { amount?: number }) {
  const p = await me(participantId);
  const s = await wallet.participantSummary(participantId);
  const amount = round2(input.amount ?? s.available);
  const block = cashOutBlock(p, { ready: s.available, onWay: s.processing }, amount);
  if (block) throw new AppError(block, 400, 'cant_cash_out');
  const localCurrency = LOCAL_CURRENCY[countryOf(p)];
  const rate = await payoutProvider().rate(localCurrency);
  const q = await PayoutQuoteModel.create({
    participantId: p._id,
    amount,
    currency: s.currency,
    rate,
    localAmount: localRound(amount * rate, localCurrency),
    localCurrency,
    expiresAt: new Date(Date.now() + QUOTE_MS),
  });
  return {
    quoteId: String(q._id),
    amount,
    currency: s.currency,
    rate,
    localAmount: q.localAmount,
    localCurrency: q.localCurrency,
    estimate: true,
    fee: 0,
    expiresAt: q.expiresAt,
    payoutAt: nextPayoutAt(),
    to: methodView(p),
  };
}

/**
 * Canvas 6.3: confirm. The participant is locked for a moment while the balance is checked and the cash-out written,
 * so two cash-outs can never take the same money. It then waits for the weekly payout run.
 */
export async function cashOut(participantId: string, quoteId: string, now = new Date()) {
  if (!isValidObjectId(quoteId)) throw new AppError('Get a new amount first.', 400, 'bad_quote');
  await takeLock(participantId, now);
  let payout: any;
  try {
    const p = await me(participantId);
    const q: any = await PayoutQuoteModel.findOne({ _id: quoteId, participantId });
    if (!q || q.usedAt) throw new AppError('Get a new amount first.', 400, 'bad_quote');
    if (q.expiresAt <= now) throw new AppError('That amount has expired. Check the new one and confirm again.', 409, 'quote_expired');
    const s = await wallet.participantSummary(participantId);
    const block = cashOutBlock(p, { ready: s.available, onWay: s.processing }, q.amount);
    if (block) throw new AppError(block, 400, 'cant_cash_out');
    payout = await newPayout(p, { amount: q.amount, currency: q.currency, localAmount: q.localAmount, localCurrency: q.localCurrency, rate: q.rate, queuedFor: nextPayoutAt(now), description: 'Cash out' });
    q.usedAt = now;
    await q.save();
  } finally {
    await PayoutLockModel.deleteOne({ _id: participantId });
  }
  return statusView(participantId, String(payout._id));
}

/** Writes a payout: the money leaves the ready balance now and waits for its weekly run. */
async function newPayout(p: any, x: { amount: number; currency: string; localAmount: number | null; localCurrency: string; rate: number | null; queuedFor: Date; description: string }) {
  const n = await TransactionModel.countDocuments({ kind: 'payout' });
  return TransactionModel.create({
    ownerId: p._id,
    ownerType: 'participant',
    kind: 'payout',
    status: 'processing',
    amount: x.amount,
    currency: x.currency,
    description: x.description,
    payout: {
      method: p.payout.method,
      institution: p.payout.institution,
      last4: p.payout.last4,
      accountName: p.payout.accountName,
      localAmount: x.localAmount,
      localCurrency: x.localCurrency,
      rate: x.rate,
      // Unique even if two are written at the same moment (Flutterwave refuses a reused reference).
      reference: `JS-PO-${String(n + 1).padStart(6, '0')}-${crypto.randomBytes(2).toString('hex')}`,
      provider: payoutProvider().name,
      // The account to pay is copied now, so a later change of account can't redirect this payout.
      providerRef: p.payout.providerRef,
      queuedFor: x.queuedFor,
    },
  });
}

/**
 * PAYOUT_MODE=auto, at the start of each weekly run: everyone with an approved balance from MIN_PAYOUT_AMOUNT, a
 * checked account in a country we pay to, no 48-hour hold after an account change and (when checks are on) a
 * passed identity check gets a payout of their whole ready balance. The usual per-person lock keeps it to one.
 */
export async function queueAutomaticPayouts(runAt: Date, now = new Date()) {
  if (!automatic()) return 0;
  const people: any[] = await ParticipantModel.find({
    'payout.providerRef': { $exists: true, $ne: null },
    $or: [{ payoutHoldUntil: null }, { payoutHoldUntil: { $lte: now } }],
    ...(env.REQUIRE_PARTICIPANT_VERIFICATION ? { 'verification.status': 'verified' } : {}),
  }).select('payout country profile.countryOfResidence payoutHoldUntil');
  let queued = 0;
  for (const p of people) {
    const country = countryOf(p);
    if (!paysOutTo(country) || !methodView(p) || !LOCAL_CURRENCY[country]) continue;
    try {
      await takeLock(String(p._id), now);
    } catch {
      continue; // busy right now; the run is taken again later the same day if anything is left waiting
    }
    try {
      const s = await wallet.participantSummary(String(p._id));
      const amount = round2(s.available);
      if (s.processing > 0 || amount < config.minPayoutAmount) continue;
      await newPayout(p, { amount, currency: s.currency, localAmount: null, localCurrency: LOCAL_CURRENCY[country], rate: null, queuedFor: runAt, description: 'Weekly payout' });
      queued++;
    } catch (err: any) {
      logger.error({ err: err?.message, participantId: String(p._id) }, 'Could not queue a weekly payout');
    } finally {
      await PayoutLockModel.deleteOne({ _id: String(p._id) });
    }
  }
  return queued;
}

async function failed(t: any, reason: string) {
  const done = await TransactionModel.updateOne(
    { _id: t._id, status: 'processing' },
    { $set: { status: 'failed', 'payout.failedAt': new Date(), 'payout.failReason': reason } }
  );
  if (!done.modifiedCount) return;
  track(t.ownerId, 'payout failed', { amount: t.amount, currency: t.currency, local_currency: t.payout?.localCurrency });
  const p: any = await ParticipantModel.findById(t.ownerId).select('email');
  await sendMail({
    to: p?.email,
    subject: 'Your payout didn’t go through',
    text: `Your payout${t.payout.localAmount != null ? ` of ${money(t.payout.localAmount, t.payout.localCurrency)}` : ''} (${t.payout.reference}) was turned down: ${reason}\n\n${money(t.amount, t.currency)} is back in your joinStudy balance. Check your payout method: ${site()}/dashboard/participant/earnings\n${automatic() ? 'It goes out again in the next weekly payout.' : 'Then cash out again.'}`,
  });
}

async function sent(t: any) {
  const done = await TransactionModel.updateOne({ _id: t._id, status: 'processing' }, { $set: { status: 'paid', 'payout.sentAt': new Date() } });
  if (!done.modifiedCount) return false;
  track(t.ownerId, 'payout sent', { amount: t.amount, currency: t.currency, local_amount: t.payout?.localAmount, local_currency: t.payout?.localCurrency });
  const p: any = await ParticipantModel.findById(t.ownerId).select('email');
  await sendMail({ to: p?.email, subject: `${money(t.payout.localAmount, t.payout.localCurrency)} sent`, text: `Your payout (${t.payout.reference}) was sent to ${t.payout.institution || 'your account'} ending ${t.payout.last4}. If it doesn't show within a day, contact us with the reference.` });
  return true;
}

/** Canvas 6.4: requested → waiting for the payout → sent, or returned. */
export async function statusView(participantId: string, id: string) {
  if (!isValidObjectId(id)) throw new AppError('Cash-out not found.', 404);
  const t: any = await TransactionModel.findOne({ _id: id, ownerId: participantId, kind: 'payout' });
  if (!t) throw new AppError('Cash-out not found.', 404);
  return {
    id: String(t._id),
    status: lineStatus(t),
    amount: t.amount,
    currency: t.currency,
    localAmount: t.payout?.localAmount ?? null,
    localCurrency: t.payout?.localCurrency ?? null,
    rate: t.payout?.rate ?? null,
    estimate: !t.payout?.submittedAt,
    to: { method: t.payout?.method, institution: t.payout?.institution, last4: t.payout?.last4 },
    reference: t.payout?.reference || '',
    requestedAt: t.createdAt,
    queuedFor: t.payout?.queuedFor || null,
    sentAt: t.payout?.sentAt || null,
    failedAt: t.payout?.failedAt || null,
    reason: t.payout?.failReason || '',
  };
}

export async function takeLock(participantId: string, now: Date) {
  for (let i = 0; i < 2; i++) {
    try {
      await PayoutLockModel.create({ _id: participantId, at: now });
      return;
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
      // A lock left by a crash expires after a minute.
      await PayoutLockModel.deleteOne({ _id: participantId, at: { $lt: new Date(now.getTime() - LOCK_MS) } });
    }
  }
  throw new AppError('A cash-out is already being made. Give it a moment.', 409, 'busy');
}

// ---- The weekly payout run ----

const STALE_RUN_MS = 2 * 3600e3;
const CATCH_UP_MS = 864e5;
const waitingFor = (runAt: Date) => ({ kind: 'payout', status: 'processing', 'payout.submittedAt': null, 'payout.submittingAt': null, 'payout.queuedFor': { $lte: runAt } });

/**
 * Takes this week's run for this server. Only one server gets it. A run is taken again when it failed (every
 * 30 minutes, up to 12 times), when a server died in the middle of it (after 2 hours), or when a cash-out confirmed
 * at the last second arrived after it (within the day).
 */
async function claimRun(runAt: Date, now: Date) {
  const id = runAt.toISOString();
  try {
    await PayoutBatchModel.create({ _id: id, status: 'running', triedAt: now });
    return true;
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
  }
  const late = now.getTime() - runAt.getTime() < 864e5 && (await TransactionModel.exists(waitingFor(runAt)));
  const retry = await PayoutBatchModel.updateOne(
    {
      _id: id,
      $or: [
        { status: 'failed', attempts: { $lt: MAX_TRIES }, triedAt: { $lte: new Date(now.getTime() - RETRY_MS) } },
        { status: 'running', triedAt: { $lte: new Date(now.getTime() - STALE_RUN_MS) } },
        ...(late ? [{ status: { $in: ['sent', 'empty'] }, triedAt: { $lte: new Date(now.getTime() - 5 * 60e3) } }] : []),
      ],
    },
    { $set: { status: 'running', triedAt: now }, $inc: { attempts: 1 } }
  );
  return retry.modifiedCount > 0;
}

/**
 * Runs every few minutes; does something only once a week. At PAYOUT_DAY PAYOUT_HOUR (UTC) it converts every waiting
 * cash-out at that day's rate and sends them to Flutterwave as bulk transfers (100 at a time). Each transfer then
 * reports back by webhook, and syncPayouts checks the batches too.
 *
 * Never twice: each cash-out is marked "submitting" before its batch is sent. If Flutterwave clearly says no, the mark
 * is lifted and the next try sends it. If we can't tell (a timeout, a crash), it stays marked and we're emailed to
 * check the Flutterwave dashboard, then run `npm run payout-unstick` (a person decides; nothing is resent on its own).
 */
export async function runWeeklyPayouts(now = new Date()) {
  const runAt = lastPayoutAt(now);
  // Only on payout day: a run missed by more than a day (the server was down, or this is the first deploy) waits for
  // the next Friday instead of paying out on a random weekday.
  if (now.getTime() - runAt.getTime() > CATCH_UP_MS) return { ran: false as const };
  if (!(await claimRun(runAt, now))) return { ran: false as const };
  const id = runAt.toISOString();
  let count = 0;
  const unsure: string[] = [];
  try {
    const queued = await queueAutomaticPayouts(runAt, now);
    if (queued) logger.info({ run: id, queued }, 'weekly payouts: balances queued');
    const waiting: any[] = await TransactionModel.find(waitingFor(runAt)).sort({ createdAt: 1 });
    if (!waiting.length) {
      await PayoutBatchModel.updateOne({ _id: id }, { $set: { status: 'empty', count: 0 } });
      return { ran: true as const, count: 0 };
    }
    const provider = payoutProvider();
    // An account we can't read (the key changed, a damaged record) fails on its own and the money goes back.
    const ready: any[] = [];
    for (const t of waiting) {
      try {
        openAccount(t.payout.providerRef);
        ready.push(t);
      } catch {
        await failed(t, 'We couldn’t read your payout account. Add it again, then cash out.');
      }
    }
    // Today's rate for each currency, applied to every cash-out in it.
    const rates = new Map<string, number>();
    for (const cur of new Set(ready.map((t) => t.payout.localCurrency as string))) rates.set(cur, await provider.rate(cur));
    for (const t of ready) {
      const rate = rates.get(t.payout.localCurrency)!;
      t.payout.rate = rate;
      t.payout.localAmount = localRound(t.amount * rate, t.payout.localCurrency);
    }
    // Enough money in the balance? (Fees come on top, so this is a floor.)
    const debit = env.FLW_PAYOUT_DEBIT_CURRENCY.toUpperCase();
    const need = ready.reduce((sum, t) => sum + (debit === t.payout.localCurrency ? t.payout.localAmount : debit === t.currency ? t.amount : 0), 0);
    const have = await provider.balance(debit);
    if (have != null && have < need) throw new AppError(`The Flutterwave ${debit} balance is ${have.toFixed(2)}; this payout needs at least ${need.toFixed(2)} plus fees.`, 409, 'balance_low');

    for (let i = 0; i < ready.length; i += CHUNK) {
      const chunk = ready.slice(i, i + CHUNK);
      const ids = chunk.map((t) => t._id);
      await TransactionModel.updateMany({ _id: { $in: ids } }, { $set: { 'payout.submittingAt': new Date() } });
      let batchId: string;
      try {
        ({ batchId } = await provider.sendBatch(
          chunk.map((t) => ({ ref: t.payout.providerRef, amount: t.payout.localAmount, currency: t.payout.localCurrency, reference: t.payout.reference })),
          `joinStudy payouts ${id.slice(0, 10)}${ready.length > CHUNK ? ` (${i / CHUNK + 1})` : ''}`
        ));
      } catch (err: any) {
        // A clear "no" from Flutterwave (400): nothing was sent, so the next try can send them.
        if (err?.code === 'flutterwave_error' && err?.statusCode === 400) await TransactionModel.updateMany({ _id: { $in: ids } }, { $unset: { 'payout.submittingAt': 1 } });
        else unsure.push(...chunk.map((t) => t.payout.reference));
        throw err;
      }
      const at = new Date();
      for (const t of chunk) {
        await TransactionModel.updateOne(
          { _id: t._id },
          { $set: { 'payout.batchId': batchId, 'payout.submittedAt': at, 'payout.rate': t.payout.rate, 'payout.localAmount': t.payout.localAmount } }
        );
      }
      await PayoutBatchModel.updateOne({ _id: id }, { $push: { batchIds: batchId } });
      count += chunk.length;
    }
    await PayoutBatchModel.updateOne({ _id: id }, { $set: { status: 'sent', count, error: '' } });
    logger.info({ run: id, count }, 'weekly payouts sent');
    return { ran: true as const, count };
  } catch (err: any) {
    const message = err?.message || String(err);
    const b: any = await PayoutBatchModel.findOneAndUpdate({ _id: id }, { $set: { status: 'failed', error: message } }, { new: true });
    logger.error({ run: id, err: message, unsure }, 'weekly payouts failed; retrying in 30 minutes');
    await sendMail({
      to: reviewInbox(),
      subject: `Weekly payouts didn’t all go out (try ${b?.attempts || 1} of ${MAX_TRIES})`,
      text: [
        `${count ? `${count} were sent. ` : ''}Flutterwave said: ${message}`,
        'We try the rest again every 30 minutes. If the balance is low, top it up in the Flutterwave dashboard.',
        unsure.length
          ? `\nWe can't tell whether these went out (no answer from Flutterwave). Look each one up in Flutterwave → Transfers, then decide in the admin dashboard: ${env.FRONTEND_URL.replace(/\/$/, '')}/admin/payouts\n${unsure.join('\n')}`
          : '',
      ].join('\n'),
    });
    return { ran: true as const, count, error: message };
  }
}

/**
 * For a person, after checking the Flutterwave dashboard (npm run payout-unstick): a cash-out we couldn't confirm
 * was sent. sent = it went out; requeue = it didn't, send it in the next run; fail = give the money back.
 */
export async function unstickPayout(reference: string, decision: 'sent' | 'requeue' | 'fail') {
  const t: any = await TransactionModel.findOne({ kind: 'payout', status: 'processing', 'payout.reference': reference });
  if (!t) throw new Error(`No cash-out on its way with reference ${reference}`);
  if (decision === 'sent') return (await sent(t)) ? 'sent' : 'unchanged';
  if (decision === 'fail') {
    await failed(t, 'It couldn’t be sent. The money is back in your balance.');
    return 'failed';
  }
  await TransactionModel.updateOne({ _id: t._id }, { $unset: { 'payout.submittingAt': 1, 'payout.batchId': 1, 'payout.submittedAt': 1 } });
  return 'requeued';
}

/** Applies one transfer's state (from a webhook, re-checked with the API first). Safe to call more than once. */
export async function applyTransfer(reference: string, r: TransferState) {
  if (!reference || r.state === 'processing') return false;
  const t: any = await TransactionModel.findOne({ kind: 'payout', status: 'processing', 'payout.reference': reference });
  if (!t) return false;
  if (r.state === 'sent') return sent(t);
  await failed(t, r.reason || 'It was turned down.');
  return true;
}

/** Every few minutes: asks the provider how each sent batch is doing. */
export async function syncPayouts() {
  const batchIds: string[] = (await TransactionModel.distinct('payout.batchId', { kind: 'payout', status: 'processing' })).filter(Boolean).map(String);
  let sentCount = 0;
  for (const batchId of batchIds) {
    try {
      const states = await payoutProvider().batchStatus(batchId);
      for (const [reference, r] of Object.entries(states)) {
        const t: any = await TransactionModel.findOne({ kind: 'payout', status: 'processing', 'payout.reference': reference });
        if (!t) continue;
        if (r.state === 'sent' && (await sent(t))) sentCount++;
        else if (r.state === 'failed') await failed(t, r.reason || 'It was turned down.');
      }
    } catch (err: any) {
      logger.error({ batchId, err: err?.message }, 'Payout batch check failed');
    }
  }
  return { sent: sentCount };
}

/** Download: every study paid and every cash-out. */
export async function statementCsv(participantId: string) {
  const v = await moneyView(participantId);
  const esc = (x: unknown) => `"${String(x ?? '').replace(/"/g, '""')}"`;
  const rows = [['Date', 'What', 'Status', 'Amount', 'Currency', 'Local amount', 'Local currency', 'Reference'].join(',')];
  for (const l of v.lines as any[]) {
    rows.push([new Date(l.at).toISOString().slice(0, 10), esc(l.title), l.kind === 'earning' ? 'paid in' : l.status, (l.kind === 'payout' ? -l.amount : l.amount).toFixed(2), l.currency, l.localAmount ?? '', l.localCurrency ?? '', l.reference || ''].join(','));
  }
  return rows.join('\n') + '\n';
}
