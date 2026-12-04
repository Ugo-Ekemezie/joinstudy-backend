/**
 * Refreshes src/data/universities.json (domain -> official name) from Hipo's university-domains-list (MIT).
 * Download world_universities_and_domains.json from https://github.com/Hipo/university-domains-list, then:
 *   npm run update-universities -- ./world_universities_and_domains.json
 */
import fs from 'fs';
import path from 'path';

const file = process.argv[2];
if (!file) {
  console.log('Usage: npm run update-universities -- <path to world_universities_and_domains.json>');
  process.exit(1);
}
const list: { name: string; domains: string[] }[] = JSON.parse(fs.readFileSync(file, 'utf8'));
const map: Record<string, string> = {};
for (const u of list) for (const d of u.domains || []) map[d.toLowerCase()] ??= u.name;
const out = path.join(__dirname, '../data/universities.json');
fs.writeFileSync(out, JSON.stringify(map));
console.log(`${Object.keys(map).length} domains written to ${out}`);
