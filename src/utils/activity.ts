import { env } from '../config/env';
import logger from '../config/logger';
import { track } from './analytics';
import type { UserType } from './jwt';

/**
 * "Active users", counted properly. `lastLoginAt` only changes when someone signs in, but people stay signed in for
 * weeks, so it undercounts. Instead, the first signed-in request of each day sets `lastSeenAt` and records one
 * "daily active" event (PostHog), whether or not the browser allows analytics. That gives daily, weekly and monthly
 * active users and retention from day one.
 *
 * Cheap: at most one database write per person per day, remembered in memory so most requests do nothing.
 */
const seenToday = new Map<string, string>();
const MAX_REMEMBERED = 50_000;

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** Records today's activity for one account. Resolves true when this was its first activity today. */
export async function recordActivity(id: string, userType: UserType, now = new Date()): Promise<boolean> {
  if (!/^[a-f\d]{24}$/i.test(id)) return false;
  const startOfDay = new Date(`${dayKey(now)}T00:00:00.000Z`);
  const Model: any =
    userType === 'participant'
      ? (await import('../modules/user/models/participant.model')).ParticipantModel
      : (await import('../modules/user/models/researcher.model')).ResearcherModel;
  const r = await Model.updateOne(
    { _id: id, $or: [{ lastSeenAt: { $lt: startOfDay } }, { lastSeenAt: null }] },
    { $set: { lastSeenAt: now } },
    { timestamps: false } // being seen isn't a change to the account
  );
  if (!r.modifiedCount) return false;
  track(id, 'daily active', { user_type: userType });
  return true;
}

/** Called on every signed-in request. Never slows it down or breaks it. Off in tests (they call recordActivity). */
export function markSeen(id: string | undefined, userType: UserType | undefined) {
  if (!id || !userType || env.NODE_ENV === 'test') return;
  const today = dayKey(new Date());
  const key = `${userType}:${id}`;
  if (seenToday.get(key) === today) return;
  if (seenToday.size >= MAX_REMEMBERED) seenToday.clear();
  seenToday.set(key, today);
  recordActivity(id, userType).catch((err) => {
    seenToday.delete(key);
    logger.warn({ err: err?.message }, 'activity not recorded');
  });
}
