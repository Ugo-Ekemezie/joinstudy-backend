import {it, expect} from 'vitest'
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../src/app';
import { connectDB } from '../../src/config/database';
import { env } from '../../src/config/env';
import { outbox } from '../../src/utils/mailer';
import { ParticipantModel } from '../../src/modules/user/models/participant.model';
import { LeadModel } from '../../src/modules/leads/lead.model';
import { goLive } from '../../src/modules/billing/launch.service';
import { decideReview } from '../../src/modules/verification/verification.service';
import { newParticipantExtras } from '../../src/modules/user/services/account.service';

/** Participant Stage 1: join, sign up free, confirm email, then verify once before the first study. */
const api = request(app);
const PASS = 'amaka-pass-1';
const lastMail = (to: string, re: RegExp) => [...outbox].reverse().find((m) => m.to.includes(to) && re.test(m.subject));
type Auth = { Authorization: string };

const SIGNUP = { firstName: 'Amaka', lastName: 'Eze', password: PASS, country: 'Nigeria', agree: true };

async function signUpAndConfirm(email: string, extra: Record<string, unknown> = {}): Promise<Auth & { id: string }> {
  await api.post('/api/participants/auth/register').send({ ...SIGNUP, email, ...extra }).expect(201);
  const url = new URL(lastMail(email, /verify/i)!.text.match(/https?:\/\/\S+/)![0]);
  const res = await api.get('/api/participants/auth/verify-email').query({ email, token: url.searchParams.get('token') }).expect(200);
  return { Authorization: `Bearer ${res.body.data.accessToken}`, id: String(res.body.data.user._id) };
}
async function completeProfile(p: Auth) {
  await api.post('/api/participants/auth/complete-profile').set(p).send({ countryOfResidence: 'Nigeria', dob_day: '2', dob_month: '5', dob_year: '1994', gender: 'Female' }).expect(200);
}
const V = '/api/participants/me/verification';
/** The test identity provider stands in for Didit: start, then say what Didit "returned" (the selfie step-up). */
async function didit(p: Auth, outcome: 'Approved' | 'Declined' | 'In Review', nin?: string) {
  await api.post(`${V}/start`).set(p).expect(200);
  return api.post(`${V}/test-finish`).set(p).send({ outcome, number: nin }).expect(200);
}
/** Nigeria: type the NIN; the test lookup stands in for NIMC (000… not found, …77 partial name, …88 NIMC down). */
const nin = (p: Auth, number: string) => api.post(`${V}/nin`).set(p).send({ nin: number });
async function verifyFully(p: Auth, number: string) {
  await api.post(`${V}/consent`).set(p).expect(200);
  return nin(p, number).expect(200);
}

async function researcher(email: string): Promise<Auth> {
  await api.post('/api/researchers/auth/register').send({ fullName: 'Ada Obi', email, password: 'research-pass-1' }).expect(201);
  const url = new URL(lastMail(email, /verify/i)!.text.match(/https?:\/\/\S+/)![0]);
  const res = await api.get('/api/researchers/auth/verify-email').query({ email, token: url.searchParams.get('token') }).expect(200);
  const auth = { Authorization: `Bearer ${res.body.data.accessToken}` };
  await api.put('/api/researchers/me/profile').set(auth).send({ organizationType: 'university', organizationName: 'University of Florida', country: 'United States' }).expect(200);
  return auth;
}
async function liveSurvey(auth: Auth, title: string, perPerson: number) {
  const s = await api.post('/api/surveys/start').set(auth).send({ method: 'survey' }).expect(201);
  const id = s.body.data.surveyId as string;
  const plan: Record<string, object> = {
    basics: { title, description: 'A short study for this test.', consent: { mode: 'own', text: '' } },
    audience: { countries: ['Nigeria'], minAge: 18, maxAge: 100 },
    setup: { url: 'https://forms.example/p1', minutes: 15, devices: ['phone'] },
    pay: { perPerson, places: 10 },
  };
  for (const step of ['basics', 'audience', 'setup', 'pay']) await api.put(`/api/surveys/${id}/plan/${step}`).set(auth).send({ data: plan[step], final: true }).expect(200);
  const r = await api.post(`/api/surveys/${id}/launch/pay`).set(auth).send({ method: 'card', agree: true, receipt: { name: 'Ada Obi', email: 'ada.p1@ufl.edu', country: 'United States' } }).expect(201);
  await api.post(`/api/billing/test-confirm/${r.body.data.fundingId}`).set(auth).expect(200);
  await goLive(id);
  return id;
}

beforeAll(async () => {
  env.REQUIRE_PARTICIPANT_VERIFICATION = true;
  await connectDB(process.env.MONGO_URI!.replace(/\/[^/]*$/, '/joinstudy_p1_test'));
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
});
afterAll(async () => {
  env.REQUIRE_PARTICIPANT_VERIFICATION = false;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe('1.1–1.2 joining and signing up', () => {
  it('outside Nigeria, Ghana and Kenya: the waitlist, not an account', async () => {
    const r = await api.post('/api/participants/auth/register').send({ ...SIGNUP, email: 'zola@example.com', country: 'South Africa' }).expect(400);
    expect(r.body.message).toMatch(/Nigeria, Ghana and Kenya/);
    await api.post('/api/participants/waitlist').send({ email: 'zola@example.com', country: 'South Africa' }).expect(201);
    const lead = await LeadModel.findOne({ email: 'zola@example.com' });
    expect(lead?.get('type')).toBe('participant-waitlist');
    expect(lead?.get('country')).toBe('South Africa');
  });

  it('needs the 18+/terms box, 8 characters, a real inbox and a country', async () => {
    const no = await api.post('/api/participants/auth/register').send({ ...SIGNUP, email: 'a@example.com', agree: false }).expect(400);
    expect(no.body.message).toMatch(/18 or older/);
    const short = await api.post('/api/participants/auth/register').send({ ...SIGNUP, email: 'a@example.com', password: 'short1' }).expect(400);
    expect(short.body.message).toMatch(/8 characters/);
    const temp = await api.post('/api/participants/auth/register').send({ ...SIGNUP, email: 'a@mailinator.com' }).expect(400);
    expect(temp.body.message).toMatch(/Temporary inboxes/);
    const { country: _c, ...noCountry } = SIGNUP;
    const nc = await api.post('/api/participants/auth/register').send({ ...noCountry, email: 'a@example.com' }).expect(400);
    expect(nc.body.message).toMatch(/where you live/);
  });

  it('stores the country and when they agreed; no phone or ID at sign-up', async () => {
    await api.post('/api/participants/auth/register').send({ ...SIGNUP, email: 'kofi@example.com', country: 'Ghana' }).expect(201);
    const p: any = await ParticipantModel.findOne({ email: 'kofi@example.com' });
    expect(p.country).toBe('Ghana');
    expect(p.agreedTermsAt).toBeInstanceOf(Date);
    expect(p.verification.status).toBe('none');
  });

  it('Google can’t create a participant without the country and agreement', async () => {
    // Firebase isn't configured in tests, so the token check itself answers first (503).
    await api.post('/api/participants/auth/google-auth').send({ token: 'firebase-id-token' }).expect(503);
    // The rule the Google path applies once the token is checked:
    expect(() => newParticipantExtras({})).toThrow(/where you live/);
    expect(() => newParticipantExtras({ country: 'Nigeria' })).toThrow(/agree/);
    expect(() => newParticipantExtras({ country: 'Togo', agree: true })).toThrow();
    expect(newParticipantExtras({ country: 'Kenya', agree: true })).toMatchObject({ country: 'Kenya' });
  });
});

describe('1.3–1.4 confirming the email', () => {
  it('fixes a mistyped email before confirming, and the link goes to the new one', async () => {
    await api.post('/api/participants/auth/register').send({ ...SIGNUP, email: 'amaka@exmaple.com' }).expect(201);
    await api.post('/api/participants/auth/change-email').send({ email: 'amaka@exmaple.com', password: 'wrong-pass-1', newEmail: 'amaka@example.com' }).expect(401);
    await api.post('/api/participants/auth/change-email').send({ email: 'amaka@exmaple.com', password: PASS, newEmail: 'amaka@example.com' }).expect(200);
    expect(lastMail('amaka@example.com', /verify/i)).toBeTruthy();
    expect(await ParticipantModel.exists({ email: 'amaka@exmaple.com' })).toBeNull();
    // Resend works on the participant path (it used to fail in the browser).
    await api.post('/api/auth/resend-verification').send({ email: 'amaka@example.com' }).expect(429);
  });

  it('the link confirms and signs in; signing in before confirming says so', async () => {
    const login = await api.post('/api/auth/login').send({ email: 'amaka@example.com', password: PASS }).expect(403);
    expect(login.body.code ?? login.body.error).toBeTruthy();
    const url = new URL(lastMail('amaka@example.com', /verify/i)!.text.match(/https?:\/\/\S+/)![0]);
    expect(url.pathname).toBe('/auth/verify-email');
    const res = await api.get('/api/participants/auth/verify-email').query({ email: 'amaka@example.com', token: url.searchParams.get('token') }).expect(200);
    expect(res.body.data.accessToken).toBeTruthy();
  });
});

describe('1.7–1.9 verified once, before the first study', () => {
  let ada: Auth;
  let s1: string;
  let s2: string;
  beforeAll(async () => {
    ada = await researcher('ada.p1@ufl.edu');
    s1 = await liveSurvey(ada, 'How Lagos commuters get to work', 1500);
    s2 = await liveSurvey(ada, 'Mobile money habits at home', 1000);
  });

  it('only asks once they qualify: counts the open studies that fit', async () => {
    const p = await signUpAndConfirm('bola@example.com');
    const before = await api.get(V).set(p).expect(200);
    expect(before.body.data.qualifying.count).toBe(0); // no profile yet
    await completeProfile(p);
    const after = await api.get(V).set(p).expect(200);
    expect(after.body.data).toMatchObject({ required: true, status: 'none', method: 'nin' });
    expect(after.body.data.qualifying).toMatchObject({ count: 2, minPay: 1000, maxPay: 1500 });
  });

  it('blocks studies until verified', async () => {
    const p = await signUpAndConfirm('chidi@example.com');
    await completeProfile(p);
    const r = await api.get(`/api/surveys/check-eligibility/${s1}`).set(p).expect(403);
    expect(r.body.message).toMatch(/Get verified once/);
  });

  it('NIN typed on joinStudy: consent first; checked with NIMC at once, no redirect; only a hash and the last two digits are kept', async () => {
    const p = await signUpAndConfirm('dayo@example.com');
    await completeProfile(p);
    await nin(p, '12345678942').expect(409); // consent first
    await api.post(`${V}/consent`).set(p).expect(200);
    expect((await api.get(V).set(p)).body.data).toMatchObject({ method: 'nin', nextStep: 'nin' });
    await api.post(`${V}/start`).set(p).expect(409); // no Didit page for a plain NIN check
    await nin(p, '1234').expect(400); // 11 digits
    const r = await nin(p, '123 4567 8942').expect(200); // spaces are fine
    expect(r.body.data).toMatchObject({ result: 'verified', status: 'verified', idLast2: '42' });
    const stored: any = await ParticipantModel.findOne({ email: 'dayo@example.com' }).select('+verification.identityHash');
    expect(stored.verification.identityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored.toObject())).not.toContain('12345678942'); // the NIN itself is never stored
    const me = await api.get('/api/participants/me').set(p).expect(200);
    expect(JSON.stringify(me.body.data)).not.toMatch(/identityHash|sessionId/);
    expect(lastMail('dayo@example.com', /verified/i)).toBeTruthy();
  });

  it('verified once, then studies open, and it is never asked again', async () => {
    const p = await signUpAndConfirm('efe@example.com');
    await completeProfile(p);
    const r = await verifyFully(p, '22222222299');
    expect(r.body.data.status).toBe('verified');
    await api.get(`/api/surveys/check-eligibility/${s1}`).set(p).expect(200);
    await nin(p, '22222222299').expect(409); // already done, for good
    await api.get(`/api/surveys/check-eligibility/${s2}`).set(p).expect(200); // a second study needs nothing more
  });

  it('something looks off (the name only partly matches): a Didit selfie as well, then verified', async () => {
    const p = await signUpAndConfirm('kelechi@example.com');
    await completeProfile(p);
    await api.post(`${V}/consent`).set(p).expect(200);
    const r = await nin(p, '44444444477').expect(200);
    expect(r.body.data).toMatchObject({ result: 'selfie_needed', status: 'none', nextStep: 'didit' });
    await nin(p, '44444444401').expect(409); // can't skip the selfie by typing another NIN
    await api.get(`/api/surveys/check-eligibility/${s1}`).set(p).expect(403);
    const done = await didit(p, 'Approved', '44444444477');
    expect(done.body.data).toMatchObject({ status: 'verified', idLast2: '77' });
    const stored: any = await ParticipantModel.findOne({ email: 'kelechi@example.com' });
    expect(stored.verification.selfieNeeded).toBeFalsy();
  });

  it('NIMC not answering: try again later, no try used', async () => {
    const p = await signUpAndConfirm('lami@example.com');
    await completeProfile(p);
    await api.post(`${V}/consent`).set(p).expect(200);
    const r = await nin(p, '55555555588').expect(503);
    expect(r.body.message).toMatch(/NIMC isn’t answering/);
    expect((await api.get(V).set(p)).body.data.triesLeft).toBe(3);
  });

  it('a NIN not found uses a try; two not found and then a found one needs the selfie too', async () => {
    const p = await signUpAndConfirm('musa@example.com');
    await completeProfile(p);
    await api.post(`${V}/consent`).set(p).expect(200);
    expect((await nin(p, '00012345678').expect(200)).body.data).toMatchObject({ result: 'not_found', triesLeft: 2 });
    expect((await nin(p, '00012345679').expect(200)).body.data).toMatchObject({ result: 'not_found', triesLeft: 1 });
    expect((await nin(p, '66666666601').expect(200)).body.data.result).toBe('selfie_needed');
  });

  it('three NINs not found go to a person; their decision is emailed', async () => {
    const p = await signUpAndConfirm('funmi@example.com');
    await completeProfile(p);
    await api.post(`${V}/consent`).set(p).expect(200);
    for (let i = 0; i < 3; i++) await nin(p, `0001234500${i}`).expect(200);
    const st = await api.get(V).set(p).expect(200);
    expect(st.body.data.status).toBe('review');
    expect(lastMail(env.REVIEW_INBOX || env.LEADS_INBOX, /verification to review/)).toBeTruthy();
    await decideReview('funmi@example.com', 'approve');
    expect((await api.get(V).set(p)).body.data.status).toBe('verified');
    expect(lastMail('funmi@example.com', /verified/i)).toBeTruthy();
  });

  it('a NIN already on another account: this account can’t take studies', async () => {
    const first = await signUpAndConfirm('gbenga@example.com');
    await completeProfile(first);
    await verifyFully(first, '33333333301');
    const p = await signUpAndConfirm('gbenga2@example.com');
    await completeProfile(p);
    const r = await verifyFully(p, '33333333301');
    expect(r.body.data).toMatchObject({ result: 'duplicate', status: 'duplicate' });
    const block = await api.get(`/api/surveys/check-eligibility/${s1}`).set(p).expect(403);
    expect(block.body.message).toMatch(/already on another joinStudy account/);
  });

  it('Didit still reviewing the selfie: the person waits; nothing is replayed from the browser', async () => {
    const p = await signUpAndConfirm('hauwa@example.com');
    await completeProfile(p);
    await api.post(`${V}/consent`).set(p).expect(200);
    await nin(p, '77777777777').expect(200); // looks off: selfie needed
    const r = await didit(p, 'In Review');
    expect(r.body.data.status).toBe('checking');
    await api.post(`${V}/start`).set(p).expect(409);
    await api.post('/api/verification/didit/webhook').set('Content-Type', 'application/json').send(JSON.stringify({ session_id: 'x', status: 'Approved', vendor_data: p.id })).expect(401); // unsigned
  });

  it('with verification switched off, studies stay open as before', async () => {
    env.REQUIRE_PARTICIPANT_VERIFICATION = false;
    const p = await signUpAndConfirm('ike@example.com');
    await completeProfile(p);
    await api.get(`/api/surveys/check-eligibility/${s1}`).set(p).expect(200);
    env.REQUIRE_PARTICIPANT_VERIFICATION = true;
  });
});
