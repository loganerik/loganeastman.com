// Put books on the Reading list as stub records + list entries; `--shelf` puts them on the shelf (in hand now).
// The stubs carry a title and author; the worker's item_identify then finds each at Open Library (facts + cover).
// Usage: npx tsx scripts/add-to-reading.mts books.txt [--shelf] [--apply]   (dry run without --apply)
// books.txt: one per line, "Title | Author" or "Title | Author | note" (the note becomes the entry's text).
// A book already in items/books is not rewritten: it only gets its Reading entry.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { newId, itemSlug, serializeNote } from '@lem/vault-core';

const VAULT = '/Users/logan/Erik/website/vault';
const LIST = 'reading';
const [file, ...flags] = process.argv.slice(2);
if (!file) { console.error('usage: add-to-reading.mts books.txt [--shelf] [--apply]'); process.exit(2); }
const apply = flags.includes('--apply');
const shelf = flags.includes('--shelf');
const now = new Date().toISOString();
const day = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

if (!existsSync(join(VAULT, 'lists', `${LIST}.md`))) {
  console.log(`create  lists/${LIST}  (the list itself)`);
  if (apply) writeFileSync(join(VAULT, 'lists', `${LIST}.md`), serializeNote({ id: newId('list'), type: 'list', list_type: LIST, title: 'Reading List', visibility: 'public', sort: 'added-desc', created: now }, ''), { flag: 'wx' });
}
const made: Array<{ id: string; slug: string }> = [];
const seen = new Set<string>();
let stopped = 0;
for (const line of readFileSync(file, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)) {
  const [title, author = '', note = ''] = line.split('|').map((s) => s.trim()) as [string, string?, string?];
  const slug = itemSlug(title);
  const item = join(VAULT, 'items/books', `${slug}.md`);
  const entry = join(VAULT, 'lists', LIST, `${slug}.md`);
  if (existsSync(entry) || seen.has(slug)) { console.log(`STOP    ${slug} is already on the list`); stopped++; continue; }
  seen.add(slug);
  const have = existsSync(item);
  console.log(`${have ? 'entry   ' : 'create  '}items/books/${slug}${author ? `  (${author})` : ''}${shelf ? '  → shelf' : ''}`);
  if (!apply) continue;
  mkdirSync(join(VAULT, 'items/books'), { recursive: true });
  mkdirSync(join(VAULT, 'lists', LIST), { recursive: true });
  if (!have) {
    const id = newId('book');
    made.push({ id, slug });
    writeFileSync(item, serializeNote({ id, type: 'item', kind: 'book', title, ...(author ? { authors: [author] } : {}), visibility: 'public', artwork: {}, tags: [], related: [], locked: [], created: now }, ''), { flag: 'wx' });
  }
  writeFileSync(entry, serializeNote({ id: newId('entry'), type: 'list-entry', list: `[[lists/${LIST}]]`, item: `[[items/books/${slug}]]`, added: day, state: 'active', ...(shelf ? { shelf: true } : {}), visibility: 'public', tags: [], related: [] }, note ? `${note}\n` : ''), { flag: 'wx' });
}
console.log({ new_books: made.length, stopped, applied: apply });
if (stopped) process.exitCode = 1;
if (apply) console.log(made.map((m) => `${m.id} ${m.slug}`).join('\n'));
