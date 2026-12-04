import { isValidObjectId } from 'mongoose';
import AppError from '../../error-helpers/appError';
import { env } from '../../config/env';
import { sendMail } from '../../utils/mailer';
import { domainOf, organisationMatches, universityFor } from '../../utils/academic';
import { ResearcherModel } from '../user/models/researcher.model';
import { ParticipantModel } from '../user/models/participant.model';
import { SurveyActionModel, SurveyModel } from '../survey/survey.model';
import { SupportCaseModel } from '../account/models';
import { FundingModel } from '../billing/funding.model';
import { TransactionModel } from '../wallet/transaction.model';
import { LeadModel } from '../leads/lead.model';
import { academicRoleOf, reviewVerification } from '../user/services/setup.service';
import { decideReview } from '../verification/verification.service';
import { REASON_LABELS, RESEARCHER_TOPIC_LABELS, TOPIC_LABELS, closeCase, releaseStudy as release } from '../account/help.service';
import { approve, markInvoicePaid, reject, requestChanges, reviewQueue } from '../billing/launch.service';
import { escalatedList, resolve } from '../after/after.service';
import { unstickPayout } from '../payouts/payouts.service';
import { setAiAccess } from '../survey/ai-access';
import { AdminActionModel } from './admin.model';
import { logAction } from './admin.auth';

/**
 * The admin dashboard: every job that used to need a command line (npm run review-*), in one place.
 * Each change is recorded with who made it and why (AdminAction).
 */

const name = (p: any) => `${p?.firstName || ''} ${p?.lastName || ''}`.trim();
const titleOf = (s: any) => s?.plan?.basics?.title || s?.surveyName || 'Untitled study';
const need = (v: unknown, message: string) => {
  if (typeof v !== 'string' || !v.trim()) throw new AppError(message, 400, 'note_needed');
  return v.trim();
};
const id = (v: string) => {
  if (!isValidObjectId(v)) throw new AppError('Not found.', 404, 'not_found');
  return v;
};
const STUCK_SENDING_MS = 30 * 60 * 1000;
const STUCK_SENT_MS = 3 * 24 * 3600 * 1000;
const stuckPayouts = () => ({
  kind: 'payout',
  status: 'processing',
  $or: [
    { 'payout.submittingAt': { $lte: new Date(Date.now() - STUCK_SENDING_MS) }, 'payout.submittedAt': null },
    { 'payout.submittedAt': { $lte: new Date(Date.now() - STUCK_SENT_MS) } },
  ],
});

// ---------------------------------------------------------------- overview

export async function overview() {
  const [organisations, participantChecks, cases, studies, invoices, appeals, payouts, recent] = await Promise.all([
    ResearcherModel.countDocuments({ 'institutionVerification.status': 'pending', closedAt: null }),
    ParticipantModel.countDocuments({ 'verification.status': 'review' }),
    SupportCaseModel.countDocuments({ status: 'open' }),
    SurveyModel.countDocuments({ launchStage: 'checking' }),
    FundingModel.countDocuments({ status: 'pending', provider: 'bank' }),
    SurveyActionModel.countDocuments({ 'appeal.status': 'escalated' }),
    TransactionModel.countDocuments(stuckPayouts()),
    AdminActionModel.find().sort({ createdAt: -1 }).limit(15).lean(),
  ]);
  return { counts: { organisations, participantChecks, cases, studies, invoices, appeals, payouts }, recent };
}

export async function activity(limit = 200) {
  return AdminActionModel.find().sort({ createdAt: -1 }).limit(Math.min(limit, 500)).lean();
}

// ---------------------------------------------------------------- organisations (researcher verification)

function orgRow(r: any) {
  const v = r.institutionVerification || {};
  const email = v.email || r.email;
  const uni = universityFor(email);
  return {
    id: String(r._id),
    name: name(r),
    email: r.email,
    country: r.country || '',
    role: r.role || '',
    organizationName: r.organizationName || '',
    organizationType: r.organizationType || '',
    status: v.status || 'none',
    method: v.method || null,
    checkedEmail: v.email || null,
    url: v.url || null,
    academicRole: academicRoleOf(r),
    supervisorName: v.supervisorName || null,
    supervisorEmail: v.supervisorEmail || null,
    // What the domain says, so the reviewer doesn't have to look it up.
    domain: domainOf(email),
    domainUniversity: uni?.name || null,
    nameFitsDomain: uni?.name ? organisationMatches(r.organizationName, uni.name, uni.domain) : null,
    hint: v.reviewHint || null,
    note: v.note || null,
    decidedBy: v.decidedBy || null,
    requestedAt: v.requestedAt || null,
    verifiedAt: v.verifiedAt || null,
  };
}

export async function organisations() {
  const pending = await ResearcherModel.find({ 'institutionVerification.status': 'pending', closedAt: null }).sort({ 'institutionVerification.requestedAt': 1 }).limit(500);
  const recent = await ResearcherModel.find({ 'institutionVerification.status': { $in: ['verified', 'rejected'] }, closedAt: null })
    .sort({ updatedAt: -1 })
    .limit(50);
  return { pending: pending.map(orgRow), recent: recent.map(orgRow) };
}

export async function decideOrganisation(admin: string, researcherId: string, decision: 'verified' | 'rejected', note?: string) {
  const r: any = await ResearcherModel.findById(id(researcherId));
  if (!r) throw new AppError('Researcher not found.', 404);
  if (decision === 'rejected') need(note, 'Say why, in a sentence the researcher will read.');
  await reviewVerification(r.email, decision, note?.trim(), admin);
  await logAction(admin, decision === 'verified' ? 'organisation-verified' : r.institutionVerification?.status === 'verified' ? 'organisation-revoked' : 'organisation-rejected', `${r.email} · ${r.organizationName || ''}`, note || '');
  return orgRow(await ResearcherModel.findById(r._id));
}

// ---------------------------------------------------------------- participants (identity checks and names)

function participantRow(p: any) {
  const v = p.verification || {};
  return {
    id: String(p._id),
    name: name(p),
    firstName: p.firstName || '',
    lastName: p.lastName || '',
    email: p.email,
    country: p.country || '',
    status: v.status || 'none',
    method: v.method || null,
    reviewNote: v.reviewNote || null,
    selfieReason: v.selfieReason || null,
    diditSession: v.sessionId || null,
    idLast2: v.idLast2 || null,
    attempts: v.attempts || 0,
    joinedAt: p.createdAt,
    closed: Boolean(p.closedAt),
  };
}

export async function participantChecks() {
  const rows = await ParticipantModel.find({ 'verification.status': 'review' }).select('+verification.sessionId').sort({ updatedAt: 1 }).limit(500);
  return rows.map(participantRow);
}

export async function decideParticipant(admin: string, participantId: string, decision: 'approve' | 'reject' | 'duplicate', note?: string) {
  const p: any = await ParticipantModel.findById(id(participantId));
  if (!p) throw new AppError('Participant not found.', 404);
  if (decision !== 'approve') need(note, 'Add a note for the record: what you saw.');
  const status = await decideReview(p.email, decision);
  await logAction(admin, `participant-${decision}`, p.email, note || '');
  return { id: String(p._id), status };
}

export async function findParticipants(q: string) {
  const query = String(q || '').trim();
  if (query.length < 2) return [];
  const rx = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const filter = isValidObjectId(query) ? { _id: query } : { $or: [{ email: rx }, { firstName: rx }, { lastName: rx }] };
  const rows = await ParticipantModel.find(filter).select('+verification.sessionId').limit(25);
  return rows.map(participantRow);
}

/**
 * Corrects a participant's name (it can't be changed in Settings: it's checked against their ID and bank account).
 * Use it for a spelling mistake or a legal name change, after seeing proof. Records the old name and the reason.
 */
export async function renameParticipant(admin: string, participantId: string, input: { firstName: string; lastName: string; reason: string }) {
  const p: any = await ParticipantModel.findById(id(participantId));
  if (!p) throw new AppError('Participant not found.', 404);
  const reason = need(input.reason, 'Say why the name is changing (for example: "NIN shows Chukwuemeka; typed Chukwemeka").');
  const firstName = need(input.firstName, 'Add the first name.');
  const lastName = need(input.lastName, 'Add the last name.');
  const before = name(p);
  p.firstName = firstName;
  p.lastName = lastName;
  await p.save();
  await logAction(admin, 'participant-renamed', p.email, `${before} → ${firstName} ${lastName}. ${reason}`);
  await sendMail({
    to: p.email,
    subject: 'Your name on joinStudy has been updated',
    text: `Hi ${firstName},\n\nAs you asked, your name on joinStudy is now ${firstName} ${lastName}. It must match your ID and your bank account for payouts.\n\nIf you didn't ask for this, reply to this email.\n\njoinStudy`,
  });
  return participantRow(p);
}

// ---------------------------------------------------------------- help messages and reports

export async function cases() {
  const list: any[] = await SupportCaseModel.find({ status: 'open' }).sort({ createdAt: 1 }).limit(500).lean();
  const [studies, people, researchers] = await Promise.all([
    SurveyModel.find({ _id: { $in: list.map((c) => c.surveyId).filter(Boolean) } }).select('plan.basics.title surveyName reportHold paused'),
    ParticipantModel.find({ _id: { $in: list.map((c) => c.participantId).filter(Boolean) } }).select('firstName lastName email'),
    ResearcherModel.find({ _id: { $in: list.map((c) => c.researcherId).filter(Boolean) } }).select('firstName lastName email organizationName'),
  ]);
  const byId = (rows: any[]) => new Map(rows.map((r) => [String(r._id), r]));
  const s = byId(studies);
  const p = byId(people);
  const r = byId(researchers);
  return list.map((c) => {
    const who = c.researcherId ? r.get(String(c.researcherId)) : p.get(String(c.participantId));
    const study = c.surveyId ? s.get(String(c.surveyId)) : null;
    return {
      reference: c.reference,
      kind: c.kind,
      from: c.researcherId ? 'researcher' : 'participant',
      what: c.kind === 'help' ? (c.researcherId ? RESEARCHER_TOPIC_LABELS : TOPIC_LABELS)[c.topic as keyof typeof TOPIC_LABELS] || c.topic : REASON_LABELS[c.reason as keyof typeof REASON_LABELS] || c.reason,
      name: name(who),
      email: who?.email || null,
      study: study ? { id: String(study._id), title: titleOf(study), paused: Boolean(study.reportHold?.at || study.paused) } : null,
      message: c.message,
      at: c.createdAt,
    };
  });
}

/** Replies by email (optional) and closes the case. The reply goes from our inbox; their answer comes back there. */
export async function answerCase(admin: string, reference: string, input: { reply?: string; note: string }) {
  const c: any = await SupportCaseModel.findOne({ reference });
  if (!c) throw new AppError(`No case ${reference}.`, 404);
  const note = need(input.note, 'Add a note for the record: what you did.');
  if (input.reply?.trim()) {
    const who: any = c.researcherId ? await ResearcherModel.findById(c.researcherId).select('email firstName') : await ParticipantModel.findById(c.participantId).select('email firstName');
    if (!who?.email) throw new AppError('We can’t find who wrote this, so we can’t email them. Close it with a note instead.', 409);
    await sendMail({ to: who.email, subject: `Re: ${reference}`, text: `Hi ${who.firstName || ''},\n\n${input.reply.trim()}\n\nReply to this email if you need anything else.\n\njoinStudy · ${env.LEADS_INBOX}` });
  }
  await closeCase(reference, note);
  await logAction(admin, input.reply?.trim() ? 'case-answered' : 'case-closed', reference, note);
  return { reference, status: 'closed' };
}

export async function releaseStudy(admin: string, surveyId: string, note: string) {
  const r = await release(id(surveyId), need(note, 'Say what you found.'));
  await logAction(admin, 'study-released', surveyId, note);
  return r;
}

// ---------------------------------------------------------------- studies waiting for review, and invoices

export async function studies() {
  const q: any[] = await reviewQueue();
  const full: any[] = await SurveyModel.find({ _id: { $in: q.map((s) => s._id) } });
  const owners = new Map(
    (await ResearcherModel.find({ _id: { $in: full.map((s) => s.userId) } }).select('firstName lastName email organizationName institutionVerification')).map((r: any) => [String(r._id), r])
  );
  return full
    .filter((s) => s.launchStage === 'checking')
    .sort((a, b) => new Date(a.review?.requestedAt || a.updatedAt).getTime() - new Date(b.review?.requestedAt || b.updatedAt).getTime())
    .map((s) => {
      const r: any = owners.get(String(s.userId));
      const plan = s.plan || {};
      return {
        id: String(s._id),
        title: titleOf(s),
        description: plan.basics?.description || '',
        researcher: { name: name(r), email: r?.email || '', organization: r?.organizationName || '', verified: r?.institutionVerification?.status === 'verified' },
        countries: plan.audience?.countries || [],
        minutes: plan.setup?.minutes ?? null,
        url: plan.setup?.url || null,
        perPerson: plan.pay?.perPerson ?? null,
        places: plan.pay?.places ?? null,
        currency: s.currency || env.DEFAULT_CURRENCY,
        checks: (s.review?.checks || []).map((c: any) => ({ label: c.label, ok: c.ok, note: c.note || '' })),
        requestedAt: s.review?.requestedAt || null,
      };
    });
}

export async function decideStudy(admin: string, surveyId: string, decision: 'approve' | 'changes' | 'reject', note?: string) {
  id(surveyId);
  const s: any =
    decision === 'approve'
      ? await approve(surveyId)
      : decision === 'changes'
        ? await requestChanges(surveyId, need(note, 'Say what needs to change.'))
        : await reject(surveyId, need(note, 'Say why we can’t run it. Everything paid is refunded.'));
  await logAction(admin, `study-${decision === 'changes' ? 'changes-asked' : decision === 'approve' ? 'approved' : 'rejected'}`, `${surveyId} · ${titleOf(s)}`, note || '');
  return { id: surveyId, launchStage: s.launchStage };
}

export async function invoices() {
  const rows: any[] = await FundingModel.find({ status: 'pending', provider: 'bank' }).sort({ createdAt: 1 }).limit(500).lean();
  const [owners, surveys] = await Promise.all([
    ResearcherModel.find({ _id: { $in: rows.map((f) => f.researcherId) } }).select('firstName lastName email organizationName'),
    SurveyModel.find({ _id: { $in: rows.map((f) => f.surveyId) } }).select('plan.basics.title surveyName'),
  ]);
  const o = new Map(owners.map((r: any) => [String(r._id), r]));
  const s = new Map(surveys.map((x: any) => [String(x._id), x]));
  return rows.map((f) => {
    const r: any = o.get(String(f.researcherId));
    return { number: f.number, amount: f.amount, currency: f.currency, study: titleOf(s.get(String(f.surveyId))), researcher: `${name(r)} <${r?.email || ''}>`, organization: r?.organizationName || '', at: f.createdAt };
  });
}

export async function invoicePaid(admin: string, number: string, note?: string) {
  const r: any = await markInvoicePaid(number);
  await logAction(admin, 'invoice-paid', number, note || '');
  return { number, status: r?.status || 'paid' };
}

// ---------------------------------------------------------------- disputed decisions (appeals)

export async function appeals() {
  const rows: any[] = await escalatedList();
  const surveys = new Map((await SurveyModel.find({ _id: { $in: rows.map((a) => a.surveyId) } }).select('plan.basics.title surveyName')).map((s: any) => [String(s._id), s]));
  return rows.map((a) => ({
    id: String(a._id),
    code: a.code,
    study: { id: String(a.surveyId), title: titleOf(surveys.get(String(a.surveyId))) },
    decision: { reason: a.review?.reason || '', note: a.review?.note || '' },
    appeal: { why: a.appeal?.why || '', message: a.appeal?.message || '', researcherAnswer: a.appeal?.answer || '', escalatedAt: a.appeal?.escalatedAt || null },
  }));
}

export async function decideAppeal(admin: string, actionId: string, outcome: 'overturn' | 'uphold', note: string) {
  const r: any = await resolve(id(actionId), outcome, need(note, 'Say what you found; both sides read it.'));
  await logAction(admin, `appeal-${outcome === 'overturn' ? 'overturned' : 'upheld'}`, actionId, note);
  return { id: actionId, status: r?.status };
}

// ---------------------------------------------------------------- payouts we couldn't confirm

export async function payouts() {
  const rows: any[] = await TransactionModel.find(stuckPayouts()).sort({ 'payout.submittingAt': 1 }).limit(500).lean();
  const people = new Map((await ParticipantModel.find({ _id: { $in: rows.map((t) => t.ownerId) } }).select('firstName lastName email')).map((p: any) => [String(p._id), p]));
  return rows.map((t) => {
    const p: any = people.get(String(t.ownerId));
    return {
      reference: t.payout?.reference,
      participant: `${name(p)} <${p?.email || ''}>`,
      amount: t.amount,
      currency: t.currency,
      local: t.payout?.localAmount ? `${t.payout.localCurrency} ${Number(t.payout.localAmount).toLocaleString('en-US')}` : null,
      bank: [t.payout?.institution, t.payout?.last4 ? `••${t.payout.last4}` : ''].filter(Boolean).join(' '),
      startedAt: t.payout?.submittingAt || null,
      submittedAt: t.payout?.submittedAt || null,
      batchId: t.payout?.batchId || null,
    };
  });
}

export async function settlePayout(admin: string, reference: string, decision: 'sent' | 'requeue' | 'fail', note: string) {
  need(note, 'Say what Flutterwave → Transfers shows for it.');
  const r = await unstickPayout(reference, decision);
  await logAction(admin, `payout-${decision}`, reference, note);
  return { reference, result: r };
}

// ---------------------------------------------------------------- client switches: AI evaluation and founding labs

export async function clients() {
  const [ai, labs] = await Promise.all([
    ResearcherModel.find({ 'aiEvaluation.enabled': true }).select('email firstName lastName organizationName aiEvaluation').lean(),
    LeadModel.find({ type: 'founding-lab' }).sort({ createdAt: -1 }).limit(300).lean(),
  ]);
  return {
    ai: (ai as any[]).map((r) => ({ email: r.email, name: name(r), organization: r.organizationName || '', since: r.aiEvaluation?.grantedAt || null })),
    labs: (labs as any[]).map((l) => ({ email: l.email, name: l.name || '', organization: l.organization || '', status: l.status, at: l.createdAt })),
  };
}

export async function switchAi(admin: string, email: string, enabled: boolean) {
  try {
    const r = await setAiAccess(need(email, 'Give the researcher’s email.'), enabled);
    await logAction(admin, enabled ? 'ai-access-on' : 'ai-access-off', r.email);
    return r;
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    throw new AppError(err?.message || 'Couldn’t change it.', 404);
  }
}

export async function switchFoundingLab(admin: string, email: string, accepted: boolean) {
  const e = need(email, 'Give the email on the request.').toLowerCase();
  const r = await LeadModel.updateOne({ type: 'founding-lab', email: e }, { $set: { status: accepted ? 'joined' : 'waiting' } });
  if (!r.matchedCount) throw new AppError(`No founding-lab request from ${e}.`, 404);
  await logAction(admin, accepted ? 'founding-lab-accepted' : 'founding-lab-removed', e);
  return { email: e, status: accepted ? 'joined' : 'waiting' };
}
