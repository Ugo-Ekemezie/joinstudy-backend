import fs from 'fs';
import path from 'path';
import { config } from '../config/env';

/**
 * Is this an academic email domain? Used to verify researchers instantly (Stage 2.2).
 *
 * Patterns cover most of the world: example.edu, example.edu.ng, example.ac.uk, example.ac.za…
 * Many universities don't follow them (Canada, most of Europe), so a starter list is below and more can be
 * added without a code change via ACADEMIC_DOMAINS in .env. Anyone not recognised can still verify with a
 * work-email code or a staff-page link.
 */
const PATTERNS = [/(^|\.)edu$/, /\.edu\.[a-z]{2}$/, /\.ac\.[a-z]{2}$/];

const KNOWN = [
  // Canada
  'carleton.ca', 'uottawa.ca', 'utoronto.ca', 'mcgill.ca', 'ubc.ca', 'yorku.ca', 'uwindsor.ca', 'queensu.ca',
  'uwaterloo.ca', 'mcmaster.ca', 'ualberta.ca', 'ucalgary.ca', 'umontreal.ca', 'concordia.ca', 'dal.ca', 'sfu.ca',
  'uwo.ca', 'usask.ca', 'umanitoba.ca', 'torontomu.ca',
  // Europe (examples; extend via ACADEMIC_DOMAINS)
  'ethz.ch', 'epfl.ch', 'uva.nl', 'uu.nl', 'ku.dk', 'su.se', 'uio.no', 'helsinki.fi', 'lmu.de', 'hu-berlin.de',
  'sorbonne-universite.fr', 'sciencespo.fr', 'uniroma1.it', 'ucm.es', 'kuleuven.be', 'tcd.ie', 'ucd.ie',
];

export function domainOf(emailOrDomain: string) {
  const s = String(emailOrDomain).toLowerCase().trim();
  return s.includes('@') ? s.split('@').pop()! : s;
}

export function isAcademicDomain(emailOrDomain: string) {
  const d = domainOf(emailOrDomain);
  if (!d || !d.includes('.')) return false;
  if (PATTERNS.some((p) => p.test(d))) return true;
  return [...KNOWN, ...config.extraAcademicDomains].some((k) => d === k || d.endsWith(`.${k}`));
}

// ---------------------------------------------------------------- which university a domain belongs to

/** domain -> official name, from Hipo's university-domains-list (MIT; see src/data/universities.LICENSE.txt). */
let universities: Record<string, string> | null = null;
function list(): Record<string, string> {
  // Read once, on first use. `npm run build` copies src/data to dist/data.
  if (!universities) universities = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/universities.json'), 'utf8'));
  return universities!;
}

/**
 * The university an email domain belongs to, walking up subdomains (cmail.carleton.ca -> carleton.ca).
 * `name` is null for a domain we treat as academic (a pattern, our list or ACADEMIC_DOMAINS) but can't name.
 */
export function universityFor(emailOrDomain: string): { domain: string; name: string | null } | null {
  const parts = domainOf(emailOrDomain).split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const d = parts.slice(i).join('.');
    if (list()[d]) return { domain: d, name: list()[d] };
  }
  for (let i = 0; i < parts.length - 1; i++) {
    const d = parts.slice(i).join('.');
    if ([...KNOWN, ...config.extraAcademicDomains].includes(d)) return { domain: d, name: null };
  }
  return isAcademicDomain(emailOrDomain) ? { domain: parts.slice(parts[parts.length - 1] === 'edu' ? -2 : -3).join('.'), name: null } : null;
}

/** Same university: both domains resolve to the same base domain (or one sits under the other). */
export function sameUniversity(a: string, b: string) {
  const ua = universityFor(a);
  const ub = universityFor(b);
  if (!ua || !ub) return false;
  return ua.domain === ub.domain || ua.domain.endsWith(`.${ub.domain}`) || ub.domain.endsWith(`.${ua.domain}`);
}

const GENERIC = new Set(['the', 'of', 'and', 'for', 'at', 'in', 'de', 'la', 'le', 'du', 'des', 'university', 'universite', 'universidad', 'universidade', 'universita', 'universitat', 'college', 'institute', 'institution', 'school', 'polytechnic', 'academy', 'campus']);
const words = (s: string) =>
  String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
const significant = (s: string) => words(s).filter((w) => !GENERIC.has(w));

/**
 * Does the organisation the researcher typed fit the university their email belongs to? Lenient on purpose: participants
 * see the official name from the domain list, so this only catches someone naming a different place entirely.
 * "UNILAG", "Lagos" and "University of Lagos" all fit unilag.edu.ng (University of Lagos).
 */
export function organisationMatches(claimed: string, official: string, domain: string) {
  const c = significant(claimed);
  const o = significant(official);
  if (!c.length || !o.length) return words(claimed).join(' ') === words(official).join(' ') && words(claimed).length > 0;
  if (c.every((w) => o.includes(w)) || o.every((w) => c.includes(w))) return true;
  const compact = words(claimed).join('');
  const label = domainOf(domain).split('.')[0];
  const acronym = words(official).filter((w) => w !== 'the' && w !== 'of' && w !== 'and').map((w) => w[0]).join('');
  return compact === label || compact === acronym || c.join('') === label;
}
