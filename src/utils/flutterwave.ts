import crypto from 'crypto';
import AppError from '../error-helpers/appError';
import logger from '../config/logger';
import { env } from '../config/env';

/**
 * Flutterwave's v3 REST API (no SDK needed). Used for researchers' card payments (billing) and for participants'
 * cash-outs (payouts). One account, one secret key, one webhook.
 */

const base = () => env.FLW_BASE_URL.replace(/\/$/, '');

export const flutterwaveReady = () => Boolean(env.FLW_SECRET_KEY);

/** Calls Flutterwave. Throws an AppError with Flutterwave's own message when it says no. */
export async function flw<T = any>(path: string, init: { method?: 'GET' | 'POST'; body?: unknown; query?: Record<string, string | number> } = {}): Promise<T> {
  if (!env.FLW_SECRET_KEY) throw new AppError('Payments aren’t set up yet. Please try again later.', 503, 'flutterwave_unset');
  const qs = init.query ? `?${new URLSearchParams(Object.entries(init.query).map(([k, v]) => [k, String(v)])).toString()}` : '';
  const res = await fetch(`${base()}/v3/${path.replace(/^\//, '')}${qs}`, {
    method: init.method || (init.body ? 'POST' : 'GET'),
    headers: { Authorization: `Bearer ${env.FLW_SECRET_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok || body?.status !== 'success') {
    const message = body?.message || `Flutterwave answered ${res.status}`;
    logger.warn({ path, status: res.status, message }, 'Flutterwave said no');
    throw new AppError(message, res.status >= 500 || !res.status ? 502 : 400, 'flutterwave_error');
  }
  return body as T;
}

/**
 * Flutterwave webhooks carry the secret hash you set in the dashboard, as is, in the verif-hash header.
 * Compared in constant time. Never trust the payload alone: callers re-check with the API.
 */
export function flutterwaveWebhookOk(header: string | undefined) {
  const secret = env.FLW_SECRET_HASH;
  if (!secret || !header) return false;
  const a = Buffer.from(String(header));
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
