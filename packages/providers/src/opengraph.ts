// Fetch a page and pull the facts a human would read off it: title, description, image, site name, JSON-LD.
import type { FetchLike } from './http.ts';

export interface PageFacts { url: string; final_url: string; title?: string; description?: string; image?: string; site_name?: string; type?: string; jsonld: unknown[]; html_title?: string; icon?: string; product?: ProductFacts; /** every product photo the page offers, best guess first (og image, JSON-LD, Shopify gallery) */ images?: string[] }
export interface ProductFacts { price?: number; currency?: string; brand?: string; category?: string; availability?: string }

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[::1\]|.*\.local)$/i;

export async function fetchPageFacts(url: string, fetchImpl: FetchLike = (i, o) => fetch(i, o), opts: { timeoutMs?: number; maxBytes?: number; via?: string } = {}): Promise<PageFacts> {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol) || PRIVATE_HOST.test(u.hostname)) throw new Error('refusing to fetch private or non-http url');
  // dev: route the request through a mock while keeping the real URL for identity hints
  const target = opts.via ? `${opts.via}/${u.host}${u.pathname}${u.search}` : url;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 10_000);
  try {
    const res = await fetchImpl(target, { signal: ctl.signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (compatible; loganeastman-capture/1.0)', accept: 'text/html,application/xhtml+xml' } });
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const max = opts.maxBytes ?? 1_000_000;
    while (reader) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      size += value.length;
      if (size > max) {
        await reader.cancel();
        break;
      }
    }
    const html = new TextDecoder().decode(concat(chunks));
    return { url, final_url: res.url || url, ...parseHtmlFacts(html) };
  } finally {
    clearTimeout(t);
  }
}

/** Shopify stores answer `/products/<handle>.js` with the product as JSON even when the page itself sits behind a
 *  bot wall ("Verifying your connection..."). Gives the title, brand (vendor), price, product type and the shop's own
 *  product shot. Null for anything that is not a Shopify product. */
export async function shopifyFacts(url: string, fetchImpl: FetchLike = (i, o) => fetch(i, o), opts: { timeoutMs?: number; via?: string } = {}): Promise<PageFacts | null> {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const m = /\/products\/([^/?#]+)/.exec(u.pathname);
  if (!m || PRIVATE_HOST.test(u.hostname)) return null;
  const at = (path: string) => (opts.via ? `${opts.via}/${u.host}${path}` : `${u.origin}${path}`);
  const get = async (path: string) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 8_000);
    try {
      const res = await fetchImpl(at(path), { signal: ctl.signal, redirect: 'follow', headers: { accept: 'application/json' } });
      if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return null;
      return (await res.json()) as Record<string, unknown>;
    } catch { return null; } finally { clearTimeout(t); }
  };
  const p = await get(`/products/${m[1]!.replace(/\.(js|json)$/, '')}.js`);
  if (!p || typeof p.title !== 'string') return null;
  const cart = await get('/cart.js'); // the store's currency lives on the cart, not the product
  const currency = typeof cart?.currency === 'string' ? cart.currency : undefined;
  const abs = (s: unknown) => (typeof s === 'string' && s ? (s.startsWith('//') ? `https:${s}` : s) : undefined);
  const prices = ((p.variants as Array<{ price?: number }> | undefined) ?? []).map((v) => v.price).filter((x): x is number => typeof x === 'number');
  const cents = typeof p.price === 'number' && (!prices.length || new Set(prices).size === 1) ? p.price : undefined;
  const vendor = typeof p.vendor === 'string' && p.vendor.trim() ? p.vendor.trim() : undefined;
  const type = typeof p.type === 'string' && p.type.trim() ? p.type.trim() : undefined;
  const desc = typeof p.description === 'string' ? p.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400) : undefined;
  return {
    url, final_url: url, title: p.title, description: desc || undefined, image: abs(p.featured_image) ?? abs((p.images as unknown[] | undefined)?.[0]),
    site_name: vendor, type: 'product', jsonld: [], html_title: p.title,
    images: [...new Set(((p.images as unknown[] | undefined) ?? []).map(abs).filter((x): x is string => !!x))].slice(0, 16),
    product: { brand: vendor, category: type, ...(cents !== undefined && (!currency || currency.toUpperCase() === 'USD') ? { price: cents / 100, currency: currency ?? 'USD' } : {}) },
  };
}

const CHALLENGE_PAGE = /security checkpoint|just a moment|verifying your connection|checking your browser|access denied|attention required|are you a human|verify you are|bot verification|captcha|request blocked|pardon our interruption/i;
/** A bot wall, not the page: its title is the wall's own ("Just a moment...", "Verifying your connection..."). */
export const isChallengePage = (f: PageFacts | null | undefined): boolean => !!f && (CHALLENGE_PAGE.test(f.title ?? '') || CHALLENGE_PAGE.test(f.html_title ?? '') || (f.description ?? '').startsWith('fetch failed'));

/** fetchPageFacts, then the Shopify product feed when the page was a wall, failed, or gave no price. */
export async function fetchPageFactsOrShop(url: string, fetchImpl: FetchLike = (i, o) => fetch(i, o), opts: { timeoutMs?: number; maxBytes?: number; via?: string } = {}): Promise<PageFacts> {
  let facts: PageFacts;
  try { facts = await fetchPageFacts(url, fetchImpl, opts); } catch (e) { facts = { url, final_url: url, jsonld: [], description: `fetch failed: ${(e as Error).message}` }; }
  if (!/\/products\//.test(url) || (facts.product?.price !== undefined && !isChallengePage(facts))) return facts;
  const shop = await shopifyFacts(facts.final_url || url, fetchImpl, opts).catch(() => null);
  if (!shop) return facts;
  if (isChallengePage(facts)) return shop;
  return { ...facts, images: [...new Set([...(facts.images ?? []), ...(shop.images ?? [])])].slice(0, 16), title: facts.title ?? shop.title, image: facts.image ?? shop.image, site_name: facts.site_name ?? shop.site_name, product: { ...shop.product, ...Object.fromEntries(Object.entries(facts.product ?? {}).filter(([, v]) => v !== undefined && v !== '')) } };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&nbsp;/g, ' ').trim();

export function parseHtmlFacts(html: string): Omit<PageFacts, 'url' | 'final_url'> {
  const meta: Record<string, string> = {};
  for (const m of html.matchAll(/<meta\s+[^>]*>/gi)) {
    const tag = m[0];
    const key = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    const content = /content\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (key && content !== undefined && !(key in meta)) meta[key] = decode(content);
  }
  const jsonld: unknown[] = [];
  for (const m of html.matchAll(/<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const v = JSON.parse(m[1]!.trim());
      jsonld.push(...(Array.isArray(v) ? v : [v]));
    } catch {
      /* ignore */
    }
  }
  const html_title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  // touch icon / icon for the brand-mark fallback
  let icon: string | undefined;
  for (const m of html.matchAll(/<link\s+[^>]*>/gi)) {
    const tag = m[0];
    const rel = /rel\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase() ?? '';
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href) continue;
    if (/apple-touch-icon/.test(rel)) { icon = href; break; }
    if (!icon && /\bicon\b/.test(rel) && /\.(png|svg|webp)(\?|$)/i.test(href)) icon = href;
  }
  const product = productFacts(meta, jsonld);
  const images = [...new Set([meta['og:image'], meta['og:image:secure_url'], meta['twitter:image'], ...ldProductImages(jsonld)].filter((x): x is string => !!x && /^(https?:)?\/\//.test(x)).map((x) => (x.startsWith('//') ? `https:${x}` : x)))].slice(0, 16);
  return {
    images: images.length ? images : undefined,
    title: meta['og:title'] ?? meta['twitter:title'] ?? (html_title ? decode(html_title) : undefined),
    description: meta['og:description'] ?? meta['description'] ?? meta['twitter:description'],
    image: meta['og:image'] ?? meta['twitter:image'],
    site_name: meta['og:site_name'],
    type: meta['og:type'],
    jsonld,
    html_title: html_title ? decode(html_title) : undefined,
    icon,
    product,
  };
}

/** Photos a JSON-LD Product lists (`image` may be a string, an array, or ImageObjects). */
function ldProductImages(jsonld: unknown[]): string[] {
  const out: string[] = [];
  const take = (v: unknown) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach(take); else if (v && typeof v === 'object') { const o = v as Record<string, unknown>; take(o.contentUrl ?? o.url); } };
  const walk = (v: unknown) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { const o = v as Record<string, unknown>; if (/Product/.test(String(o['@type'] ?? ''))) take(o.image); for (const x of Object.values(o)) if (x && typeof x === 'object') walk(x); } };
  walk(jsonld);
  return out;
}

const APPAREL = /\b(shirt|tee|t-shirt|sweatshirt|hoodie|jacket|coat|jeans|pants|trousers|shorts|socks?|sweater|cardigan|knit|denim|boots?|sneakers?|shoes?|cap|hat|beanie|scarf|gloves?)\b/i;
const TEE = /\b(tee|t-shirt|crew neck)\b/i;

function productFacts(meta: Record<string, string>, jsonld: unknown[]): ProductFacts | undefined {
  const out: ProductFacts = {};
  const num = (v: unknown) => { const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : undefined; };
  if (meta['product:price:amount']) { out.price = num(meta['product:price:amount']); out.currency = meta['product:price:currency']; }
  if (meta['og:price:amount']) { out.price ??= num(meta['og:price:amount']); out.currency ??= meta['og:price:currency']; }
  if (meta['product:brand']) out.brand = meta['product:brand'];
  const nodes: Record<string, unknown>[] = [];
  const walk = (v: unknown) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { nodes.push(v as Record<string, unknown>); for (const x of Object.values(v as Record<string, unknown>)) if (x && typeof x === 'object') walk(x); } };
  walk(jsonld);
  const prod = nodes.find((n) => /Product/.test(String(n['@type'] ?? '')));
  if (prod) {
    const brand = prod.brand as { name?: string } | string | undefined;
    out.brand ??= typeof brand === 'string' ? brand : brand?.name;
    out.category ??= typeof prod.category === 'string' ? prod.category : undefined;
    const offers = ([] as unknown[]).concat(prod.offers ?? []) as Array<Record<string, unknown>>;
    const prices = offers.map((o) => num(o.price ?? (o.priceSpecification as { price?: unknown })?.price)).filter((x): x is number => x !== undefined);
    if (prices.length && out.price === undefined && (new Set(prices).size === 1)) { out.price = prices[0]; out.currency ??= String(offers[0]?.priceCurrency ?? ''); }
    out.availability = String(offers[0]?.availability ?? '').split('/').pop() || undefined;
  }
  const title = meta['og:title'] ?? '';
  if (!out.category && APPAREL.test(title)) out.category = 'Apparel';
  if (out.currency && out.currency.toUpperCase() !== 'USD') out.price = undefined; // only USD prices are shown
  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}

/** A category from the title alone (shops that block us still have a telling slug). */
export function guessCategory(title: string): string | undefined {
  return APPAREL.test(title) ? 'Apparel' : undefined;
}

/** Colour and size a shop puts in the link (?variant=fog-harbor&size=l → "Fog Harbor · Size L"). */
export function detailsFromUrl(url: string): string | undefined {
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  const nice = (v: string) => v.replace(/[-_+]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
  const parts: string[] = [];
  for (const k of ['color', 'colour', 'variant', 'style', 'finish']) { const v = u.searchParams.get(k); if (v && !/^\d+$/.test(v)) { parts.push(nice(v)); break; } }
  for (const k of ['size', 'sz']) { const v = u.searchParams.get(k); if (v) { parts.push(`Size ${v.length <= 3 ? v.toUpperCase() : nice(v)}`); break; } }
  return parts.length ? parts.join(' · ') : undefined;
}

export function apparelSubtype(title: string): string | undefined {
  if (TEE.test(title)) return 'T-shirts';
  const m = /\b(sweatshirt|hoodie|jeans|socks?|sweater|jacket|coat|shorts|hat|cap|boots?|sneakers?)\b/i.exec(title);
  return m ? m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase().replace(/^sock$/, 'socks') : undefined;
}

