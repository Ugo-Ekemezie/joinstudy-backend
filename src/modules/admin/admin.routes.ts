import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { apiSuccessResponse } from '../../utils/apiResponse';
import { authLimiter } from '../../middlewares/rateLimiter.middleware';
import { validate } from '../../middlewares/validate';
import { adminAuth, requestCode, verifyCode } from './admin.auth';
import * as a from './admin.service';
import { metrics } from './metrics.service';
import { addNote, confirmEmail, deleteNote, findPeople, personDetail, resendConfirmation, setTags, suspend, unsuspend, type PeopleType } from './people.service';
import { exportCsv, filterOptions, filtersSchema, list, SORTS, type PersonType, type Sort } from './directory.service';
import * as mail from './messaging.service';
import { listStudies, studyDetail } from './studies.service';
import { logAction } from './admin.auth';
import AppError from '../../error-helpers/appError';

/** The admin dashboard API (/api/admin). Sign in by email code; every other route needs an admin session. */
const router = Router();
const ok = (fn: (req: Request) => Promise<unknown>, message = 'ok') => asyncHandler(async (req: Request, res: Response) => apiSuccessResponse(res, message, await fn(req)));
const who = (r: Request) => r.admin!.email;
const note = z.string().trim().max(2000).optional();

router.post('/auth/code', ...authLimiter, validate(z.object({ email: z.string().trim().email('Enter your email.') })), ok(async (r) => requestCode(r.body.email)));
router.post('/auth/verify', ...authLimiter, validate(z.object({ email: z.string().trim().email(), code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code.') })), ok(async (r) => verifyCode(r.body.email, r.body.code), 'Signed in.'));

router.use(adminAuth);
router.get('/me', ok(async (r) => ({ email: who(r) })));
router.get('/overview', ok(() => a.overview()));
router.get('/activity', ok(() => a.activity()));
// Metrics: ?from=2026-11-01&to=2026-12-01 (to is exclusive). No dates = all time.
const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : undefined);
router.get('/people', ok((r) => findPeople(String(r.query.q || ''), (['participant', 'researcher'].includes(String(r.query.type)) ? r.query.type : 'all') as PeopleType)));
router.get('/metrics', ok((r) => metrics({ from: day(r.query.from), to: day(r.query.to) })));

// ---------------------------------------------------------------- people: lists, one person, actions
const typeOf = (v: unknown): PersonType => {
  const t = String(v).replace(/s$/, '');
  if (t !== 'participant' && t !== 'researcher') throw new AppError('Not found.', 404, 'not_found');
  return t;
};
const filtersOf = (q: Record<string, unknown>) => {
  const parsed = filtersSchema.safeParse(q);
  return parsed.success ? parsed.data : filtersSchema.parse({});
};
const sortOf = (v: unknown): Sort => (SORTS.includes(v as Sort) ? (v as Sort) : 'joined');
const reason = z.string().trim().min(1, 'Add a reason for the record.').max(2000);

router.get('/directory/options', ok(() => filterOptions()));
router.get('/directory/:type', ok((r) => list(typeOf(r.params.type), filtersOf(r.query), { page: Number(r.query.page) || 1, pageSize: Number(r.query.pageSize) || 50, sort: sortOf(r.query.sort) })));
router.get(
  '/directory/:type/export',
  ok(async (r) => {
    const type = typeOf(r.params.type);
    const out = await exportCsv(type, filtersOf(r.query), sortOf(r.query.sort));
    await logAction(who(r), `${type}s-exported`, out.description, `${out.count} rows`);
    return out;
  })
);
router.get('/person/:type/:id', ok((r) => personDetail(typeOf(r.params.type), r.params.id)));
router.put('/person/:type/:id/tags', validate(z.object({ tags: z.array(z.string().max(40)).max(30) })), ok((r) => setTags(who(r), typeOf(r.params.type), r.params.id, r.body.tags), 'Tags saved.'));
router.post('/person/:type/:id/notes', validate(z.object({ text: z.string().trim().min(1, 'Write the note.').max(4000) })), ok((r) => addNote(who(r), typeOf(r.params.type), r.params.id, r.body.text), 'Note added.'));
router.delete('/person/:type/:id/notes/:noteId', ok((r) => deleteNote(who(r), typeOf(r.params.type), r.params.id, r.params.noteId), 'Note deleted.'));
router.post('/person/:type/:id/suspend', validate(z.object({ reason })), ok((r) => suspend(who(r), typeOf(r.params.type), r.params.id, r.body.reason), 'Suspended. They can’t sign in until the hold is lifted.'));
router.post('/person/:type/:id/unsuspend', validate(z.object({ note: reason })), ok((r) => unsuspend(who(r), typeOf(r.params.type), r.params.id, r.body.note), 'Hold lifted.'));
router.post('/person/:type/:id/resend-confirmation', ok((r) => resendConfirmation(who(r), typeOf(r.params.type), r.params.id), 'A new confirmation link is on its way.'));
router.post('/person/:type/:id/confirm-email', validate(z.object({ note: reason })), ok((r) => confirmEmail(who(r), typeOf(r.params.type), r.params.id, r.body.note), 'Email marked as confirmed.'));

// ---------------------------------------------------------------- email one person or a group
const audience = z.object({
  type: z.enum(['participant', 'researcher']),
  filters: z.record(z.string(), z.unknown()).optional(),
  ids: z.array(z.string()).max(5000).optional(),
});
const message = z.object({ audience, kind: z.enum(['service', 'news']), subject: z.string().max(200), body: z.string().max(20000) });
const aud = (b: any): mail.Audience => ({ type: b.audience.type, ids: b.audience.ids, filters: b.audience.filters ? filtersOf(b.audience.filters) : undefined });
router.post('/messages/preview', validate(z.object({ audience, kind: z.enum(['service', 'news']) })), ok((r) => mail.preview(aud(r.body), r.body.kind)));
router.post('/messages/test', validate(message), ok((r) => mail.sendTest(who(r), aud(r.body), r.body.kind, r.body.subject, r.body.body), 'Test sent to you.'));
router.post('/messages', validate(message.extend({ confirmCount: z.number().int() })), ok((r) => mail.send(who(r), aud(r.body), r.body.kind, r.body.subject, r.body.body, r.body.confirmCount), 'Sending.'));
router.get('/messages', ok(() => mail.history()));
router.get('/messages/:id', ok((r) => mail.one(r.params.id)));

// ---------------------------------------------------------------- every study, and one study
router.get('/studies/all', ok((r) => listStudies({ q: String(r.query.q || ''), status: String(r.query.status || ''), stage: String(r.query.stage || ''), researcherId: String(r.query.researcherId || '') }, Number(r.query.page) || 1, Number(r.query.pageSize) || 50)));
router.get('/study/:id', ok((r) => studyDetail(r.params.id)));

router.get('/organisations', ok(() => a.organisations()));
router.post('/organisations/:id', validate(z.object({ decision: z.enum(['verified', 'rejected']), note })), ok((r) => a.decideOrganisation(who(r), r.params.id, r.body.decision, r.body.note), 'Done. The researcher has been emailed.'));

router.get('/participants/checks', ok(() => a.participantChecks()));
router.post('/participants/:id/check', validate(z.object({ decision: z.enum(['approve', 'reject', 'duplicate']), note })), ok((r) => a.decideParticipant(who(r), r.params.id, r.body.decision, r.body.note), 'Done. The participant has been emailed.'));
router.get('/participants', ok((r) => a.findParticipants(String(r.query.q || ''))));
router.post(
  '/participants/:id/name',
  validate(z.object({ firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), reason: z.string().trim().min(3, 'Say why the name is changing.').max(500) })),
  ok((r) => a.renameParticipant(who(r), r.params.id, r.body), 'Name updated. The participant has been emailed.')
);

router.get('/cases', ok(() => a.cases()));
router.post('/cases/:reference', validate(z.object({ reply: z.string().trim().max(4000).optional(), note: z.string().trim().min(1, 'Add a note for the record.').max(2000) })), ok((r) => a.answerCase(who(r), r.params.reference, r.body), 'Closed.'));
router.post('/studies/:id/release', validate(z.object({ note: z.string().trim().min(1, 'Say what you found.').max(2000) })), ok((r) => a.releaseStudy(who(r), r.params.id, r.body.note), 'Released.'));

router.get('/studies', ok(() => a.studies()));
router.post('/studies/:id', validate(z.object({ decision: z.enum(['approve', 'changes', 'reject']), note })), ok((r) => a.decideStudy(who(r), r.params.id, r.body.decision, r.body.note), 'Done. The researcher has been emailed.'));
router.get('/invoices', ok(() => a.invoices()));
router.post('/invoices/:number/paid', validate(z.object({ note })), ok((r) => a.invoicePaid(who(r), r.params.number, r.body.note), 'Marked paid.'));

router.get('/appeals', ok(() => a.appeals()));
router.post('/appeals/:id', validate(z.object({ outcome: z.enum(['overturn', 'uphold']), note: z.string().trim().min(1, 'Say what you found.').max(2000) })), ok((r) => a.decideAppeal(who(r), r.params.id, r.body.outcome, r.body.note), 'Decided. Both sides have been told.'));

router.get('/payouts', ok(() => a.payouts()));
router.post('/payouts/:reference', validate(z.object({ decision: z.enum(['sent', 'requeue', 'fail']), note: z.string().trim().min(1, 'Say what Flutterwave shows.').max(2000) })), ok((r) => a.settlePayout(who(r), r.params.reference, r.body.decision, r.body.note), 'Done.'));

router.get('/clients', ok(() => a.clients()));
router.post('/clients/ai', validate(z.object({ email: z.string().trim().email('Enter the researcher’s email.'), enabled: z.boolean() })), ok((r) => a.switchAi(who(r), r.body.email, r.body.enabled), 'Saved.'));
router.post('/clients/founding-lab', validate(z.object({ email: z.string().trim().email('Enter the email on the request.'), accepted: z.boolean() })), ok((r) => a.switchFoundingLab(who(r), r.body.email, r.body.accepted), 'Saved.'));

export default router;
