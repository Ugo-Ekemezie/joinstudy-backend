import {it, expect} from 'vitest'
import request from 'supertest';
import mongoose from 'mongoose';
import crypto from 'crypto';
import http from 'http';
import app from '../../src/app';
import { connectDB } from '../../src/config/database';
import { config, env } from '../../src/config/env';
import { outbox } from '../../src/utils/mailer';
import { signAccessToken } from '../../src/utils/jwt';
import { FundingModel } from '../../src/modules/billing/funding.model';
import { SurveyModel } from '../../src/modules/survey/survey.model';
import { ParticipantModel } from '../../src/modules/user/models/participant.model';
import { TransactionModel } from '../../src/modules/wallet/transaction.model';
import { PayoutBatchModel } from '../../src/modules/payouts/quote.model';
import { nextPayoutAt, runWeeklyPayouts } from '../../src/modules/payouts/payouts.service';
import { clearBankCache } from '../../src/modules/payouts/provider';

/**
 * The real Flutterwave and Didit code paths, end to end through the API, against a stand-in server that answers
 * like Flutterwave's v3 API and Didit's v3 API. Covers: the hosted checkout, the webhook (secret hash) and the
 * re-check with Flutterwave; the weekly bulk transfer from the USD balance and its transfer webhook; and a Didit
 * NIN check confirmed by a signed webhook.
 */
const api = request(app);
const lastMail = (to: string, re: RegExp) => [...outbox].reverse().find((m) => m.to.includes(to) && re.test(m.subject));
type Auth = { Authorization: string };

// ---- The stand-in Flutterwave + Didit ----
const calls: { method: string; path: string; body: any; headers: http.IncomingHttpHeaders }[] = [];
const charges = new Map<string, { status: string; amount: number; currency: string }>(); // tx_ref → what the card paid
const transfers = new Map<string, { id: number; reference: string; status: string }>();
const decisions = new Map<string, any>();
const nimc = new Map<string, { first: string; last: string; dob: string }>(); // NIN → the NIMC record
const refuse = { didit: false, banks: false }; // pretend our Didit or Flutterwave setup is wrong
let fake: http.Server;
let base = '';

function startFake() {
  return new Promise<string>((resolve) => {
    fake = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const url = new URL(req.url!, 'http://x');
        const multipart = String(req.headers['content-type'] || '').startsWith('multipart/form-data');
        const body = multipart ? Object.fromEntries([...raw.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)\r\n/g)].map((m) => [m[1], m[2]])) : raw ? JSON.parse(raw) : null;
        calls.push({ method: req.method!, path: url.pathname, body, headers: req.headers });
        const send = (code: number, json: unknown) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(json));
        };
        const ok = (data: unknown, meta?: unknown) => send(200, { status: 'success', message: 'ok', data, ...(meta ? { meta } : {}) });
        const p = url.pathname;
        // Flutterwave
        if (p.startsWith('/v3/') && !p.startsWith('/v3/session') && !p.startsWith('/v3/database-validation')) {
          if (req.headers.authorization !== 'Bearer FLWSECK_TEST-fake') return send(401, { status: 'error', message: 'Invalid authorization key' });
          if (p === '/v3/payments' && req.method === 'POST') return ok({ link: `https://checkout.flutterwave.com/v3/hosted/pay/${body.tx_ref}` });
          if (p === '/v3/payments/link/disable') return ok(true);
          if (p === '/v3/transactions/verify_by_reference') {
            const c = charges.get(url.searchParams.get('tx_ref')!);
            if (!c) return send(400, { status: 'error', message: 'No transaction was found for this id' });
            return ok({ id: 9001, tx_ref: url.searchParams.get('tx_ref'), status: c.status, amount: c.amount, currency: c.currency, card: { last_4digits: '4081', type: 'VISA' } });
          }
          if (/^\/v3\/transactions\/\d+\/refund$/.test(p)) return ok({ id: 1, status: 'completed' });
          if (p === '/v3/banks/NG' && refuse.banks) return send(401, { status: 'error', message: 'Invalid authorization key' });
          if (p === '/v3/banks/NG') return ok([{ id: 1, code: '058', name: 'GTBank' }, { id: 2, code: '044', name: 'Access Bank' }]);
          if (p === '/v3/accounts/resolve') return body.account_number.endsWith('00') ? send(400, { status: 'error', message: 'Sorry, that account number is invalid' }) : ok({ account_number: body.account_number, account_name: 'EZE AMAKA CHIOMA' });
          if (p === '/v3/transfers/rates') return ok({ rate: 1550, source: { currency: url.searchParams.get('source_currency'), amount: 1000 / 1550 }, destination: { currency: url.searchParams.get('destination_currency'), amount: 1000 } });
          if (p === '/v3/balances/USD') return ok({ currency: 'USD', available_balance: 5000, ledger_balance: 5000 });
          if (p === '/v3/bulk-transfers') {
            for (const item of body.bulk_data) transfers.set(item.reference, { id: 7000 + transfers.size, reference: item.reference, status: 'NEW' });
            return ok({ id: 555, created_at: new Date().toISOString(), approver: 'N/A' });
          }
          if (p === '/v3/transfers' && url.searchParams.get('batch_id') === '555') return ok([...transfers.values()].map((t) => ({ ...t, complete_message: t.status === 'FAILED' ? 'Account closed' : '' })), { page_info: { total: transfers.size, current_page: 1, total_pages: 1 } });
          const t = p.match(/^\/v3\/transfers\/(\d+)$/);
          if (t) {
            const found = [...transfers.values()].find((x) => x.id === Number(t[1]));
            return found ? ok(found) : send(404, { status: 'error', message: 'Transfer not found' });
          }
          return send(404, { status: 'error', message: `No fake for ${p}` });
        }
        // Didit
        if (req.headers['x-api-key'] !== 'didit-fake-key') return send(403, { detail: 'Invalid API key' });
        if (p === '/v3/database-validation/' && req.method === 'POST' && refuse.didit) return send(403, { detail: 'Insufficient credits.' });
        if (p === '/v3/database-validation/' && req.method === 'POST') {
          const rec = nimc.get(body.national_id);
          if (!rec) return send(200, { request_id: 'r1', database_validation: { status: 'Declined', issuing_state: 'NGA', match_type: 'no_match', validations: [{ service_id: 'nga_national_id', outcome_code: 'NO_MATCH', source_data: { name_match_score: '0.000' }, validation: {} }] } });
          const nameOk = rec.first === body.first_name.toUpperCase() && rec.last === body.last_name.toUpperCase();
          return send(200, {
            request_id: 'r2',
            database_validation: {
              status: 'Approved',
              issuing_state: 'NGA',
              match_type: nameOk ? 'full_match' : 'partial_match',
              validations: [{ service_id: 'nga_national_id', outcome_code: 'MATCH', source_data: { identification_number: body.national_id, first_name: rec.first, last_name: rec.last, middle_name: 'ADA', date_of_birth: rec.dob }, validation: { full_name: nameOk ? 'full_match' : 'partial_match', identification_number: 'full_match' } }],
            },
          });
        }
        if (p === '/v3/session/' && req.method === 'POST') return send(201, { session_id: `sess-${body.vendor_data}`, url: `https://verify.didit.me/session/sess-${body.vendor_data}`, status: 'Not Started', vendor_data: body.vendor_data, workflow_id: body.workflow_id });
        const d = p.match(/^\/v3\/session\/([^/]+)\/decision\/$/);
        if (d) return decisions.has(d[1]) ? send(200, decisions.get(d[1])) : send(404, { detail: 'Not found.' });
        send(404, { detail: 'Not found.' });
      });
    });
    fake.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(fake.address() as any).port}`));
  });
}

const saved: Record<string, unknown> = {};
const set = (k: keyof typeof env, v: unknown) => {
  saved[k] = env[k];
  (env as any)[k] = v;
};

beforeAll(async () => {
  base = await startFake();
  set('PAYMENT_PROVIDER', 'flutterwave');
  set('PAYOUT_PROVIDER', 'flutterwave');
  set('PAYOUT_MODE', 'auto');
  set('FLW_SECRET_KEY', 'FLWSECK_TEST-fake');
  set('FLW_SECRET_HASH', 'a-long-random-secret-hash');
  set('FLW_BASE_URL', base);
  set('FLW_PAYOUT_DEBIT_CURRENCY', 'USD');
  set('VERIFY_PROVIDER', 'didit');
  set('DIDIT_API_KEY', 'didit-fake-key');
  set('DIDIT_WEBHOOK_SECRET', 'didit-webhook-secret');
  set('DIDIT_BASE_URL', base);
  set('DIDIT_WORKFLOW_NIN', 'wf-nin');
  set('DIDIT_WORKFLOW_ID', 'wf-id');
  set('REQUIRE_PARTICIPANT_VERIFICATION', true);
  await connectDB(process.env.MONGO_URI!.replace(/\/[^/]*$/, '/joinstudy_live_providers_test'));
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
});
afterAll(async () => {
  Object.assign(env, saved);
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await new Promise((r) => fake.close(r));
});

async function researcher(email: string): Promise<Auth> {
  await api.post('/api/researchers/auth/register').send({ fullName: 'Jane Smith', email, password: 'research-pass-1' }).expect(201);
  const url = new URL(lastMail(email, /verify/i)!.text.match(/https?:\/\/\S+/)![0]);
  const res = await api.get('/api/researchers/auth/verify-email').query({ email, token: url.searchParams.get('token') }).expect(200);
  const auth = { Authorization: `Bearer ${res.body.data.accessToken}` };
  await api.put('/api/researchers/me/profile').set(auth).send({ organizationType: 'university', organizationName: 'University of Oxford', country: 'United Kingdom' }).expect(200);
  return auth;
}
async function draft(auth: Auth, title: string) {
  const s = await api.post('/api/surveys/start').set(auth).send({ method: 'survey' }).expect(201);
  const id = s.body.data.surveyId as string;
  const plan: Record<string, object> = {
    basics: { title, description: 'A short study for this test.', consent: { mode: 'own', text: '' } },
    audience: { countries: ['Nigeria'], minAge: 18, maxAge: 100 },
    setup: { url: 'https://forms.example/live', minutes: 15, devices: ['phone'] },
    pay: { perPerson: 1000, places: 10 },
  };
  for (const step of ['basics', 'audience', 'setup', 'pay']) await api.put(`/api/surveys/${id}/plan/${step}`).set(auth).send({ data: plan[step], final: true }).expect(200);
  return id;
}
const flwWebhook = (body: unknown, hash = 'a-long-random-secret-hash') => api.post('/api/flutterwave/webhook').set('verif-hash', hash).send(body as object);

describe('researchers pay on Flutterwave’s hosted checkout', () => {
  let auth: Auth;
  beforeAll(async () => {
    auth = await researcher('jane.live@ox.ac.uk');
  });

  it('opens the checkout for the exact amount, card only; the webhook is checked with Flutterwave before anything is marked paid', async () => {
    const id = await draft(auth, 'Commuting in Lagos');
    const r = await api.post(`/api/surveys/${id}/launch/pay`).set(auth).send({ method: 'card', agree: true, receipt: { name: 'Jane Smith', email: 'grants@ox.ac.uk', country: 'United Kingdom' } }).expect(201);
    const { fundingId, checkoutUrl, amount, currency, provider } = r.body.data;
    expect(provider).toBe('flutterwave');
    expect(checkoutUrl).toMatch(/^https:\/\/checkout\.flutterwave\.com\//);
    const created = calls.filter((c) => c.path === '/v3/payments').pop()!;
    expect(created.body).toMatchObject({ tx_ref: `JSPAY-${fundingId}`, amount, currency, payment_options: 'card', customer: { email: 'grants@ox.ac.uk' } });
    expect(created.body.redirect_url).toContain(`/${id}`);

    // A forged webhook is refused; a real one before the card is charged changes nothing.
    await flwWebhook({ event: 'charge.completed', data: { tx_ref: `JSPAY-${fundingId}`, status: 'successful' } }, 'wrong').expect(401);
    await flwWebhook({ event: 'charge.completed', data: { tx_ref: `JSPAY-${fundingId}`, status: 'successful' } }).expect(200);
    expect(await FundingModel.findById(fundingId)).toMatchObject({ status: 'pending' });

    // The card is charged: the webhook now confirms it, once.
    charges.set(`JSPAY-${fundingId}`, { status: 'successful', amount, currency });
    await flwWebhook({ event: 'charge.completed', data: { tx_ref: `JSPAY-${fundingId}`, status: 'successful' } }).expect(200);
    await flwWebhook({ event: 'charge.completed', data: { tx_ref: `JSPAY-${fundingId}`, status: 'successful' } }).expect(200);
    expect(await FundingModel.findById(fundingId)).toMatchObject({ status: 'paid', cardLast4: '4081', providerTxId: '9001' });
    expect(outbox.filter((m) => m.to.includes('grants@ox.ac.uk') && /^Receipt JS-/.test(m.subject))).toHaveLength(1);
    const v = (await api.get(`/api/surveys/${id}/launch`).set(auth).expect(200)).body.data;
    expect(v).toMatchObject({ launchStage: 'ready', due: 0 });
    await api.post(`/api/surveys/${id}/launch/publish`).set(auth).expect(200);
    expect((await SurveyModel.findById(id))!.status).not.toBe('draft');
  });

  it('coming back from the checkout confirms it even if the webhook never arrives', async () => {
    const id = await draft(auth, 'Phones and work');
    const r = await api.post(`/api/surveys/${id}/launch/pay`).set(auth).send({ method: 'card', agree: true, receipt: { name: 'Jane Smith', email: 'grants@ox.ac.uk', country: 'United Kingdom' } }).expect(201);
    charges.set(`JSPAY-${r.body.data.fundingId}`, { status: 'successful', amount: r.body.data.amount, currency: r.body.data.currency });
    const v = (await api.get(`/api/surveys/${id}/launch`).set(auth).expect(200)).body.data;
    expect(v.launchStage).toBe('ready');
  });

  it('a payment for less, or in another currency, is not counted', async () => {
    const id = await draft(auth, 'Saving and spending');
    const r = await api.post(`/api/surveys/${id}/launch/pay`).set(auth).send({ method: 'card', agree: true, receipt: { name: 'Jane Smith', email: 'grants@ox.ac.uk', country: 'United Kingdom' } }).expect(201);
    charges.set(`JSPAY-${r.body.data.fundingId}`, { status: 'successful', amount: r.body.data.amount - 1, currency: r.body.data.currency });
    await flwWebhook({ event: 'charge.completed', data: { tx_ref: `JSPAY-${r.body.data.fundingId}` } }).expect(200);
    expect((await FundingModel.findById(r.body.data.fundingId))!.status).not.toBe('paid');
    expect((await api.get(`/api/surveys/${id}/launch`).set(auth).expect(200)).body.data.launchStage).not.toBe('ready');
  });
});

describe('Nigerians type their NIN; NIMC is checked through Didit at once; a selfie only when something looks off', () => {
  const participant = async (email: string) => {
    const p = await ParticipantModel.create({ email, firstName: 'Chioma', lastName: 'Eze', password: 'x-not-used-1', isVerified: true, country: 'Nigeria', profile: { birthYear: 1995, birthMonth: 3 } });
    const h = { Authorization: `Bearer ${signAccessToken({ id: String(p._id), userType: 'participant' } as any)}` };
    await api.post('/api/participants/me/verification/consent').set(h).expect(200);
    return { p, h };
  };

  it('a matching NIN verifies straight away, with no Didit page; only a hash and 2 digits are kept', async () => {
    nimc.set('12345678901', { first: 'CHIOMA', last: 'EZE', dob: '1995-03-14' });
    const { p, h } = await participant('chioma.live@example.com');
    const r = (await api.post('/api/participants/me/verification/nin').set(h).send({ nin: '12345678901' }).expect(200)).body.data;
    expect(r).toMatchObject({ result: 'verified', status: 'verified', idLast2: '01' });
    const asked = calls.filter((c) => c.path === '/v3/database-validation/').pop()!;
    expect(asked.headers['x-api-key']).toBe('didit-fake-key');
    expect(asked.body).toMatchObject({ issuing_state: 'NGA', services: 'nga_national_id', national_id: '12345678901', first_name: 'Chioma', last_name: 'Eze', vendor_data: String(p._id) });
    expect(calls.some((c) => c.path === '/v3/session/' && c.body?.vendor_data === String(p._id))).toBe(false); // no redirect
    const stored: any = await ParticipantModel.findById(p._id).select('+verification.identityHash').lean();
    expect(JSON.stringify(stored)).not.toContain('12345678901');
    expect(stored.verification.identityHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('a NIN NIMC doesn’t know uses a try and opens nothing', async () => {
    const { h } = await participant('nobody.live@example.com');
    const r = (await api.post('/api/participants/me/verification/nin').set(h).send({ nin: '99999999999' }).expect(200)).body.data;
    expect(r).toMatchObject({ result: 'not_found', status: 'none', triesLeft: 2 });
  });

  it('a different birth date looks off: the Didit selfie opens with the NIN already filled; a signed webhook then verifies', async () => {
    nimc.set('22233344455', { first: 'NGOZI', last: 'EZE', dob: '1988-11-02' });
    const p = await ParticipantModel.create({ email: 'ngozi.live@example.com', firstName: 'Ngozi', lastName: 'Eze', password: 'x-not-used-1', isVerified: true, country: 'Nigeria', profile: { birthYear: 1995, birthMonth: 3 } });
    const h = { Authorization: `Bearer ${signAccessToken({ id: String(p._id), userType: 'participant' } as any)}` };
    await api.post('/api/participants/me/verification/consent').set(h).expect(200);
    const r = (await api.post('/api/participants/me/verification/nin').set(h).send({ nin: '22233344455' }).expect(200)).body.data;
    expect(r).toMatchObject({ result: 'selfie_needed', nextStep: 'didit', url: `https://verify.didit.me/session/sess-${p._id}` });
    const opened = calls.filter((c) => c.path === '/v3/session/').pop()!;
    expect(opened.body).toMatchObject({ workflow_id: 'wf-nin', vendor_data: String(p._id), expected_details: { identification_number: '22233344455', id_country: 'NGA' } });
    expect((await ParticipantModel.findById(p._id))!.get('verification.status')).toBe('none');

    const sessionId = `sess-${p._id}`;
    decisions.set(sessionId, {
      session_id: sessionId,
      status: 'Approved',
      metadata: { method: 'nin' },
      database_validations: [{ status: 'Approved', issuing_state: 'NGA', screened_data: { personal_number: '22233344455' }, validations: [{ service_id: 'nga_national_id', outcome_code: 'MATCH', source_data: { identification_number: '22233344455', first_name: 'NGOZI', last_name: 'EZE', date_of_birth: '1995-03-02' } }] }],
      liveness_checks: [{ status: 'Approved', warnings: [] }],
      face_matches: [{ status: 'Approved', warnings: [] }],
    });
    const payload = JSON.stringify({ webhook_type: 'status.updated', session_id: sessionId, status: 'Approved', vendor_data: String(p._id) });
    const sign = (secret: string) => crypto.createHmac('sha256', secret).update(payload).digest('hex');
    const hook = (sig: string, ts = Math.floor(Date.now() / 1000)) =>
      api.post('/api/verification/didit/webhook').set('content-type', 'application/json').set('x-signature', sig).set('x-timestamp', String(ts)).send(payload);
    await hook(sign('not-the-secret')).expect(401);
    await hook(sign('didit-webhook-secret'), Math.floor(Date.now() / 1000) - 3600).expect(401); // too old
    expect((await hook(sign('didit-webhook-secret')).expect(200)).body).toMatchObject({ success: true, applied: true });
    expect((await api.get('/api/participants/me/verification').set(h).expect(200)).body.data).toMatchObject({ status: 'verified', idLast2: '55' });
  });
});

describe('participants are paid every Friday from the Flutterwave USD balance', () => {
  it('one bulk transfer to their Nigerian bank; the transfer webhook marks it sent', async () => {
    const before = config.minPayoutAmount;
    (config as any).minPayoutAmount = 5;
    try {
      const p = await ParticipantModel.create({ email: 'amaka.live@example.com', firstName: 'Amaka', lastName: 'Eze', password: 'x-not-used-1', isVerified: true, country: 'Nigeria', 'verification.status': 'verified' });
      const h = { Authorization: `Bearer ${signAccessToken({ id: String(p._id), userType: 'participant' } as any)}` };
      await TransactionModel.create({ ownerId: p._id, ownerType: 'participant', kind: 'earning', status: 'available', amount: 40, currency: env.DEFAULT_CURRENCY, ledgerKey: `${p._id}:live:earning` });
      await api.put('/api/participants/me/payout-method').set(h).send({ method: 'bank', institution: 'GTBank', account: '0099887766' }).expect(200);
      const m = (await api.get('/api/participants/me/money').set(h).expect(200)).body.data;
      expect(m).toMatchObject({ automatic: true, payoutsOpen: true, method: { last4: '7766', accountName: 'EZE AMAKA CHIOMA' } });

      await PayoutBatchModel.deleteMany({});
      const r = await runWeeklyPayouts(new Date(nextPayoutAt().getTime() + 60e3));
      expect(r).toMatchObject({ ran: true, count: 1 });
      const bulk = calls.filter((c) => c.path === '/v3/bulk-transfers').pop()!;
      expect(bulk.body.bulk_data).toHaveLength(1);
      const item = bulk.body.bulk_data[0];
      expect(item).toMatchObject({ bank_code: '058', account_number: '0099887766', currency: 'NGN', debit_currency: 'USD', reference: expect.stringMatching(/^JS-PO-/) });
      expect(item.amount).toBeGreaterThan(0);

      // Flutterwave's webhook says it went through; we fetch the transfer before believing it.
      const t = transfers.get(item.reference)!;
      t.status = 'SUCCESSFUL';
      await flwWebhook({ event: 'transfer.completed', 'event.type': 'Transfer', data: { id: t.id, reference: item.reference, status: 'SUCCESSFUL' } }).expect(200);
      const payout: any = await TransactionModel.findOne({ ownerId: p._id, kind: 'payout' });
      expect(payout).toMatchObject({ status: 'paid', amount: 40 });
      expect(lastMail('amaka.live@example.com', /sent$/)!.text).toContain(item.reference);
      expect((await api.get('/api/participants/me/money').set(h).expect(200)).body.data).toMatchObject({ ready: 0, onWay: 0 });
    } finally {
      (config as any).minPayoutAmount = before;
    }
  });
});

describe('when our own Didit or Flutterwave setup is wrong, people are told the truth and the team is emailed', () => {
  it('Didit refusing the NIN check (no credit): "paused on our side", no try used, the team gets Didit’s reason', async () => {
    refuse.didit = true;
    try {
      const p = await ParticipantModel.create({ email: 'paused.live@example.com', firstName: 'Ada', lastName: 'Eze', password: 'x-not-used-1', isVerified: true, country: 'Nigeria' });
      const h = { Authorization: `Bearer ${signAccessToken({ id: String(p._id), userType: 'participant' } as any)}` };
      await api.post('/api/participants/me/verification/consent').set(h).expect(200);
      const r = await api.post('/api/participants/me/verification/nin').set(h).send({ nin: '30303030303' }).expect(503);
      expect(r.body).toMatchObject({ code: 'verification_paused' });
      expect(r.body.message).not.toMatch(/NIMC/);
      expect((await api.get('/api/participants/me/verification').set(h).expect(200)).body.data.triesLeft).toBe(3);
      const alert = lastMail(env.REVIEW_INBOX || env.LEADS_INBOX, /Didit refused the NIN check \(403\)/)!;
      expect(alert.text).toContain('Insufficient credits.');
      expect(alert.text).not.toContain('30303030303');
    } finally {
      refuse.didit = false;
    }
  });

  it('Flutterwave refusing the bank list: the page says so instead of an empty list, and the team is emailed', async () => {
    refuse.banks = true;
    try {
      const p = await ParticipantModel.create({ email: 'nobanks.live@example.com', firstName: 'Ada', lastName: 'Eze', password: 'x-not-used-1', isVerified: true, country: 'Nigeria', 'verification.status': 'verified' });
      const h = { Authorization: `Bearer ${signAccessToken({ id: String(p._id), userType: 'participant' } as any)}` };
      clearBankCache();
      const v = (await api.get('/api/participants/me/payout-method').set(h).expect(200)).body.data;
      expect(v.banksUnavailable).toBe(true);
      expect(lastMail(env.REVIEW_INBOX || env.LEADS_INBOX, /can't add a bank in Nigeria/)!.text).toContain('Invalid authorization key');
      refuse.banks = false;
      clearBankCache();
      expect((await api.get('/api/participants/me/payout-method').set(h).expect(200)).body.data.banksUnavailable).toBe(false);
    } finally {
      refuse.banks = false;
    }
  });
});
