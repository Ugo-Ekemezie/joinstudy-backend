import { Router, Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import AppError from '../../error-helpers/appError';
import { env } from '../../config/env';
import { asyncHandler } from '../../utils/asyncHandler';
import { apiSuccessResponse } from '../../utils/apiResponse';
import { authMiddleware, requireRole } from '../../middlewares/auth.middleware';
import { FundingModel } from './funding.model';
import { verifyStripeSignature } from './provider';
import { fundingDocument, markPaid, syncCardPayments } from './launch.service';

/** Stripe (switched off unless PAYMENT_PROVIDER=stripe) calls this when a card payment succeeds. Raw body (see app.ts). */
export const stripeWebhook = asyncHandler(async (req: Request, res: Response) => {
  if (!env.STRIPE_WEBHOOK_SECRET || !verifyStripeSignature(req.body as Buffer, req.header('stripe-signature'), env.STRIPE_WEBHOOK_SECRET)) {
    throw new AppError('Bad signature.', 400);
  }
  const event = JSON.parse((req.body as Buffer).toString('utf8'));
  if (event.type === 'payment_intent.succeeded') {
    const pi = event.data.object;
    const f = await FundingModel.findOne({ providerRef: pi.id });
    // The card's last 4 digits are on the charge, not the payment itself: ask Stripe for them (best effort).
    if (f) await syncCardPayments(f.surveyId).catch(() => undefined);
    const again: any = f && (await FundingModel.findById(f._id).select('status'));
    if (f && again?.status === 'pending') await markPaid(String(f._id));
  }
  res.json({ received: true });
});

const router = Router();
const researcher = [authMiddleware, requireRole('researcher')];

/** Test provider only (not production): stands in for the checkout page and the webhook. */
router.post('/test-confirm/:fundingId', ...researcher, asyncHandler(async (req: Request, res: Response) => {
  if (env.NODE_ENV === 'production') throw new AppError('Not found.', 404);
  const f: any = await FundingModel.findOne({ _id: req.params.fundingId, researcherId: req.user!.id, provider: 'test' });
  if (!f) throw new AppError('Payment not found.', 404);
  await markPaid(String(f._id), { cardLast4: '4242' });
  apiSuccessResponse(res, 'Paid.', { status: 'paid' });
}));

/**
 * The researcher is back from Flutterwave's checkout (it adds ?status=…&tx_ref=…&transaction_id=… to our page).
 * We never trust those: this asks Flutterwave how the payment went, then answers with where it stands.
 */
router.post('/fundings/:fundingId/check', ...researcher, asyncHandler(async (req: Request, res: Response) => {
  if (!isValidObjectId(req.params.fundingId)) throw new AppError('Payment not found.', 404);
  const f: any = await FundingModel.findOne({ _id: req.params.fundingId, researcherId: req.user!.id });
  if (!f) throw new AppError('Payment not found.', 404);
  if (f.status === 'pending') await syncCardPayments(f.surveyId);
  const again: any = await FundingModel.findById(f._id).select('status');
  apiSuccessResponse(res, 'ok', { status: again?.status || f.status });
}));

/** Receipt or invoice, printable. */
router.get('/fundings/:fundingId/document', ...researcher, asyncHandler(async (req: Request, res: Response) => {
  res.type('html').send(await fundingDocument(req.user!.id, req.params.fundingId));
}));

export default router;
