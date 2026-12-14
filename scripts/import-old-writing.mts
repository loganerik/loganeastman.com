// Bring the published pieces of the pre-TRYHARD site's Writing section into the vault as an Essays collection.
// Words are copied as written; only the old site's raw HTML is turned into Markdown (a row of pictures becomes
// pictures on one line, a classed heading becomes ###). Pictures are resized into site/public/img/writing/<slug>/,
// so their addresses stay what they were on the old site.
// Usage: npx tsx scripts/import-old-writing.mts [--vault <dir>] [--apply]   (dry run without --apply)
// A piece already in the vault is left alone. The old site's three drafts are not brought over.
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, extname } from 'node:path';
import { newId, parseNote, serializeNote, writingPath } from '@lem/vault-core';

const ROOT = '/Users/logan/Erik/website';
const OLD = join(ROOT, 'archive/pre-tryhard');
const PUBLIC = join(ROOT, 'site/public');
const COLLECTION = { key: 'essays', title: 'Essays', form: 'arch', feed: true, nav: true };
const MAX = 1600; // longest side of a picture, in pixels
const PIECES = ['sicario-is-contrived', 'steve-jobs-in-a-closed-system', 'immovable-beast', 'if-only-i-were-asleep', 'making-grand-work', 'theyre-eating-the-tripe'];

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const VAULT = args.includes('--vault') ? args[args.indexOf('--vault') + 1]! : join(ROOT, 'vault');
const now = new Date().toISOString();

/** Copy one old picture into site/public, resized; returns its public address. PNG photos become JPEG. */
function picture(src: string): string {
  const from = join(OLD, 'static', src);
  if (!existsSync(from)) throw new Error(`missing picture: ${src}`);
  const ext = extname(src).toLowerCase();
  const keep = ext === '.avif' || ext === '.mp4'; // already small; sips cannot write AVIF
  const out = keep ? src : src.replace(/\.(png|jpe?g)$/i, '.jpg');
  const to = join(PUBLIC, out);
  if (apply && !existsSync(to)) {
    mkdirSync(dirname(to), { recursive: true });
    // sips -Z enlarges small pictures, so only ask for it when the picture is over the limit
    const [w, h] = keep ? [0, 0] : execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', from], { encoding: 'utf8' }).match(/\d+$/gm)!.map(Number);
    const big = Math.max(w!, h!) > MAX;
    if (keep || (ext !== '.png' && !big && statSync(from).size < 700_000)) copyFileSync(from, to);
    else execFileSync('sips', [...(big ? ['-Z', String(MAX)] : []), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', from, '--out', to], { stdio: 'ignore' });
  }
  return out;
}

const img = (tag: string): string => {
  const src = /src="([^"]+)"/.exec(tag)![1]!;
  const alt = /alt="([^"]*)"/.exec(tag)?.[1] ?? '';
  return `![${alt}](${picture(src)})`;
};

function toMarkdown(body: string): string {
  return body
    .replace(/!\[([^\]]*)\]\((\/img\/[^)]+)\)/g, (_, alt: string, src: string) => `![${alt}](${picture(src)})`)
    // a row of pictures: the same pictures on one line
    .replace(/<div class="img-row">\n([\s\S]*?)\n<\/div>/g, (_, inner: string) => inner.split('\n').map((l) => l.trim()).filter(Boolean).map(img).join(' '))
    .replace(/^<img\b[^>]*>$/gm, (tag) => img(tag))
    .replace(/^<h3\b[^>]*>(.*?)<\/h3>$/gm, '### $1')
    // a film clip stays HTML (Markdown has no video); the figure keeps the editor in Markdown mode for this piece
    .replace(/<video\b[^>]*>\s*<source src="([^"]+)"[^>]*>\s*<\/video>/g, (_, src: string) => `<figure class="figure"><video controls playsinline preload="metadata"><source src="${picture(src)}" type="video/mp4"></video></figure>`);
}

// the collection itself
const cfgFile = join(VAULT, '_config/collections.md');
const cfg = parseNote(readFileSync(cfgFile, 'utf8'));
const collections = cfg.frontmatter.collections as Array<{ key: string }>;
if (!collections.some((c) => c.key === COLLECTION.key)) {
  console.log(`create  collection ${COLLECTION.key} (${COLLECTION.title})`);
  const at = collections.findIndex((c) => c.key === 'pages');
  collections.splice(at < 0 ? collections.length : at, 0, COLLECTION);
  if (apply) writeFileSync(cfgFile, serializeNote(cfg.frontmatter, cfg.body));
}

let made = 0;
for (const slug of PIECES) {
  const old = parseNote(readFileSync(join(OLD, 'content/writing', `${slug}.md`), 'utf8'));
  const fm = old.frontmatter as { title: string; date: string | Date; description?: string; draft?: boolean };
  if (fm.draft) throw new Error(`${slug} is a draft on the old site`);
  const date = (fm.date instanceof Date ? fm.date.toISOString() : String(fm.date)).slice(0, 10);
  const rel = writingPath(`writing/${COLLECTION.key}`, date, slug);
  const file = join(VAULT, rel);
  const body = toMarkdown(old.body.trim()) + '\n';
  const left = /<(?!\/?(figure|video|source)\b)[a-z][^>]*>/i.exec(body);
  if (left) throw new Error(`${slug}: HTML left in the body: ${left[0]}`);
  const words = body.split(/\s+/).length;
  if (existsSync(file)) { console.log(`skip    ${rel} (already there)`); continue; }
  console.log(`create  ${rel}  "${fm.title}"  ~${words} words, ${(body.match(/!\[|<video/g) ?? []).length} pictures`);
  made++;
  if (!apply) continue;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serializeNote({
    id: newId('post'), type: 'writing', collection: COLLECTION.key, title: fm.title, slug, date,
    ...(fm.description ? { summary: fm.description } : {}),
    visibility: 'public', draft: false, tags: [], redirect_from: [`/writing/${slug}/`], created: now,
  }, body), { flag: 'wx' });
}
console.log({ pieces: made, vault: VAULT, applied: apply });
