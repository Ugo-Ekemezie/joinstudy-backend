import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/asyncHandler';
import { apiSuccessResponse } from '../../utils/apiResponse';
import { authLimiter } from '../../middlewares/rateLimiter.middleware';
import { validate } from '../../middlewares/validate';
import { adminAuth, requestCode, verifyCode } from './admin.auth';
import * as a from './admin.service';
import { metrics } from './metrics.service';
import { findPeople, type PeopleType } from './people.service';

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
