import http from 'http';
import { env } from '../../config/env';
import { premblyNin, testNin } from '../../modules/verification/providers';
import { methodsFor, ninNameMatches } from '../../modules/verification/verification.service';

/** NIN verification (Prembly): the request we send, how answers are read, and the name rules. No database needed. */
let server: http.Server;
let last: { url?: string; headers?: http.IncomingHttpHeaders; body?: any } = {};
let reply: { status: number; body: unknown } = { status: 200, body: {} };
const saved = { ...env };

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        last = { url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
        res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve());
  });
  Object.assign(env, { PREMBLY_API_KEY: 'live_sk_test', PREMBLY_APP_ID: 'app-123', PREMBLY_BASE_URL: `http://127.0.0.1:${(server.address() as any).port}/` });
});
afterAll(() => {
  Object.assign(env, saved);
  server.close();
});

describe('Prembly NIN lookup', () => {
  it('sends the NIN with the key and app ID, and reads the record', async () => {
    reply = { status: 200, body: { status: true, response_code: '00', detail: 'NIN Verification Successfull', nin_data: { firstname: 'UGOCHUKWU', middlename: 'EMMANUEL', surname: 'EKEMEZIE', birthdate: '02-05-1994', telephoneno: '08035550142', photo: 'base64…' } } };
    const r = await premblyNin.lookup('12345678901', { firstName: 'Ugo', lastName: 'Ekemezie' });
    expect(last.url).toBe('/identitypass/verification/vnin');
    expect(last.headers).toMatchObject({ 'x-api-key': 'live_sk_test', 'app-id': 'app-123' });
    expect(last.body).toEqual({ number_nin: '12345678901' });
    expect(r).toEqual({ firstName: 'UGOCHUKWU', middleName: 'EMMANUEL', surname: 'EKEMEZIE', birthYear: 1994, phoneLast4: '0142' });
    expect(JSON.stringify(r)).not.toContain('base64');
  });

  it('no record = null; Prembly down or our account blocked = "try again", not the participant’s fault', async () => {
    reply = { status: 200, body: { status: false, response_code: '01', detail: 'Record not found' } };
    expect(await premblyNin.lookup('12345678901', { firstName: 'A', lastName: 'B' })).toBeNull();
    reply = { status: 503, body: { detail: 'Service unavailable' } };
    await expect(premblyNin.lookup('12345678901', { firstName: 'A', lastName: 'B' })).rejects.toMatchObject({ code: 'nin_unavailable' });
    reply = { status: 200, body: { status: false, detail: 'Insufficient wallet balance' } };
    await expect(premblyNin.lookup('12345678901', { firstName: 'A', lastName: 'B' })).rejects.toMatchObject({ code: 'nin_unavailable' });
  });

  it('without keys it says it isn’t set up', async () => {
    Object.assign(env, { PREMBLY_API_KEY: undefined });
    await expect(premblyNin.lookup('12345678901', { firstName: 'A', lastName: 'B' })).rejects.toMatchObject({ code: 'verification_unavailable' });
    Object.assign(env, { PREMBLY_API_KEY: 'live_sk_test' });
  });

  it('the test provider: 00000000000 is "not found", anything else is the person', async () => {
    expect(await testNin.lookup('00000000000', { firstName: 'Ada', lastName: 'Obi' })).toBeNull();
    expect(await testNin.lookup('12345678901', { firstName: 'Ada', lastName: 'Obi' })).toMatchObject({ firstName: 'Ada', surname: 'Obi' });
  });
});

describe('matching the NIN to the person', () => {
  const rec = (firstName: string, surname: string, middleName = '') => ({ firstName, middleName, surname, birthYear: null, phoneLast4: null });
  it('surname plus one other name, any order, short forms count', () => {
    expect(ninNameMatches('Ugo', 'Ekemezie', rec('UGOCHUKWU', 'EKEMEZIE', 'EMMANUEL'))).toBe(true);
    expect(ninNameMatches('Emmanuel', 'Ekemezie', rec('UGOCHUKWU', 'EKEMEZIE', 'EMMANUEL'))).toBe(true);
    expect(ninNameMatches('Ekemezie', 'Ugo', rec('UGOCHUKWU', 'EKEMEZIE'))).toBe(true);
    expect(ninNameMatches('Ada', 'Ekemezie', rec('UGOCHUKWU', 'EKEMEZIE'))).toBe(false); // first name doesn't match
    expect(ninNameMatches('Ugo', 'Obi', rec('UGOCHUKWU', 'EKEMEZIE'))).toBe(false); // surname doesn't match
  });

  it('NIN is offered only in Nigeria, and only when VERIFICATION_METHODS includes it', () => {
    expect(methodsFor({ country: 'Nigeria' })).toEqual(['selfie', 'nin']);
    expect(methodsFor({ country: 'Ghana' })).toEqual(['selfie']);
  });
});
