import { env } from './env';

/**
 * Money settings are in DEFAULT_CURRENCY. joinStudy used to count in naira, so an old value copied into the live
 * settings (MIN_PAYOUT_AMOUNT=5000) silently becomes $5,000. This lists any amount that looks like naira while the
 * currency is US dollars. Shown at startup and by `npm run check-setup`.
 */
export function moneySettingProblems(): string[] {
  if (env.DEFAULT_CURRENCY.toUpperCase() !== 'USD') return [];
  const limits: [string, string | undefined, number][] = [
    ['MIN_PAYOUT_AMOUNT', env.MIN_PAYOUT_AMOUNT, 100],
    ['MIN_HOURLY_PAY', env.MIN_HOURLY_PAY, 100],
    ['RECOMMENDED_HOURLY_PAY', env.RECOMMENDED_HOURLY_PAY, 200],
    ['REFERRAL_FRIEND_CAP', env.REFERRAL_FRIEND_CAP, 500],
    ['REFERRAL_YEAR_CAP', env.REFERRAL_YEAR_CAP, 5000],
    ['PARTICIPANT_REFERRAL_REWARD', env.PARTICIPANT_REFERRAL_REWARD, 50],
  ];
  return limits
    .filter(([, v, max]) => v != null && v !== '' && Number(v) > max)
    .map(([k, v]) => `${k}=${v} reads as $${Number(v).toLocaleString('en-US')} (amounts are in US dollars; was this a naira value?)`);
}
