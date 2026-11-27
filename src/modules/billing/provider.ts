import crypto from 'crypto';
import AppError from '../../error-helpers/appError';
import { env } from '../../config/env';
import { flw } from '../../utils/flutterwave';

/**
 * Card payments (PAYMENT_PROVIDER):
 * - flutterwave (default): Flutterwave Standard, a hosted checkout page. The researcher is sent there and back;
 *   the payment is then checked with Flutterwave's API (the webhook and the return both trigger that check).
 * - stripe: kept but switched off. Stripe PaymentIntents over its REST API, confirmed by the Stripe webhook.
 * - test: outside production, a stand-in the app confirms itself.
 */
export type ProviderName = 'flutterwave' | 'stripe' | 'test';

let warned = false;
const off = (missing: string): never => {
  if (!warned) {
    warned = true;
    console.error(`[payments] Card payments are off: ${missing} missing.`);
  }
  throw new AppError('Card payments aren’t set up yet. Choose invoice, or email hello@joinstudy.io.', 503, 'payments_unavailable');
};

export function providerName(): ProviderName {
  const chosen = env.PAYMENT_PROVIDER;
  if (chosen === 'test') {
    if (env.NODE_ENV === 'production') return off('a real PAYMENT_PROVIDER (test can’t run in production)');
    return 'test';
  }
  if (chosen === 'flutterwave') return env.FLW_SECRET_KEY ? 'flutterwave' : env.NODE_ENV === 'production' ? off('FLW_SECRET_KEY') : 'test';
  if (env.STRIPE_SECRET_KEY && env.STRIPE_PUBLISHABLE_KEY) return 'stripe';
  return off(env.STRIPE_SECRET_KEY ? 'STRIPE_PUBLISHABLE_KEY' : 'STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY');
}

/** Flutterwave's reference for one of our payments. Our own, so the return trip and the webhook can find it. */
export const flwRef = (fundingId: string) => `JSPAY-${fundingId}`;
const isFlw = (ref: string) => ref.startsWith('JSPAY-');

/** Stripe's API. STRIPE_API_BASE only exists so tests can stand in for Stripe. */
const base = () => (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/$/, '');

/** Amount in the currency's smallest unit (kobo, cents). */
const minor = (amount: number) => Math.round(amount * 100);

export async function stripe(path: string, form?: Record<string, string>) {
  const res = await fetch(`${base()}/v1/${path}`, {
    method: form ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const body: any = await res.json();
  if (!res.ok) throw new AppError(body?.error?.message || 'The card payment couldn’t be started. Try again.', 502, 'provider_error');
  return body;
}

export async function createCardPayment(input: { amount: number; currency: string; fundingId: string; surveyId: string; email: string; name?: string; description: string; returnPath: string }) {
  const name = providerName();
  if (name === 'test') return { provider: name, providerRef: `test_${input.fundingId}`, checkoutUrl: null as string | null, clientSecret: `test_secret_${input.fundingId}`, publishableKey: null as string | null };
  if (name === 'flutterwave') {
    const txRef = flwRef(input.fundingId);
    const site = env.FRONTEND_URL.replace(/\/$/, '');
    const r = await flw('payments', {
      body: {
        tx_ref: txRef,
        amount: Number(input.amount.toFixed(2)),
        currency: input.currency.toUpperCase(),
        redirect_url: `${site}${input.returnPath}`,
        payment_options: 'card',
        customer: { email: input.email, name: input.name || undefined },
        customizations: { title: 'joinStudy', description: input.description.slice(0, 120), logo: `${site}/icon-512.png` },
        meta: { fundingId: input.fundingId, surveyId: input.surveyId },
      },
    });
    return { provider: name, providerRef: txRef, checkoutUrl: String(r.data?.link || ''), clientSecret: null as string | null, publishableKey: null as string | null };
  }
  const pi = await stripe('payment_intents', {
    amount: String(minor(input.amount)),
    currency: input.currency.toLowerCase(),
    'automatic_payment_methods[enabled]': 'true',
    receipt_email: input.email,
    description: input.description,
    'metadata[fundingId]': input.fundingId,
    'metadata[surveyId]': input.surveyId,
  });
  return { provider: name, providerRef: pi.id as string, checkoutUrl: null as string | null, clientSecret: pi.client_secret as string, publishableKey: env.STRIPE_PUBLISHABLE_KEY ?? null };
}

export type CardStatus = { status: 'succeeded' | 'pending' | 'failed'; last4?: string; providerTxId?: string; reason?: string };

/**
 * Asks the provider how a card payment went (webhooks trigger this; it also covers a missed webhook).
 * Flutterwave: paid only when Flutterwave says "successful" AND the amount and currency are what we asked for.
 * Returns null for test payments.
 */
export async function cardPaymentStatus(providerRef: string, expected?: { amount: number; currency: string }): Promise<CardStatus | null> {
  if (isFlw(providerRef)) {
    if (!env.FLW_SECRET_KEY) return null;
    let d: any;
    try {
      d = (await flw('transactions/verify_by_reference', { query: { tx_ref: providerRef } })).data;
    } catch (err: any) {
      // Not paid yet (Flutterwave has no transaction for this reference until the card is charged).
      return { status: 'pending', reason: err?.message };
    }
    const last4 = d?.card?.last_4digits ? String(d.card.last_4digits) : undefined;
    const txId = d?.id != null ? String(d.id) : undefined;
    if (d?.status !== 'successful') return { status: d?.status === 'failed' ? 'failed' : 'pending', providerTxId: txId };
    if (expected && (String(d.currency).toUpperCase() !== expected.currency.toUpperCase() || Number(d.amount) + 0.005 < expected.amount)) {
      return { status: 'failed', providerTxId: txId, reason: `Paid ${d.currency} ${d.amount}, expected ${expected.currency} ${expected.amount}` };
    }
    return { status: 'succeeded', last4, providerTxId: txId };
  }
  if (!providerRef.startsWith('pi_') || !env.STRIPE_SECRET_KEY) return null;
  const pi = await stripe(`payment_intents/${encodeURIComponent(providerRef)}?expand[]=latest_charge`);
  return { status: pi.status === 'succeeded' ? 'succeeded' : 'pending', last4: (pi.latest_charge?.payment_method_details?.card?.last4 as string | undefined) || undefined };
}

/** Switches off a Flutterwave checkout page that's no longer wanted (best effort). */
export async function disableCheckout(link?: string | null) {
  if (!link || !env.FLW_SECRET_KEY) return;
  try {
    await flw('payments/link/disable', { body: { link } });
  } catch {
    /* already used or expired: the safety net in syncCardPayments refunds anything paid on it */
  }
}

/** Sends money back to the card. Flutterwave needs its own transaction id (looked up if we don't have it). */
export async function refundCard(providerRef: string, amount: number, providerTxId?: string) {
  if (isFlw(providerRef)) {
    let id = providerTxId;
    if (!id) id = (await cardPaymentStatus(providerRef))?.providerTxId;
    if (!id) throw new AppError('Flutterwave has no payment to refund for this reference.', 409, 'refund_failed');
    const r = await flw(`transactions/${encodeURIComponent(id)}/refund`, { body: { amount: Number(amount.toFixed(2)), comments: 'joinStudy refund' } });
    return { id: String(r.data?.id ?? '') };
  }
  if (!providerRef.startsWith('pi_')) return { id: `test_refund_${Date.now()}` };
  return stripe('refunds', { payment_intent: providerRef, amount: String(minor(amount)) });
}

/** Checks a Stripe webhook signature (t=…,v1=…) against the raw body. */
export function verifyStripeSignature(raw: Buffer, header: string | undefined, secret: string, toleranceSec = 300) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${raw.toString('utf8')}`).digest('hex');
  const given = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  return given.some((g) => g.length === expected.length && crypto.timingSafeEqual(Buffer.from(g), Buffer.from(expected)));
}
