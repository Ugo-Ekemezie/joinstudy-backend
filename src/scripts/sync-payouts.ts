/**
 * Participant Stage 6: runs this week's payout if it's due (or a failed one is ready to retry), then asks Flutterwave
 * about every cash-out on its way. The server does both every 5 minutes; this is for doing it now.
 */
import { connectDB, disconnectDB } from '../config/database';
import { runWeeklyPayouts, syncPayouts } from '../modules/payouts/payouts.service';

connectDB()
  .then(async () => {
    const run = await runWeeklyPayouts();
    if (run.ran) console.log(`Weekly payout: ${run.count} sent${'error' in run && run.error ? ` (failed: ${run.error})` : ''}`);
    return syncPayouts();
  })
  .then((r) => console.log(`Confirmed sent: ${r.sent}`))
  .then(() => disconnectDB())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
