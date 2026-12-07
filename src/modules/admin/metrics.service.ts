import { Types } from 'mongoose';
import { ParticipantModel } from '../user/models/participant.model';
import { ResearcherModel } from '../user/models/researcher.model';
import { SurveyActionModel, SurveyModel } from '../survey/survey.model';
import { FundingModel } from '../billing/funding.model';
import { TransactionModel } from '../wallet/transaction.model';

/**
 * The numbers behind joinStudy, from its own records (no analytics tool needed): signups and where they came from,
 * how far people get, studies and money. For the admin dashboard's Metrics page and for investor updates.
 *
 * Funnels follow a cohort: the people who signed up in the chosen period, and how many of THEM reached each step
 * (at any time since). Activity and money count what happened in the period.
 */
type Range = { from?: Date; to?: Date };
const DAY = 86400e3;
const round2 = (n: number) => Math.round(n * 100) / 100;
const between = (r: Range, field = 'createdAt') => (r.from || r.to ? { [field]: { ...(r.from ? { $gte: r.from } : {}), ...(r.to ? { $lt: r.to } : {}) } } : {});
const pct = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 10 : 0);

async function countIn(model: any, ids: Types.ObjectId[], field: string, filter: Record<string, unknown> = {}) {
  if (!ids.length) return 0;
  const found: unknown[] = await model.distinct(field, { [field]: { $in: ids }, ...filter });
  return found.length;
}

/** Steps with how many reached each, the share of the start, and the share of the step before. */
function funnel(steps: [string, number][]) {
  const start = steps[0]?.[1] || 0;
  return steps.map(([label, n], i) => ({ label, count: n, ofStart: pct(n, start), ofPrevious: i ? pct(n, steps[i - 1][1]) : 100 }));
}

async function groupCount(model: any, match: Record<string, unknown>, key: string, limit = 12) {
  const rows: any[] = await model.aggregate([{ $match: match }, { $group: { _id: `$${key}`, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: limit }]);
  return rows.map((r) => ({ key: r._id == null || r._id === '' ? null : String(r._id), count: r.n }));
}

async function weekly(model: any, match: Record<string, unknown>) {
  const rows: any[] = await model.aggregate([
    { $match: match },
    { $group: { _id: { $dateTrunc: { date: '$createdAt', unit: 'week', startOfWeek: 'monday' } }, n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  return rows.map((r) => ({ week: new Date(r._id).toISOString().slice(0, 10), count: r.n }));
}

async function monthly(model: any, match: Record<string, unknown>) {
  const rows: any[] = await model.aggregate([
    { $match: match },
    { $group: { _id: { $dateTrunc: { date: '$createdAt', unit: 'month' } }, n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  return rows.map((r) => ({ month: new Date(r._id).toISOString().slice(0, 7), count: r.n }));
}

/** Months with their signups and the change on the month before (null for the first month). */
function growth(p: { month: string; count: number }[], r: { month: string; count: number }[]) {
  const months = [...new Set([...p, ...r].map((x) => x.month))].sort();
  const pm = new Map(p.map((x) => [x.month, x.count]));
  const rm = new Map(r.map((x) => [x.month, x.count]));
  let pTotal = 0;
  let rTotal = 0;
  return months.map((month, i) => {
    const participants = pm.get(month) || 0;
    const researchers = rm.get(month) || 0;
    const before = i ? pm.get(months[i - 1]) || 0 : null;
    pTotal += participants;
    rTotal += researchers;
    return { month, participants, researchers, participantsChange: before ? pct(participants - before, before) : null, participantsTotal: pTotal, researchersTotal: rTotal };
  });
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return round2(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
};

/** How many people did something once, twice or more, five times or more. */
async function depth(model: any, match: Record<string, unknown>, key: string) {
  const rows: any[] = await model.aggregate([{ $match: match }, { $group: { _id: `$${key}`, n: { $sum: 1 } } }, { $group: { _id: null, once: { $sum: 1 }, twice: { $sum: { $cond: [{ $gte: ['$n', 2] }, 1, 0] } }, five: { $sum: { $cond: [{ $gte: ['$n', 5] }, 1, 0] } } } }]);
  const r = rows[0] || {};
  return { atLeastOnce: r.once || 0, twiceOrMore: r.twice || 0, fiveOrMore: r.five || 0 };
}

/** Days from each person's signup to the first time they did something (median, and how many have). */
async function firstTime(model: any, ids: Types.ObjectId[], joined: Map<string, Date>, key: string, at: string, filter: Record<string, unknown>) {
  if (!ids.length) return { people: 0, medianDays: null as number | null };
  const rows: any[] = await model.aggregate([{ $match: { [key]: { $in: ids }, [at]: { $ne: null }, ...filter } }, { $group: { _id: `$${key}`, first: { $min: `$${at}` } } }]);
  const days = rows.map((r) => (new Date(r.first).getTime() - (joined.get(String(r._id))?.getTime() ?? NaN)) / DAY).filter((d) => Number.isFinite(d) && d >= 0);
  return { people: rows.length, medianDays: median(days) };
}

async function sum(model: any, match: Record<string, unknown>, field: string) {
  const rows: any[] = await model.aggregate([{ $match: match }, { $group: { _id: '$currency', total: { $sum: `$${field}` }, n: { $sum: 1 } } }]);
  return rows.map((r) => ({ currency: r._id || 'USD', total: round2(r.total || 0), count: r.n }));
}

export async function metrics(range: Range = {}) {
  const now = new Date();
  const created = between(range);

  // ------------------------------------------------------------ participants
  const pCohort: any[] = await ParticipantModel.find(created).select('_id createdAt isVerified isCompleteProfile verification.status closedAt referredBy').lean();
  const pIds = pCohort.map((p) => p._id);
  const [pStarted, pFinished, pApproved, pPaid] = await Promise.all([
    countIn(SurveyActionModel, pIds, 'participantId', { status: { $nin: ['screened-out'] } }),
    countIn(SurveyActionModel, pIds, 'participantId', { status: { $in: ['submitted', 'approved', 'rejected'] } }),
    countIn(SurveyActionModel, pIds, 'participantId', { status: 'approved' }),
    countIn(TransactionModel, pIds, 'ownerId', { kind: 'payout', status: 'paid' }),
  ]);
  const participantFunnel = funnel([
    ['Signed up', pCohort.length],
    ['Confirmed email', pCohort.filter((p) => p.isVerified).length],
    ['Finished profile', pCohort.filter((p) => p.isCompleteProfile).length],
    ['Verified identity', pCohort.filter((p) => p.verification?.status === 'verified').length],
    ['Started a study', pStarted],
    ['Finished a study', pFinished],
    ['Had work approved', pApproved],
    ['Received a payout', pPaid],
  ]);

  // ------------------------------------------------------------ researchers
  const rCohort: any[] = await ResearcherModel.find(created).select('_id createdAt isVerified isCompleteProfile institutionVerification.status referredBy').lean();
  const rIds = rCohort.map((r) => r._id);
  const [rCreated, rPaid, rPublished, rReviewed] = await Promise.all([
    countIn(SurveyModel, rIds, 'userId'),
    countIn(FundingModel, rIds, 'researcherId', { status: 'paid' }),
    countIn(SurveyModel, rIds, 'userId', { status: { $in: ['published', 'closed'] } }),
    countIn(SurveyActionModel, rIds, 'researcherId', { status: { $in: ['approved', 'rejected'] }, 'review.by': 'researcher' }),
  ]);
  const researcherFunnel = funnel([
    ['Signed up', rCohort.length],
    ['Confirmed email', rCohort.filter((r) => r.isVerified).length],
    ['Finished setup', rCohort.filter((r) => r.isCompleteProfile).length],
    ['Created a study', rCreated],
    ['Paid for a study', rPaid],
    ['Published a study', rPublished],
    ['Reviewed work', rReviewed],
  ]);

  // ------------------------------------------------------------ where signups come from
  const [pChannels, rChannels, pSources, rSources, pReferrers, pHeard, rHeard, pLanding, rReferrers, rLanding, pCampaigns, rCampaigns] = await Promise.all([
    groupCount(ParticipantModel, created, 'acquisition.channel'),
    groupCount(ResearcherModel, created, 'acquisition.channel'),
    groupCount(ParticipantModel, { ...created, 'acquisition.source': { $nin: [null, ''] } }, 'acquisition.source'),
    groupCount(ResearcherModel, { ...created, 'acquisition.source': { $nin: [null, ''] } }, 'acquisition.source'),
    groupCount(ParticipantModel, { ...created, 'acquisition.referrer': { $nin: [null, ''] } }, 'acquisition.referrer'),
    groupCount(ParticipantModel, created, 'heardFrom'),
    groupCount(ResearcherModel, created, 'heardFrom'),
    groupCount(ParticipantModel, { ...created, 'acquisition.landingPath': { $nin: [null, ''] } }, 'acquisition.landingPath', 8),
    groupCount(ResearcherModel, { ...created, 'acquisition.referrer': { $nin: [null, ''] } }, 'acquisition.referrer'),
    groupCount(ResearcherModel, { ...created, 'acquisition.landingPath': { $nin: [null, ''] } }, 'acquisition.landingPath', 8),
    groupCount(ParticipantModel, { ...created, 'acquisition.campaign': { $nin: [null, ''] } }, 'acquisition.campaign'),
    groupCount(ResearcherModel, { ...created, 'acquisition.campaign': { $nin: [null, ''] } }, 'acquisition.campaign'),
  ]);

  // Refer a friend works for every account, including the ones from before tracking.
  const referred = [...pCohort, ...rCohort].filter((x) => x.referredBy);
  const referrals = {
    participants: pCohort.filter((x) => x.referredBy).length,
    researchers: rCohort.filter((x) => x.referredBy).length,
    referrers: new Set(referred.map((x) => String(x.referredBy))).size,
  };
  const firstTracked: any = await ParticipantModel.findOne({ 'acquisition.channel': { $exists: true } }).sort({ createdAt: 1 }).select('createdAt').lean();
  const firstTrackedR: any = await ResearcherModel.findOne({ 'acquisition.channel': { $exists: true } }).sort({ createdAt: 1 }).select('createdAt').lean();
  const trackingSince = [firstTracked?.createdAt, firstTrackedR?.createdAt].filter(Boolean).sort()[0] || null;

  // ------------------------------------------------------------ who the participants are
  const [countries, verification, methods, genders] = await Promise.all([
    groupCount(ParticipantModel, created, 'country'),
    groupCount(ParticipantModel, created, 'verification.status'),
    groupCount(ParticipantModel, { ...created, 'verification.status': 'verified' }, 'verification.method'),
    groupCount(ParticipantModel, created, 'profile.gender'),
  ]);
  const ages: any[] = await ParticipantModel.aggregate([
    { $match: { ...created, 'profile.birthYear': { $gt: 1900 } } },
    { $project: { age: { $subtract: [now.getUTCFullYear(), '$profile.birthYear'] } } },
    { $bucket: { groupBy: '$age', boundaries: [0, 25, 35, 45, 55, 200], default: 'other', output: { n: { $sum: 1 } } } },
  ]);
  const AGE: Record<string, string> = { '0': '18–24', '25': '25–34', '35': '35–44', '45': '45–54', '55': '55+' };

  // ------------------------------------------------------------ activity and money in the period
  const inPeriod = between(range);
  const active30 = { $gte: new Date(now.getTime() - 30 * DAY) };
  const since = (days: number) => new Date(now.getTime() - days * DAY);
  const seen = (days: number) => ({ $or: [{ lastSeenAt: { $gte: since(days) } }, { lastLoginAt: { $gte: since(days) } }], closedAt: null });
  const activeOf = async (model: any) => {
    const [day, week, month] = await Promise.all([model.countDocuments(seen(1)), model.countDocuments(seen(7)), model.countDocuments(seen(30))]);
    return { day, week, month };
  };
  const [activeP, activeR] = await Promise.all([activeOf(ParticipantModel), activeOf(ResearcherModel)]);
  const [studiesCreated, studiesPublished, takesStarted, takesFinished, takesApproved, activeParticipants30, activeResearchers30, signedIn30P, signedIn30R] = await Promise.all([
    SurveyModel.countDocuments(inPeriod),
    SurveyModel.countDocuments({ ...between(range, 'publishedAt'), status: { $in: ['published', 'closed'] } }),
    SurveyActionModel.countDocuments({ ...inPeriod, status: { $ne: 'screened-out' } }),
    SurveyActionModel.countDocuments({ ...between(range, 'submittedAt'), status: { $in: ['submitted', 'approved', 'rejected'] } }),
    SurveyActionModel.countDocuments({ ...between(range, 'reviewedAt'), status: 'approved' }),
    SurveyActionModel.distinct('participantId', { createdAt: active30, status: { $ne: 'screened-out' } }).then((x) => x.length),
    SurveyModel.distinct('userId', { updatedAt: active30 }).then((x) => x.length),
    ParticipantModel.countDocuments({ lastLoginAt: active30 }),
    ResearcherModel.countDocuments({ lastLoginAt: active30 }),
  ]);
  const [paidIn, participantPay, fees, payouts] = await Promise.all([
    sum(FundingModel, { ...between(range, 'paidAt'), status: 'paid' }, 'amount'),
    sum(TransactionModel, { ...inPeriod, kind: 'charge', status: 'paid' }, 'amount'),
    sum(TransactionModel, { ...inPeriod, kind: 'charge', status: 'paid' }, 'fee'),
    sum(TransactionModel, { ...inPeriod, kind: 'payout', status: 'paid' }, 'amount'),
  ]);

  // ------------------------------------------------------------ coming back, and how fast (from the records)
  const FINISHED = ['submitted', 'approved', 'rejected'];
  const pJoined = new Map(pCohort.map((x) => [String(x._id), new Date(x.createdAt)]));
  const rJoined = new Map(rCohort.map((x) => [String(x._id), new Date(x.createdAt)]));
  const [pDepth, rStudies, rPayments, pFirst, rFirst] = await Promise.all([
    depth(SurveyActionModel, { participantId: { $in: pIds }, status: { $in: FINISHED } }, 'participantId'),
    depth(SurveyModel, { userId: { $in: rIds }, status: { $in: ['published', 'closed'] } }, 'userId'),
    depth(FundingModel, { researcherId: { $in: rIds }, status: 'paid' }, 'researcherId'),
    firstTime(SurveyActionModel, pIds, pJoined, 'participantId', 'submittedAt', { status: { $in: FINISHED } }),
    firstTime(SurveyModel, rIds, rJoined, 'userId', 'publishedAt', { status: { $in: ['published', 'closed'] } }),
  ]);
  // Studies that went live in the period: how long they took to fill.
  const filled: any[] = await SurveyModel.find({ ...between(range, 'publishedAt'), closedReason: 'full', closedAt: { $ne: null } }).select('publishedAt closedAt').lean();
  // Takes that began in the period: what happened to them.
  const takeStates: any[] = await SurveyActionModel.aggregate([{ $match: inPeriod }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const st = Object.fromEntries(takeStates.map((r) => [r._id, r.n])) as Record<string, number>;
  const allTakes = Object.values(st).reduce((a, b) => a + b, 0);
  const pastScreener = allTakes - (st['screened-out'] || 0);
  const decided = (st.approved || 0) + (st.rejected || 0);
  const times: any[] = await SurveyActionModel.find({ ...between(range, 'submittedAt'), status: { $in: FINISHED }, timeSpent: { $gt: 0 } }).select('timeSpent').limit(20000).lean();
  const engagement = {
    participants: { ...pDepth, ofSignups: pCohort.length, firstStudy: pFirst },
    researchers: { published: rStudies, paid: rPayments, ofSignups: rCohort.length, firstPublished: rFirst },
    studies: {
      filledInPeriod: filled.length,
      medianHoursToFill: median(filled.map((x) => (new Date(x.closedAt).getTime() - new Date(x.publishedAt).getTime()) / 3600e3).filter((h) => h >= 0)),
    },
    takes: {
      total: allTakes,
      screenedOutRate: pct(st['screened-out'] || 0, allTakes),
      droppedRate: pct((st.left || 0) + (st['timed-out'] || 0) + (st['no-show'] || 0), pastScreener),
      approvalRate: pct(st.approved || 0, decided),
      medianMinutes: median(times.map((x) => x.timeSpent / 60)),
    },
  };

  // ------------------------------------------------------------ totals (all time)
  const [participantsTotal, researchersTotal, verifiedTotal] = await Promise.all([
    ParticipantModel.countDocuments({ closedAt: null }),
    ResearcherModel.countDocuments({ closedAt: null }),
    ParticipantModel.countDocuments({ closedAt: null, 'verification.status': 'verified' }),
  ]);

  return {
    range: { from: range.from || null, to: range.to || null, generatedAt: now },
    totals: { participants: participantsTotal, researchers: researchersTotal, verifiedParticipants: verifiedTotal },
    signups: {
      participants: pCohort.length,
      researchers: rCohort.length,
      weekly: { participants: await weekly(ParticipantModel, created), researchers: await weekly(ResearcherModel, created) },
      monthly: growth(await monthly(ParticipantModel, created), await monthly(ResearcherModel, created)),
    },
    funnels: { participants: participantFunnel, researchers: researcherFunnel },
    acquisition: {
      trackingSince,
      channels: { participants: pChannels, researchers: rChannels },
      sources: { participants: pSources, researchers: rSources },
      campaigns: { participants: pCampaigns, researchers: rCampaigns },
      referrers: pReferrers,
      researcherReferrers: rReferrers,
      heardFrom: { participants: pHeard, researchers: rHeard },
      landingPages: pLanding,
      researcherLandingPages: rLanding,
      referrals,
    },
    engagement,
    participants: {
      countries,
      verification,
      verificationMethods: methods,
      genders,
      ages: ages.map((a) => ({ key: AGE[String(a._id)] || String(a._id), count: a.n })),
    },
    activity: {
      studiesCreated,
      studiesPublished,
      takesStarted,
      takesFinished,
      takesApproved,
      activeParticipants30d: activeParticipants30,
      activeResearchers30d: activeResearchers30,
      signedIn30d: { participants: signedIn30P, researchers: signedIn30R },
      // Used joinStudy while signed in in the last day / 7 days / 30 days (open accounts).
      activeUsers: { participants: activeP, researchers: activeR },
    },
    money: { paidIn, participantPay, fees, payoutsSent: payouts },
  };
}
