import { isValidObjectId, Types } from 'mongoose';
import { ParticipantModel } from '../user/models/participant.model';
import { ResearcherModel } from '../user/models/researcher.model';
import { SurveyActionModel, SurveyModel } from '../survey/survey.model';
import { FundingModel } from '../billing/funding.model';
import { TransactionModel } from '../wallet/transaction.model';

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
