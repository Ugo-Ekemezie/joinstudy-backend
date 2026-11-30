import logger from '../config/logger';
import { env } from '../config/env';
import { sendMail } from './mailer';
import { reportError } from '../config/sentry';

/**
 * Tells the team when something on our side stops working (a provider refusing our key, an empty bank list),
 * so a participant's support email isn't the first we hear of it. At most one email per problem an hour.
 */
const lastSent = new Map<string, number>();
const HOUR = 3600e3;

export async function opsAlert(key: string, subject: string, text: string) {
  logger.error({ alert: key }, subject);
  reportError(new Error(subject), key);
  const now = Date.now();
  if (now - (lastSent.get(key) || 0) < HOUR) return;
  lastSent.set(key, now);
  try {
    await sendMail({ to: env.REVIEW_INBOX || env.LEADS_INBOX, subject: `[joinStudy setup] ${subject}`, text });
  } catch {
    /* the log above is enough */
  }
}
