import AppError from '../../error-helpers/appError';
import { env } from '../../config/env';

/** Participant Stage 1: kept apart from verification.service so the study code can import it without a cycle. */
export const VERIFY_FIRST: Record<string, string> = {
  review: 'We’re checking your ID. You can take studies once that’s done, usually within 24 hours.',
  checking: 'We’re checking your ID. It usually takes a few minutes.',
  duplicate: 'This account can’t take studies: your ID is already on another joinStudy account. Please use that one.',
  rejected: 'This account can’t take studies. Contact us if you think that’s a mistake.',
};

/** The study gate: called before anyone is let into a study (survey.service checkEligibility). */
export function assertCanTakeStudies(participant: any) {
  // Refer a friend: people on the waitlist can't start studies until there's room in their country.
  if (participant?.access?.status === 'waiting') {
    throw new AppError("You're on the waitlist. We'll email you as soon as there's room for you.", 403, 'on_waitlist');
  }
  if (!env.REQUIRE_PARTICIPANT_VERIFICATION) return;
  const raw = participant?.verification?.status || 'none';
  const status = raw === 'phone' ? 'none' : raw;
  if (status === 'verified') return;
  throw new AppError(VERIFY_FIRST[status] || 'Get verified once to take studies. It takes about 3 minutes.', 403, 'verify_first', { status });
}

