import AppError from '../../../error-helpers/appError';
import { config } from '../../../config/env';
import { matchesHash, randomOtp, sha256 } from '../../../utils/hash';
import { emails, sendMail } from '../../../utils/mailer';
import { domainOf, organisationMatches, sameUniversity, universityFor } from '../../../utils/academic';
import { ResearcherModel } from '../models/researcher.model';
import { env } from '../../../config/env';

/** A person needs to check this organisation: tell the team straight away, with why it wasn't automatic. */
async function askForReview(user: any, how: string) {
  const v = user.institutionVerification || {};
  await sendMail({
    to: env.REVIEW_INBOX || env.LEADS_INBOX,
    subject: `Organisation to verify: ${user.organizationName || 'unnamed'} (${user.organizationType})`,
    text: [
      `${user.firstName || ''} ${user.lastName || ''} <${user.email}>, ${user.role || 'role not given'}, ${user.country || ''}`,
      `Organisation: ${user.organizationName} (${user.organizationType})`,
      v.academicRole ? `${v.academicRole === 'student' ? 'Student' : 'Staff'}${v.supervisorEmail ? `; supervisor ${v.supervisorName || ''} <${v.supervisorEmail}>` : ''}` : '',
      how,
      v.reviewHint ? `Why a person needs to look: ${v.reviewHint}` : '',
      '',
      `Decide in the admin dashboard: ${env.FRONTEND_URL.replace(/\/$/, '')}/admin/organisations`,
      'Answer within 1 working day; they see "Verification in progress" until then.',
    ]
      .filter(Boolean)
      .join('\n'),
  });
}
import { VERIFIABLE_ORG_TYPES } from '../user.validation';

/**
 * Stage 2: "Tell us about your work" (2.1) and "Verify your institution" (2.2).
 * See the joinStudy Researcher Flow canvas.
 */
const CODE_GAP_SECONDS = 60;
const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const SECRETS = '+institutionCode +institutionCodeExpires +institutionCodeAttempts +institutionCodeSentAt';

async function load(id: string, withSecrets = false) {
  const q = ResearcherModel.findById(id);
  const user = await (withSecrets ? q.select(SECRETS) : q);
  if (!user) throw new AppError('Account not found.', 404, 'not_found');
  return user as any;
}

const canVerify = (user: any) => VERIFIABLE_ORG_TYPES.includes(user.organizationType);
const status = (user: any) => user.institutionVerification?.status ?? 'none';

/** The verification as a plain object, so a change keeps the fields it doesn't touch (role, supervisor). */
const current = (user: any) => user.institutionVerification?.toObject?.() ?? { ...(user.institutionVerification || {}) };
const setVerification = (user: any, changes: Record<string, unknown>) => user.set('institutionVerification', { ...current(user), ...changes });

/** Staff or student. Students say so on the verify page; until then the role from setup decides ("PhD or master's student"). */
export function academicRoleOf(user: any): 'staff' | 'student' {
  if (user.organizationType !== 'university' && user.organizationType !== 'institute') return 'staff';
  return user.institutionVerification?.academicRole || (/student/i.test(user.role || '') ? 'student' : 'staff');
}

/**
 * Can this email verify the researcher on its own, with no person looking? Only when the domain belongs to a university
 * we can name, the organisation they typed fits it, and (for a student) their supervisor is at the same university.
 * Otherwise `hint` says what a person should check.
 */
export function judgeEmail(user: any, email: string): { ok: boolean; organization?: string; hint?: string } {
  const uni = universityFor(email);
  const v = user.institutionVerification || {};
  if (!uni) return { ok: false, hint: `${domainOf(email)} isn't a university domain we know. Check the organisation and that this person works there.` };
  if (!uni.name) return { ok: false, hint: `${uni.domain} looks academic but isn't on our university list, so we can't tell which university it is.` };
  if (!organisationMatches(user.organizationName, uni.name, uni.domain)) {
    return { ok: false, organization: uni.name, hint: `${uni.domain} belongs to ${uni.name}, but they named "${user.organizationName || 'nothing'}".` };
  }
  if (academicRoleOf(user) === 'student') {
    if (!v.supervisorEmail) return { ok: false, organization: uni.name, hint: 'A student who hasn\'t named a supervisor.' };
    if (!sameUniversity(v.supervisorEmail, uni.domain)) return { ok: false, organization: uni.name, hint: `A student whose supervisor (${v.supervisorEmail}) isn't at ${uni.name}.` };
  }
  return { ok: true, organization: uni.name };
}

function markVerified(user: any, method: string, email: string | undefined, organization: string | undefined) {
  setVerification(user, {
    status: 'verified',
    method,
    email,
    organization,
    decidedBy: 'automatic',
    reviewHint: undefined,
    requestedAt: user.institutionVerification?.requestedAt ?? new Date(),
    verifiedAt: new Date(),
  });
}

/** A student is verified: let the supervisor know, so a made-up supervisor is caught. */
async function tellSupervisor(user: any) {
  const v = user.institutionVerification || {};
  if (academicRoleOf(user) !== 'student' || !v.supervisorEmail) return;
  await sendMail({
    to: v.supervisorEmail,
    subject: `${user.firstName || 'Your student'} ${user.lastName || ''} named you as their supervisor on joinStudy`.replace(/\s+/g, ' '),
    text: [
      `Hello${v.supervisorName ? ` ${v.supervisorName}` : ''},`,
      '',
      `${user.firstName || ''} ${user.lastName || ''} (${user.email}) is running research studies on joinStudy as a student at ${v.organization || user.organizationName}, and named you as their supervisor. Students with a supervisor pay our academic fee.`,
      '',
      `If you don't supervise them, reply to this email (or write to ${env.LEADS_INBOX}) and we'll take the academic rate off their account. Otherwise there's nothing to do.`,
      '',
      'joinStudy',
    ].join('\n'),
  });
}

/** What the setup page shows next: the verification step, or the dashboard. */
function nextStep(user: any) {
  return canVerify(user) && status(user) !== 'verified' ? 'verify' : 'dashboard';
}

export async function saveProfile(id: string, data: Record<string, any>) {
  const user = await load(id);
  user.set({
    organizationType: data.organizationType,
    organizationName: data.organizationType === 'independent' ? '' : data.organizationName,
    country: data.country,
    role: data.role,
    researchAreas: data.researchAreas,
    firstMethod: data.firstMethod ?? user.firstMethod,
    heardFrom: data.heardFrom,
    isCompleteProfile: true,
    profileCompletedAt: user.profileCompletedAt ?? new Date(),
  });
  // A recognised university email verifies them straight away (2.2, first state).
  const sameEmail = canVerify(user) && status(user) !== 'verified' ? judgeEmail(user, user.email) : null;
  if (sameEmail?.ok) markVerified(user, 'sign-in-email', user.email, sameEmail.organization);
  await user.save();
  return { user: user.toJSON(), next: nextStep(user) };
}

/** Sends a 6-digit code to a work email (2.2, "Confirm your work email"). */
export async function startWorkEmail(id: string, email: string) {
  const user = await load(id, true);
  if (!canVerify(user)) throw new AppError('Verification is for universities, research institutes, non-profits and government.', 400, 'not_eligible');
  if (status(user) === 'verified') return { alreadyVerified: true };
  needSupervisor(user);
  const last = user.institutionCodeSentAt ? new Date(user.institutionCodeSentAt).getTime() : 0;
  const wait = Math.ceil((last + CODE_GAP_SECONDS * 1000 - Date.now()) / 1000);
  if (wait > 0) throw new AppError(`Please wait ${wait} seconds before asking for another code.`, 429, 'too_soon', { retryAfter: wait });

  const code = randomOtp();
  user.institutionCode = sha256(code);
  user.institutionCodeExpires = new Date(Date.now() + CODE_TTL_MS);
  user.institutionCodeAttempts = 0;
  user.institutionCodeSentAt = new Date();
  user.set('institutionVerification.email', email.toLowerCase().trim());
  if (status(user) === 'none' || status(user) === 'rejected') user.set('institutionVerification.status', 'none');
  await user.save();
  await sendMail({ to: email, ...emails.workEmailCode(user.firstName, code) });
  return { alreadyVerified: false, email: email.toLowerCase().trim(), academic: !!universityFor(email) };
}

/**
 * Checks the code. An academic domain verifies at once; any other address (an NGO or ministry, say) proves
 * the email but goes to a person for review.
 */
export async function confirmWorkEmail(id: string, code: string) {
  const user = await load(id, true);
  const email = user.institutionVerification?.email;
  if (!user.institutionCode || !email) throw new AppError('Ask for a code first.', 400, 'no_code');
  if ((user.institutionCodeAttempts ?? 0) >= MAX_ATTEMPTS) throw new AppError('Too many attempts. Ask for a new code.', 429, 'too_many_attempts');
  if (!user.institutionCodeExpires || new Date(user.institutionCodeExpires).getTime() < Date.now()) {
    throw new AppError('This code has expired. Ask for a new one.', 400, 'code_expired');
  }
  if (!matchesHash(code, user.institutionCode)) {
    user.institutionCodeAttempts = (user.institutionCodeAttempts ?? 0) + 1;
    await user.save();
    throw new AppError("That code isn't right. Check it and try again.", 400, 'wrong_code');
  }
  user.institutionCode = undefined;
  user.institutionCodeExpires = undefined;
  user.institutionCodeAttempts = 0;
  const j = judgeEmail(user, email);
  if (j.ok) markVerified(user, 'work-email', email, j.organization);
  else setVerification(user, { status: 'pending', method: 'work-email', email, organization: j.organization, reviewHint: j.hint, requestedAt: new Date() });
  await user.save();
  if (status(user) === 'pending') await askForReview(user, `Confirmed work email (code entered): ${email}.`);
  else await tellSupervisor(user);
  return { user: user.toJSON(), status: status(user) };
}

/** A staff or student page for a person at joinStudy to check (2.2, "Share a staff or student page"). */
export async function submitStaffLink(id: string, url: string) {
  const user = await load(id);
  if (!canVerify(user)) throw new AppError('Verification is for universities, research institutes, non-profits and government.', 400, 'not_eligible');
  if (status(user) === 'verified') return { user: user.toJSON(), status: 'verified' };
  needSupervisor(user);
  setVerification(user, { status: 'pending', method: 'link', url, reviewHint: 'Check that the page names this person at this organisation.', requestedAt: new Date() });
  await user.save();
  await askForReview(user, `Staff or student page to check: ${url}`);
  return { user: user.toJSON(), status: 'pending' };
}

/** A student says who supervises them before verifying (they're told we'll let the supervisor know). */
function needSupervisor(user: any) {
  if (academicRoleOf(user) === 'student' && !user.institutionVerification?.supervisorEmail) {
    throw new AppError('Add your supervisor first: students verify with their supervisor at the same university.', 400, 'supervisor_needed');
  }
}

/**
 * The verify page: staff or student, and a student's supervisor. A student whose sign-in email already fits
 * their university (and whose supervisor is there too) is verified straight away.
 */
export async function setAcademicRole(id: string, input: { academicRole: 'staff' | 'student'; supervisorName?: string; supervisorEmail?: string }) {
  const user = await load(id);
  if (!canVerify(user)) throw new AppError('Verification is for universities, research institutes, non-profits and government.', 400, 'not_eligible');
  if (status(user) === 'verified' || status(user) === 'pending') throw new AppError('Your verification is already done or being checked.', 409, 'already_requested');
  const student = input.academicRole === 'student';
  if (student && (!input.supervisorName?.trim() || !input.supervisorEmail?.trim())) throw new AppError('Add your supervisor’s name and university email.', 400, 'supervisor_needed');
  if (student && input.supervisorEmail!.toLowerCase().trim() === user.email) throw new AppError('Your supervisor’s email can’t be your own.', 400, 'supervisor_self');
  if (student && !universityFor(input.supervisorEmail!)) throw new AppError('Use your supervisor’s university email address.', 400, 'supervisor_email');
  setVerification(user, {
    academicRole: input.academicRole,
    supervisorName: student ? input.supervisorName!.trim() : undefined,
    supervisorEmail: student ? input.supervisorEmail!.toLowerCase().trim() : undefined,
  });
  const j = judgeEmail(user, user.email);
  if (j.ok) markVerified(user, 'sign-in-email', user.email, j.organization);
  await user.save();
  if (status(user) === 'verified') await tellSupervisor(user);
  return { user: user.toJSON(), status: status(user) };
}

/** The admin dashboard (and scripts/review-verification.ts) decides a pending request. */
export async function reviewVerification(email: string, decision: 'verified' | 'rejected', note?: string, by = 'command line') {
  const user = (await ResearcherModel.findOne({ email: email.toLowerCase().trim() })) as any;
  if (!user) throw new AppError('No researcher with that email.', 404, 'not_found');
  const v = current(user);
  const organization = v.organization || universityFor(v.email || user.email)?.name || user.organizationName;
  setVerification(user, { status: decision, note, decidedBy: by, ...(decision === 'verified' ? { verifiedAt: new Date(), organization } : {}) });
  await user.save();
  // Tell them either way, so nobody waits on "Verification in progress" without knowing.
  await sendMail({
    to: user.email,
    subject: decision === 'verified' ? `${organization || 'Your organisation'} is verified on joinStudy` : 'About your organisation verification',
    text:
      decision === 'verified'
        ? `Hi ${user.firstName || ''},\n\n${organization || 'Your organisation'} is verified. The academic fee now applies to your studies, and participants see the verified badge on them.\n\njoinStudy`
        : `Hi ${user.firstName || ''},\n\nWe couldn't verify ${user.organizationName || 'your organisation'}${note ? `: ${note}` : '.'} You can still run studies at the standard fee. Reply to this email to send another staff page or work email.\n\njoinStudy`,
  });
  if (decision === 'verified') await tellSupervisor(user);
  return user.toJSON();
}

/**
 * The fee added to rewards when this researcher approves work.
 * Refer a friend: a researcher who signed up with a friend's link pays the academic fee on their first study
 * (pass `surveyId` so it applies to that study only once it's paid; see referral.service `welcomeRate`).
 */
export async function feeRateFor(researcherId: string, surveyId?: unknown) {
  const user = (await ResearcherModel.findById(researcherId)) as any;
  const academic = user && canVerify(user) && status(user) === 'verified';
  if (academic) return config.academicFeeRate;
  const { welcomeRate } = await import('../../referrals/referral.service');
  return user && (await welcomeRate(user, surveyId)) ? config.academicFeeRate : config.platformFeeRate;
}

