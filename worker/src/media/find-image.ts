// When a shop or site page gives no usable picture, find one: the page's social image, its touch icon,
// then a brand mark. Marks are shown whole (treatment "cover"), never cut out.
import { fetchPageFactsOrShop } from '@lem/providers';

export interface FoundImage { url: string; source: 'og' | 'icon' | 'logo' | 'favicon' | 'page' | 'screenshot'; bytes: ArrayBuffer; contentType: string; title?: string }
import type { Rendered } from './render';

async function probe(url: string, source: FoundImage['source'], fetchImpl: typeof fetch): Promise<FoundImage | null> {
  try {
    const res = await fetchImpl(url, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', accept: 'image/webp,image/png,image/jpeg;q=0.9,image/gif;q=0.5' /* no AVIF: we cannot measure or resize it */ }, redirect: 'follow' });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') ?? '';
    if (!/^image\/(png|jpe?g|webp|avif|gif)/.test(ct)) return null; // no icons, no svg: they don't read as artwork
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength < 1500) return null; // tiny favicons are not worth showing
    return { url, source, bytes, contentType: ct };
  } catch {
    return null;
  }
}

export async function findImage(pageUrl: string, fetchImpl: typeof fetch = (i, o) => fetch(i, o), via?: string, render?: (url: string) => Promise<Rendered | null>): Promise<FoundImage | null> {
  let host = '';
  try { host = new URL(pageUrl).hostname.replace(/^www\./, ''); } catch { return null; }
  const facts = await fetchPageFactsOrShop(pageUrl, fetchImpl, { via }).catch(() => null);
  const abs = (u: string | undefined) => { try { return u ? new URL(u, facts?.final_url ?? pageUrl).toString() : undefined; } catch { return undefined; } };
  // the page's own picture first; a page that draws itself with JavaScript is rendered to find one
  const og = await (async () => { const u = abs(facts?.image); return u ? probe(u, 'og', fetchImpl) : null; })();
  if (og) return og;
  if (render) {
    const r = await render(pageUrl).catch(() => null);
    if (r?.image) { const f = await probe(r.image, 'page', fetchImpl); if (f) return { ...f, title: r.title }; }
    if (r?.shot && r.shot.byteLength > 5000) return { url: pageUrl, source: 'screenshot', bytes: r.shot, contentType: 'image/jpeg', title: r.title };
  }
  const candidates: Array<[string | undefined, FoundImage['source']]> = [
    [abs(facts?.icon), 'icon'],
    [`https://logo.clearbit.com/${host}?size=512`, 'logo'],
  ];
  for (const [u, source] of candidates) {
    if (!u) continue;
    const f = await probe(u, source, fetchImpl);
    if (f) return f;
  }
  return null;
}
