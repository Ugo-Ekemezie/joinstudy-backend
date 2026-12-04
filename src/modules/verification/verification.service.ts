import { qualifyingFor } from '../studies/studies.service';
import crypto from 'crypto';
import AppError from '../../error-helpers/appError';
import { config, env } from '../../config/env';
import { ParticipantModel } from '../user/models/participant.model';
import { sendMail } from '../../utils/mailer';
import logger from '../../config/logger';
import { VERIFY_FIRST } from './gate';
import { closedRecently } from '../account/settings.service';
import { diditSignatureOk, identityProvider, methodFor, ninLookupProvider, testIdentity, type IdentityResult } from './providers';
export { assertCanTakeStudies } from './gate';

/**
 * Participant Stage 1, canvas 1.7–1.9: verify once, on Didit, before the first study.
 *
 * 1. Consent (an ID check is sensitive data).
 * 2. Nigerians type their NIN on joinStudy and it's looked up with NIMC (through Didit) at once: no redirect, no
 *    selfie. Only when something looks off (the name or birth date only partly matches, or earlier NINs weren't
 *    found) do they also take a Didit liveness selfie matched to the NIMC photo.
 *    Everyone else shows an ID document and takes a liveness selfie on Didit.
 * 3. The result comes by webhook (and is fetched again when the person comes back). One ID number per account.
 *
 * Asked for only when someone qualifies for an open study, so we never pay to verify a person who never gets one.
 * Done once; never per study.
 */

const MAX_TRIES = 3;

/** Keyed hash of an ID number: enough to refuse it on a second account, impossible to read back. */
export const idHash = (issuingState: string, number: string) =>
  crypto.createHmac('sha256', config.phoneHashSecret).update(`id|${issuingState.toUpperCase()}|${number.toUpperCase()}`).digest('hex');

/** How many open studies this person qualifies for right now (the "You qualify for 3 studies" line). */
export const qualifying = (participant: any) => qualifyingFor(participant);

async function load(id: string, secrets = false) {
  const q = ParticipantModel.findById(id);
  if (secrets) q.select('+verification.sessionId +verification.identityHash');
  const p: any = await q;
  if (!p) throw new AppError('Account not found.', 404);
  if (!p.verification) p.verification = {};
  return p;
}

const countryOf = (p: any) => p.country || p.profile?.countryOfResidence || null;
const statusOf = (v: any) => (!v?.status || v.status === 'phone' ? 'none' : v.status);

export async function status(participantId: string) {
  const p = await load(participantId, true);
  const v = p.verification || {};
  const country = countryOf(p);
  return {
    required: env.REQUIRE_PARTICIPANT_VERIFICATION,
    status: statusOf(v),
    consented: Boolean(v.consentAt),
    // What they'll be asked for: their NIN (Nigeria) or an ID document (everywhere else).
    method: v.method || methodFor(country),
    country,
    triesLeft: Math.max(0, MAX_TRIES - (v.attempts || 0)),
    sessionOpen: Boolean(v.sessionId),
    // Nigeria: 'nin' = type the NIN here; 'selfie' = the NIN looked off, so a Didit selfie is needed too.
    nextStep: methodFor(country) === 'nin' && !v.selfieNeeded ? 'nin' : 'didit',
    idLast2: v.idLast2 || null,
    verifiedAt: v.verifiedAt || null,
    qualifying: await qualifying(p),
    testMode: identityProvider().name === 'test',
  };
}

const done = (p: any) => ['verified', 'duplicate', 'rejected'].includes(p.verification?.status);

export async function consent(participantId: string) {
  const p = await load(participantId);
  if (!p.verification.consentAt) p.verification.consentAt = new Date();
  p.markModified('verification');
  await p.save();
  return status(participantId);
}

/** Opens a Didit session and returns the page to send them to (for Nigerians, only after a NIN that looked off). */
export async function start(participantId: string, nin?: string) {
  const p = await load(participantId, true);
  const v = p.verification;
  if (done(p)) throw new AppError('You’re already verified.', 409, 'already_done');
  if (!v.consentAt) throw new AppError('Agree to the check first.', 409, 'consent_needed');
  if (v.status === 'review') throw new AppError(VERIFY_FIRST.review, 409, 'in_review');
  if (v.status === 'checking') throw new AppError(VERIFY_FIRST.checking, 409, 'checking');
  if ((v.attempts || 0) >= MAX_TRIES) {
    await toReview(p, 'Three identity checks didn’t pass.');
    throw new AppError(VERIFY_FIRST.review, 409, 'in_review');
  }
  const method = methodFor(countryOf(p));
  if (method === 'nin' && !v.selfieNeeded) throw new AppError('Type your NIN first.', 409, 'nin_first');
  const provider = identityProvider();
  const s = await provider.start({
    participantId: String(p._id),
    method,
    returnUrl: `${env.FRONTEND_URL.replace(/\/$/, '')}/participate/verify?back=1`,
    email: p.email,
    firstName: p.firstName,
    lastName: p.lastName,
    nin,
  });
  v.sessionId = s.sessionId;
  v.provider = provider.name;
  v.method = method;
  p.markModified('verification');
  await p.save();
  return { url: s.url, method, test: provider.name === 'test' };
}

async function toReview(p: any, note: string) {
  p.verification.status = 'review';
  p.verification.reviewNote = note;
  p.markModified('verification');
  await p.save();
  await sendMail({ to: env.REVIEW_INBOX || env.LEADS_INBOX, subject: 'Participant verification to review', text: `${p.email} (${p._id}): ${note}\nSee the session in the Didit console, then decide in the admin dashboard: ${env.FRONTEND_URL.replace(/\/$/, '')}/admin/participants` });
}

const tokens = (s: string | null | undefined) => String(s || '').toUpperCase().replace(/[^A-Z\s'-]/g, ' ').split(/[\s'-]+/).filter((t) => t.length > 1);

/** The surname on the account must be one of the names on the ID (order and middle names don't matter). */
export function nameOnId(p: any, r: Pick<IdentityResult, 'firstName' | 'lastName'>) {
  const theirs = new Set([...tokens(r.firstName), ...tokens(r.lastName)]);
  if (!theirs.size) return true; // Didit didn't send names: its own check stands
  const last = tokens(p.lastName);
  return last.length > 0 && last.some((t) => theirs.has(t));
}

/** The birth year (and month, when we have it) on the account must match the ID. */
export function birthMatches(p: any, dob: string | null) {
  if (!dob) return true;
  const [y, m] = dob.split('-').map(Number);
  const year = p.profile?.birthYear;
  const month = p.profile?.birthMonth;
  if (year && y && year !== y) return false;
  if (month && m && month !== m) return false;
  return true;
}

/**
 * Applies a Didit result. Safe to call more than once (the webhook and the person coming back both do).
 * Approved → one ID per account, the name and birth date must match, then verified.
 * Declined → a try used up (three, then a person looks). In Review → wait for Didit's reviewer.
 */
export async function applyResult(p: any, r: IdentityResult) {
  const v = p.verification;
  if (done(p) || v.status === 'review') return;
  switch (r.status) {
    case 'Approved': {
      v.sessionId = undefined;
      v.method = r.method;
      if (!r.number || !r.issuingState) return toReview(p, 'Didit approved the check but sent no ID number.');
      const hash = idHash(r.issuingState, r.number);
      v.identityHash = hash;
      v.idLast2 = r.number.slice(-2);
      v.issuingState = r.issuingState;
      if (await ParticipantModel.exists({ _id: { $ne: p._id }, 'verification.identityHash': hash })) {
        v.identityHash = undefined; // the ID belongs to the other account
        v.status = 'duplicate';
        p.markModified('verification');
        await p.save();
        return;
      }
      if (await closedRecently('identity', hash)) return toReview(p, 'This ID was on an account closed in the last 12 months.');
      if (r.flags.length) return toReview(p, `Didit flagged: ${r.flags.join(', ')}.`);
      // Nigerians verify with their NIN, so a Nigerian document on the ID route gets a person's look (one person
      // could otherwise use their NIN on one account and their passport on another).
      if (r.method === 'document' && r.issuingState?.toUpperCase() === 'NGA') return toReview(p, 'A Nigerian document was used instead of the NIN.');
      if (!nameOnId(p, r)) return toReview(p, `The name on the ID (${[r.firstName, r.lastName].filter(Boolean).join(' ')}) doesn’t match the account (${p.firstName} ${p.lastName}).`);
      if (!birthMatches(p, r.dateOfBirth)) return toReview(p, 'The birth date on the ID doesn’t match the profile.');
      v.status = 'verified';
      v.verifiedAt = new Date();
      v.selfieNeeded = undefined;
      p.markModified('verification');
      try {
        await p.save();
      } catch (err: any) {
        if (err?.code !== 11000) throw err;
        // Another account took this ID at the same moment.
        await ParticipantModel.updateOne({ _id: p._id }, { $set: { 'verification.status': 'duplicate' }, $unset: { 'verification.identityHash': 1, 'verification.sessionId': 1 } });
        return;
      }
      await sendMail({ to: p.email, subject: 'You’re verified on joinStudy', text: 'Your identity check passed. Sign in to see the studies you qualify for.' });
      return;
    }
    case 'Declined': {
      v.sessionId = undefined;
      v.attempts = (v.attempts || 0) + 1;
      v.lastDeclineAt = new Date();
      v.status = 'none';
      if (v.attempts >= MAX_TRIES) return toReview(p, 'Three identity checks didn’t pass.');
      break;
    }
    case 'In Review':
      v.status = 'checking'; // Didit's reviewer decides; the webhook brings the answer
      break;
    case 'Abandoned':
    case 'Expired':
    case 'Kyc Expired':
      v.sessionId = undefined;
      if (v.status === 'checking') v.status = 'none';
      break;
    default:
      return; // Not Started, In Progress, Awaiting User: nothing yet
  }
  p.markModified('verification');
  await p.save();
}

/**
 * Nigeria: the person types their NIN and it's looked up with NIMC through Didit, straight away.
 * Verified at once when the NIN exists, the name on it matches the account (Didit's full match, and our surname
 * check), the birth year and month match, the NIN isn't on another account, and it's their first NIN.
 * Anything that looks off → a Didit selfie as well (the result says so and gives the page to open).
 * Not found → a try used (three, then a person looks). NIMC down → try again later, no try used.
 * Only a keyed hash and the last two digits are kept; the NIN and the NIMC record are never stored or logged.
 */
export async function checkNin(participantId: string, rawNin: string) {
  const p = await load(participantId, true);
  const v = p.verification;
  if (methodFor(countryOf(p)) !== 'nin') throw new AppError('The NIN check is for people in Nigeria.', 400, 'not_nigeria');
  if (done(p)) throw new AppError('You’re already verified.', 409, 'already_done');
  if (!v.consentAt) throw new AppError('Agree to the check first.', 409, 'consent_needed');
  if (v.status === 'review') throw new AppError(VERIFY_FIRST.review, 409, 'in_review');
  if (v.selfieNeeded) throw new AppError('One more step: take the quick selfie.', 409, 'selfie_needed');
  if ((v.attempts || 0) >= MAX_TRIES) {
    await toReview(p, 'Three NINs weren’t found.');
    throw new AppError(VERIFY_FIRST.review, 409, 'in_review');
  }
  const nin = String(rawNin || '').replace(/\D/g, '');
  if (!/^\d{11}$/.test(nin)) throw new AppError('Your NIN is 11 digits. Check it and try again.', 400, 'bad_nin');

  const hash = idHash('NGA', nin);
  // Checked before the lookup, so a NIN already in use costs nothing.
  if (await ParticipantModel.exists({ _id: { $ne: p._id }, 'verification.identityHash': hash })) {
    v.status = 'duplicate';
    v.method = 'nin';
    p.markModified('verification');
    await p.save();
    return { result: 'duplicate' as const, ...(await status(participantId)) };
  }
  if (await closedRecently('identity', hash)) {
    await toReview(p, 'This NIN was on an account closed in the last 12 months.');
    return { result: 'review' as const, ...(await status(participantId)) };
  }

  const lookup = ninLookupProvider();
  const r = await lookup.lookup({ nin, firstName: p.firstName || '', lastName: p.lastName || '', participantId: String(p._id) });
  v.method = 'nin';
  v.provider = lookup.name;
  if (r.outcome === 'setup_error') throw new AppError('NIN checks are paused for a moment on our side. We’ve been told and are fixing it; please try again later today. No try was used.', 503, 'verification_paused');
  if (r.outcome === 'unavailable') throw new AppError('NIMC isn’t answering right now. Try again in a few minutes. No try was used.', 503, 'nimc_unavailable');
  if (r.outcome === 'no_match' || r.outcome === 'invalid') {
    v.attempts = (v.attempts || 0) + 1;
    v.lastDeclineAt = new Date();
    p.markModified('verification');
    await p.save();
    if (v.attempts >= MAX_TRIES) {
      await toReview(p, 'Three NINs weren’t found.');
      return { result: 'review' as const, ...(await status(participantId)) };
    }
    return { result: 'not_found' as const, ...(await status(participantId)) };
  }

  // Does anything look off?
  const off: string[] = [];
  if (r.outcome === 'partial' || r.nameMatch !== 'full_match') off.push('the name on the NIN only partly matches the account');
  if (!nameOnId(p, r)) off.push('the surname on the NIN isn’t the account’s');
  if (!birthMatches(p, r.dateOfBirth)) off.push('the birth date on the NIN doesn’t match the profile');
  if ((v.attempts || 0) >= 2) off.push('two earlier NINs weren’t found');

  if (off.length) {
    v.selfieNeeded = true;
    v.selfieReason = off.join('; ');
    p.markModified('verification');
    await p.save();
    // Open the selfie now, with the NIN they just typed, so they don't type it again on Didit.
    const s = await start(participantId, nin);
    return { result: 'selfie_needed' as const, url: s.url, ...(await status(participantId)) };
  }

  v.identityHash = hash;
  v.idLast2 = nin.slice(-2);
  v.issuingState = 'NGA';
  v.status = 'verified';
  v.verifiedAt = new Date();
  p.markModified('verification');
  try {
    await p.save();
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
    // Another account took this NIN at the same moment.
    await ParticipantModel.updateOne({ _id: p._id }, { $set: { 'verification.status': 'duplicate' }, $unset: { 'verification.identityHash': 1 } });
    return { result: 'duplicate' as const, ...(await status(participantId)) };
  }
  await sendMail({ to: p.email, subject: 'You’re verified on joinStudy', text: 'Your NIN check passed. Sign in to see the studies you qualify for.' });
  return { result: 'verified' as const, ...(await status(participantId)) };
}

/** The person is back from Didit (or the page is open): fetch the result and apply it. */
export async function refresh(participantId: string) {
  const p = await load(participantId, true);
  const session = p.verification.sessionId;
  if (session) {
    try {
      await applyResult(p, await identityProvider().result(session));
    } catch (err: any) {
      logger.error({ err: err?.message, participant: participantId }, 'Could not fetch the Didit result');
    }
  }
  return status(participantId);
}

/** Test provider only: pretend Didit finished with this result. */
export async function testFinish(participantId: string, outcome: 'Approved' | 'Declined' | 'In Review', number?: string) {
  if (identityProvider().name !== 'test') throw new AppError('Not found.', 404);
  const p = await load(participantId, true);
  if (!p.verification.sessionId) throw new AppError('Start the check first.', 409, 'no_session');
  testIdentity.finish(p.verification.sessionId, outcome, number);
  return refresh(participantId);
}

/**
 * Didit's webhook (POST /api/verification/didit/webhook, raw body). Checks the signature, finds the participant by
 * vendor_data and the session id we stored, then fetches the decision from Didit's API (the payload is only a nudge).
 */
export async function diditWebhook(raw: Buffer, headers: Record<string, unknown>) {
  if (!diditSignatureOk(raw, headers)) throw new AppError('Bad signature.', 401, 'bad_signature');
  const body = JSON.parse(raw.toString('utf8') || '{}');
  const sessionId = String(body.session_id || '');
  const participantId = String(body.vendor_data || '');
  if (!sessionId || !/^[a-f0-9]{24}$/i.test(participantId)) return { applied: false };
  const p: any = await ParticipantModel.findOne({ _id: participantId, 'verification.sessionId': sessionId }).select('+verification.sessionId +verification.identityHash');
  if (!p) {
    logger.info({ sessionId }, 'Didit webhook for a session that has already ended');
    return { applied: false };
  }
  if (!['Approved', 'Declined', 'In Review', 'Abandoned', 'Expired', 'Kyc Expired'].includes(body.status)) return { applied: false };
  await applyResult(p, await identityProvider().result(sessionId));
  return { applied: true };
}

/** Our team's decision on a check a person had to look at (npm run review-participant). */
export async function decideReview(email: string, decision: 'approve' | 'reject' | 'duplicate') {
  const p: any = await ParticipantModel.findOne({ email: email.toLowerCase().trim() });
  if (!p) throw new Error(`No participant with email ${email}`);
  if (!p.verification) p.verification = {};
  p.verification.status = decision === 'approve' ? 'verified' : decision === 'duplicate' ? 'duplicate' : 'rejected';
  if (decision === 'approve') p.verification.verifiedAt = new Date();
  p.markModified('verification');
  await p.save();
  const text =
    decision === 'approve'
      ? 'You’re verified on joinStudy. Sign in to see the studies you qualify for.'
      : decision === 'duplicate'
        ? 'Your ID is already on another joinStudy account. Everyone can have one account, so please sign in to that one.'
        : 'We couldn’t verify this joinStudy account. Reply to this email if you think that’s a mistake.';
  await sendMail({ to: p.email, subject: decision === 'approve' ? 'You’re verified' : 'About your joinStudy verification', text });
  return p.verification.status;
}
