// A note's photos: every image embed in its text that has a published picture, in order, plus the text with those
// embeds taken out so the words and the pictures can be laid out separately. A note with only a cover (no embeds)
// counts that cover as its one photo.
import type { VaultIndex, VaultRecord } from '../loaders/index';

export interface Photo { key: string; src: string; w: number; h: number; thumb: string; tw: number; th: number; alt: string; ar: number }

const EMBED = /!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g;

function attachmentFor(idx: VaultIndex, target: string) {
  const t = target.replace(/^\.?\//, '');
  const atts = idx.media.attachments;
  const key = t in atts ? t : `attachments/orig/${t}` in atts ? `attachments/orig/${t}` : Object.keys(atts).find((k) => k.endsWith('/' + t.split('/').pop()!));
  return key ? { key, att: atts[key]! } : null;
}

export function photosOf(rec: VaultRecord, idx: VaultIndex): { photos: Photo[]; text: string } {
  const photos: Photo[] = [];
  const seen = new Set<string>();
  const text = rec.body.replace(EMBED, (whole, target: string, label?: string) => {
    if (!/\.(png|jpe?g|webp|gif|avif|heic)$/i.test(target)) return whole; // a note transclusion stays in the text
    const found = attachmentFor(idx, target);
    const full = found?.att.variants.full ?? found?.att.variants.thumb;
    if (!found || !full) return ''; // no public picture yet: leave nothing behind rather than a broken image
    if (seen.has(found.key)) return '';
    seen.add(found.key);
    const thumb = found.att.variants.thumb ?? full;
    const alt = label && !/^\d+(x\d+)?$/.test(label) ? label : found.att.alt ?? '';
    photos.push({ key: found.key, src: full.url, w: full.w, h: full.h, thumb: thumb.url, tw: thumb.w, th: thumb.h, alt, ar: full.w / full.h });
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  if (!photos.length) {
    const a = (rec.data as { artwork?: { full?: string; full_size?: [number, number]; thumb?: string; thumb_size?: [number, number]; alt?: string } }).artwork;
    const full = a?.full ?? a?.thumb;
    const size = a?.full ? a.full_size : a?.thumb_size;
    if (full && size) photos.push({ key: full, src: full, w: size[0], h: size[1], thumb: a?.thumb ?? full, tw: a?.thumb_size?.[0] ?? size[0], th: a?.thumb_size?.[1] ?? size[1], alt: a?.alt ?? '', ar: size[0] / size[1] });
  }
  return { photos, text };
}

/** Rows for a justified layout: each row's photos share one height, so wide and tall pictures sit together. */
export function rowsOf(photos: Photo[]): Photo[][] {
  const n = photos.length;
  if (n <= 2) return [photos];
  if (n === 3) return photos[0]!.ar >= 1.2 ? [[photos[0]!], photos.slice(1)] : [photos];
  const rows: Photo[][] = [];
  let i = 0;
  // two or three to a row, by how wide they are together; never leave one alone at the end
  while (i < n) {
    const left = n - i;
    const take = left === 4 ? 2 : left <= 3 ? left : (photos[i]!.ar + photos[i + 1]!.ar + photos[i + 2]!.ar) > 3.4 ? 2 : 3;
    rows.push(photos.slice(i, i + take));
    i += take;
  }
  return rows;
}

/** A small, steady tilt per picture so the prints look laid down by hand, the same on every build. */
export function tilt(seed: string, i: number, max = 1.6): number {
  let h = 2166136261;
  for (const c of seed + ':' + i) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const u = ((h >>> 0) % 10000) / 10000;
  return Math.round((u * 2 - 1) * max * 4) / 4;
}
