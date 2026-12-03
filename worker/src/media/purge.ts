// Cloudflare cache purge for URLs whose visibility flipped. Hash-named media is immutable, so this only matters
// for pages and for media that just became private.
import type { Env } from '../env';
import { pagePath } from '@lem/vault-core';

export async function purgeUrls(env: Env, urls: string[]): Promise<void> {
  if (!env.CF_ZONE_ID || !env.CF_PURGE_TOKEN || urls.length === 0) return;
  for (let i = 0; i < urls.length; i += 30) {
    await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/purge_cache`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CF_PURGE_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ files: urls.slice(i, i + 30) }),
    }).catch(() => {});
  }
}

/** Public URLs a record owns: its page and every /m/ URL in its artwork. */
export function urlsForRecord(env: Env, rec: { type: string; kind: string | null; path: string; frontmatter_json: string | null }): string[] {
  const base = env.SITE_URL.replace(/\/$/, '');
  const out: string[] = [];
  const fmAll = (() => { try { return JSON.parse(rec.frontmatter_json ?? '{}') as Record<string, unknown>; } catch { return {}; } })();
  const wl = (v: unknown) => String(v ?? '').replace(/^\[\[|\]\]$/g, '').replace(/\|.*$/, '');
  // the page itself (honouring slug:), plus the index pages that list it
  const page = rec.type === 'list-entry' ? null : pagePath({ type: rec.type, kind: rec.kind, path: rec.path, frontmatter: fmAll });
  if (page) out.push(base + page);
  if (rec.type === 'list') out.push(`${base}/lists/`);
  else if (rec.type === 'list-entry') {
    const list = wl(fmAll.list).split('/').pop(); const item = wl(fmAll.item);
    if (list) out.push(`${base}/lists/${list}/`);
    const parts = item.split('/'); const folder = parts[1]; const itemStem = parts.pop();
    const byFolder: Record<string, string> = { films: 'film', tv: 'tv', books: 'books', albums: 'albums', products: 'things', places: 'places', links: 'links', photos: 'photos' };
    if (folder && itemStem && byFolder[folder]) out.push(`${base}/${byFolder[folder]}/${itemStem}/`);
    out.push(`${base}/lists/`);
  }
  else if (rec.type === 'feed') out.push(`${base}/notes/`);
  else if (rec.type === 'review') out.push(`${base}/reviews/`);
  else if (rec.type === 'writing') out.push(`${base}/writing/`, `${base}/writing/${String(fmAll.collection ?? '')}/`);
  for (const f of Array.isArray(fmAll.redirect_from) ? fmAll.redirect_from : []) out.push(`${base}/${String(f).replace(/^\/+|\/+$/g, '')}/`);
  try {
    const fm = JSON.parse(rec.frontmatter_json ?? '{}') as { artwork?: Record<string, unknown> };
    for (const v of Object.values(fm.artwork ?? {})) if (typeof v === 'string' && v.startsWith('/m/')) out.push(base + v);
  } catch { /* ignore */ }
  out.push(`${base}/`, `${base}/rss.xml`, `${base}/feed.json`);
  return out;
}
