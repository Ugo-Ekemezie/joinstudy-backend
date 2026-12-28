import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../app';
import { connectDB } from '../../config/database';
import { outbox } from '../../utils/mailer';
import { ParticipantModel } from '../../modules/user/models/participant.model';
import { ResearcherModel } from '../../modules/user/models/researcher.model';
import { SurveyActionModel, SurveyModel } from '../../modules/survey/survey.model';
import { AdminActionModel, AdminMessageModel } from '../../modules/admin/admin.model';

/** Admin dashboard: people lists, the person page, notes and tags, suspending, emailing groups, exports, studies. */
const api = request(app);
const lastMail = (to: string, re: RegExp) => [...outbox].reverse().find((m) => m.to.includes(to) && re.test(m.subject));

async function adminSignIn(email = 'boss@joinstudy.io') {
  await api.post('/api/admin/auth/code').send({ email }).expect(200);
  const code = lastMail(email.toLowerCase(), /admin code/)!.subject.slice(0, 6);
  return { Authorization: `Bearer ${(await api.post('/api/admin/auth/verify').send({ email, code }).expect(200)).body.data.token}` };
}

let boss: Record<string, string>;
let second: Record<string, string>;
const ids: Record<string, string> = {};

beforeAll(async () => {
  await connectDB(process.env.MONGO_URI!.replace(/\/[^/]*$/, '/joinstudy_admin_crm_test'));
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));

  // Three participants (two in Nigeria, one in Ghana) and one researcher, all signed up the normal way.
  const people = [
    { email: 'ngozi.crm@example.com', firstName: 'Ngozi', lastName: 'Okafor', country: 'Nigeria' },
    { email: 'tunde.crm@example.com', firstName: 'Tunde', lastName: 'Bello', country: 'Nigeria' },
    { email: 'kofi.crm@example.com', firstName: 'Kofi', lastName: 'Mensah', country: 'Ghana' },
  ];
  for (const p of people) await api.post('/api/participants/auth/register').send({ ...p, password: 'a-strong-pass-1', agree: true }).expect(201);
  await api.post('/api/researchers/auth/register').send({ fullName: 'Ada Obi', email: 'ada.crm@unilag.edu.ng', password: 'research-pass-1' }).expect(201);

  const [ngozi, tunde, kofi] = await Promise.all(people.map((p) => ParticipantModel.findOne({ email: p.email.toLowerCase() })));
  const ada: any = await ResearcherModel.findOne({ email: 'ada.crm@unilag.edu.ng' });
  Object.assign(ids, { ngozi: String(ngozi!._id), tunde: String(tunde!._id), kofi: String(kofi!._id), ada: String(ada._id) });
  await ParticipantModel.updateOne({ _id: ngozi!._id }, { $set: { isVerified: true, isCompleteProfile: true, 'verification.status': 'verified', 'emailPrefs.news': true } });
  await ParticipantModel.updateOne({ _id: tunde!._id }, { $set: { isVerified: true } });
  // A name and an address a spreadsheet would run as a formula, to check the export defuses them.
  await ParticipantModel.updateOne({ _id: kofi!._id }, { $set: { firstName: '=HYPERLINK("x")', email: '=cmd.crm@example.com' } });
  await ResearcherModel.updateOne({ _id: ada._id }, { $set: { isVerified: true, organizationName: 'University of Lagos' } });

  const s: any = await SurveyModel.create({ surveyName: 'Mobile money habits', userId: ada._id, projectId: new mongoose.Types.ObjectId(), status: 'published', publishedAt: new Date() } as any);
  ids.study = String(s._id);
  await SurveyActionModel.create({ surveyId: s._id, researcherId: ada._id, participantId: ngozi!._id, status: 'approved', submittedAt: new Date(), amount: 3, currency: 'USD' } as any);
  await SurveyActionModel.create({ surveyId: s._id, researcherId: ada._id, participantId: tunde!._id, status: 'left' } as any);

  boss = await adminSignIn();
  second = await adminSignIn('second@joinstudy.io');
});
afterAll(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe('people lists', () => {
  it('lists, filters, sorts and pages participants; only admins can see them', async () => {
    await api.get('/api/admin/directory/participants').expect(401);
    const all = (await api.get('/api/admin/directory/participants').set(boss).expect(200)).body.data;
    expect(all.total).toBe(3);
    const ngozi = all.rows.find((r: any) => r.id === ids.ngozi);
    expect(ngozi).toMatchObject({ verification: 'verified', studiesFinished: 1, earned: '3 USD', status: 'open', news: true });

    const q = (query: Record<string, string>) => api.get('/api/admin/directory/participants').query(query).set(boss).expect(200).then((r) => r.body.data);
    expect((await q({ country: 'nigeria' })).total).toBe(2);
    expect((await q({ verification: 'verified' })).total).toBe(1);
    expect((await q({ studies: '1+' })).total).toBe(1);
    expect((await q({ studies: 'none' })).total).toBe(2);
    expect((await q({ emailConfirmed: 'no' })).total).toBe(1);
    expect((await q({ q: 'ngozi okafor' })).rows[0].id).toBe(ids.ngozi);
    expect((await q({ studyId: ids.study, studyStatus: 'left' })).rows.map((r: any) => r.id)).toEqual([ids.tunde]);
    const paged = await q({ pageSize: '10', page: '2' });
    expect(paged.rows).toHaveLength(0);
    expect((await q({ country: 'Nigeria', verification: 'verified' })).description).toBe('Participants · Nigeria · identity verified');
  });

  it('lists researchers with their studies, and finds them by organisation', async () => {
    const r = (await api.get('/api/admin/directory/researchers').query({ q: 'lagos', published: 'yes' }).set(boss).expect(200)).body.data;
    expect(r.rows[0]).toMatchObject({ id: ids.ada, organization: 'University of Lagos', studies: { live: 1 } });
    expect((await api.get('/api/admin/directory/researchers').query({ published: 'no' }).set(boss).expect(200)).body.data.total).toBe(0);
    await api.get('/api/admin/directory/robots').set(boss).expect(404);
  });

  it('exports the filtered list as a CSV that is safe to open in a spreadsheet, and records the export', async () => {
    const out = (await api.get('/api/admin/directory/participants/export').query({ country: 'Ghana' }).set(boss).expect(200)).body.data;
    expect(out.count).toBe(1);
    expect(out.csv.split('\n')[0]).toMatch(/^"id","name","email"/);
    expect(out.csv).toContain(`"'=HYPERLINK(""x"") Mensah"`);
    expect(out.csv).toContain(`"'=cmd.crm@example.com"`);
    expect(await AdminActionModel.findOne({ action: 'participants-exported', note: '1 rows' })).toBeTruthy();
  });
});

describe('the person page', () => {
  it('shows the whole picture and keeps the team’s tags and notes', async () => {
    const d = (await api.get(`/api/admin/person/participant/${ids.ngozi}`).set(boss).expect(200)).body.data;
    expect(d).toMatchObject({ email: 'ngozi.crm@example.com', status: 'open', emails: { news: true } });
    expect(d.activity[0]).toMatchObject({ study: 'Mobile money habits', status: 'approved', amount: 3 });
    expect(JSON.stringify(d)).not.toMatch(/identityHash|sessionId|providerRef|password/);

    await api.put(`/api/admin/person/participant/${ids.ngozi}/tags`).set(boss).send({ tags: ['Interviewed', 'interviewed', 'Top Participant!'] }).expect(200);
    await api.post(`/api/admin/person/participant/${ids.ngozi}/notes`).set(boss).send({ text: 'Happy to do a follow-up call in January.' }).expect(200);
    const after = (await api.get(`/api/admin/person/participant/${ids.ngozi}`).set(boss).expect(200)).body.data;
    expect(after.tags).toEqual(['interviewed', 'top-participant']);
    expect(after.notes[0]).toMatchObject({ by: 'boss@joinstudy.io', text: 'Happy to do a follow-up call in January.' });
    expect((await api.get('/api/admin/directory/participants').query({ tag: 'interviewed' }).set(boss).expect(200)).body.data.total).toBe(1);
    expect((await api.get('/api/admin/directory/options').set(boss).expect(200)).body.data.participant.tags).toContain('top-participant');

    // Only the writer can delete a note.
    await api.delete(`/api/admin/person/participant/${ids.ngozi}/notes/${after.notes[0].id}`).set(second).expect(403);
    await api.delete(`/api/admin/person/participant/${ids.ngozi}/notes/${after.notes[0].id}`).set(boss).expect(200);
    await api.get(`/api/admin/person/participant/not-an-id`).set(boss).expect(404);
  });

  it('suspends an account: no sign-in and no new tokens until the hold is lifted', async () => {
    const login = () => api.post('/api/participants/auth/login').send({ email: 'tunde.crm@example.com', password: 'a-strong-pass-1' });
    const ok = (await login().expect(200)).body.data;
    await api.post(`/api/admin/person/participant/${ids.tunde}/suspend`).set(boss).send({ reason: '' }).expect(400);
    await api.post(`/api/admin/person/participant/${ids.tunde}/suspend`).set(boss).send({ reason: 'Three reports of copied answers.' }).expect(200);

    expect((await login().expect(403)).body.error).toMatch(/on hold/);
    await api.get('/api/participants/me').set({ Authorization: `Bearer ${ok.accessToken}` }).expect(401);
    const me = (await api.get(`/api/admin/person/participant/${ids.tunde}`).set(boss).expect(200)).body.data;
    expect(me).toMatchObject({ status: 'suspended', suspension: { reason: 'Three reports of copied answers.', by: 'boss@joinstudy.io' } });
    expect((await api.get('/api/admin/directory/participants').query({ status: 'suspended' }).set(boss).expect(200)).body.data.total).toBe(1);

    await api.post(`/api/admin/person/participant/${ids.tunde}/unsuspend`).set(boss).send({ note: 'Checked: answers were their own.' }).expect(200);
    await login().expect(200);
    expect(await AdminActionModel.findOne({ action: 'participant-suspended', target: 'tunde.crm@example.com' })).toBeTruthy();
  });

  it('a suspended researcher can’t sign in either', async () => {
    await api.post(`/api/admin/person/researcher/${ids.ada}/suspend`).set(boss).send({ reason: 'Unpaid invoice dispute.' }).expect(200);
    const res = await api.post('/api/researchers/auth/login').send({ email: 'ada.crm@unilag.edu.ng', password: 'research-pass-1' });
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toMatch(/invoice dispute/);
    await api.post(`/api/admin/person/researcher/${ids.ada}/unsuspend`).set(boss).send({ note: 'Sorted.' }).expect(200);
  });

  it('resends the confirmation link, or confirms the email by hand with a reason', async () => {
    outbox.length = 0;
    await api.post(`/api/admin/person/participant/${ids.kofi}/resend-confirmation`).set(boss).expect(429); // just signed up: the usual wait applies
    await ParticipantModel.updateOne({ _id: ids.kofi }, { $set: { verificationSentAt: new Date(Date.now() - 3600e3) } });
    await api.post(`/api/admin/person/participant/${ids.kofi}/resend-confirmation`).set(boss).expect(200);
    expect(lastMail('=cmd.crm@example.com', /./)).toBeTruthy();
    await api.post(`/api/admin/person/participant/${ids.kofi}/confirm-email`).set(boss).send({ note: '' }).expect(400);
    await api.post(`/api/admin/person/participant/${ids.kofi}/confirm-email`).set(boss).send({ note: 'Replied from this address on 15 Dec.' }).expect(200);
    expect(((await ParticipantModel.findById(ids.kofi).lean()) as any).isVerified).toBe(true);
    await api.post(`/api/admin/person/participant/${ids.kofi}/resend-confirmation`).set(boss).expect(409);
  });
});

describe('email from the dashboard', () => {
  const audience = { type: 'participant', filters: { country: 'Nigeria' } };

  it('previews who gets it: news only reaches people who chose news', async () => {
    const service = (await api.post('/api/admin/messages/preview').set(boss).send({ audience, kind: 'service' }).expect(200)).body.data;
    expect(service).toMatchObject({ matching: 2, recipients: 2, leftOutNoNews: 0, description: 'Participants · Nigeria' });
    const news = (await api.post('/api/admin/messages/preview').set(boss).send({ audience, kind: 'news' }).expect(200)).body.data;
    expect(news).toMatchObject({ matching: 2, recipients: 1, leftOutNoNews: 1 });
  });

  it('sends a test to the admin, then the real thing only with the right count typed', async () => {
    outbox.length = 0;
    const body = { audience, kind: 'service', subject: 'Payouts move to Thursday, {firstName}', body: 'Hi {firstName},\n\nFrom January, payouts go out on Thursdays.' };
    await api.post('/api/admin/messages/test').set(boss).send(body).expect(200);
    expect(lastMail('boss@joinstudy.io', /^\[Test\] Payouts move to Thursday/)).toBeTruthy();

    await api.post('/api/admin/messages').set(boss).send({ ...body, confirmCount: 5 }).expect(400);
    const sent = (await api.post('/api/admin/messages').set(boss).send({ ...body, confirmCount: 2 }).expect(200)).body.data;
    expect(sent).toMatchObject({ status: 'sent', total: 2, sent: 2, audience: 'Participants · Nigeria' });
    const toNgozi = lastMail('ngozi.crm@example.com', /Payouts move/)!;
    expect(toNgozi.subject).toBe('Payouts move to Thursday, Ngozi');
    expect(toNgozi.text).toMatch(/^Hi Ngozi,/);
    expect(toNgozi.text).toMatch(/because you have a joinStudy account/);
    expect(lastMail('=cmd.crm@example.com', /Payouts move/)).toBeUndefined(); // Ghana

    const history = (await api.get('/api/admin/messages').set(boss).expect(200)).body.data;
    expect(history[0]).toMatchObject({ subject: 'Payouts move to Thursday, {firstName}', by: 'boss@joinstudy.io', total: 2 });
    const person = (await api.get(`/api/admin/person/participant/${ids.ngozi}`).set(boss).expect(200)).body.data;
    expect(person.messages[0].subject).toMatch(/Payouts move/);
  });

  it('emails people picked by hand, never closed or suspended accounts; news carries the opt-out', async () => {
    outbox.length = 0;
    await ParticipantModel.updateOne({ _id: ids.tunde }, { $set: { 'suspension.at': new Date() } });
    const pick = { type: 'participant', ids: [ids.ngozi, ids.tunde] };
    const prev = (await api.post('/api/admin/messages/preview').set(boss).send({ audience: pick, kind: 'news' }).expect(200)).body.data;
    expect(prev.recipients).toBe(1);
    await api.post('/api/admin/messages').set(boss).send({ audience: pick, kind: 'news', subject: 'We’re live in Kenya', body: 'Big news.', confirmCount: 1 }).expect(200);
    expect(lastMail('ngozi.crm@example.com', /Kenya/)!.text).toMatch(/chose news from joinStudy. Turn it off any time: .*\/dashboard\/participant\/settings/);
    expect(lastMail('tunde.crm@example.com', /Kenya/)).toBeUndefined();
    await ParticipantModel.updateOne({ _id: ids.tunde }, { $unset: { suspension: 1 } });
    expect(await AdminMessageModel.countDocuments()).toBe(2);
  });
});

describe('studies', () => {
  it('lists every study and shows one with its participants', async () => {
    const all = (await api.get('/api/admin/studies/all').query({ q: 'ada.crm' }).set(boss).expect(200)).body.data;
    expect(all.rows[0]).toMatchObject({ id: ids.study, title: 'Mobile money habits', status: 'published', started: 2, finished: 1, approved: 1, researcher: { email: 'ada.crm@unilag.edu.ng' } });
    const one = (await api.get(`/api/admin/study/${ids.study}`).set(boss).expect(200)).body.data;
    expect(one.counts).toEqual({ approved: 1, left: 1 });
    expect(one.participants.map((p: any) => p.email).sort()).toEqual(['ngozi.crm@example.com', 'tunde.crm@example.com']);
  });
});
