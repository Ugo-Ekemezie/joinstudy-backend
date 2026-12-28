import { isValidObjectId, Types } from 'mongoose';
import AppError from '../../error-helpers/appError';
import { SurveyActionModel, SurveyModel } from '../survey/survey.model';
import { ResearcherModel } from '../user/models/researcher.model';
import { ParticipantModel } from '../user/models/participant.model';
import { FundingModel } from '../billing/funding.model';
import { SupportCaseModel } from '../account/models';
import { FINISHED } from './directory.service';

/** Admin → Studies: every study (not only the ones waiting for review), and one study's full picture. */
const titleOf = (s: any) => s?.plan?.basics?.title || s?.surveyName || 'Untitled study';
const fullName = (p: any) => `${p?.firstName || ''} ${p?.lastName || ''}`.trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const round2 = (n: number) => Math.round(n * 100) / 100;

export type StudyFilters = { q?: string; status?: string; stage?: string; researcherId?: string };

export async function listStudies(f: StudyFilters, page = 1, pageSize = 50) {
  const and: Record<string, unknown>[] = [];
  if (f.status && ['draft', 'published', 'closed'].includes(f.status)) and.push({ status: f.status });
  if (f.status === 'paused') and.push({ status: 'published', paused: true });
  if (f.stage) and.push({ launchStage: f.stage });
  if (f.researcherId && isValidObjectId(f.researcherId)) and.push({ userId: new Types.ObjectId(f.researcherId) });
  if (f.q?.trim()) {
    const q = f.q.trim();
    if (isValidObjectId(q)) and.push({ _id: new Types.ObjectId(q) });
    else {
      const rx = new RegExp(esc(q), 'i');
      const owners = await ResearcherModel.distinct('_id', { $or: [{ email: rx }, { firstName: rx }, { lastName: rx }, { organizationName: rx }] });
      and.push({ $or: [{ surveyName: rx }, { 'plan.basics.title': rx }, { userId: { $in: owners } }] });
    }
  }
  const query = and.length ? { $and: and } : {};
  const size = Math.min(Math.max(pageSize, 10), 200);
  const [total, studies] = await Promise.all([
    SurveyModel.countDocuments(query),
    SurveyModel.find(query).sort({ createdAt: -1 }).skip((Math.max(page, 1) - 1) * size).limit(size).select('surveyName plan.basics.title plan.pay userId status launchStage paused method numberOfParticipants createdAt publishedAt closedAt closedReason currency').lean(),
  ]);
  const ids = (studies as any[]).map((s) => s._id);
  const [owners, counts] = await Promise.all([
    ResearcherModel.find({ _id: { $in: (studies as any[]).map((s) => s.userId) } }).select('firstName lastName email organizationName institutionVerification.organization').lean(),
    SurveyActionModel.aggregate([{ $match: { surveyId: { $in: ids } } }, { $group: { _id: { s: '$surveyId', st: '$status' }, n: { $sum: 1 } } }]),
  ]);
  const o = new Map((owners as any[]).map((r) => [String(r._id), r]));
  const c = new Map<string, Record<string, number>>();
  for (const r of counts as any[]) c.set(String(r._id.s), { ...(c.get(String(r._id.s)) || {}), [r._id.st]: r.n });
  return {
    total,
    page,
    pageSize: size,
    rows: (studies as any[]).map((s) => {
      const r = o.get(String(s.userId));
      const k = c.get(String(s._id)) || {};
      return {
        id: String(s._id),
        title: titleOf(s),
        method: s.method,
        status: s.status === 'published' && s.paused ? 'paused' : s.status,
        stage: s.launchStage || 'none',
        researcher: r ? { id: String(r._id), name: fullName(r), email: r.email, organization: r.institutionVerification?.organization || r.organizationName || null } : null,
        places: s.plan?.pay?.places ?? s.numberOfParticipants ?? null,
        payPerPerson: s.plan?.pay?.perPerson ?? null,
        currency: s.currency || null,
        started: Object.entries(k).filter(([st]) => st !== 'screened-out').reduce((a, [, n]) => a + n, 0),
        finished: FINISHED.reduce((a, st) => a + (k[st] || 0), 0),
        approved: k.approved || 0,
        createdAt: s.createdAt,
        publishedAt: s.publishedAt || null,
        closedAt: s.closedAt || null,
        closedReason: s.closedReason || null,
      };
    }),
  };
}

export async function studyDetail(id: string) {
  if (!isValidObjectId(id)) throw new AppError('Not found.', 404, 'not_found');
  const s: any = await SurveyModel.findById(id).lean();
  if (!s) throw new AppError('That study wasn’t found.', 404, 'not_found');
  const [owner, takes, funding, cases] = await Promise.all([
    ResearcherModel.findById(s.userId).select('firstName lastName email organizationName institutionVerification.organization institutionVerification.status').lean() as Promise<any>,
    SurveyActionModel.find({ surveyId: s._id }).sort({ createdAt: 1 }).limit(2000).lean(),
    FundingModel.find({ surveyId: s._id }).sort({ createdAt: -1 }).lean(),
    SupportCaseModel.find({ surveyId: s._id }).sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  const people = new Map(
    (await ParticipantModel.find({ _id: { $in: (takes as any[]).map((t) => t.participantId) } }).select('firstName lastName email country').lean()).map((p: any) => [String(p._id), p])
  );
  const by: Record<string, number> = {};
  for (const t of takes as any[]) by[t.status] = (by[t.status] || 0) + 1;
  const plan = s.plan || {};
  const paidIn = new Map<string, number>();
  for (const f of funding as any[]) if (f.status === 'paid') paidIn.set(f.currency || 'USD', (paidIn.get(f.currency || 'USD') || 0) + (f.amount || 0));
  return {
    id: String(s._id),
    title: titleOf(s),
    description: plan.basics?.description || s.surveyDescription || '',
    method: s.method,
    status: s.status === 'published' && s.paused ? 'paused' : s.status,
    stage: s.launchStage || 'none',
    link: s.surveyURL || null,
    audience: {
      countries: plan.audience?.countries || [],
      ages: plan.audience ? `${plan.audience.minAge ?? 18}–${plan.audience.maxAge ?? 100}` : null,
      genders: plan.audience?.genders || [],
    },
    places: plan.pay?.places ?? s.numberOfParticipants ?? null,
    payPerPerson: plan.pay?.perPerson ?? s.surveyAmount ?? null,
    minutes: plan.setup?.minutes ?? s.surveyDuration ?? null,
    currency: s.currency || null,
    researcher: owner ? { id: String(owner._id), name: fullName(owner), email: owner.email, organization: owner.institutionVerification?.organization || owner.organizationName || null, orgCheck: owner.institutionVerification?.status || 'none' } : null,
    dates: { created: s.createdAt, published: s.publishedAt || null, closed: s.closedAt || null, closedReason: s.closedReason || null },
    counts: by,
    paidIn: [...paidIn.entries()].map(([currency, total]) => ({ currency, total: round2(total) })),
    funding: (funding as any[]).map((f) => ({ status: f.status, amount: f.amount, currency: f.currency, provider: f.provider || null, at: f.paidAt || f.createdAt })),
    cases: (cases as any[]).map((c) => ({ reference: c.reference, kind: c.kind, reason: c.reason || c.topic || null, status: c.status, at: c.createdAt })),
    participants: (takes as any[]).map((t) => {
      const p: any = people.get(String(t.participantId));
      return {
        id: String(t.participantId),
        code: t.code || null,
        name: p ? fullName(p) : 'Closed account',
        email: p?.email || null,
        country: p?.country || null,
        status: t.status,
        startedAt: t.startedAt || t.createdAt,
        submittedAt: t.submittedAt || null,
        minutes: t.timeSpent ? Math.round(t.timeSpent / 60) : null,
        amount: t.amount ?? null,
      };
    }),
  };
}
