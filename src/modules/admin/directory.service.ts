import { isValidObjectId, Types } from 'mongoose';
import { z } from 'zod';
import { ParticipantModel } from '../user/models/participant.model';
import { ResearcherModel } from '../user/models/researcher.model';
import { SurveyActionModel, SurveyModel } from '../survey/survey.model';
import { FundingModel } from '../billing/funding.model';
import { AdminPersonModel } from './admin.model';

/**
 * Admin → Participants / Researchers: every account in one list the team can filter, sort, select, export and email.
 * The same filters pick who gets a group email (messaging.service.ts) and what goes in a CSV export, so "what you see
 * is who you email".
 */
export type PersonType = 'participant' | 'researcher';
export const FINISHED = ['submitted', 'approved', 'rejected'];
const DAY = 86400e3;

const opt = z.string().trim().max(200).optional();
const yesNo = z.enum(['yes', 'no']).optional();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const days = z.coerce.number().int().min(1).max(3650).optional();

/** The filters, as the dashboard sends them (query string or JSON). Unknown keys are ignored. */
export const filtersSchema = z
  .object({
    q: opt,
    status: z.enum(['open', 'suspended', 'closed', 'all']).optional(),
    country: opt,
    channel: opt,
    heardFrom: z.enum(['answered', 'not-answered']).optional(),
    emailConfirmed: yesNo,
    profileComplete: yesNo,
    news: yesNo,
    tag: opt,
    joinedFrom: day,
    joinedTo: day,
    activeWithin: days,
    inactiveFor: days,
    // participants
    verification: z.enum(['verified', 'none', 'checking', 'review', 'rejected', 'duplicate']).optional(),
    studies: z.enum(['none', '1+', '2+', '5+']).optional(),
    access: z.enum(['active', 'waiting']).optional(),
    studyId: opt,
    studyStatus: z.enum(['finished', 'approved', 'declined', 'started', 'left', 'screened-out', 'any']).optional(),
    // researchers
    orgCheck: z.enum(['none', 'pending', 'verified', 'rejected']).optional(),
    orgType: opt,
    published: yesNo,
  })
  .strip();
export type Filters = z.infer<typeof filtersSchema>;

export const SORTS = ['joined', 'joined-asc', 'active', 'name'] as const;
export type Sort = (typeof SORTS)[number];

const modelFor = (type: PersonType): any => (type === 'participant' ? ParticipantModel : ResearcherModel);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const round2 = (n: number) => Math.round(n * 100) / 100;
const fullName = (p: any) => `${p?.firstName || ''} ${p?.lastName || ''}`.trim();
const latest = (...ds: (Date | undefined | null)[]) => ds.filter(Boolean).sort((a, b) => +new Date(b!) - +new Date(a!))[0] || null;

const STUDY_STATUS: Record<string, string[] | null> = {
  finished: FINISHED,
  approved: ['approved'],
  declined: ['rejected'],
  started: ['in-progress'],
  left: ['left', 'timed-out', 'no-show'],
  'screened-out': ['screened-out'],
  any: null,
};

/** Turns the filters into a database query. Async because some filters (tags, studies) look up ids first. */
export async function queryFor(type: PersonType, f: Filters): Promise<Record<string, unknown>> {
  const and: Record<string, unknown>[] = [];
  const status = f.status || 'open';
  if (status === 'open') and.push({ closedAt: null, 'suspension.at': null });
  if (status === 'suspended') and.push({ 'suspension.at': { $ne: null } });
  if (status === 'closed') and.push({ closedAt: { $ne: null } });

  if (f.q) {
    const q = f.q.trim();
    if (isValidObjectId(q)) and.push({ _id: new Types.ObjectId(q) });
    else {
      const rx = new RegExp(esc(q), 'i');
      const or: Record<string, unknown>[] = [{ email: rx }, { firstName: rx }, { lastName: rx }];
      if (type === 'researcher') or.push({ organizationName: rx }, { 'institutionVerification.organization': rx }, { companyName: rx });
      // "Ada Obi": first and last name together.
      const [first, ...rest] = q.split(/\s+/);
      if (rest.length) or.push({ firstName: new RegExp(`^${esc(first)}`, 'i'), lastName: new RegExp(`^${esc(rest.join(' '))}`, 'i') });
      and.push({ $or: or });
    }
  }
  if (f.country) and.push({ country: new RegExp(`^${esc(f.country)}$`, 'i') });
  if (f.channel) and.push(f.channel === 'unknown' ? { $or: [{ 'acquisition.channel': 'unknown' }, { 'acquisition.channel': null }] } : { 'acquisition.channel': f.channel });
  if (f.heardFrom === 'answered') and.push({ heardFrom: { $nin: [null, ''] } });
  if (f.heardFrom === 'not-answered') and.push({ heardFrom: { $in: [null, ''] } });
  if (f.emailConfirmed) and.push({ isVerified: f.emailConfirmed === 'yes' ? true : { $ne: true } });
  if (f.profileComplete) and.push({ isCompleteProfile: f.profileComplete === 'yes' ? true : { $ne: true } });
  if (f.news) and.push({ 'emailPrefs.news': f.news === 'yes' ? true : { $ne: true } });
  if (f.joinedFrom || f.joinedTo) {
    and.push({ createdAt: { ...(f.joinedFrom ? { $gte: new Date(`${f.joinedFrom}T00:00:00Z`) } : {}), ...(f.joinedTo ? { $lt: new Date(new Date(`${f.joinedTo}T00:00:00Z`).getTime() + DAY) } : {}) } });
  }
  if (f.activeWithin) {
    const since = new Date(Date.now() - f.activeWithin * DAY);
    and.push({ $or: [{ lastSeenAt: { $gte: since } }, { lastLoginAt: { $gte: since } }] });
  }
  if (f.inactiveFor) {
    const before = new Date(Date.now() - f.inactiveFor * DAY);
    and.push({ $or: [{ lastSeenAt: null }, { lastSeenAt: { $lt: before } }] }, { $or: [{ lastLoginAt: null }, { lastLoginAt: { $lt: before } }] });
  }
  if (f.tag) {
    const ids = await AdminPersonModel.distinct('personId', { type, tags: f.tag.toLowerCase() });
    and.push({ _id: { $in: ids } });
  }

  if (type === 'participant') {
    if (f.verification) and.push(f.verification === 'none' ? { 'verification.status': { $in: [null, 'none', 'phone'] } } : { 'verification.status': f.verification });
    if (f.access) and.push(f.access === 'waiting' ? { 'access.status': 'waiting' } : { 'access.status': { $ne: 'waiting' } });
    if (f.studies) {
      if (f.studies === 'none') and.push({ _id: { $nin: await SurveyActionModel.distinct('participantId', { status: { $in: FINISHED } }) } });
      else {
        const min = Number(f.studies[0]);
        const rows: any[] = await SurveyActionModel.aggregate([{ $match: { status: { $in: FINISHED } } }, { $group: { _id: '$participantId', n: { $sum: 1 } } }, { $match: { n: { $gte: min } } }]);
        and.push({ _id: { $in: rows.map((r) => r._id) } });
      }
    }
    if (f.studyId) {
      if (!isValidObjectId(f.studyId)) and.push({ _id: { $in: [] } });
      else {
        const statuses = STUDY_STATUS[f.studyStatus || 'any'];
        const ids = await SurveyActionModel.distinct('participantId', { surveyId: new Types.ObjectId(f.studyId), ...(statuses ? { status: { $in: statuses } } : {}) });
        and.push({ _id: { $in: ids } });
      }
    }
  } else {
    if (f.orgCheck) and.push(f.orgCheck === 'none' ? { 'institutionVerification.status': { $in: [null, 'none'] } } : { 'institutionVerification.status': f.orgCheck });
    if (f.orgType) and.push({ organizationType: new RegExp(`^${esc(f.orgType)}$`, 'i') });
    if (f.published) {
      const ids = await SurveyModel.distinct('userId', { status: { $in: ['published', 'closed'] } });
      and.push({ _id: f.published === 'yes' ? { $in: ids } : { $nin: ids } });
    }
  }
  return and.length ? { $and: and } : {};
}

/** A plain description of the filters, for the email record ("Participants · Nigeria · verified"). */
export function describe(type: PersonType, f: Filters) {
  const bits: string[] = [type === 'participant' ? 'Participants' : 'Researchers'];
  const add = (cond: unknown, text: string) => cond && bits.push(text);
  add(f.status && f.status !== 'open', `status ${f.status}`);
  add(f.q, `matching "${f.q}"`);
  add(f.country, f.country!);
  add(f.channel, `came via ${f.channel}`);
  add(f.verification, `identity ${f.verification}`);
  add(f.orgCheck, `organisation ${f.orgCheck}`);
  add(f.orgType, f.orgType!);
  add(f.studies, `${f.studies} studies finished`);
  add(f.published, f.published === 'yes' ? 'published a study' : 'never published');
  add(f.studyId, `took part in study ${f.studyId}${f.studyStatus && f.studyStatus !== 'any' ? ` (${f.studyStatus})` : ''}`);
  add(f.emailConfirmed, f.emailConfirmed === 'yes' ? 'email confirmed' : 'email not confirmed');
  add(f.profileComplete, f.profileComplete === 'yes' ? 'profile done' : 'profile not done');
  add(f.heardFrom, f.heardFrom === 'answered' ? 'said how they heard' : 'not said how they heard');
  add(f.news, f.news === 'yes' ? 'chose news emails' : 'no news emails');
  add(f.access, f.access === 'waiting' ? 'on the waitlist' : 'not on the waitlist');
  add(f.tag, `tag ${f.tag}`);
  add(f.joinedFrom || f.joinedTo, `joined ${f.joinedFrom || '…'} to ${f.joinedTo || 'today'}`);
  add(f.activeWithin, `active in the last ${f.activeWithin} days`);
  add(f.inactiveFor, `inactive for ${f.inactiveFor}+ days`);
  return bits.join(' · ');
}

const SELECT = {
  participant: 'firstName lastName email country createdAt lastSeenAt lastLoginAt isVerified isCompleteProfile verification.status verification.method acquisition.channel heardFrom emailPrefs access closedAt suspension signupPlatform',
  researcher: 'firstName lastName email country createdAt lastSeenAt lastLoginAt isVerified isCompleteProfile organizationName organizationType institutionVerification.status institutionVerification.organization acquisition.channel heardFrom emailPrefs closedAt suspension signupPlatform',
};

const sortFor = (sort: Sort): Record<string, 1 | -1> =>
  sort === 'joined-asc' ? { createdAt: 1 } : sort === 'active' ? { lastSeenAt: -1, lastLoginAt: -1 } : sort === 'name' ? { firstName: 1, lastName: 1 } : { createdAt: -1 };

const statusOf = (p: any) => (p.closedAt ? 'closed' : p.suspension?.at ? 'suspended' : 'open');

/** Adds the numbers each row shows (studies, money, tags), for one page of people at a time. */
async function enrich(type: PersonType, people: any[]) {
  const ids = people.map((p) => p._id);
  const tags = new Map((await AdminPersonModel.find({ type, personId: { $in: ids } }).select('personId tags').lean()).map((t: any) => [String(t.personId), t.tags as string[]]));
  if (type === 'participant') {
    const [finished, earned] = await Promise.all([
      SurveyActionModel.aggregate([{ $match: { participantId: { $in: ids }, status: { $in: FINISHED } } }, { $group: { _id: '$participantId', n: { $sum: 1 } } }]),
      SurveyActionModel.aggregate([{ $match: { participantId: { $in: ids }, status: 'approved' } }, { $group: { _id: { p: '$participantId', c: '$currency' }, t: { $sum: '$amount' } } }]),
    ]);
    const f = new Map(finished.map((r: any) => [String(r._id), r.n]));
    const e = new Map<string, string[]>();
    for (const r of earned as any[]) e.set(String(r._id.p), [...(e.get(String(r._id.p)) || []), `${round2(r.t)} ${r._id.c || 'USD'}`]);
    return people.map((p) => ({
      type,
      id: String(p._id),
      name: fullName(p),
      email: p.email,
      country: p.country || null,
      joinedAt: p.createdAt,
      lastActiveAt: latest(p.lastSeenAt, p.lastLoginAt),
      status: statusOf(p),
      emailConfirmed: Boolean(p.isVerified),
      profileComplete: Boolean(p.isCompleteProfile),
      verification: p.verification?.status === 'phone' ? 'none' : p.verification?.status || 'none',
      channel: p.acquisition?.channel || null,
      heardFrom: p.heardFrom || null,
      news: p.emailPrefs?.news === true,
      waiting: p.access?.status === 'waiting',
      studiesFinished: f.get(String(p._id)) || 0,
      earned: (e.get(String(p._id)) || []).join(' + '),
      tags: tags.get(String(p._id)) || [],
    }));
  }
  const [studies, paid] = await Promise.all([
    SurveyModel.aggregate([{ $match: { userId: { $in: ids } } }, { $group: { _id: { u: '$userId', s: '$status' }, n: { $sum: 1 } } }]),
    FundingModel.aggregate([{ $match: { researcherId: { $in: ids }, status: 'paid' } }, { $group: { _id: { r: '$researcherId', c: '$currency' }, t: { $sum: '$amount' } } }]),
  ]);
  const st = new Map<string, Record<string, number>>();
  for (const r of studies as any[]) st.set(String(r._id.u), { ...(st.get(String(r._id.u)) || {}), [r._id.s]: r.n });
  const pd = new Map<string, string[]>();
  for (const r of paid as any[]) pd.set(String(r._id.r), [...(pd.get(String(r._id.r)) || []), `${round2(r.t)} ${r._id.c || 'USD'}`]);
  return people.map((r) => {
    const s = st.get(String(r._id)) || {};
    return {
      type,
      id: String(r._id),
      name: fullName(r),
      email: r.email,
      country: r.country || null,
      joinedAt: r.createdAt,
      lastActiveAt: latest(r.lastSeenAt, r.lastLoginAt),
      status: statusOf(r),
      emailConfirmed: Boolean(r.isVerified),
      profileComplete: Boolean(r.isCompleteProfile),
      organization: r.institutionVerification?.organization || r.organizationName || null,
      organizationType: r.organizationType || null,
      orgCheck: r.institutionVerification?.status || 'none',
      channel: r.acquisition?.channel || null,
      heardFrom: r.heardFrom || null,
      news: r.emailPrefs?.news === true,
      studies: { drafts: s.draft || 0, live: s.published || 0, closed: s.closed || 0 },
      paidIn: (pd.get(String(r._id)) || []).join(' + '),
      tags: tags.get(String(r._id)) || [],
    };
  });
}

export async function list(type: PersonType, f: Filters, opts: { page?: number; pageSize?: number; sort?: Sort } = {}) {
  const pageSize = Math.min(Math.max(opts.pageSize || 50, 10), 200);
  const page = Math.max(opts.page || 1, 1);
  const query = await queryFor(type, f);
  const [total, people] = await Promise.all([
    modelFor(type).countDocuments(query),
    modelFor(type).find(query).select(SELECT[type]).sort(sortFor(opts.sort || 'joined')).skip((page - 1) * pageSize).limit(pageSize).lean(),
  ]);
  return { rows: await enrich(type, people as any[]), total, page, pageSize, description: describe(type, f) };
}

export const EXPORT_LIMIT = 20000;

/** The filtered list as a CSV (opens in Excel or Google Sheets). Capped; every export is recorded. */
export async function exportCsv(type: PersonType, f: Filters, sort: Sort = 'joined') {
  const query = await queryFor(type, f);
  const people: any[] = await modelFor(type).find(query).select(SELECT[type]).sort(sortFor(sort)).limit(EXPORT_LIMIT).lean();
  const rows: any[] = [];
  for (let i = 0; i < people.length; i += 1000) rows.push(...(await enrich(type, people.slice(i, i + 1000))));
  const cols: [string, (r: any) => unknown][] =
    type === 'participant'
      ? [
          ['id', (r) => r.id], ['name', (r) => r.name], ['email', (r) => r.email], ['country', (r) => r.country], ['joined', (r) => iso(r.joinedAt)], ['last active', (r) => iso(r.lastActiveAt)],
          ['status', (r) => r.status], ['email confirmed', (r) => r.emailConfirmed], ['profile complete', (r) => r.profileComplete], ['identity', (r) => r.verification], ['on waitlist', (r) => r.waiting],
          ['studies finished', (r) => r.studiesFinished], ['earned (approved)', (r) => r.earned], ['came via', (r) => r.channel], ['heard from', (r) => r.heardFrom], ['news emails', (r) => r.news], ['tags', (r) => r.tags.join(' ')],
        ]
      : [
          ['id', (r) => r.id], ['name', (r) => r.name], ['email', (r) => r.email], ['organisation', (r) => r.organization], ['organisation type', (r) => r.organizationType], ['organisation check', (r) => r.orgCheck],
          ['country', (r) => r.country], ['joined', (r) => iso(r.joinedAt)], ['last active', (r) => iso(r.lastActiveAt)], ['status', (r) => r.status], ['email confirmed', (r) => r.emailConfirmed], ['setup complete', (r) => r.profileComplete],
          ['draft studies', (r) => r.studies.drafts], ['live studies', (r) => r.studies.live], ['closed studies', (r) => r.studies.closed], ['paid in', (r) => r.paidIn], ['came via', (r) => r.channel], ['heard from', (r) => r.heardFrom], ['news emails', (r) => r.news], ['tags', (r) => r.tags.join(' ')],
        ];
  const cell = (v: unknown) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // stops a spreadsheet treating a value as a formula
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = [cols.map(([h]) => cell(h)).join(','), ...rows.map((r) => cols.map(([, get]) => cell(get(r))).join(','))].join('\n');
  return { csv, count: rows.length, capped: people.length >= EXPORT_LIMIT, description: describe(type, f) };
}

const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');

/** The values the filter menus offer (countries, organisation types and tags in use). */
export async function filterOptions() {
  const [pCountries, rCountries, orgTypes, pTags, rTags] = await Promise.all([
    ParticipantModel.distinct('country', { country: { $nin: [null, ''] } }),
    ResearcherModel.distinct('country', { country: { $nin: [null, ''] } }),
    ResearcherModel.distinct('organizationType', { organizationType: { $nin: [null, ''] } }),
    AdminPersonModel.distinct('tags', { type: 'participant' }),
    AdminPersonModel.distinct('tags', { type: 'researcher' }),
  ]);
  const sort = (xs: unknown[]) => (xs as string[]).filter(Boolean).sort((a, b) => a.localeCompare(b));
  return { participant: { countries: sort(pCountries), tags: sort(pTags) }, researcher: { countries: sort(rCountries), orgTypes: sort(orgTypes), tags: sort(rTags) } };
}

