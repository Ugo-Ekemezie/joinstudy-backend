
import 'dotenv/config';
import { z } from 'zod';

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) =>
      v === undefined || v === ''
        ? fallback
        : ['1', 'true', 'yes'].includes(v.toLowerCase())
    );

/** https://joinstudy.io → [https://joinstudy.io, https://www.joinstudy.io] (and the other way round). */
function siteOrigins(url: string) {
  try {
    const u = new URL(url);
    const bare = u.hostname.replace(/^www\./, '');
    return [`${u.protocol}//${bare}`, `${u.protocol}//www.${bare}`];
  } catch {
    return [];
  }
}

const envSchema = z.object({
  // Server
  PORT: z.string().default('5000'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Database
  MONGO_URI: z.string(),

  // Authentication
  JWT_SECRET: z.string(),
  JWT_REFRESH_SECRET: z.string().optional(),
  ACCESS_TOKEN_TTL: z.string().default('1h'),
  REFRESH_TOKEN_TTL: z.string().default('28d'),
  SESSION_IDLE_MINUTES: z.string().default('20'),

  // Redis
  REDIS_URL: z.string().optional(),

  // Frontend and CORS
  FRONTEND_URL: z.string().default('http://localhost:5173'),
  CORS_ORIGINS: z.string().optional(),

  // Email
  REQUIRE_EMAIL_VERIFICATION: bool(true),
  LEADS_INBOX: z.string().default('hello@joinstudy.io'),

  // Firebase
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),

  // Business rules
  PLATFORM_FEE_RATE: z.string().default('0.22'),
  ACADEMIC_FEE_RATE: z.string().default('0.18'),
  ACADEMIC_DOMAINS: z.string().optional(),
  MIN_PAYOUT_AMOUNT: z.string().default('5'),
  MIN_HOURLY_PAY: z.string().optional(),
  RECOMMENDED_HOURLY_PAY: z.string().optional(),
  DEFAULT_CURRENCY: z.string().default('USD'),

  // Participant Stage 1
  PARTICIPANT_COUNTRIES: z.string().default('Nigeria,Ghana,Kenya'),
  TURNSTILE_SECRET: z.string().optional(),
  REQUIRE_PARTICIPANT_VERIFICATION: bool(true),

  // Identity checks: Didit only (NIN with NIMC for Nigerians; ID + selfie elsewhere). Termii, Smile ID and Prembly
  // were removed; their old settings can be deleted from the server.
  VERIFY_PROVIDER: z.string().default('didit'),

  // Secret for the one-way codes of ID numbers and payout accounts (name kept from the old phone step).
  PHONE_HASH_SECRET: z.string().optional(),

  // Participant Stage 2 - LinkedIn
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  AI_EVALUATION_SELF_SERVE: z.string().optional(),

  // Brevo
  BREVO_API_KEY: z.string(),
  MAIL_FROM: z.string().default('joinStudy <hello@joinstudy.io>'),
  APP_NAME: z.string(),
  
  EMAIL_LOGO_URL: z.string().default('https://joinstudy.io/email-header.png'),
  // PAYMENT
  PAYMENT_PROVIDER: z.string().default('flutterwave'),

  // Stage 5 - Stripe payments
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),

  // Invoices and study reviews
  INVOICE_BANK_DETAILS: z.string().optional(),
  REVIEW_INBOX: z.string().optional(),
  // The admin dashboard (/admin): who can sign in, comma-separated. Empty = nobody.
  ADMIN_EMAILS: z.string().optional(),
  // Product analytics (PostHog). Empty = off. The project API key (phc_…) and the region's host.
  POSTHOG_KEY: z.string().optional(),
  POSTHOG_HOST: z.string().optional(),
  REVIEW_BEFORE_PUBLISH: bool(false),

  // Participant Stage 7 - Support
  SUPPORT_INBOX: z.string().optional(),
  TRUST_INBOX: z.string().optional(),

  // Participant Stage 6 - Payouts
  PAYOUT_PROVIDER: z.enum(['flutterwave', 'test']).default('flutterwave'),
  PAYOUT_DAY: z.string().default('5'),
  PAYOUT_HOUR: z.string().default('20'),
  PAYOUT_MODE: z.enum(['auto', 'request']).default('auto'),
  PAYOUT_COUNTRIES: z.string().default('Nigeria'),
  PAYOUT_ENCRYPTION_KEY: z.string().optional(),

  // Researcher referrals
  REFERRALS: bool(true),
  REFERRAL_SHARE: z.string().default('0.25'),
  REFERRAL_WINDOW_DAYS: z.string().default('90'),
  REFERRAL_FRIEND_CAP: z.string().default('25'),
  REFERRAL_YEAR_CAP: z.string().default('250'),
  REFERRAL_CREDIT_MONTHS: z.string().default('12'),

  // Participant waitlist
  PARTICIPANT_WAITLIST: bool(true),
  WAITLIST_MIN_SEATS: z.string().default('300'),
  WAITLIST_PLACES_FACTOR: z.string().default('3'),
  PARTICIPANT_REFERRAL_REWARD: z.string().default('0'),
  PARTICIPANT_REFERRAL_STUDIES: z.string().default('3'),

  // Flutterwave
  FLW_SECRET_KEY: z.string(),
  FLW_SECRET_HASH: z.string(),
  FLW_BASE_URL: z.string(),
  FLW_PAYOUT_DEBIT_CURRENCY: z.string().default('USD'),

  // DIDIT SECTION
  DIDIT_API_KEY: z.string(),
  DIDIT_WORKFLOW_ID: z.string(),
  DIDIT_WEBHOOK_SECRET: z.string(),
  DIDIT_BASE_URL: z.string(),
  DIDIT_WORKFLOW_NIN: z.string().optional(),
});

export const env = envSchema.parse(process.env);

/**
 * A pay setting: the set value (0 = none), or the US-dollar default
 * when unset and the currency is USD.
 */
export function hourlyPay(
  raw: string | undefined,
  currency: string,
  usdDefault: number
) {
  if (raw != null && raw.trim() !== '') {
    return Number(raw) > 0 ? Number(raw) : null;
  }

  return currency.toUpperCase() === 'USD' ? usdDefault : null;
}

export const config = {
  adminEmails: (env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  refreshSecret: env.JWT_REFRESH_SECRET || `${env.JWT_SECRET}.refresh`,

  platformFeeRate: Number(env.PLATFORM_FEE_RATE),
  academicFeeRate: Number(env.ACADEMIC_FEE_RATE),

  extraAcademicDomains: (env.ACADEMIC_DOMAINS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),

  minPayoutAmount: Number(env.MIN_PAYOUT_AMOUNT),

  minHourlyPay: hourlyPay(
    env.MIN_HOURLY_PAY,
    env.DEFAULT_CURRENCY,
    4
  ),

  recommendedHourlyPay: hourlyPay(
    env.RECOMMENDED_HOURLY_PAY,
    env.DEFAULT_CURRENCY,
    8
  ),

  // Browsers allowed to call the API: CORS_ORIGINS, plus the site itself (FRONTEND_URL) with and without www, so
  // moving between https://joinstudy.io and https://www.joinstudy.io can never lock the site out of its own API.
  corsOrigins: [
    ...new Set(
      [...(env.CORS_ORIGINS || '').split(','), ...(env.NODE_ENV === 'production' ? siteOrigins(env.FRONTEND_URL) : [])]
        .map((s) => s.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    ),
  ],

  participantCountries: env.PARTICIPANT_COUNTRIES
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  phoneHashSecret:
    env.PHONE_HASH_SECRET || `${env.JWT_SECRET}.phone`,

  payoutKey:
    env.PAYOUT_ENCRYPTION_KEY || `${env.JWT_SECRET}.payout`,

  payoutDay: Math.min(
    6,
    Math.max(0, Number(env.PAYOUT_DAY) || 0)
  ),
  payoutProvider: env.PAYOUT_PROVIDER,

  payoutHour: Math.min(
    23,
    Math.max(0, Number(env.PAYOUT_HOUR) || 0)
  ),

  payoutCountries: env.PAYOUT_COUNTRIES
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean),

  idleMinutes: Math.max(
    0,
    Number(env.SESSION_IDLE_MINUTES) || 0
  ),

  reviewBeforePublish: env.REVIEW_BEFORE_PUBLISH,

  referrals: {
    on: env.REFERRALS,
    share: Number(env.REFERRAL_SHARE),
    windowDays: Number(env.REFERRAL_WINDOW_DAYS),
    friendCap: Number(env.REFERRAL_FRIEND_CAP),
    yearCap: Number(env.REFERRAL_YEAR_CAP),
    creditMonths: Number(env.REFERRAL_CREDIT_MONTHS),
    participantReward: Math.max(
      0,
      Number(env.PARTICIPANT_REFERRAL_REWARD) || 0
    ),
    participantStudies: Math.max(
      1,
      Number(env.PARTICIPANT_REFERRAL_STUDIES) || 3
    ),
  },

  waitlist: {
    on: env.PARTICIPANT_WAITLIST,
    minSeats: Math.max(
      0,
      Number(env.WAITLIST_MIN_SEATS) || 0
    ),
    factor: Math.max(
      0,
      Number(env.WAITLIST_PLACES_FACTOR) || 0
    ),
  },
};
