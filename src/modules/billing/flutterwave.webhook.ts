import { Request, Response } from 'express';
import AppError from '../../error-helpers/appError';
import logger from '../../config/logger';
import { asyncHandler } from '../../utils/asyncHandler';
import { flutterwaveWebhookOk } from '../../utils/flutterwave';
import { FundingModel } from './funding.model';
import { syncCardPayments } from './launch.service';
import { applyTransfer } from '../payouts/payouts.service';
import { payoutProvider } from '../payouts/provider';

/**
 * Flutterwave's one webhook (dashboard → Settings → Webhooks: <API address>/api/flutterwave/webhook, with the
 * secret hash = FLW_SECRET_HASH). Mounted in app.ts before the sign-in check.
 *
 * The payload is only a nudge: a card payment is confirmed by asking Flutterwave (syncCardPayments), and a transfer
 * by fetching it (payoutProvider().transfer). So a forged or replayed call can't mark anything paid or sent.
 */
export const flutterwaveWebhook = asyncHandler(async (req: Request, res: Response) => {
  if (!flutterwaveWebhookOk(req.header('verif-hash'))) throw new AppError('Bad signature.', 401, 'bad_signature');
  const event = String(req.body?.event || req.body?.['event.type'] || '');
  const data = req.body?.data || {};
  try {
    if (event === 'charge.completed' && typeof data.tx_ref === 'string') {
      const f: any = await FundingModel.findOne({ providerRef: data.tx_ref }).select('surveyId');
      if (f) await syncCardPayments(f.surveyId);
    } else if (event.startsWith('transfer') && data.id != null) {
      const t = await payoutProvider().transfer(String(data.id));
      await applyTransfer(t.reference, t);
    }
  } catch (err: any) {
    // Answer 200 anyway: the 5-minute checks (syncRecentCardPayments, syncPayouts) pick it up.
    logger.error({ event, err: err?.message }, 'Flutterwave webhook not applied');
  }
  res.json({ received: true });
});
