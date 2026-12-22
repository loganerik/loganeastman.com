// Share images whose picture is new in this build.
//
// A share image is drawn during the build, and its picture is fetched from the live site. The live site serves
// /m/ media only when the build already deployed lists it, so a picture that first appears in this build answers
// 404 and the image is drawn without it. The deploy therefore builds twice when that happens: the first pass
// writes down which images went without a picture this build publishes, holds the Instagram ones back (a missing
// file reads "appears after the next build"; a file without its picture would be saved as if it were finished),
// and once the first pass is live the second pass draws them all with their pictures.
//
// The list lives in a file (SHARE_PENDING_FILE, set by the deploy's first pass only) because the pages and the
// build hook need not share memory. Without it nothing here does anything: local builds and the second pass draw
// what they can and keep it.
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MEDIA = /\/m\/(med_[0-9a-z]{12}\/[a-z]+-[0-9a-f]{8}\.[a-z0-9]+)/;
/** "med_…/full-….webp" for one of the site's own derived pictures, or null for anything else. */
export const mediaKey = (src: string): string | null => (src.startsWith('/m/') || /^https?:\/\//.test(src) ? (src.match(MEDIA)?.[1] ?? null) : null);

const refused = new Set<string>();
/** A fetch of a picture failed with this status: remember the site's own pictures that were simply not there. */
export function noteRefused(src: string, status: number): void {
  if (status === 404 && mediaKey(src)) refused.add(src);
}
/** The pictures of this card, in the order it tries them, that the live site did not have. */
export function refusedOf(src: string | string[] | undefined): string[] {
  return (Array.isArray(src) ? src : [src]).filter((s): s is string => !!s && refused.has(s));
}

const fileOf = () => process.env.SHARE_PENDING_FILE || '';

/** A build starts with an empty list. */
export async function reset(file = fileOf()): Promise<void> {
  if (file) await rm(file, { force: true });
}

/** Write down that the image at `card` (/og/…png) was drawn without these pictures. */
export async function hold(card: string, pictures: string[], file = fileOf()): Promise<void> {
  if (!file || !pictures.length) return;
  await appendFile(file, JSON.stringify({ card, pictures }) + '\n');
}

export interface Pending { card: string; pictures: string[] }

/** The images that wait for a picture this build publishes: `published` holds the build's "med_…/file" keys. */
export function pendingOf(lines: string, published: Set<string>): Pending[] {
  const by = new Map<string, Set<string>>();
  for (const line of lines.split('\n')) {
    if (!line.trim()) continue;
    let row: Pending;
    try { row = JSON.parse(line) as Pending; } catch { continue; }
    const mine = (row.pictures ?? []).filter((p) => { const k = mediaKey(p); return !!k && published.has(k); });
    if (!row.card || !mine.length) continue; // a picture no page shows is never served: waiting would not help
    const set = by.get(row.card) ?? new Set<string>();
    for (const p of mine) set.add(p);
    by.set(row.card, set);
  }
  return [...by].map(([card, pictures]) => ({ card, pictures: [...pictures] }));
}

/**
 * After the first pass: keep in the file only the images a second pass will fix (one "card<TAB>picture" per
 * line, so the deploy can wait for a picture to be live), and take the Instagram ones out of the build.
 */
export async function settle(dist: string, published: Set<string>, origin: string, file = fileOf()): Promise<Pending[]> {
  if (!file) return [];
  const lines = await readFile(file, 'utf8').catch(() => '');
  const pending = pendingOf(lines, published);
  if (!pending.length) { await rm(file, { force: true }); return []; }
  const abs = (p: string) => (p.startsWith('/') ? origin.replace(/\/$/, '') + p : p);
  await writeFile(file, pending.flatMap((p) => p.pictures.map((pic) => `${p.card}\t${abs(pic)}`)).join('\n') + '\n');
  for (const p of pending) {
    if (!/^\/og\/[A-Za-z0-9._\/-]+-instagram\.png$/.test(p.card) || p.card.includes('..')) continue;
    await rm(path.join(dist, p.card), { force: true });
  }
  return pending;
}
