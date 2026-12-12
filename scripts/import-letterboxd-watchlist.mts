// One-off: put films from a Letterboxd watchlist export on the Watchlist as stub film records + list entries.
// Each film is identified by the TMDB id on its Letterboxd page (a title alone picks the wrong "Once"); the worker's
// item_identify then fills in the facts and artwork (scripts/.letterboxd-import.json lists what to identify).
// Usage: npx tsx scripts/import-letterboxd-watchlist.mts <watchlist.csv> --since YYYY-MM-DD [--apply]   (dry run without --apply)
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { newId, itemSlug, serializeNote } from '@lem/vault-core';

const VAULT = '/Users/logan/Erik/website/vault';
const LIST = 'watchlist';
const args = process.argv.slice(2);
const csvPath = args.find((a) => !a.startsWith('--'));
const since = args[args.indexOf('--since') + 1];
const apply = args.includes('--apply');
if (!csvPath || !args.includes('--since') || !/^\d{4}-\d{2}-\d{2}$/.test(since ?? '')) { console.error('usage: import-letterboxd-watchlist.mts <watchlist.csv> --since YYYY-MM-DD [--apply]'); process.exit(2); }
const now = new Date().toISOString();
const day = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10); // local day, as the capture pipeline's entries read

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some(Boolean));
}

const [head, ...body] = parseCsv(readFileSync(csvPath, 'utf8'));
const col = (name: string) => { const i = head!.indexOf(name); if (i < 0) throw new Error(`no "${name}" column`); return i; };
const [cDate, cName, cYear, cUri] = [col('Date'), col('Name'), col('Year'), col('Letterboxd URI')];
const wanted = body.filter((r) => r[cDate]! >= since!).map((r) => ({ title: r[cName]!, year: r[cYear] ? Number(r[cYear]) : undefined, uri: r[cUri]! }));

// what the vault already knows, by TMDB id
const known = new Map<number, string>();
for (const dir of ['items/films', 'items/tv']) {
  if (!existsSync(join(VAULT, dir))) continue;
  for (const f of readdirSync(join(VAULT, dir))) {
    const m = readFileSync(join(VAULT, dir, f), 'utf8').match(/^tmdb_id: (\d+)$/m);
    if (m) known.set(Number(m[1]), `${dir}/${f}`);
  }
}

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function lookup(uri: string): Promise<{ tmdb: number; type: string; page: string }> {
  if (!/^https:\/\/boxd\.it\/[A-Za-z0-9]+$/.test(uri)) throw new Error(`not a Letterboxd short link: ${uri}`);
  const res = await fetch(uri, { headers: { 'user-agent': UA }, redirect: 'follow' });
  if (!res.ok) throw new Error(`${uri} → HTTP ${res.status}`);
  const html = await res.text();
  const id = html.match(/data-tmdb-id="(\d+)"/)?.[1];
  const type = html.match(/data-tmdb-type="([a-z]+)"/)?.[1] ?? 'movie';
  if (!id) throw new Error(`${uri} (${res.url}) has no TMDB id`);
  return { tmdb: Number(id), type, page: res.url };
}

const out: Array<{ slug: string; path: string; tmdb: number; title: string; year?: number; action: string }> = [];
const slugs = new Set<string>();
for (const w of wanted) {
  const { tmdb, type } = await lookup(w.uri);
  await sleep(900);
  const kind = type === 'tv' ? 'tv' : 'film';
  const dir = kind === 'tv' ? 'items/tv' : 'items/films';
  const slug = itemSlug(w.title.replace(/œ/g, 'oe').replace(/æ/g, 'ae'), w.year); // ligatures have no accent to strip: spell them out
  const file = join(VAULT, dir, `${slug}.md`);
  const entry = join(VAULT, 'lists', LIST, `${slug}.md`);
  let action = 'create';
  if (known.has(tmdb)) action = `skip: already ${known.get(tmdb)}`;
  else if (existsSync(file) || existsSync(entry) || slugs.has(slug)) action = `STOP: ${slug} is taken by another record`;
  slugs.add(slug);
  out.push({ slug, path: `${dir}/${slug}`, tmdb, title: w.title, year: w.year, action });
  console.log(`${action.padEnd(8).slice(0, 44)}  ${String(tmdb).padStart(8)}  ${kind}  ${slug}`);
  if (action !== 'create' || !apply) continue;
  mkdirSync(join(VAULT, dir), { recursive: true });
  writeFileSync(file, serializeNote({ id: newId(kind), type: 'item', kind, title: w.title, year: w.year, visibility: 'public', tmdb_id: tmdb, artwork: {}, tags: [], related: [], locked: [], created: now }, ''), { flag: 'wx' });
  writeFileSync(entry, serializeNote({ id: newId('entry'), type: 'list-entry', list: `[[lists/${LIST}]]`, item: `[[${dir}/${slug}]]`, added: day, state: 'active', visibility: 'public', tags: [], related: [] }, ''), { flag: 'wx' });
}
const made = out.filter((o) => o.action === 'create');
const stopped = out.filter((o) => o.action.startsWith('STOP'));
console.log({ rows: wanted.length, create: made.length, skipped: out.length - made.length - stopped.length, stopped: stopped.length, applied: apply });
if (stopped.length) process.exitCode = 1;
if (apply) writeFileSync('/Users/logan/Erik/website/scripts/.letterboxd-import.json', JSON.stringify(made.map(({ slug, path, tmdb, title, year }) => ({ slug, path, tmdb, title, year })), null, 2));
