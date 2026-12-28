import { isValidObjectId, Types } from 'mongoose';
import AppError from '../../error-helpers/appError';
import { env } from '../../config/env';
import logger from '../../config/logger';
import { sendMail } from '../../utils/mailer';
import { ParticipantModel } from '../user/models/participant.model';
import { ResearcherModel } from '../user/models/researcher.model';
import { AdminMessageModel } from './admin.model';
import { logAction } from './admin.auth';
import { describe, queryFor, type Filters, type PersonType } from './directory.service';

/**
 * Email from the admin dashboard: one person, the people you ticked, or everyone matching a filter.
 *
 * Two kinds, so we stay on the right side of consent:
 * - service: about their account, studies, payments or the rules ("your payout is delayed", "new verification step").
 *   Goes to everyone it's about.
 * - news: announcements and marketing ("we're now in Ghana"). Only to people who switched on news emails in Settings.
 * Closed and suspended accounts never get either. {firstName} is replaced with each person's first name.
 */
export type Kind = 'service' | 'news';
export type Audience = { type: PersonType; filters?: Filters; ids?: string[] };

export const MAX_RECIPIENTS = 5000;
const GAP_MS = env.NODE_ENV === 'test' ? 0 : 120; // gentle on the email provider (~8 a second)

const site = () => env.FRONTEND_URL.replace(/\/$/, '');
const settingsLink = (type: PersonType) => `${site()}/dashboard/${type}/settings`;

async function recipientQuery(a: Audience, kind: Kind) {
  let q: Record<string, unknown>;
  if (a.ids?.length) {
    const ids = a.ids.filter((x) => isValidObjectId(x)).map((x) => new Types.ObjectId(x));
    q = { _id: { $in: ids } };
  } else q = await queryFor(a.type, { ...(a.filters || {}), status: 'open' });
  const base = { $and: [q, { closedAt: null, 'suspension.at': null }] };
  return { base, reachable: kind === 'news' ? { $and: [...base.$and, { 'emailPrefs.news': true }] } : base };
}

const modelFor = (type: PersonType): any => (type === 'participant' ? ParticipantModel : ResearcherModel);

const describeAudience = (a: Audience) => (a.ids?.length ? `${a.ids.length === 1 ? 'One' : a.ids.length} ${a.type}${a.ids.length === 1 ? '' : 's'} picked by hand` : describe(a.type, a.filters || {}));

/** Who would get it: the count, how many are left out because they didn't choose news, and a few names to check. */
export async function preview(a: Audience, kind: Kind) {
  const { base, reachable } = await recipientQuery(a, kind);
  const M = modelFor(a.type);
  const [total, count, sample] = await Promise.all([M.countDocuments(base), M.countDocuments(reachable), M.find(reachable).select('firstName lastName email').limit(5).lean()]);
  return {
    description: describeAudience(a),
    matching: total,
    recipients: count,
    leftOutNoNews: kind === 'news' ? total - count : 0,
    tooMany: count > MAX_RECIPIENTS,
    max: MAX_RECIPIENTS,
    sample: (sample as any[]).map((p) => ({ name: `${p.firstName || ''} ${p.lastName || ''}`.trim(), email: p.email })),
  };
}

function compose(kind: Kind, type: PersonType, subject: string, body: string, firstName: string) {
  const text = body.replace(/\{\s*first\s*name\s*\}/gi, firstName || 'there');
  const footer =
    kind === 'news'
      ? `\n\n—\nYou're getting this because you chose news from joinStudy. Turn it off any time: ${settingsLink(type)}`
      : `\n\n—\nYou're getting this because you have a joinStudy account. Questions? Reply to this email or write to hello@joinstudy.io.`;
  return { subject: subject.replace(/\{\s*first\s*name\s*\}/gi, firstName || 'there'), text: text + footer };
}

function check(subject: string, body: string) {
  if (!subject?.trim()) throw new AppError('Add a subject.', 400, 'subject_needed');
  if (!body?.trim()) throw new AppError('Write the message.', 400, 'body_needed');
  if (subject.length > 200) throw new AppError('Keep the subject under 200 characters.', 400, 'subject_long');
  if (body.length > 20000) throw new AppError('The message is too long.', 400, 'body_long');
}

/** Sends the email to the admin only, filled in as the first recipient would see it. */
export async function sendTest(admin: string, a: Audience, kind: Kind, subject: string, body: string) {
  check(subject, body);
  const { reachable } = await recipientQuery(a, kind);
  const first: any = await modelFor(a.type).findOne(reachable).select('firstName').lean();
  const m = compose(kind, a.type, subject, body, first?.firstName || 'Ada');
  await sendMail({ to: admin, subject: `[Test] ${m.subject}`, text: m.text });
  return { sentTo: admin };
}

/**
 * Sends it for real. `confirmCount` must equal the number of recipients (the dashboard asks the admin to type it),
 * so nobody emails 3,000 people by accident. Sending carries on in the background; the record shows progress.
 */
export async function send(admin: string, a: Audience, kind: Kind, subject: string, body: string, confirmCount: number) {
  check(subject, body);
  const { reachable } = await recipientQuery(a, kind);
  const people: any[] = await modelFor(a.type).find(reachable).select('firstName email').limit(MAX_RECIPIENTS + 1).lean();
  if (!people.length) throw new AppError('Nobody to send to: no open accounts match (news only goes to people who chose it).', 400, 'no_recipients');
  if (people.length > MAX_RECIPIENTS) throw new AppError(`That's more than ${MAX_RECIPIENTS.toLocaleString()} people. Narrow the filters and send in parts.`, 400, 'too_many');
  if (Number(confirmCount) !== people.length) throw new AppError(`Type the number of recipients (${people.length}) to confirm.`, 400, 'confirm_count', { recipients: people.length });

  const msg: any = await AdminMessageModel.create({
    by: admin,
    kind,
    subject: subject.trim(),
    body: body.trim(),
    audience: { type: a.type, description: describeAudience(a), filters: a.ids?.length ? { ids: a.ids.length } : a.filters || {} },
    recipientIds: people.map((p) => p._id),
    total: people.length,
    progressAt: new Date(),
  });
  await logAction(admin, `email-${kind}`, describeAudience(a), `"${subject.trim()}" to ${people.length}`);
  const done = deliver(String(msg._id), a.type, kind, people);
  if (env.NODE_ENV === 'test') await done;
  return view(env.NODE_ENV === 'test' ? await AdminMessageModel.findById(msg._id).lean() : msg.toObject());
}

async function deliver(id: string, type: PersonType, kind: Kind, people: any[]) {
  let sent = 0;
  let failed = 0;
  const msg: any = await AdminMessageModel.findById(id).lean();
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    try {
      const m = compose(kind, type, msg.subject, msg.body, p.firstName);
      const ok = await sendMail({ to: p.email, subject: m.subject, text: m.text });
      if (ok === false && env.BREVO_API_KEY) failed++;
      else sent++;
    } catch (err: any) {
      failed++;
      logger.warn({ err: err?.message, message: id }, 'admin email not sent to one recipient');
    }
    if (i % 25 === 24) await AdminMessageModel.updateOne({ _id: id }, { $set: { sent, failed, progressAt: new Date() } });
    if (GAP_MS) await new Promise((r) => setTimeout(r, GAP_MS));
  }
  await AdminMessageModel.updateOne({ _id: id }, { $set: { sent, failed, status: sent ? 'sent' : 'failed', progressAt: new Date(), finishedAt: new Date() } });
}

const STALE_MS = 15 * 60 * 1000;
function view(m: any) {
  const stalled = m.status === 'sending' && m.progressAt && Date.now() - new Date(m.progressAt).getTime() > STALE_MS;
  return {
    id: String(m._id),
    by: m.by,
    kind: m.kind,
    subject: m.subject,
    body: m.body,
    audience: m.audience?.description || '',
    type: m.audience?.type || null,
    total: m.total,
    sent: m.sent,
    failed: m.failed,
    status: stalled ? 'interrupted' : m.status,
    at: m.createdAt,
    finishedAt: m.finishedAt || null,
  };
}

export async function history(limit = 100) {
  const rows = await AdminMessageModel.find().select('-recipientIds').sort({ createdAt: -1 }).limit(Math.min(limit, 300)).lean();
  return rows.map(view);
}

export async function one(id: string) {
  if (!isValidObjectId(id)) throw new AppError('Not found.', 404, 'not_found');
  const m: any = await AdminMessageModel.findById(id).select('-recipientIds').lean();
  if (!m) throw new AppError('Not found.', 404, 'not_found');
  return view(m);
}
