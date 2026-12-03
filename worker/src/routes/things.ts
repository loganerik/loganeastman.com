// The owner's quick look at one thing after a capture: what the AI filed (section, brand, price, picture, cutout),
// with one-tap fixes (change the section, pick another of the shop's photos, cut it out again), and the list of
// things that need a look. The site's own editor stays the place for everything else.
import { Hono } from 'hono';
import type { AppEnv, Env } from '../env';
import { requireOwner } from '../auth/access';
import { one, all, run, now } from '../db';
import { vaultCommit } from '../do/VaultWriter';
import { vaultFor } from '../vault/github';
import { afterWrite } from './publish';
import { loadVaultConfig } from '../vault/config';
import { urlsForRecord } from '../media/purge';
import { enqueue } from '../processor/jobs';
import { clipProvider } from '../media/clip';
import { fetchPageFactsOrShop } from '@lem/providers';
import { smallCopy } from '../processor/photos';

export const things = new Hono<AppEnv>();

interface Row { id: string; path: string; type: string; kind: string | null; title: string | null; visibility: string | null; frontmatter_json: string | null }
interface Art { media?: string; thumb?: string; full?: string; clip?: string; treatment?: string; source?: string }
interface Fm { title?: string; url?: string; category?: string; subtype?: string; brand?: string; price?: number; currency?: string; artwork?: Art }

const WHOLE = ['book', 'album', 'film', 'tv']; // covers and title art: shown whole, never cut out
const fm = (r: Row) => JSON.parse(r.frontmatter_json ?? '{}') as Fm;

/** Sections a thing can sit under: the configured ones, then any already used on a thing. */
async function sections(env: Env): Promise<string[]> {
  const cfg = await loadVaultConfig(env);
  const used = await all<{ c: string }>(env.DB, "SELECT DISTINCT json_extract(frontmatter_json, '$.category') AS c FROM records WHERE type = 'item' AND json_extract(frontmatter_json, '$.category') IS NOT NULL");
  return [...new Set([...cfg.site.categories.map((c) => c.key), ...used.map((u) => String(u.c).trim())])].filter((k) => k && k !== 'Other');
}

async function thing(env: Env, id: string): Promise<Row | null> {
  return one<Row>(env.DB, "SELECT id, path, type, kind, title, visibility, frontmatter_json FROM records WHERE id = ? AND type = 'item'", id);
}

async function view(env: Env, r: Row) {
  const f = fm(r);
  const mediaId = f.artwork?.media ?? (await one<{ id: string }>(env.DB, "SELECT id FROM media WHERE record_id = ? AND kind = 'artwork' ORDER BY created_at DESC LIMIT 1", r.id))?.id;
  const clip = mediaId ? await one<{ status: string; provider: string | null; params_json: string | null; updated_at: string }>(env.DB, "SELECT status, provider, params_json, updated_at FROM media_variants WHERE media_id = ? AND variant = 'clip'", mediaId) : null;
  const deriving = await one<{ n: number }>(env.DB, "SELECT COUNT(*) AS n FROM jobs WHERE subject_id = ? AND kind = 'derive_media' AND status IN ('pending', 'running')", r.id);
  const lists = await all<{ path: string; title: string | null }>(env.DB, "SELECT l.path, l.title FROM records e JOIN records l ON l.type = 'list' AND e.path LIKE l.path || '/%' WHERE e.type = 'list-entry' AND instr(e.frontmatter_json, ?) > 0", r.path);
  return {
    id: r.id, title: r.title ?? f.title ?? r.path.split('/').pop(), kind: r.kind, visibility: r.visibility,
    url: f.url ?? null, page: urlsForRecord(env, r)[0] ?? null, edit: `/private/edit/?id=${r.id}`,
    category: f.category ?? null, subtype: f.subtype ?? null, brand: f.brand ?? null, price: f.price ?? null, currency: f.currency ?? null,
    artwork: f.artwork ? { media: mediaId ?? null, thumb: own(f.artwork.thumb), full: own(f.artwork.full), clip: own(f.artwork.clip), treatment: f.artwork.treatment ?? null } : null,
    picture_pending: (deriving?.n ?? 0) > 0,
    cutout: WHOLE.includes(r.kind ?? '') ? { status: 'not-cut', reason: 'covers are shown whole' }
      : clip ? { status: clip.status, provider: clip.provider, reason: clip.status === 'failed' ? (JSON.parse(clip.params_json ?? '{}') as { reason?: string }).reason ?? 'failed' : null, since: clip.updated_at }
      : { status: 'none' },
    lists: lists.map((l) => ({ path: l.path, title: l.title })),
  };
}

/** The owner sees a picture the moment it is stored; /m/ only serves what the deployed build has published. */
things.get('/api/m/:id/:file', requireOwner, async (c) => {
  const { id, file } = c.req.param();
  if (!/^med_[0-9a-z]{12}$/.test(id) || !/^[a-z]+-[0-9a-f]{8}\.[a-z0-9]+$/.test(file)) return c.notFound();
  const obj = await c.env.MEDIA.get(`derived/${id}/${file}`);
  if (!obj) return c.notFound();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('cache-control', 'private, max-age=3600');
  return new Response(obj.body, { headers });
});
const own = (u: string | null | undefined) => (u && u.startsWith('/m/') ? `/api${u}` : u ?? null);

things.get('/api/things/:id', requireOwner, async (c) => {
  const r = await thing(c.env, c.req.param('id'));
  if (!r) return c.json({ error: 'not found' }, 404);
  return c.json({ thing: await view(c.env, r), sections: r.kind === 'product' || fm(r).category ? await sections(c.env) : [] });
});

/** The shop's photos for this thing (Shopify gallery, JSON-LD images, the og image), to pick a better one. */
things.get('/api/things/:id/photos', requireOwner, async (c) => {
  const r = await thing(c.env, c.req.param('id'));
  if (!r) return c.json({ error: 'not found' }, 404);
  const url = fm(r).url;
  if (!url) return c.json({ photos: [] });
  const facts = await fetchPageFactsOrShop(url, (i, o) => fetch(i, o), { via: c.env.PAGE_PROXY_URL || undefined }).catch(() => null);
  const abs = (u: string) => { try { return new URL(u, facts?.final_url ?? url).toString(); } catch { return null; } };
  const photos = [...new Set([...(facts?.images ?? []), ...(facts?.image ? [facts.image] : [])].map(abs).filter((x): x is string => !!x))].slice(0, 16);
  return c.json({ photos: photos.map((u) => ({ url: u, thumb: smallCopy(u, 240) })) });
});

/** Use this photo for the thing (and cut it out, unless it is a cover). */
things.post('/api/things/:id/photo', requireOwner, async (c) => {
  const r = await thing(c.env, c.req.param('id'));
  if (!r) return c.json({ error: 'not found' }, 404);
  const { url } = (await c.req.json().catch(() => ({}))) as { url?: string };
  if (!url || !/^https?:\/\//.test(url)) return c.json({ error: 'url required' }, 400);
  await enqueue(c.env, 'derive_media', r.id, `media:${r.id}:pick:${Date.now()}`, { record_path: `${r.path}.md`, og: `url:${url}`, cutout: !WHOLE.includes(r.kind ?? '') });
  return c.json({ ok: true, queued: true });
});

/** Cut the current picture out again (or for the first time). */
things.post('/api/things/:id/recut', requireOwner, async (c) => {
  const r = await thing(c.env, c.req.param('id'));
  if (!r) return c.json({ error: 'not found' }, 404);
  const mediaId = fm(r).artwork?.media;
  if (!mediaId) return c.json({ error: 'no picture yet' }, 400);
  if (WHOLE.includes(r.kind ?? '')) return c.json({ error: 'covers are shown whole' }, 400);
  const provider = clipProvider(c.env);
  await run(c.env.DB, "INSERT OR REPLACE INTO media_variants (media_id, variant, status, provider, params_json, updated_at) VALUES (?, 'clip', 'pending', ?, '{}', ?)", mediaId, provider, now());
  await enqueue(c.env, 'derive_clip', mediaId, `clip:${mediaId}:recut:${Date.now()}`, { record_path: `${r.path}.md`, media_id: mediaId, provider, params: {} });
  return c.json({ ok: true, provider });
});

/** Change the facts a capture guesses: section, brand, price. null clears one. */
things.post('/api/things/:id/facts', requireOwner, async (c) => {
  const r = await thing(c.env, c.req.param('id'));
  if (!r) return c.json({ error: 'not found' }, 404);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const sets: Array<{ at: string[]; value: unknown }> = [];
  for (const k of ['category', 'brand', 'subtype'] as const) {
    if (!(k in body)) continue;
    const v = typeof body[k] === 'string' ? (body[k] as string).trim() : '';
    sets.push({ at: [k], value: v || undefined });
  }
  if ('price' in body) {
    const n = body.price === null || body.price === '' ? NaN : Number(body.price);
    sets.push({ at: ['price'], value: Number.isFinite(n) && n >= 0 ? n : undefined });
  }
  if (!sets.length) return c.json({ error: 'nothing to change' }, 400);
  const file = `${r.path}.md`;
  await vaultCommit(c.env, { message: `edit: ${r.title ?? r.path} (${sets.map((s) => s.at[0]).join(', ')})`, ops: [{ op: 'setIn', path: file, sets }] });
  const fresh = await vaultFor(c.env).readFile(file);
  const before = await one<Parameters<typeof afterWrite>[2]['before'] & object>(c.env.DB, 'SELECT * FROM records WHERE id = ?', r.id);
  if (fresh) await afterWrite(c.env, c.executionCtx, { before, path: file, text: fresh.text, sha: fresh.sha });
  const after = await thing(c.env, r.id);
  return c.json({ ok: true, thing: after ? await view(c.env, after) : null });
});

export interface Attention { id: string; title: string; kind: string | null; thumb: string | null; reasons: string[] }

/** Things that need a look: no section, no picture, a cutout that failed or is stuck, and captures that failed. */
export async function attentionList(env: Env): Promise<{ things: Attention[]; captures: Array<{ id: string; title: string; error: string | null; created_at: string }> }> {
  const items = await all<Row>(env.DB, "SELECT id, path, type, kind, title, visibility, frontmatter_json FROM records WHERE type = 'item' AND (kind IS NULL OR kind NOT IN ('person', 'tag'))");
  const clips = await all<{ record_id: string; status: string; updated_at: string; params_json: string | null }>(env.DB,
    "SELECT m.record_id, v.status, v.updated_at, v.params_json FROM media_variants v JOIN media m ON m.id = v.media_id WHERE v.variant = 'clip' AND v.status IN ('failed', 'pending') AND m.record_id IS NOT NULL");
  const clipBy = new Map(clips.map((x) => [x.record_id, x]));
  const listed = new Set((await all<{ item: string | null }>(env.DB, "SELECT json_extract(frontmatter_json, '$.item') AS item FROM records WHERE type = 'list-entry'")).map((e) => /\[\[([^\]|#]+)/.exec(e.item ?? '')?.[1]?.replace(/\.md$/, '')).filter(Boolean) as string[]);
  const stale = Date.now() - 60 * 60 * 1000;
  const out: Attention[] = [];
  for (const r of items) {
    const f = fm(r);
    const reasons: string[] = [];
    const onList = listed.has(r.path);
    if (r.kind === 'product' && onList && !f.category?.trim() && !f.subtype?.trim()) reasons.push('No section (shows under Other)');
    if (!f.artwork?.full && !f.artwork?.thumb && f.url && !WHOLE.includes(r.kind ?? '') && onList) reasons.push('No picture');
    const cl = clipBy.get(r.id);
    if (cl?.status === 'failed' && f.artwork?.treatment !== 'paper' && f.artwork?.treatment !== 'cover') reasons.push(`Cutout failed: ${(JSON.parse(cl.params_json ?? '{}') as { reason?: string }).reason ?? 'unknown'}`);
    if (cl?.status === 'pending' && Date.parse(cl.updated_at) < stale) reasons.push('Cutout waiting over an hour (is the Mac asleep?)');
    if (reasons.length) out.push({ id: r.id, title: r.title ?? f.title ?? r.path.split('/').pop()!, kind: r.kind, thumb: own(f.artwork?.clip ?? f.artwork?.thumb), reasons });
  }
  const failed = await all<{ id: string; title: string | null; url: string | null; why: string | null; error: string | null; created_at: string }>(env.DB,
    "SELECT id, title, url, why, error, created_at FROM captures WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20");
  return { things: out.slice(0, 50), captures: failed.map((x) => ({ id: x.id, title: x.title ?? x.url ?? x.why ?? x.id, error: x.error, created_at: x.created_at })) };
}

things.get('/api/attention', requireOwner, async (c) => c.json(await attentionList(c.env)));
