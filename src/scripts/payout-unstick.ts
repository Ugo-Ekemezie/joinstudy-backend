/**
 * Participant Stage 6: a cash-out we couldn't confirm was sent (the weekly payout emailed its reference).
 * Look it up in Flutterwave → Transfers first, then:
 *   npm run payout-unstick -- sent JS-PO-000123-ab12      it went out
 *   npm run payout-unstick -- requeue JS-PO-000123-ab12   it didn't: send it in the next run
 *   npm run payout-unstick -- fail JS-PO-000123-ab12      give the money back to the participant
 */
import { connectDB, disconnectDB } from '../config/database';
import { unstickPayout } from '../modules/payouts/payouts.service';

const [decision, reference] = process.argv.slice(2);
if (!['sent', 'requeue', 'fail'].includes(decision) || !reference) {
  console.log('Usage: npm run payout-unstick -- sent|requeue|fail <reference>');
  process.exit(1);
}
connectDB()
  .then(() => unstickPayout(reference, decision as 'sent' | 'requeue' | 'fail'))
  .then((r) => console.log(`${reference}: ${r}`))
  .then(() => disconnectDB())
  .catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
