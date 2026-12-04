/**
 * Checks the live settings for NIN checks (Didit), bank lists and payouts (Flutterwave) and money amounts, without
 * printing any secret and without paying for a check. Run it on the server, with the server's settings:
 *
 *   npm run check-setup
 *
 * Didit: sends a deliberately invalid NIN. Didit refuses it before asking NIMC, so it's free. A 400 means the key
 * may run NIN checks; a 401/403 says why it can't (no credit, the NIMC check not switched on, the key's access).
 */
import { env, config } from '../config/env';
import { moneySettingProblems } from '../config/moneyCheck';

let problems = 0;
const ok = (m: string) => console.log(`  ok    ${m}`);
const bad = (m: string) => {
  console.log(`  FIX   ${m}`);
  problems++;
};
const note = (m: string) => console.log(`  note  ${m}`);

async function json(res: Response) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function didit() {
  console.log('\nNIN checks (Didit):');
  if (env.VERIFY_PROVIDER !== 'didit') bad(`VERIFY_PROVIDER is "${env.VERIFY_PROVIDER}"; set it to didit.`);
  if (!env.DIDIT_API_KEY) return bad('DIDIT_API_KEY is empty (Didit console → Developers → API keys).');
  const base = env.DIDIT_BASE_URL.replace(/\/$/, '');
  const form = new FormData();
  form.set('issuing_state', 'NGA');
  form.set('services', 'nga_national_id');
  form.set('first_name', 'Check');
  form.set('last_name', 'Setup');
  form.set('national_id', '1'); // not 11 digits: refused before NIMC is asked, so not billed
  const res = await fetch(`${base}/v3/database-validation/`, { method: 'POST', headers: { 'x-api-key': env.DIDIT_API_KEY, Accept: 'application/json' }, body: form });
  const body: any = await json(res);
  const reason = String(body?.detail || body?.message || JSON.stringify(body) || '').slice(0, 300);
  if (res.status === 400 || res.status === 200) ok('Didit accepts the key for NIN checks (test request refused for its format, as intended; not billed).');
  else if (res.status === 401) bad(`Didit doesn't accept DIDIT_API_KEY (401): ${reason}. Copy the key again from the live application.`);
  else if (res.status === 403 || res.status === 402)
    bad(`Didit refuses NIN checks (${res.status}): ${reason}. Check Billing (credit), ask Didit support to switch on "Database Validation → Nigeria National ID (NIMC)" for the live application, and check the key's access.`);
  else bad(`Didit answered ${res.status}: ${reason}`);
  const bal = await fetch(`${base}/v3/billing/balance/`, { headers: { 'x-api-key': env.DIDIT_API_KEY, Accept: 'application/json' } }).catch(() => null);
  if (bal?.ok) note(`Didit balance: ${JSON.stringify(await json(bal)).slice(0, 200)}`);
  if (!env.DIDIT_WEBHOOK_SECRET) bad('DIDIT_WEBHOOK_SECRET is empty: selfie results (for NINs that look off) can’t arrive.');
  if (!env.DIDIT_WORKFLOW_NIN) note('DIDIT_WORKFLOW_NIN is empty: a NIN that looks off gets the ID + selfie workflow instead. Set it for the NIMC photo match.');
  if (!env.DIDIT_WORKFLOW_ID) bad('DIDIT_WORKFLOW_ID is empty: participants outside Nigeria can’t verify.');
}

async function flutterwave() {
  console.log('\nPayments, bank lists and payouts (Flutterwave):');
  if (env.PAYMENT_PROVIDER !== 'flutterwave') note(`PAYMENT_PROVIDER is "${env.PAYMENT_PROVIDER}".`);
  if (env.PAYOUT_PROVIDER !== 'flutterwave') bad(`PAYOUT_PROVIDER is "${env.PAYOUT_PROVIDER}"; set it to flutterwave.`);
  const key = env.FLW_SECRET_KEY;
  if (!key) return bad('FLW_SECRET_KEY is empty (Flutterwave → Settings → API keys → Secret key).');
  if (/_TEST/i.test(key) && env.NODE_ENV === 'production') bad('FLW_SECRET_KEY is a TEST key on the live server: real banks and cards won’t work. Use the live secret key.');
  else ok(`FLW_SECRET_KEY is set (${/_TEST/i.test(key) ? 'test' : 'live'}).`);
  if (!env.FLW_SECRET_HASH) bad('FLW_SECRET_HASH is empty: Flutterwave webhooks will be refused.');
  const base = env.FLW_BASE_URL.replace(/\/$/, '');
  const h = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  const banks = await fetch(`${base}/v3/banks/NG`, { headers: h });
  const b: any = await json(banks);
  if (banks.ok && Array.isArray(b?.data) && b.data.length) ok(`Nigerian bank list loads (${b.data.length} banks).`);
  else bad(`The Nigerian bank list doesn't load (${banks.status}): ${String(b?.message || '').slice(0, 200)}. Participants can't add a bank until this works.`);
  const debit = env.FLW_PAYOUT_DEBIT_CURRENCY.toUpperCase();
  const bal = await fetch(`${base}/v3/balances/${debit}`, { headers: h });
  const bb: any = await json(bal);
  if (bal.ok) note(`Flutterwave ${debit} balance: ${bb?.data?.available_balance ?? '?'} (payouts come from it; fees from the NGN balance).`);
  else bad(`Can't read the Flutterwave ${debit} balance (${bal.status}): ${String(bb?.message || '').slice(0, 200)}.`);
}

function money() {
  console.log('\nMoney settings:');
  console.log(`  currency ${env.DEFAULT_CURRENCY}; payout minimum ${config.minPayoutAmount}; payouts ${env.PAYOUT_MODE}, day ${env.PAYOUT_DAY} at ${env.PAYOUT_HOUR}:00 UTC, to ${env.PAYOUT_COUNTRIES}`);
  const p = moneySettingProblems();
  if (!p.length) ok('Amounts look like US dollars.');
  for (const x of p) bad(x);
}

function team() {
  console.log('\nAdmin dashboard and sign-ins:');
  if (!config.adminEmails.length) bad('ADMIN_EMAILS is empty: nobody can sign in to the admin dashboard (joinstudy.io/admin).');
  else ok(`Admin dashboard: ${config.adminEmails.length} email(s) can sign in.`);
  if (!env.LINKEDIN_CLIENT_ID) note('LINKEDIN_CLIENT_ID is empty: "Connect LinkedIn" and LinkedIn-only studies are hidden until it is set.');
  else ok('LinkedIn sign-in is set up.');
}

async function main() {
  console.log(`joinStudy setup check (${env.NODE_ENV})`);
  money();
  team();
  await didit().catch((e) => bad(`Couldn't reach Didit: ${e?.message || e}`));
  await flutterwave().catch((e) => bad(`Couldn't reach Flutterwave: ${e?.message || e}`));
  console.log(problems ? `\n${problems} thing(s) to fix.` : '\nAll good.');
  process.exit(problems ? 1 : 0);
}
main();
