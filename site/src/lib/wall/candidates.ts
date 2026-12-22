// Who gets on the wall: photos with clips, writing, recent thoughts, a seal for every list plus a rotating dozen
// of its things, reviews whose subject is finished. Scored by weight × recency; quotas per kind. The client deals
// the final order per visit (wall-client.ts).
import { starText } from '../stars';
import type { VaultIndex, VaultRecord } from '../../loaders/index';
import type { Item, List, Feed, Writing, Review } from '@lem/vault-core';
import { entriesOf, listType, type Rec, type ResolvedEntry } from '../content';
import { urlFor, titleOf } from '../urls';
import { fmtDate } from '../dates';
import identity from '@theme/identity';
import { splitmix32, hash32 } from './prng';
import { photosOf, type Photo } from '../photos';

export type TileKind = 'photo' | 'piece' | 'thought' | 'pick' | 'queue' | 'review' | 'gift';
export interface WallTile {
  id: string;
  kind: TileKind;
  href: string;
  title: string;
  caption: string;
  record: VaultRecord; // artwork source (item / piece / list / post)
  shape?: 'slip' | 'seal' | 'arch' | 'stepped' | 'ticket';
  tone?: 'pink' | 'green' | 'ink'; // seals and slips
  attached?: VaultRecord; // a thought's linked thing, shown small above the words
  photos?: Photo[]; // a note's own photos: shown as a pile of prints
  picks?: VaultRecord[]; // a list's things peeking out of its arch or strip
  text?: string; // for thoughts
  count?: number; // for queues
  span: { c: 1 | 2 | 3; r: 1 | 2 };
  band: 'text' | 'cover' | 'cutout';
  score: number;
  words?: number;
  stars?: string; // reviews: ★★★½, plus ♥ when liked
  added?: number; // when it went on the site (ms): the newest tile is always dealt into the first row
  newest?: boolean;
  listId?: string; // picks: which list they came from (the client keeps 3–5 per list per visit)
}

const DAY = 86_400_000;
function recency(date: string | undefined, half = 90): number {
  if (!date) return 0.3;
  const age = (Date.now() - new Date(date).getTime()) / DAY;
  return Math.exp(-Math.max(0, age) / half);
}

/** The latest of a record's stamps: when it was created, dated, added to a list or finished. */
function stampOf(...ds: Array<unknown>): number {
  let best = 0;
  for (const d of ds) { if (!d) continue; const t = new Date(String(d).length <= 10 ? String(d) + 'T00:00:00Z' : String(d)).getTime(); if (!Number.isNaN(t) && t > best) best = t; }
  return best;
}

// every tile takes exactly one cell: nothing doubles up, long notes are trimmed to fit instead
function spanFor(_kind: TileKind, _r: VaultRecord, _words = 0, _hero = false): WallTile['span'] {
  return { c: 1, r: 1 };
}

function bandFor(kind: TileKind, r: VaultRecord): WallTile['band'] {
  const t = (r.data as { artwork?: { treatment?: string }; kind?: string }).artwork?.treatment ?? (r.type === 'item' ? identity.kinds[(r.data as Item).kind]?.treatment : 'typeset');
  if (kind === 'review') return 'text';
  if (kind === 'thought' || kind === 'queue' || (kind === 'piece' && !(r.data as Writing).artwork)) return 'text';
  if (t === 'cutout' || t === 'paper') return 'cutout';
  return 'cover';
}

/** A review as a wall tile (also the Reviews page, which is a wall of only these). */
export function reviewTile(idx: VaultIndex, rv: Rec<Review>): WallTile | undefined {
  const item = idx.resolve(rv.data.item) as Rec<Item> | undefined;
  if (!item?.public) return undefined;
  const stars = [starText(rv.data.rating, idx.config.site.rating_scale), (rv.data as { liked?: boolean }).liked ? '♥' : ''].filter(Boolean).join(' ');
  return { id: rv.data.id, kind: 'review', href: urlFor(rv, idx), title: item.data.title, caption: `Review · ${fmtDate(rv.data.date, { month: 'short', day: 'numeric' })}`, record: item, shape: 'ticket', stars, added: stampOf(rv.data.created, rv.data.date), score: 1.2 * recency(rv.data.date), span: { c: 1, r: 1 }, band: 'cover' };
}

export function wallCandidates(idx: VaultIndex): WallTile[] {
  const tiles: WallTile[] = [];
  const quotas = identity.wall.quotas;
  const push = (t: Omit<WallTile, 'span' | 'band'> & { hero?: boolean }) => tiles.push({ ...t, span: spanFor(t.kind, t.record, t.words, t.hero), band: bandFor(t.kind, t.record) });

  // photos
  for (const it of idx.ofType<Item>('item').filter((i) => i.data.kind === 'photo' && i.data.approved && (i.data.artwork?.clip || i.data.artwork?.thumb)))
    push({ id: it.data.id, kind: 'photo', href: urlFor(it, idx), title: it.data.title, caption: fmtDate(it.data.taken ?? it.data.created), record: it, added: stampOf(it.data.created), score: 1.0 * recency(it.data.taken ?? it.data.created) });
  // writing (not root pages). Recent pieces all go up; older ones (an archive brought over from an earlier site, say)
  // only lend a couple per day, like a list does, and are stamped by their own date so one is never "the newest thing"
  const pieces = idx.ofType<Writing>('writing').filter((w) => !identity.writing.rootCollections.includes(w.data.collection));
  const { afterDays, show } = identity.wall.oldPieces;
  const isOld = (w: Rec<Writing>) => Date.now() - stampOf(w.data.date) > afterDays * DAY;
  const oldRnd = splitmix32(hash32('old-pieces', Math.floor(Date.now() / DAY)));
  const oldShown = new Set(pieces.filter(isOld).map((w) => ({ w, k: oldRnd() })).sort((a, b) => a.k - b.k).slice(0, show).map((x) => x.w));
  for (const w of pieces) {
    const old = isOld(w);
    if (old && !oldShown.has(w)) continue;
    const coll = idx.config.collections.find((c) => c.key === w.data.collection);
    push({ id: w.data.id, kind: 'piece', href: urlFor(w, idx), title: w.data.title, caption: `${coll?.title ?? w.data.collection} · ${fmtDate(w.data.date)}`, record: w, added: old ? stampOf(w.data.date) : stampOf(w.data.created, w.data.date), shape: coll?.form === 'stepped' ? 'stepped' : 'arch', score: 1.1 * recency(w.data.date) });
  }
  // thoughts
  for (const p of idx.ofType<Feed>('feed').sort((a, b) => String(b.data.date).localeCompare(String(a.data.date))).slice(0, 20)) {
    // a post with a title and no body (older captures) shows its title; one with neither has nothing to show
    // embeds (photos, transclusions) are pictures, not words: they never show as text on a tile
    const text = (p.body.replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, '').replace(/[#>*_`\[\]!]/g, '').replace(/\s+/g, ' ').trim() || String(p.data.title ?? '').trim());
    // a note's photos (embedded in its text, or its cover) make it a picture tile; the words go on a slip above the
    // picture, whether that is the whole photo or the cover's cutout
    const cutCover = p.data.artwork?.treatment === 'cutout' && !!p.data.artwork?.clip;
    const photos = cutCover ? [] : photosOf(p, idx).photos;
    const hasArt = cutCover || photos.length > 0;
    if (!text && !hasArt) continue;
    const words = text.split(' ').length;
    const ab = p.data.about ? idx.resolve(p.data.about) : undefined;
    const attached = ab?.public && ab.type === 'item' && ((ab.data as Item).artwork?.clip || (ab.data as Item).artwork?.thumb) ? ab : undefined;
    push({ attached, photos: photos.length ? photos : undefined, id: p.data.id, kind: hasArt ? 'photo' : 'thought', href: urlFor(p, idx), title: p.data.title ?? text.slice(0, 60), caption: String(p.data.date).length > 10 ? fmtDate(p.data.date, { month: 'short', day: 'numeric' }) + ' · ' + fmtDate(p.data.date, { hour: 'numeric', minute: '2-digit' }) : fmtDate(p.data.date), record: p, added: stampOf((p.data as { created?: string }).created, p.data.date), shape: hasArt ? undefined : words <= 6 ? 'stepped' : 'slip', text: text.length > 110 ? text.slice(0, 107).replace(/\s+\S*$/, '') + '…' : text, words, score: 0.9 * recency(p.data.date, 30) });
  }
  // lists: every list is on the wall in one of four forms (seal, arch, stepped frame, slip), chosen by the list's
  // own `form`, else its type's, else dealt round-robin so lists of one type never all look alike; and every list
  // lends a few of its things: a daily-rotating dozen are baked, the client shows 3–5 per visit
  const allLists = idx.ofType<List>('list');
  const forms = identity.wall.listForms;
  const rankWithin = new Map<string, number>();
  for (const l of [...allLists].sort((a, b) => String(a.data.created ?? '').localeCompare(String(b.data.created ?? '')))) {
    const n = rankWithin.get(l.data.list_type) ?? 0; rankWithin.set(l.data.list_type, n + 1); rankWithin.set(`${l.data.list_type}:${l.data.id}`, n);
  }
  for (const l of allLists) {
    const lt = listType(idx, l.data.list_type);
    const entries = entriesOf(idx, l as Rec<List>);
    const active = entries.filter((e) => e.entry.data.state !== 'done');
    const day = Math.floor(Date.now() / DAY);
    const rnd = splitmix32(hash32(l.data.id, day));
    const newestE = [...entries].sort((a, b) => stampOf(b.entry.data.added, b.entry.data.finished) - stampOf(a.entry.data.added, a.entry.data.finished))[0];
    const shuffled = active.map((e) => ({ e, k: rnd() })).sort((a, b) => a.k - b.k).map((x) => x.e);
    const baked = [...(newestE ? [newestE] : []), ...shuffled.filter((e) => e !== newestE)].slice(0, identity.wall.bakePerList);
    const form = ((l.data as { form?: string }).form ?? (lt as { form?: string } | undefined)?.form ?? forms[((rankWithin.get(`${l.data.list_type}:${l.data.id}`) ?? 0) + (hash32(l.data.list_type) % forms.length)) % forms.length]) as WallTile['shape'];
    const tone: WallTile['tone'] = form === 'slip' ? 'ink' : hash32(l.data.id) & 1 ? 'pink' : 'green';
    const hasArt = (e: ResolvedEntry) => { const a = (e.item.data as { artwork?: { clip?: string; thumb?: string; full?: string } }).artwork; return !!(a?.clip || a?.thumb || a?.full); };
    const picks = baked.filter(hasArt).slice(0, 3).map((e) => e.item as VaultRecord);
    if (entries.length) push({ id: l.data.id, kind: 'queue', href: urlFor(l, idx), title: l.data.title, caption: lt?.title ?? 'List', record: l, shape: form, tone, picks, count: entries.length, score: 0.75 * recency(entries[0]?.entry.data.finished ?? entries[0]?.entry.data.added) });
    for (const e of baked) {
      const isGift = lt?.key === 'gifts';
      push({ id: e.entry.data.id, kind: isGift ? 'gift' : 'pick', href: urlFor(e.item, idx), title: e.item.data.title, caption: isGift ? 'Gift idea' : `from ${l.data.title}`, record: e.item, added: stampOf((e.entry.data as { created?: string }).created, e.entry.data.added, e.entry.data.finished), listId: l.data.id, score: 0.8 * (0.5 + 0.5 * recency(e.entry.data.added)) });
    }
  }
  // reviews: the cover with a ticket of stars pinned across it
  for (const rv of idx.ofType<Review>('review')) { const t = reviewTile(idx, rv); if (t) tiles.push(t); }

  // quotas, then global order by score; the two best photos become heroes
  const byKind = new Map<TileKind, WallTile[]>();
  for (const t of tiles) byKind.set(t.kind, [...(byKind.get(t.kind) ?? []), t]);
  const picked: WallTile[] = [];
  for (const [k, list] of byKind) picked.push(...list.sort((a, b) => b.score - a.score).slice(0, quotas[k] ?? 6));
  picked.sort((a, b) => b.score - a.score);
  const out = picked.slice(0, identity.wall.maxTiles);
  // the newest thing on the site is always on the wall (the client deals it into the first row)
  const newest = tiles.filter((t) => t.kind !== 'queue' && t.added).sort((a, b) => b.added! - a.added!)[0];
  if (newest) { if (!out.includes(newest)) out.splice(Math.min(out.length, identity.wall.maxTiles - 1), 1, newest); newest.newest = true; }
  return out;
}

export { titleOf };
