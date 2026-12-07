import type { Schema } from 'mongoose';
import { env } from '../config/env';
import logger from '../config/logger';

/**
 * Product analytics (PostHog), from the server: the milestones that matter, recorded whether or not the person's
 * browser allows analytics, because they happen here (signed up, verified, started a study, paid…).
 *
 * - Off unless POSTHOG_KEY is set, and always off in tests.
 * - Never blocks or breaks a request: events are sent in the background, and failures are only logged.
 * - Identifies people by their joinStudy account id only. Never send names, emails, phone numbers, ID or bank details.
 */
type Props = Record<string, string | number | boolean | null | undefined | string[]>;

const on = () => Boolean(env.POSTHOG_KEY) && env.NODE_ENV !== 'test';
const host = () => (env.POSTHOG_HOST || 'https://eu.i.posthog.com').replace(/\/$/, '');

/** Records one event for a person. `set` updates their person properties (country, signup channel…). */
export function track(distinctId: unknown, event: string, properties: Props = {}, set?: Props) {
  if (!on() || !distinctId) return;
  const body = {
    api_key: env.POSTHOG_KEY,
    event,
    distinct_id: String(distinctId),
    timestamp: new Date().toISOString(),
    properties: { ...clean(properties), $lib: 'joinstudy-api', ...(set ? { $set: clean(set) } : {}) },
  };
  void fetch(`${host()}/capture/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) }).catch((err) => {
    logger.warn({ err: err?.message, event }, 'analytics event not sent');
  });
}

const clean = (p: Props) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== ''));

/** A field on a document, by dotted path (verification.status). */
const at = (doc: any, path: string) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);

export type Milestone = {
  event: string;
  /** Fires when the document is first created… */
  created?: boolean;
  /** …or when this field changes to one of these values (or to any truthy value when `to` is left out). */
  path?: string;
  to?: unknown[];
  props?: (doc: any) => Props;
  set?: (doc: any) => Props;
};

/**
 * Records milestones when documents are saved: created, or a field moving to a new value (a participant's
 * verification becoming "verified", a study becoming "published"). Call it on a schema BEFORE `model()`.
 * Saves done with updateOne/updateMany don't pass through here; record those with `track` where they happen.
 */
export function trackMilestones(schema: Schema, distinct: (doc: any) => unknown, milestones: Milestone[]) {
  const watched = [...new Set(milestones.map((m) => m.path).filter(Boolean) as string[])];
  schema.post('init', function (doc: any) {
    doc.$locals.before = Object.fromEntries(watched.map((p) => [p, at(doc, p)]));
  });
  schema.pre('save', function (this: any) {
    this.$locals.wasNew = this.isNew;
  });
  schema.post('save', function (doc: any) {
    if (!on()) return;
    try {
      const before = doc.$locals.before || {};
      for (const m of milestones) {
        let fire = false;
        if (m.created) fire = Boolean(doc.$locals.wasNew);
        else if (m.path) {
          const now = at(doc, m.path);
          const was = doc.$locals.wasNew ? undefined : before[m.path];
          fire = now !== was && (m.to ? m.to.includes(now) : Boolean(now) && !was);
        }
        if (fire) track(distinct(doc), m.event, m.props?.(doc) ?? {}, m.set?.(doc));
      }
      doc.$locals.before = Object.fromEntries(watched.map((p) => [p, at(doc, p)]));
    } catch (err: any) {
      logger.warn({ err: err?.message }, 'analytics milestone skipped');
    }
  });
}

/** The person properties every signup carries: where they came from, so funnels can be split by channel. */
export function signupProps(doc: any, userType: 'participant' | 'researcher'): Props {
  const a = doc.acquisition || {};
  return {
    user_type: userType,
    country: doc.country,
    signup_platform: doc.signupPlatform,
    signup_channel: a.channel || 'unknown',
    signup_source: a.source,
    signup_medium: a.medium,
    signup_campaign: a.campaign,
    signup_referrer: a.referrer,
    signup_landing: a.landingPath,
    heard_from: doc.heardFrom,
    referred: Boolean(doc.referredBy),
  };
}
