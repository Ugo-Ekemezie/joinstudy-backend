import { isValidObjectId, Types } from 'mongoose';
import { ParticipantModel } from '../user/models/participant.model';
import { ResearcherModel } from '../user/models/researcher.model';
import { SurveyActionModel, SurveyModel } from '../survey/survey.model';
import { FundingModel } from '../billing/funding.model';
import { TransactionModel } from '../wallet/transaction.model';
import { SupportCaseModel } from '../account/models';
import AppError from '../../error-helpers/appError';
import { AdminActionModel, AdminMessageModel, AdminPersonModel } from './admin.model';
import { logAction } from './admin.auth';

/**
 * Admin → People: find any participant or researcher and see their whole story on one card: where they came from,
 * how far they got, what they've done and the money. For support questions, and for picking people to interview.
 */
export type PeopleType = 'participant' | 'researcher' | 'all';

const LIMIT = 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const fullName = (p: any) => `${p?.firstName || ''} ${p?.lastName || ''}`.trim();
const latest = (...ds: (Date | undefined | null)[]) => ds.filter(Boolean).sort((a, b) => +new Date(b!) - +new Date(a!))[0] || null;

function searchFilter(q: string, extra: string[] = []) {
  if (isValidObjectId(q)) return { _id: new Types.ObjectId(q) };
  const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return { $or: [{ email: rx }, { firstName: rx }, { lastName: rx }, ...extra.map((k) => ({ [k]: rx }))] };
}

async function totals(model: any, match: Record<string, unknown>, field: string) {
  const rows: any[] = await model.aggregate([{ $match: match }, { $group: { _id: '$currency', total: { $sum: `$${field}` }, n: { $sum: 1 } } }]);
  return rows.map((r) => ({ currency: r._id || 'USD', total: round2(r.total || 0), count: r.n }));
}

async function statusCounts(model: any, match: Record<string, unknown>) {
  const rows: any[] = await model.aggregate([{ $match: match }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r) => [r._id, r.n])) as Record<string, number>;
}

const common = (p: any) => ({
  id: String(p._id),
  name: fullName(p),
  email: p.email,
  country: p.country || null,
  joinedAt: p.createdAt,
  lastActiveAt: latest(p.lastSeenAt, p.lastLoginAt),
  signedUpWith: p.signupPlatform || 'email',
  emailConfirmed: Boolean(p.isVerified),
  profileComplete: Boolean(p.isCompleteProfile),
  closed: Boolean(p.closedAt),
  acquisition: p.acquisition?.channel
    ? { channel: p.acquisition.channel, source: p.acquisition.source || null, medium: p.acquisition.medium || null, campaign: p.acquisition.campaign || null, referrer: p.acquisition.referrer || null, landingPath: p.acquisition.landingPath || null }
    : null,
  heardFrom: p.heardFrom || null,
  referred: Boolean(p.referredBy),
});

async function invitedBy(p: any) {
  if (!p.referredBy) return null;
  const by: any = (await ParticipantModel.findById(p.referredBy).select('firstName lastName email').lean()) || (await ResearcherModel.findById(p.referredBy).select('firstName lastName email').lean());
  return by ? `${fullName(by)} (${by.email})` : 'An account that has since closed';
}

async function participantCard(p: any) {
  const [takes, earned, paidOut, invited, by] = await Promise.all([
    statusCounts(SurveyActionModel, { participantId: p._id }),
    totals(SurveyActionModel, { participantId: p._id, status: 'approved' }, 'amount'),
    totals(TransactionModel, { ownerId: p._id, kind: 'payout', status: 'paid' }, 'amount'),
    Promise.all([ParticipantModel.countDocuments({ referredBy: p._id }), ResearcherModel.countDocuments({ referredBy: p._id })]).then(([a, b]) => a + b),
    invitedBy(p),
  ]);
  const finished = (takes.submitted || 0) + (takes.approved || 0) + (takes.rejected || 0);
  return {
    type: 'participant' as const,
    ...common(p),
    verification: p.verification?.status || 'none',
    verifiedWith: p.verification?.status === 'verified' ? p.verification?.method || null : null,
    invitedBy: by,
    invited,
    studies: {
      started: Object.entries(takes).filter(([k]) => k !== 'screened-out').reduce((a, [, n]) => a + n, 0),
      screenedOut: takes['screened-out'] || 0,
      finished,
      approved: takes.approved || 0,
      declined: takes.rejected || 0,
      left: (takes.left || 0) + (takes['timed-out'] || 0) + (takes['no-show'] || 0),
    },
    money: { earned, paidOut },
  };
}

async function researcherCard(r: any) {
  const [studies, paidIn, invited, by, firstPublished] = await Promise.all([
    statusCounts(SurveyModel, { userId: r._id }),
    totals(FundingModel, { researcherId: r._id, status: 'paid' }, 'amount'),
    Promise.all([ParticipantModel.countDocuments({ referredBy: r._id }), ResearcherModel.countDocuments({ referredBy: r._id })]).then(([a, b]) => a + b),
    invitedBy(r),
    SurveyModel.findOne({ userId: r._id, publishedAt: { $ne: null } }).sort({ publishedAt: 1 }).select('publishedAt').lean() as Promise<any>,
  ]);
  const iv = r.institutionVerification || {};
  return {
    type: 'researcher' as const,
    ...common(r),
    organization: iv.organization || r.organizationName || null,
    organizationType: r.organizationType || null,
    organisationCheck: iv.status || 'none',
    academicRole: iv.academicRole || null,
    invitedBy: by,
    invited,
    studies: { drafts: studies.draft || 0, live: studies.published || 0, closed: studies.closed || 0, firstPublishedAt: firstPublished?.publishedAt || null },
    money: { paidIn },
  };
}

export async function findPeople(query: string, type: PeopleType = 'all') {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const [ps, rs] = await Promise.all([
    type === 'researcher' ? [] : ParticipantModel.find(searchFilter(q)).sort({ createdAt: -1 }).limit(LIMIT).lean(),
    type === 'participant' ? [] : ResearcherModel.find(searchFilter(q, ['organizationName', 'institutionVerification.organization'])).sort({ createdAt: -1 }).limit(LIMIT).lean(),
  ]);
  return Promise.all([...(ps as any[]).map(participantCard), ...(rs as any[]).map(researcherCard)]);
}

// ================================================================ person page (Admin → Participants/Researchers → a person)

const titleOf = (s: any) => s?.plan?.basics?.title || s?.surveyName || 'Untitled study';
const modelOf = (type: 'participant' | 'researcher'): any => (type === 'participant' ? ParticipantModel : ResearcherModel);
const need = (v: unknown, message: string) => {
  if (typeof v !== 'string' || !v.trim()) throw new AppError(message, 400, 'note_needed');
  return v.trim();
};

async function load(type: 'participant' | 'researcher', id: string) {
  if (!isValidObjectId(id)) throw new AppError('Not found.', 404, 'not_found');
  const p: any = await modelOf(type).findById(id);
  if (!p) throw new AppError(`That ${type} wasn't found.`, 404, 'not_found');
  return p;
}

/** Everything the team may need about one person, on one page. ID numbers, bank details and selfies are never included. */
export async function personDetail(type: 'participant' | 'researcher', id: string) {
  const p: any = await load(type, id);
  const lean = p.toObject();
  const card = type === 'participant' ? await participantCard(lean) : await researcherCard(lean);
  const [admin, messages, actions, cases, transactions] = await Promise.all([
    AdminPersonModel.findOne({ type, personId: p._id }).lean() as Promise<any>,
    AdminMessageModel.find({ recipientIds: p._id }).sort({ createdAt: -1 }).limit(30).select('subject kind by createdAt status').lean(),
    AdminActionModel.find({ target: { $in: [p.email, String(p._id)] } }).sort({ createdAt: -1 }).limit(50).lean(),
    SupportCaseModel.find(type === 'participant' ? { participantId: p._id } : { researcherId: p._id }).sort({ createdAt: -1 }).limit(30).lean(),
    TransactionModel.find({ ownerId: p._id, kind: { $in: type === 'participant' ? ['payout', 'earning', 'forfeit'] : ['funding', 'charge', 'refund', 'credit'] } }).sort({ createdAt: -1 }).limit(40).lean(),
  ]);

  let activity: any[] = [];
  if (type === 'participant') {
    const takes: any[] = await SurveyActionModel.find({ participantId: p._id }).sort({ createdAt: -1 }).limit(100).lean();
    const studies = new Map((await SurveyModel.find({ _id: { $in: takes.map((t) => t.surveyId) } }).select('surveyName plan.basics.title userId').lean()).map((s: any) => [String(s._id), s]));
    activity = takes.map((t) => ({
      studyId: String(t.surveyId),
      study: titleOf(studies.get(String(t.surveyId))),
      status: t.status,
      startedAt: t.startedAt || t.createdAt,
      submittedAt: t.submittedAt || null,
      reviewedAt: t.reviewedAt || null,
      amount: t.amount ?? null,
      currency: t.currency || null,
      minutes: t.timeSpent ? Math.round(t.timeSpent / 60) : null,
      declineReason: t.status === 'rejected' ? t.review?.reason || null : null,
      appeal: t.appeal?.status || null,
    }));
  } else {
    const studies: any[] = await SurveyModel.find({ userId: p._id }).sort({ createdAt: -1 }).limit(100).lean();
    const counts: any[] = await SurveyActionModel.aggregate([{ $match: { surveyId: { $in: studies.map((s) => s._id) } } }, { $group: { _id: { s: '$surveyId', st: '$status' }, n: { $sum: 1 } } }]);
    const c = new Map<string, Record<string, number>>();
    for (const r of counts) c.set(String(r._id.s), { ...(c.get(String(r._id.s)) || {}), [r._id.st]: r.n });
    activity = studies.map((s) => {
      const k = c.get(String(s._id)) || {};
      return {
        studyId: String(s._id),
        study: titleOf(s),
        status: s.status,
        stage: s.launchStage || 'none',
        method: s.method,
        places: s.plan?.pay?.places ?? s.numberOfParticipants ?? null,
        finished: (k.submitted || 0) + (k.approved || 0) + (k.rejected || 0),
        approved: k.approved || 0,
        createdAt: s.createdAt,
        publishedAt: s.publishedAt || null,
        closedAt: s.closedAt || null,
      };
    });
  }

  const pr = lean.profile || {};
  const about =
    type === 'participant'
      ? {
          region: pr.region || null,
          birthYear: pr.birthYear || null,
          gender: pr.gender || null,
          education: pr.educationLevel || null,
          employment: pr.employmentStatus || null,
          student: pr.isStudent || null,
          languages: [pr.firstLanguage, ...(pr.fluentLanguage || [])].filter(Boolean),
          devices: pr.devices || [],
          payoutMethod: lean.payout?.method ? `${lean.payout.method}${lean.payout.institution ? `, ${lean.payout.institution}` : ''}${lean.payout.last4 ? ` ending ${lean.payout.last4}` : ''}` : null,
          waitlist: lean.access?.status === 'waiting' ? `Waiting since ${new Date(lean.access.since || lean.createdAt).toISOString().slice(0, 10)}` : null,
          linkedin: lean.linkedin?.connectedAt ? (lean.linkedin.nameMatches === false ? 'Connected (name differs)' : 'Connected') : null,
        }
      : {
          role: lean.role || null,
          jobTitle: lean.jobTitle || null,
          researchAreas: lean.researchAreas || [],
          firstMethod: lean.firstMethod || null,
          supervisor: lean.institutionVerification?.supervisorName ? `${lean.institutionVerification.supervisorName} (${lean.institutionVerification.supervisorEmail || 'no email'})` : null,
          aiEvaluation: Boolean(lean.aiEvaluation?.enabled),
          foundingLab: lean.foundingLab?.status && lean.foundingLab.status !== 'none' ? lean.foundingLab.status : null,
        };

  return {
    ...card,
    firstName: lean.firstName || '',
    lastName: lean.lastName || '',
    status: lean.closedAt ? 'closed' : lean.suspension?.at ? 'suspended' : 'open',
    suspension: lean.suspension?.at ? { at: lean.suspension.at, reason: lean.suspension.reason || '', by: lean.suspension.by || '' } : null,
    emails: { news: lean.emailPrefs?.news === true, studyAlerts: lean.receivesUpdates === true, pendingEmail: lean.pendingEmail || null },
    about,
    activity,
    transactions: transactions.map((t: any) => ({ kind: t.kind, status: t.status, amount: t.amount, currency: t.currency, reference: t.payout?.reference || null, at: t.createdAt, note: t.payout?.failReason || t.description || null })),
    cases: cases.map((c: any) => ({ reference: c.reference, kind: c.kind, topic: c.topic || c.reason || null, status: c.status, at: c.createdAt, message: String(c.message || '').slice(0, 400), resolution: c.resolution || null })),
    messages: messages.map((m: any) => ({ id: String(m._id), subject: m.subject, kind: m.kind, by: m.by, at: m.createdAt, status: m.status })),
    history: actions.map((a: any) => ({ admin: a.admin, action: a.action, note: a.note, at: a.createdAt })),
    tags: admin?.tags || [],
    notes: (admin?.notes || []).slice().reverse().map((n: any) => ({ id: String(n._id), by: n.by, text: n.text, at: n.at })),
  };
}

const cleanTag = (t: string) => t.toLowerCase().trim().replace(/[^a-z0-9 _-]/g, '').replace(/\s+/g, '-').slice(0, 30);

export async function setTags(admin: string, type: 'participant' | 'researcher', id: string, tags: string[]) {
  const p = await load(type, id);
  const clean = [...new Set(tags.map(cleanTag).filter(Boolean))].slice(0, 20);
  await AdminPersonModel.updateOne({ type, personId: p._id }, { $set: { tags: clean } }, { upsert: true });
  await logAction(admin, 'tags-set', p.email, clean.join(', ') || '(none)');
  return { tags: clean };
}

export async function addNote(admin: string, type: 'participant' | 'researcher', id: string, text: string) {
  const p = await load(type, id);
  const body = need(text, 'Write the note.').slice(0, 4000);
  await AdminPersonModel.updateOne({ type, personId: p._id }, { $push: { notes: { by: admin, text: body, at: new Date() } } }, { upsert: true });
  return { ok: true };
}

export async function deleteNote(admin: string, type: 'participant' | 'researcher', id: string, noteId: string) {
  const p = await load(type, id);
  const doc: any = await AdminPersonModel.findOne({ type, personId: p._id });
  const n = doc?.notes?.id(noteId);
  if (!n) throw new AppError('Note not found.', 404, 'not_found');
  if (n.by !== admin) throw new AppError('Only the person who wrote a note can delete it.', 403, 'not_yours');
  n.deleteOne();
  await doc.save();
  return { ok: true };
}

/** Puts an account on hold: no sign-in, current sessions end. The person isn't emailed automatically. */
export async function suspend(admin: string, type: 'participant' | 'researcher', id: string, reason: string) {
  const p: any = await load(type, id);
  const why = need(reason, 'Say why the account is being suspended.');
  if (p.closedAt) throw new AppError('This account is closed already.', 409, 'closed');
  p.suspension = { at: new Date(), reason: why, by: admin };
  if (type === 'participant') p.signedOutAt = new Date();
  await p.save();
  await logAction(admin, `${type}-suspended`, p.email, why);
  return { ok: true };
}

export async function unsuspend(admin: string, type: 'participant' | 'researcher', id: string, note: string) {
  const p: any = await load(type, id);
  const why = need(note, 'Say why the hold is lifted.');
  p.suspension = undefined;
  await p.save();
  await logAction(admin, `${type}-unsuspended`, p.email, why);
  return { ok: true };
}

/** Sends a new "confirm your email" link (the person says it never came). */
export async function resendConfirmation(admin: string, type: 'participant' | 'researcher', id: string) {
  const p: any = await load(type, id);
  if (p.isVerified) throw new AppError('Their email is confirmed already.', 409, 'already_confirmed');
  const { services } = await import('../user/services/account.service');
  await services[type].resendVerification(p.email);
  await logAction(admin, 'confirmation-resent', p.email);
  return { ok: true };
}

/** Marks the email confirmed by hand: only after confirming it another way (they replied from that address). */
export async function confirmEmail(admin: string, type: 'participant' | 'researcher', id: string, note: string) {
  const p: any = await load(type, id);
  const why = need(note, 'Say how you confirmed the address (for example: "replied from it on 3 Dec").');
  if (p.isVerified) throw new AppError('Their email is confirmed already.', 409, 'already_confirmed');
  p.isVerified = true;
  await p.save();
  await logAction(admin, 'email-confirmed-by-hand', p.email, why);
  return { ok: true };
}
