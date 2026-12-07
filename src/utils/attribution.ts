import { z } from 'zod';

/**
 * Where a new account came from (first touch): the browser remembers the first link someone arrived by (campaign
 * tags, the site that sent them, the page they landed on) and sends it with the signup. Stored on the account, so
 * "where do our signups come from?" can always be answered, even if the analytics tool changes.
 *
 * Kept small and anonymous: the referring site's host only (never its full address), no personal data.
 */
const short = (n: number) => z.string().trim().max(n).optional();

export const acquisitionSchema = z
  .object({
    source: short(100), // utm_source
    medium: short(100), // utm_medium
    campaign: short(150), // utm_campaign
    term: short(150), // utm_term
    content: short(150), // utm_content
    referrer: short(500), // document.referrer (we keep only its host)
    landingPath: short(300), // the first page they opened on joinstudy.io
    clickId: z.enum(['gclid', 'fbclid', 'ttclid', 'li_fat_id', 'msclkid']).optional(), // a paid-ad click (which network only)
    firstSeenAt: z.coerce.date().optional(),
  })
  .partial()
  .optional();

export type Acquisition = z.infer<typeof acquisitionSchema>;

export const CHANNELS = ['referral', 'paid', 'search', 'ai', 'social', 'messaging', 'email', 'other-site', 'direct', 'unknown'] as const;
export type Channel = (typeof CHANNELS)[number];

const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|ecosia|yandex|baidu|brave|startpage|qwant)\./;
const AI = /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com|perplexity\.ai|claude\.ai|gemini\.google\.com|copilot\.microsoft\.com|you\.com|phind\.com|deepseek\.com|meta\.ai)$/;
const SOCIAL = /(^|\.)(facebook\.com|fb\.com|m\.facebook\.com|l\.facebook\.com|lm\.facebook\.com|instagram\.com|l\.instagram\.com|t\.co|x\.com|twitter\.com|linkedin\.com|lnkd\.in|tiktok\.com|youtube\.com|youtu\.be|reddit\.com|threads\.net|pinterest\.com|snapchat\.com|nairaland\.com|quora\.com)$/;
const MESSAGING = /(^|\.)(whatsapp\.com|wa\.me|web\.whatsapp\.com|telegram\.org|t\.me|messenger\.com|discord\.com|slack\.com)$/;
const EMAIL = /(^|\.)(mail\.google\.com|outlook\.live\.com|outlook\.office\.com|mail\.yahoo\.com|mail\.proton\.me)$/;
const OWN = /(^|\.)joinstudy\.(io|co)$/;

/** The host of a referring address, or undefined for none or our own site. */
export function referrerHost(raw?: string) {
  if (!raw) return undefined;
  try {
    const h = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, '');
    return OWN.test(h) ? undefined : h.slice(0, 120);
  } catch {
    return undefined;
  }
}

/** One channel for reports: referral, paid, search, AI assistant, social, messaging, email, another site, direct. */
export function channelOf(a: Acquisition | undefined, referred: boolean): Channel {
  if (referred) return 'referral';
  if (!a || !Object.keys(a).length) return 'unknown';
  const medium = (a.medium || '').toLowerCase();
  const source = (a.source || '').toLowerCase();
  const host = referrerHost(a.referrer) || '';
  if (a.clickId || /^(cpc|ppc|paid|paidsocial|paid-social|display|ads?)$/.test(medium)) return 'paid';
  if (medium === 'email' || medium === 'newsletter' || EMAIL.test(host)) return 'email';
  if (/whatsapp|telegram|sms/.test(source) || medium === 'messaging' || MESSAGING.test(host)) return 'messaging';
  if (/chatgpt|openai|perplexity|claude|gemini|copilot/.test(source) || AI.test(host)) return 'ai';
  if (medium === 'social' || /facebook|instagram|linkedin|twitter|^x$|tiktok|youtube/.test(source) || SOCIAL.test(host)) return 'social';
  if (medium === 'organic' || SEARCH.test(host)) return 'search';
  if (host) return 'other-site';
  if (source) return 'other-site';
  return 'direct';
}

/** What is stored on the account: the cleaned first touch plus its channel. */
export function toAcquisition(a: Acquisition | undefined, referred: boolean) {
  const cleaned = a ? { ...a, referrer: referrerHost(a.referrer) } : undefined;
  return { ...(cleaned || {}), channel: channelOf(a, referred) };
}

/** Mongoose shape, shared by participant and researcher accounts. */
export const acquisitionField = {
  channel: { type: String, enum: CHANNELS, index: true },
  source: String,
  medium: String,
  campaign: String,
  term: String,
  content: String,
  referrer: String,
  landingPath: String,
  clickId: String,
  firstSeenAt: Date,
};
