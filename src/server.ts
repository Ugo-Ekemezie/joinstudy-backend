// Error tracking starts first, so it sees startup crashes too (off until SENTRY_DSN is set).
import './config/sentry';
import { moneySettingProblems } from './config/moneyCheck';
import app from './app';
import { connectRedis, logger, env, connectDB } from './config';
import { sendDueReminders } from './modules/run/booking.service';
import { autoApproveDue, sendReviewReminders } from './modules/review/review.service';
import { closeAndSettleDue } from './modules/finish/finish.service';
import { sendStudyAlerts } from './modules/studies/studies.service';
import { expireHolds } from './modules/survey/holds';
import { runWeeklyPayouts, syncPayouts } from './modules/payouts/payouts.service';
import { sweepClosedIdentities } from './modules/account/models';
import { sweepReferrals } from './modules/referrals/referral.service';
import { admitWaiting } from './modules/referrals/waitlist.service';
import { remindUnpublished, syncRecentCardPayments } from './modules/billing/launch.service';

const REMINDER_EVERY_MS = 5 * 60 * 1000;

async function bootstrap() {
  // Money settings that look like naira while the currency is US dollars (e.g. MIN_PAYOUT_AMOUNT=5000 → $5,000).
  for (const problem of moneySettingProblems()) logger.error(`⚠️  Check the settings: ${problem}`);
  try {
    await connectDB();
    connectRedis();


    // Booking reminders (24 hours and 1 hour before). Safe to run on more than one server.
    if (env.NODE_ENV !== 'test') {
      setInterval(() => sendDueReminders().catch((error) => logger.error({ error }, 'Booking reminders failed')), REMINDER_EVERY_MS).unref();
      // Stage 7: approve work nobody decided on in 7 days, and remind researchers 2 days before.
      setInterval(() => {
        autoApproveDue().catch((error) => logger.error({ error }, 'Auto-approve failed'));
        sendReviewReminders().catch((error) => logger.error({ error }, 'Review reminders failed'));
        // Stage 8: close full or past-date studies, and settle the money of finished ones.
        closeAndSettleDue().catch((error) => logger.error({ error }, 'Closing and settling failed'));
        // Participant Stage 4: free the places of people whose time ran out.
        expireHolds().catch((error) => logger.error({ error }, 'Expiring holds failed'));
        // Participant Stage 6: the weekly payout run (Fridays 20:00 UTC by default; does nothing the rest of the week),
        // then how each cash-out is doing with Flutterwave.
        runWeeklyPayouts()
          .catch((error) => logger.error({ error }, 'Weekly payouts failed'))
          .then(() => syncPayouts())
          .catch((error) => logger.error({ error }, 'Payout sync failed'));
        // Card payments whose webhook never came (and refunds of payments made on a replaced checkout).
        syncRecentCardPayments().catch((error) => logger.error({ error }, 'Card payment sync failed'));
        // Paid but not published after 2 days: one reminder.
        remindUnpublished().catch((error) => logger.error({ error }, 'Publish reminders failed'));
      }, REMINDER_EVERY_MS).unref();
      // Participant Stage 3: "A new study fits you" emails, at most one a day per person.
      setInterval(() => sweepClosedIdentities().catch((error) => logger.error({ error }, 'Sweeping closed-account codes failed')), 60 * 60 * 1000).unref();
      setInterval(() => sendStudyAlerts().catch((error) => logger.error({ error }, 'Study alerts failed')), 60 * 60 * 1000).unref();
      // Refer a friend: rewards and expiry reminders, and letting people in from the participant waitlist.
      setInterval(() => {
        sweepReferrals().catch((error) => logger.error({ error }, 'Referral sweep failed'));
        admitWaiting().catch((error) => logger.error({ error }, 'Waitlist admission failed'));
      }, 60 * 60 * 1000).unref();
    }

    app.listen(env.PORT, () => {
      logger.info(`🚀 Server running on port ${env.PORT}`);
    });
  } catch (error) {
    logger.error({error}, '❌ Failed to start server');
    process.exit(1);
  }
}

bootstrap();


