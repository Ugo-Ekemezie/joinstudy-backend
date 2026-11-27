import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { apiSuccessResponse } from '../../utils/apiResponse';
import * as verify from './verification.service';

/**
 * Participant Stage 1, canvas 1.7–1.9. Mounted at /api/participants/me/verification behind the
 * participant token (see participant.routes.ts).
 */
const router = Router();

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  apiSuccessResponse(res, 'ok', await verify.status(req.user!.id));
}));

router.post('/consent', asyncHandler(async (req: Request, res: Response) => {
  apiSuccessResponse(res, 'Thanks.', await verify.consent(req.user!.id));
}));

/** Opens a Didit session: the browser goes to `url` (null with the test provider). */
router.post('/start', asyncHandler(async (req: Request, res: Response) => {
  apiSuccessResponse(res, 'ok', await verify.start(req.user!.id));
}));

/** Nigeria: the typed NIN, looked up with NIMC at once (no redirect). A selfie only if something looks off. */
router.post('/nin', validate(z.object({ nin: z.string().min(1, 'Type your NIN.').max(20) })), asyncHandler(async (req: Request, res: Response) => {
  const r = await verify.checkNin(req.user!.id, req.body.nin);
  apiSuccessResponse(res, r.result === 'verified' ? 'You’re verified.' : 'ok', r);
}));

/** Back from Didit, or the page is open: fetches the result from Didit. */
router.post('/refresh', asyncHandler(async (req: Request, res: Response) => {
  const s = await verify.refresh(req.user!.id);
  apiSuccessResponse(res, s.status === 'verified' ? 'You’re verified.' : 'ok', s);
}));

/** Test provider only (outside production): which result to pretend Didit returned. */
const testFinishSchema = z.object({ outcome: z.enum(['Approved', 'Declined', 'In Review']), number: z.string().regex(/^[A-Z0-9]{6,20}$/i).optional() });
router.post('/test-finish', validate(testFinishSchema), asyncHandler(async (req: Request, res: Response) => {
  apiSuccessResponse(res, 'ok', await verify.testFinish(req.user!.id, req.body.outcome, req.body.number));
}));

/** Didit's results (mounted in app.ts at /api/verification/didit/webhook with a raw body, before the sign-in check). */
export const diditWebhook = asyncHandler(async (req: Request, res: Response) => {
  const r = await verify.diditWebhook(req.body as Buffer, req.headers as Record<string, unknown>);
  res.json({ success: true, ...r });
});

export default router;
