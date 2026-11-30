import crypto from 'crypto';
import AppError from '../../error-helpers/appError';
import logger from '../../config/logger';
import { env } from '../../config/env';
import { opsAlert } from '../../utils/opsAlert';

/**
 * Participant Stage 1: identity checks happen on Didit (didit.me). joinStudy keeps only the result, the session id,
 * a one-way code of the ID number (to refuse it on a second account) and its last two digits.
 * The ID photo, the NIN record and the selfie stay with Didit.
 *
 * Two Didit workflows, chosen by country:
 * - Nigeria (DIDIT_WORKFLOW_NIN): the person types their NIN; Didit checks it against NIMC and matches a liveness
 *   selfie to the NIMC photo. No document needed.
 * - Everyone else (DIDIT_WORKFLOW_ID): a passport, national ID or driver's licence, plus a liveness selfie.
 *
 * The test provider stands in outside production (you choose the result) and refuses to run in production.
 */

export type Method = 'nin' | 'document';
export type DiditStatus = 'Not Started' | 'In Progress' | 'In Review' | 'Approved' | 'Declined' | 'Resubmitted' | 'Awaiting User' | 'Abandoned' | 'Expired' | 'Kyc Expired';

/** What we take from a finished check. */
export interface IdentityResult {
  status: DiditStatus;
  method: Method;
  /** The ID number (NIN, or the document's number) and the country that issued it (ISO alpha-3). */
  number: string | null;
  issuingState: string | null;
  firstName: string | null;
  lastName: string | null;
  dateOfBirth: string | null; // YYYY-MM-DD
  /** Didit's own warnings worth a human look (e.g. a face seen on another session). */
  flags: string[];
}

export interface IdentityProvider {
  name: 'didit' | 'test';
  /** Opens a session and returns where to send the person. */
  start(input: { participantId: string; method: Method; returnUrl: string; email?: string; firstName?: string; lastName?: string; nin?: string }): Promise<{ sessionId: string; url: string | null }>;
  /** The result of a session, from the provider (never from the browser). */
  result(sessionId: string): Promise<IdentityResult>;
}

/** NIN for Nigerians; an ID document for everyone else. */
export const methodFor = (country?: string | null): Method => (country === 'Nigeria' ? 'nin' : 'document');

// ---------- Didit ----------

const diditBase = () => env.DIDIT_BASE_URL.replace(/\/$/, '');

async function didit(path: string, body?: unknown) {
  if (!env.DIDIT_API_KEY) throw new AppError('Verification isn’t set up yet. Please try again later.', 503, 'verification_unavailable');
  const res = await fetch(`${diditBase()}/v3/${path.replace(/^\//, '')}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': env.DIDIT_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    logger.warn({ path, status: res.status, data }, 'Didit said no');
    throw new AppError('The identity check couldn’t start. Try again in a minute.', 502, 'verification_provider_error');
  }
  return data;
}

const clean = (v: unknown) => (v == null || v === '' ? null : String(v).trim());
const digitsOrAlnum = (v: unknown) => {
  const s = clean(v);
  return s ? s.toUpperCase().replace(/[^A-Z0-9]/g, '') || null : null;
};

/** Turns Didit's decision into what we keep. Works on the webhook's `decision` and on GET /session/{id}/decision/. */
export function parseDecision(d: any, method: Method): IdentityResult {
  const idv = (d?.id_verifications || d?.id_verification ? [].concat(d.id_verifications || d.id_verification) : [])[0] as any;
  const dbv = (d?.database_validations || d?.database_validation ? [].concat(d.database_validations || d.database_validation) : [])[0] as any;
  const screened = dbv?.screened_data || {};
  // Didit's cleaned registry record always names the number `identification_number`; screened_data (what was
  // checked) uses a country-specific key.
  const source = (dbv?.validations || []).find((v: any) => v?.source_data)?.source_data || {};
  const number =
    method === 'nin'
      ? digitsOrAlnum(source.identification_number ?? screened.national_id ?? screened.identification_number ?? screened.personal_number ?? screened.document_number ?? source.national_id ?? source.nin ?? idv?.personal_number ?? idv?.document_number)
      : digitsOrAlnum(idv?.document_number ?? idv?.personal_number);
  const warn = (list: any[]) => list.flatMap((x: any) => (x?.warnings || []).map((w: any) => String(w?.risk || w?.short_description || w)));
  const flags = [...warn([].concat(d?.liveness_checks || [])), ...warn([].concat(d?.face_matches || [])), ...warn(idv ? [idv] : [])].filter((w) => /DUPLICAT|BLOCKLIST|SAME_FACE|MULTIPLE_ACCOUNT/i.test(w));
  return {
    status: d?.status,
    method,
    number,
    issuingState: clean(idv?.issuing_state ?? dbv?.issuing_state ?? (method === 'nin' ? 'NGA' : null)),
    firstName: clean(idv?.first_name ?? screened.first_name ?? source.first_name),
    lastName: clean(idv?.last_name ?? screened.last_name ?? source.last_name),
    dateOfBirth: clean(idv?.date_of_birth ?? screened.date_of_birth ?? source.date_of_birth),
    flags,
  };
}

// The selfie step for a NIN that looked off uses DIDIT_WORKFLOW_NIN. Until that workflow is set up, the ID + selfie
// workflow stands in, so the person isn't stuck (npm run check-setup flags the missing setting).
const workflowFor = (method: Method) => (method === 'nin' ? env.DIDIT_WORKFLOW_NIN || env.DIDIT_WORKFLOW_ID : env.DIDIT_WORKFLOW_ID);

export const diditIdentity: IdentityProvider = {
  name: 'didit',
  async start({ participantId, method, returnUrl, email, firstName, lastName, nin }) {
    const workflow_id = workflowFor(method);
    if (!workflow_id) throw new AppError('Verification isn’t set up yet. Please try again later.', 503, 'verification_unavailable');
    const s = await didit('session/', {
      workflow_id,
      vendor_data: participantId,
      callback: returnUrl,
      metadata: { method },
      contact_details: email ? { email, send_notification_emails: false } : undefined,
      // Lets Didit flag a name that doesn't match the account; Nigerians' documents are Nigerian.
      // nin: the number they just typed on joinStudy, so they don't type it again on Didit.
      expected_details: { first_name: firstName || undefined, last_name: lastName || undefined, ...(method === 'nin' ? { id_country: 'NGA', ...(nin ? { identification_number: nin } : {}) } : {}) },
    });
    return { sessionId: String(s.session_id), url: String(s.url) };
  },
  async result(sessionId) {
    const d = await didit(`session/${encodeURIComponent(sessionId)}/decision/`);
    const method: Method = d?.metadata?.method === 'nin' || (d?.database_validations || []).length ? 'nin' : 'document';
    return parseDecision(d, method);
  },
};

/** Canonical JSON for X-Signature-V2: keys sorted at every level, no spaces, Unicode kept as is. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as any)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Didit signs each webhook with the destination's secret: X-Signature-V2 over the canonical JSON (preferred) and
 * X-Signature over the raw body. Either must match, and X-Timestamp must be within 5 minutes.
 */
export function diditSignatureOk(raw: Buffer, headers: Record<string, unknown>, now = Date.now()) {
  const secret = env.DIDIT_WEBHOOK_SECRET;
  if (!secret) return false;
  const h = (k: string) => String(headers[k] ?? '').trim();
  const ts = Number(h('x-timestamp'));
  if (h('x-timestamp') && (!Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300)) return false;
  const v2 = h('x-signature-v2');
  if (v2) {
    try {
      const expected = crypto.createHmac('sha256', secret).update(canonicalJson(JSON.parse(raw.toString('utf8'))), 'utf8').digest('hex');
      if (same(v2, expected)) return true;
    } catch {
      /* not JSON */
    }
  }
  const v1 = h('x-signature');
  return Boolean(v1) && same(v1, crypto.createHmac('sha256', secret).update(raw).digest('hex'));
}

// ---------- NIN lookup (Nigeria): typed on joinStudy, checked against NIMC, no redirect ----------

/**
 * What NIMC said about a typed NIN, through Didit's Database Validation API (service nga_national_id).
 * match: the NIN exists and the name matches. partial: the NIN exists but the name or birth date only partly
 * matches. no_match: no such NIN (or a different person). unavailable: NIMC or Didit didn't answer (try later,
 * not billed). invalid: the registry refused the input.
 */
export interface NinLookup {
  outcome: 'match' | 'partial' | 'no_match' | 'unavailable' | 'invalid' | 'setup_error';
  nameMatch: 'full_match' | 'partial_match' | 'no_match' | null;
  birthMatch: 'full_match' | 'partial_match' | 'no_match' | null;
  /** The NIMC record's names and birth date (never stored; compared with the account, then dropped). */
  firstName: string | null;
  lastName: string | null;
  middleName: string | null;
  dateOfBirth: string | null;
}
export interface NinLookupProvider {
  name: 'didit' | 'test';
  lookup(input: { nin: string; firstName: string; lastName: string; dateOfBirth?: string | null; participantId: string }): Promise<NinLookup>;
}

/** Turns Didit's database_validation answer into a NinLookup. */
export function parseNinLookup(body: any): NinLookup {
  const dv = body?.database_validation || (body?.database_validations || [])[0] || {};
  const v = (dv.validations || []).find((x: any) => x?.service_id === 'nga_national_id') || (dv.validations || [])[0] || {};
  const code = String(v.outcome_code || '').toUpperCase();
  const field = (k: string) => {
    const x = String(v.validation?.[k] || '').toLowerCase();
    return x === 'full_match' || x === 'partial_match' || x === 'no_match' ? (x as NinLookup['nameMatch']) : null;
  };
  const src = v.source_data || {};
  const base = { nameMatch: field('full_name'), birthMatch: field('date_of_birth'), firstName: clean(src.first_name), lastName: clean(src.last_name), middleName: clean(src.middle_name), dateOfBirth: clean(src.date_of_birth) };
  if (code === 'REGISTRY_UNAVAILABLE' || code === 'REGISTRY_ERROR' || code === 'INCONCLUSIVE') return { outcome: code === 'INCONCLUSIVE' ? 'partial' : 'unavailable', ...base };
  if (code === 'INVALID_INPUT' || code === 'INVALID_DOCUMENT_FORMAT') return { outcome: 'invalid', ...base };
  if (code === 'NO_MATCH' || dv.status === 'Declined') return { outcome: 'no_match', ...base };
  if (code === 'MATCH' && base.nameMatch === 'full_match' && base.birthMatch !== 'no_match' && base.birthMatch !== 'partial_match') return { outcome: 'match', ...base };
  if (code === 'MATCH' || code === 'PARTIAL_MATCH') return { outcome: 'partial', ...base };
  return { outcome: 'unavailable', ...base };
}

export const diditNinLookup: NinLookupProvider = {
  name: 'didit',
  async lookup({ nin, firstName, lastName, dateOfBirth, participantId }) {
    if (!env.DIDIT_API_KEY) throw new AppError('Verification isn’t set up yet. Please try again later.', 503, 'verification_unavailable');
    const form = new FormData();
    form.set('issuing_state', 'NGA');
    form.set('services', 'nga_national_id');
    form.set('first_name', firstName);
    form.set('last_name', lastName);
    form.set('national_id', nin);
    if (dateOfBirth) form.set('date_of_birth', dateOfBirth);
    form.set('vendor_data', participantId);
    const none = { nameMatch: null, birthMatch: null, firstName: null, lastName: null, middleName: null, dateOfBirth: null };
    let res: Response;
    try {
      res = await fetch(`${diditBase()}/v3/database-validation/`, { method: 'POST', headers: { 'x-api-key': env.DIDIT_API_KEY, Accept: 'application/json' }, body: form });
    } catch {
      return { outcome: 'unavailable', ...none };
    }
    // Read the answer once (a body can only be read once).
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.status === 400) return { outcome: 'invalid', ...none };
    if (res.status === 401 || res.status === 402 || res.status === 403) {
      // Our side: the key, its access, the account's credit, or the NIN check not switched on for us. Didit's own
      // reason is logged and emailed to the team; it never contains the NIN.
      const reason = String(data?.detail || data?.message || data?.error || JSON.stringify(data) || '').slice(0, 300);
      await opsAlert(
        'didit-nin-setup',
        `Didit refused the NIN check (${res.status})`,
        `Didit answered ${res.status}: ${reason || '(no reason given)'}\n\nUsual causes: no credit in Didit → Billing; the Nigeria National ID (NIMC) check not switched on for the live application (ask Didit support); or the API key's access (Developers → API keys). Run: npm run check-setup`
      );
      return { outcome: 'setup_error', ...none };
    }
    if (!res.ok) {
      logger.warn({ status: res.status, didit: data?.detail || data?.message }, 'Didit NIN lookup failed'); // never the NIN
      return { outcome: 'unavailable', ...none };
    }
    return parseNinLookup(data);
  },
};

/**
 * Test NIN lookups (outside production). NINs starting 000: not found. Ending 77: the name only partly matches.
 * Ending 88: NIMC not answering. Anything else: a match with the account's own name.
 */
export const testNinLookup: NinLookupProvider = {
  name: 'test',
  async lookup({ nin, firstName, lastName, dateOfBirth }) {
    if (env.NODE_ENV === 'production') throw new AppError('Verification isn’t set up yet. Please try again later.', 503, 'verification_unavailable');
    const none = { firstName: null, lastName: null, middleName: null, dateOfBirth: null };
    if (nin.startsWith('000')) return { outcome: 'no_match', nameMatch: 'no_match', birthMatch: null, ...none };
    if (nin.endsWith('88')) return { outcome: 'unavailable', nameMatch: null, birthMatch: null, ...none };
    if (nin.endsWith('77')) return { outcome: 'partial', nameMatch: 'partial_match', birthMatch: 'full_match', firstName: firstName.toUpperCase(), lastName: 'OKONKWO', middleName: null, dateOfBirth: dateOfBirth || null };
    return { outcome: 'match', nameMatch: 'full_match', birthMatch: dateOfBirth ? 'full_match' : null, firstName: firstName.toUpperCase(), lastName: lastName.toUpperCase(), middleName: null, dateOfBirth: dateOfBirth || null };
  },
};

export const ninLookupProvider = (): NinLookupProvider =>
  env.VERIFY_PROVIDER === 'didit' && (env.DIDIT_API_KEY || env.NODE_ENV === 'production') ? diditNinLookup : testNinLookup;

// ---------- Test (outside production only) ----------

const testSessions = new Map<string, { method: Method; outcome?: DiditStatus; number?: string }>();

export const testIdentity: IdentityProvider & { finish(sessionId: string, outcome: 'Approved' | 'Declined' | 'In Review', number?: string): void } = {
  name: 'test',
  async start({ method }) {
    if (env.NODE_ENV === 'production') throw new AppError('Verification isn’t set up yet. Please try again later.', 503, 'verification_unavailable');
    const sessionId = `test_${crypto.randomUUID()}`;
    testSessions.set(sessionId, { method });
    return { sessionId, url: null };
  },
  finish(sessionId, outcome, number) {
    const s = testSessions.get(sessionId);
    if (!s) return;
    s.outcome = outcome;
    // Pass the same number twice to try the one-ID-per-account rule.
    s.number = number || String(Math.floor(1e10 + Math.random() * 9e10));
  },
  async result(sessionId) {
    const s = testSessions.get(sessionId);
    return {
      status: (s?.outcome || 'In Progress') as DiditStatus,
      method: s?.method || 'document',
      number: s?.number || null,
      issuingState: s?.method === 'nin' ? 'NGA' : 'GHA',
      firstName: null,
      lastName: null,
      dateOfBirth: null,
      flags: [],
    };
  },
};

/** Didit when chosen and set up; outside production, the test provider stands in until the key is added. */
export const identityProvider = (): IdentityProvider =>
  env.VERIFY_PROVIDER === 'didit' && (env.DIDIT_API_KEY || env.NODE_ENV === 'production') ? diditIdentity : testIdentity;
