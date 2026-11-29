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
