// The built-in organize pipeline: fetch_source → identify → resolve_item → decide → enrich → commit → media.
// Each step's output is stored in job_steps so a retry resumes instead of redoing (and never duplicates).
import { z } from 'zod';
import type { Env } from '../env';
import { fetchPageFactsOrShop, isChallengePage, hintFromUrl, titleYearFrom, judge, Tmdb, OpenLibrary, MusicBrainz, apparelSubtype, guessCategory, detailsFromUrl, isbnIn, bookTitleFrom, type PageFacts, type Match } from '@lem/providers';
import type { Identity } from './enrich';
import { ITEM_KINDS, newId } from '@lem/vault-core';
import { one, run, now, json } from '../db';
import type { CaptureRow } from '../routes/captures';
import { llmFor, SYSTEM_RULES } from './llm';
import { LlmRefusal } from './llm/provider';
import { loadVaultConfig } from '../vault/config';
import { callTool } from '../tools/registry';
import type { OrganizeDecision } from '../tools/capture_organize';

export class NeedsOwner extends Error {
  constructor(public question: string, public options: string[] = []) {
    super(question);
  }
}
export class NonRetryable extends Error {}

type Steps = Record<string, unknown>;

/** Titles a bot wall serves instead of the page: nothing on such a page is a fact about the thing. */
const isChallenge = isChallengePage;

async function step<T>(env: Env, jobId: string, name: string, steps: Steps, fn: () => Promise<T>): Promise<T> {
  if (name in steps) return steps[name] as T;
  const out = await fn();
  steps[name] = out;
  await run(env.DB, 'INSERT OR REPLACE INTO job_steps (job_id, step, status, output_json, updated_at) VALUES (?, ?, ?, ?, ?)', jobId, name, 'done', JSON.stringify(out ?? null), now());
  return out;
}

const identifySchema = z.object({
  kind: z.enum([...ITEM_KINDS, 'none']),
  title: z.string().nullable(),
  year: z.number().int().nullable(),
  creator: z.string().nullable(),
  category: z.string().nullable().describe('for a product: the section of a list it belongs in; null otherwise'),
  confidence: z.number().min(0).max(1).describe('how sure you are of the kind; below 0.5 the owner is asked'),
  reasoning: z.string(),
});
type Identified = Omit<z.infer<typeof identifySchema>, 'confidence' | 'category'> & { confidence?: number; isbn?: string; product?: { brand?: string; category?: string; subtype?: string; details?: string } };
const KIND_OPTIONS = ['film', 'tv', 'book', 'album', 'product', 'place', 'link', 'thought'];
/** The owner answered a kind question in the inbox: "Owner answered: book" is appended to the capture's text. */
function answeredKind(text: string | null): Identified['kind'] | null {
  const m = /Owner answered:\s*(film|tv|series|book|album|product|thing|place|link|thought|note)\b/gi;
  let last: string | null = null;
  for (const x of text?.matchAll(m) ?? []) last = x[1]!.toLowerCase();
  if (!last) return null;
  return last === 'series' ? 'tv' : last === 'thing' ? 'product' : last === 'thought' || last === 'note' ? 'none' : (last as Identified['kind']);
}
const decideSchema = z.object({
  chosen_id: z.string().nullable(), // candidate id or null when none fits
  file_as: z.array(z.enum(['list', 'feed', 'review', 'writing'])),
  list: z.string().nullable(),
  ask_owner: z.string().nullable(),
});

export async function runOrganize(env: Env, job: { id: string; subject_id: string }, fetchImpl: typeof fetch = (i, o) => fetch(i, o)): Promise<void> {
  const capture = await one<CaptureRow>(env.DB, 'SELECT * FROM captures WHERE id = ?', job.subject_id);
  if (!capture) throw new NonRetryable('capture not found');
  if (capture.status === 'done' || capture.status === 'cancelled') return;
  await run(env.DB, "UPDATE captures SET status = 'processing', updated_at = ? WHERE id = ?", now(), capture.id);
  const steps: Steps = {};
  for (const r of await env.DB.prepare('SELECT step, output_json FROM job_steps WHERE job_id = ? AND status = ?').bind(job.id, 'done').all<{ step: string; output_json: string }>().then((x) => x.results))
    steps[r.step] = json(r.output_json, null);
  const cfg = await loadVaultConfig(env);
  // the sections a thing can sit under: the configured ones, then any the owner has already used on a thing
  const used = await env.DB.prepare("SELECT DISTINCT json_extract(frontmatter_json, '$.category') AS c FROM records WHERE kind = 'product' AND json_extract(frontmatter_json, '$.category') IS NOT NULL").all<{ c: string }>().then((x) => x.results.map((r) => String(r.c).trim())).catch(() => [] as string[]);
  const sections = [...new Set([...cfg.site.categories.map((c) => c.key), ...used])].filter((k) => k && k !== 'Other');
  const llm = llmFor(env);

  // 1. facts from the page
  const facts = await step<PageFacts | null>(env, job.id, 'fetch_source', steps, async () => {
    if (!capture.url) return null;
    try {
      // a Shopify page behind a bot wall still answers /products/<handle>.js: title, brand, price, picture
      return await fetchPageFactsOrShop(capture.url, fetchImpl, { via: env.PAGE_PROXY_URL || undefined });
    } catch (e) {
      return { url: capture.url, final_url: capture.url, jsonld: [], description: `fetch failed: ${(e as Error).message}` };
    }
  });

  // 2. identify: what kind of thing is this, and what should we search for?
  const identified = await step<Identified>(env, job.id, 'identify', steps, async () => {
    // the address the owner pasted, or where it led (a.co/… → amazon.com/dp/<isbn>): either may name the thing
    const hint = (capture.url ? hintFromUrl(capture.url) : null) ?? (facts?.final_url && facts.final_url !== capture.url ? hintFromUrl(facts.final_url) : null);
    const blocked = !!capture.url && isChallenge(facts);
    const usable = blocked ? null : facts;
    const ty = titleYearFrom(usable?.title ?? usable?.html_title);
    const auto = !capture.intent; // the owner left the sorting to the AI: when it cannot tell, it asks instead of guessing
    const ownerKind = answeredKind(capture.text);
    const bookish = (pt?: string) => bookTitleFrom(pt) ?? (ty ? { title: ty.title } : null);
    // the owner already told us what it is (an inbox answer): no guessing, just the name to search for
    if (ownerKind) {
      const named = capture.title ?? (ownerKind === 'book' ? bookish(usable?.title ?? usable?.html_title)?.title : ty?.title) ?? null;
      return { kind: ownerKind, title: named, year: ty?.year ?? null, creator: ownerKind === 'book' ? bookish(usable?.title ?? usable?.html_title)?.creator ?? null : null, confidence: 1, reasoning: 'the owner said so' };
    }
    if (hint?.kind === 'film' || hint?.kind === 'tv' || hint?.provider === 'imdb' || hint?.provider === 'tmdb') {
      return { kind: hint.kind ?? 'film', title: ty?.title ?? null, year: ty?.year ?? null, creator: null, confidence: 1, reasoning: `url hint: ${hint.provider}` };
    }
    if (hint?.kind === 'book' || hint?.kind === 'album') {
      const ld = (usable?.jsonld ?? []).find((x) => x && typeof x === 'object' && /Book|MusicAlbum/.test(String((x as { '@type'?: unknown })['@type'] ?? ''))) as Record<string, unknown> | undefined;
      const creator = ld ? String((ld.author as { name?: string })?.name ?? (ld.byArtist as { name?: string })?.name ?? '') || null : null;
      const b = hint.kind === 'book' ? bookish(usable?.title ?? usable?.html_title) : null;
      return { kind: hint.kind, title: (ld?.name as string) ?? b?.title ?? ty?.title ?? null, year: ty?.year ?? null, creator: creator ?? b?.creator ?? null, confidence: 1, reasoning: `url hint: ${hint.provider}`, isbn: hint.provider === 'isbn' ? hint.external_id : undefined };
    }
    // an ISBN printed on the page (Amazon puts it in the title) settles it: a book, found by that number
    const ldBook = (usable?.jsonld ?? []).find((x) => x && typeof x === 'object' && /Book/.test(String((x as { '@type'?: unknown })['@type'] ?? ''))) as Record<string, unknown> | undefined;
    const isbn = isbnIn(usable?.title, usable?.html_title, usable?.description, usable?.final_url, ldBook ? JSON.stringify(ldBook) : undefined);
    if (isbn || ldBook) {
      const b = bookish(usable?.title ?? usable?.html_title);
      const creator = ldBook ? String((ldBook.author as { name?: string })?.name ?? '') || null : null;
      return { kind: 'book', title: (ldBook?.name as string) ?? b?.title ?? null, year: ty?.year ?? null, creator: creator ?? b?.creator ?? null, confidence: 1, reasoning: isbn ? 'isbn on the page' : 'json-ld Book', isbn: isbn ?? undefined };
    }
    if (/^(book|music\.album)$/.test(usable?.type ?? '') && ty) {
      const b = usable!.type === 'book' ? bookish(usable!.title ?? usable!.html_title) : null;
      return { kind: usable!.type === 'book' ? 'book' : 'album', title: b?.title ?? ty.title, year: ty.year ?? null, creator: b?.creator ?? null, confidence: 1, reasoning: 'og:type' };
    }
    const og = usable?.type ?? '';
    if (/video\.(movie|tv_show)/.test(og) && ty) return { kind: og.includes('tv') ? 'tv' : 'film', title: ty.title, year: ty.year ?? null, creator: null, confidence: 1, reasoning: 'og:type' };
    // a shop page that already says what it is needs no model: product facts (price, brand, og:type product,
    // JSON-LD Product) make it a product
    const pageTitle = (() => {
      const t = (usable?.title ?? usable?.html_title ?? '').trim();
      if (!t) return null;
      const site = usable?.site_name?.trim();
      return site && t.toLowerCase().endsWith(site.toLowerCase()) ? t.slice(0, t.length - site.length).replace(/\s*[|–—:-]\s*$/, '').trim() || t : t;
    })();
    const ldProduct = (usable?.jsonld ?? []).some((x) => x && typeof x === 'object' && /Product/.test(String((x as { '@type'?: unknown })['@type'] ?? '')));
    const looksProduct = !!(usable?.product?.price || usable?.product?.brand || /product/i.test(usable?.type ?? '') || ldProduct);
    if (pageTitle && looksProduct && !hint?.provider) return { kind: 'product', title: pageTitle, year: null, creator: usable?.product?.brand ?? null, confidence: 1, reasoning: 'page facts: product' };
    // without a model, any other page with a title is a link; with one, the model reads the page (a book on a shop
    // page without an ISBN in sight, a film on a news site) before anything is filed as a bare link
    if (pageTitle && capture.url && !hint?.provider && !llm) return { kind: 'link', title: pageTitle, year: null, creator: null, confidence: 0.6, reasoning: 'page facts: link (no model)' };
    // the shop refused us (a bot wall) and there is nothing to read: go by the address alone rather than fail or guess
    if (capture.url && blocked && !hint?.provider) {
      const u = new URL(capture.url);
      const seg = u.pathname.split('/').filter(Boolean);
      const last = (seg[seg.length - 1] ?? '').replace(/\.[a-z]+$/i, '').replace(/^[0-9a-f-]{16,}$/i, '');
      const words = last.split(/[-_+]+/).filter((w) => w && !/^\d+$/.test(w)).map((w) => w[0]!.toUpperCase() + w.slice(1));
      const title = words.length ? words.join(' ').replace(/\bMens\b/, "Men's").replace(/\bWomens\b/, "Women's") : u.hostname.replace(/^www\./, '');
      const brand = u.hostname.replace(/^www\./, '').split('.')[0]!.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      const shopPath = /\/(products?|p|item|items|dp|shop|store)\//i.test(u.pathname + '/');
      // the owner left it to the AI and the page gave nothing to go on: that belongs in the inbox, not on the site as a guess
      if (auto && !shopPath) throw new NeedsOwner(`${u.hostname.replace(/^www\./, '')} would not show me the page. What is it?`, KIND_OPTIONS);
      const category = guessCategory(title);
      return { kind: shopPath ? 'product' : 'link', title, year: null, creator: shopPath ? brand : null, confidence: shopPath ? 0.7 : 0.5, reasoning: 'page blocked; from the url', product: shopPath ? { brand, category, subtype: category === 'Apparel' ? apparelSubtype(title) : undefined, details: detailsFromUrl(capture.url) } : undefined };
    }
    if (!llm) {
      if (!capture.url) return capture.title && capture.intent === 'list' ? { kind: 'link', title: capture.title, year: null, creator: null, confidence: 0.5, reasoning: 'named by the owner; no model' } : { kind: 'none', title: null, year: null, creator: null, confidence: 0.5, reasoning: 'no url, no model' };
      return { kind: 'link', title: ty?.title ?? null, year: null, creator: null, confidence: 0.5, reasoning: 'no model configured; filed as link' };
    }
    try {
      const r0 = await llm.structured({
        name: 'identify',
        schema: identifySchema,
        system: SYSTEM_RULES,
        user: `Owner's intent: ${capture.intent || 'unspecified (sort it yourself)'}\nURL: ${capture.url ?? '(none)'}\nThe owner named it: ${capture.title ?? '(not given)'}\nPage title: ${usable?.title ?? ''}\nPage description: ${usable?.description ?? ''}\nSite: ${usable?.site_name ?? ''}\nJSON-LD: ${JSON.stringify(usable?.jsonld ?? []).slice(0, 2000)}\nOwner's note (do not rewrite): ${capture.why}\n\nWhat kind of thing is this (${ITEM_KINDS.join(', ')} or none for a bare thought)? A page selling or describing one book, film, series or album is that thing, not a link (a shop listing for a book is a book). Give the canonical title (no shop name, no author in it) and year if it is a film/tv/book/album, and the author/artist as creator. If it is a product, give its category: one of ${sections.join(', ')} when one fits, else a short plural shoppers' word (Accessories, Kitchenware); null for anything that is not a product.`,
      });
      const { category: cat, ...rest } = r0;
      const known = sections.find((x) => x.toLowerCase() === cat?.trim().toLowerCase());
      const r: Identified = { ...rest, ...(rest.kind === 'product' && cat?.trim() ? { product: { category: known ?? cat.trim() } } : {}) };
      if (auto && rest.confidence < 0.5) throw new NeedsOwner(`I could not tell what this is${r.title ? ` (my best guess: ${r.kind === 'none' ? 'a thought' : r.kind}, "${r.title}")` : ''}. What is it?`, KIND_OPTIONS);
      return r;
    } catch (e) {
      if (e instanceof LlmRefusal) throw new NeedsOwner(`The model declined to classify this capture. What is it?`, KIND_OPTIONS);
      throw e;
    }
  });

  // 3. resolve identity at the provider
  const resolved = await step<{ match: Match['match']; identity?: Identity; candidates?: Array<{ id: string; title: string; year?: number; media_type: string; creator?: string }> }>(env, job.id, 'resolve_item', steps, async () => {
    const hint0 = (capture.url ? hintFromUrl(capture.url) : null) ?? (facts?.final_url && facts.final_url !== capture.url ? hintFromUrl(facts.final_url) : null);
    if (identified.kind === 'book') {
      const ol = new OpenLibrary(fetchImpl, env.OPENLIBRARY_BASE_URL || undefined);
      // an ISBN is the surest key, but Open Library does not hold every new book: check before trusting it, and fall
      // back to a title search; a book it has never heard of is still made from the page's own facts (decide, below)
      const isbn = identified.isbn ?? (hint0?.provider === 'isbn' ? hint0.external_id : undefined);
      if (isbn && (await ol.byIsbn(isbn).catch(() => null))) return { match: 'confident', identity: { provider: 'isbn', external_id: isbn } };
      if (hint0?.provider === 'openlibrary') return { match: 'confident', identity: { provider: 'openlibrary', external_id: hint0.external_id } };
      if (!identified.title) return { match: 'none' };
      const hits = await ol.search(identified.title, { author: identified.creator ?? undefined });
      const m = judge({ title: identified.title, year: identified.year ?? undefined }, hits.map((h) => ({ id: h.olid, title: h.title, year: h.year, popularity: h.popularity, extra: { creator: h.authors.join(', ') } })));
      if (m.match === 'confident') return { match: 'confident', identity: { provider: 'openlibrary', external_id: m.candidate.id } };
      if (m.match === 'ambiguous') return { match: 'ambiguous', candidates: m.candidates.map((c) => ({ id: c.id, title: c.title, year: c.year, media_type: 'book', creator: String(c.extra?.creator ?? '') })) };
      return { match: 'none' };
    }
    if (identified.kind === 'album') {
      const mb = new MusicBrainz(fetchImpl, env.MUSICBRAINZ_BASE_URL || undefined);
      if (hint0?.provider === 'musicbrainz') return { match: 'confident', identity: { provider: 'musicbrainz', external_id: hint0.external_id } };
      if (!identified.title) return { match: 'none' };
      const hits = await mb.search(identified.title, identified.creator ?? undefined);
      const m = judge({ title: identified.title, year: identified.year ?? undefined }, hits.map((h) => ({ id: h.rgid, title: h.title, year: h.year, popularity: h.score, extra: { creator: h.artist } })));
      if (m.match === 'confident') return { match: 'confident', identity: { provider: 'musicbrainz', external_id: m.candidate.id } };
      if (m.match === 'ambiguous') return { match: 'ambiguous', candidates: m.candidates.map((c) => ({ id: c.id, title: c.title, year: c.year, media_type: 'album', creator: String(c.extra?.creator ?? '') })) };
      return { match: 'none' };
    }
    if (identified.kind !== 'film' && identified.kind !== 'tv') return { match: 'none' };
    if (!env.TMDB_TOKEN) throw new NonRetryable('TMDB_TOKEN is not set');
    const tmdb = new Tmdb(env.TMDB_TOKEN, fetchImpl, env.TMDB_BASE_URL || undefined, env.TMDB_IMAGE_URL || undefined);
    const hint = hint0;
    if (hint?.provider === 'tmdb') return { match: 'confident', identity: { provider: 'tmdb', external_id: hint.external_id, media_type: hint.media_type ?? 'movie' } };
    if (hint?.provider === 'imdb') {
      const f = await tmdb.findByImdb(hint.external_id);
      if (f) return { match: 'confident', identity: { provider: 'tmdb', external_id: String(f.id), media_type: f.media_type } };
    }
    if (!identified.title) return { match: 'none' };
    const kind = identified.kind === 'tv' ? 'tv' : 'movie';
    let hits = await tmdb.search(identified.title, { kind, year: identified.year ?? undefined });
    if (hits.length === 0 && identified.year) hits = await tmdb.search(identified.title, { kind });
    const m = judge({ title: identified.title, year: identified.year ?? undefined }, hits.map((h) => ({ id: String(h.id), title: h.title, year: h.year, popularity: h.popularity, extra: { media_type: h.media_type } })));
    if (m.match === 'confident') return { match: 'confident', identity: { provider: 'tmdb', external_id: m.candidate.id, media_type: (m.candidate.extra?.media_type as 'movie' | 'tv') ?? kind } };
    if (m.match === 'ambiguous') return { match: 'ambiguous', candidates: m.candidates.map((c) => ({ id: c.id, title: c.title, year: c.year, media_type: String(c.extra?.media_type ?? kind) })) };
    return { match: 'none' };
  });

  // 4. decide filing (and pick among ambiguous candidates), asking the owner when it stays unclear
  const decision = await step<OrganizeDecision>(env, job.id, 'decide', steps, async () => {
    const kind = identified.kind === 'none' ? undefined : identified.kind;
    const defaultList = kind ? cfg.listTypes.find((t) => t.default_for.includes(kind))?.key : undefined;
    const existingLists = cfg.listTypes.map((t) => t.key);
    let identity = resolved.identity;
    let fileAs: OrganizeDecision['file_as'] = [];
    if (capture.intent === 'list') fileAs = [{ target: 'list', list: capture.list_hint ?? defaultList }];
    else if (capture.intent === 'feed') fileAs = [{ target: 'feed' }];
    else if (capture.intent === 'review') fileAs = [{ target: 'review' }];
    else if (capture.intent === 'writing') fileAs = [{ target: 'writing' }];
    // a Thing from the +: make the item; put it on its kind's usual list (films → watchlist) when there is one
    else if (capture.intent === 'item') fileAs = defaultList ? [{ target: 'list', list: defaultList }] : [];
    else if (identity && defaultList) fileAs = [{ target: 'list', list: capture.list_hint ?? defaultList }];
    else if (kind === 'link' || kind === undefined) fileAs = [{ target: 'feed' }];

    if (resolved.match === 'ambiguous' && resolved.candidates?.length) {
      let chosen: string | null = null;
      if (llm) {
        try {
          const d = await llm.structured({
            name: 'decide',
            schema: decideSchema,
            system: SYSTEM_RULES,
            user: `The owner captured: ${capture.url ?? ''} ${capture.title ?? ''}\nPage title: ${facts?.title ?? ''}\nOwner's note: ${capture.why}\nCandidates:\n${resolved.candidates.map((c) => `- id=${c.id} ${c.title} (${c.year ?? '?'}, ${c.media_type})`).join('\n')}\nLists available: ${existingLists.join(', ')}\nPick the candidate the owner clearly means, or null if it is not clear. Suggest file_as targets (${capture.intent ? 'the owner chose ' + capture.intent : 'owner left it to you'}).`,
            effort: 'medium',
          });
          chosen = d.chosen_id;
          if (!fileAs.length && capture.intent !== 'item' && d.file_as.length) fileAs = d.file_as.map((t) => (t === 'list' ? { target: 'list', list: d.list ?? defaultList } : { target: t })) as OrganizeDecision['file_as'];
        } catch (e) {
          if (!(e instanceof LlmRefusal)) throw e;
        }
      }
      const c = resolved.candidates.find((x) => x.id === chosen);
      if (!c) throw new NeedsOwner(`Which one did you mean?`, resolved.candidates.map((x) => `${x.title}${x.creator ? ' — ' + x.creator : ''} (${x.year ?? '?'}) [${x.media_type === 'book' ? 'openlibrary' : x.media_type === 'album' ? 'musicbrainz' : 'tmdb'}:${x.id}:${x.media_type}]`));
      identity = c.media_type === 'book' ? { provider: 'openlibrary', external_id: c.id } : c.media_type === 'album' ? { provider: 'musicbrainz', external_id: c.id } : { provider: 'tmdb', external_id: c.id, media_type: c.media_type === 'tv' ? 'tv' : 'movie' };
    }
    // a book the catalogue has never heard of (new, small press) is still a book: made from the page's facts
    const bookFromPage = kind === 'book' && !identity && !!identified.title;
    if ((kind === 'film' || kind === 'tv' || kind === 'book' || kind === 'album') && !identity && !bookFromPage) throw new NeedsOwner(`I could not find "${identified.title ?? capture.url}" at the provider. Paste a direct link (TMDB, IMDb, Open Library, MusicBrainz), or tell me the exact title and year.`);
    if (!fileAs.length) fileAs = [{ target: 'feed' }];
    const usable = facts && !isChallenge(facts) ? facts : null;
    const hintP = identified.product;
    const brandGuess = kind === 'product' ? hintP?.brand ?? identified.creator ?? undefined : undefined;
    const titleForGuess = identified.title ?? usable?.title ?? '';
    // the model's pick comes from the site's own sections, so it wins over a shop's raw category
    const category = hintP?.category ?? (kind === 'product' ? guessCategory(titleForGuess) ?? await pickCategory(llm, sections, { title: titleForGuess, brand: brandGuess ?? usable?.product?.brand, shopType: usable?.product?.category, description: usable?.description, url: capture.url }) : undefined) ?? usable?.product?.category;
    const og = !identity && (usable || hintP || brandGuess)
      ? { og_image: usable?.image, site_name: usable?.site_name, description: usable?.description,
          product: !bookFromPage && (usable?.product || usable?.title || hintP || brandGuess)
            ? { ...(usable?.product ?? {}), brand: usable?.product?.brand ?? brandGuess, category, subtype: hintP?.subtype ?? (category === 'Apparel' ? apparelSubtype(titleForGuess) : undefined), details: hintP?.details ?? (capture.url ? detailsFromUrl(capture.url) : undefined) }
            : undefined,
          ...(bookFromPage ? { book: { authors: identified.creator ? [identified.creator] : undefined, isbn13: identified.isbn ?? isbnIn(usable?.title, usable?.description, usable?.final_url) ?? undefined } } : {}) }
      : {};
    return { kind: kind ?? 'none', identity, title: identified.title ?? usable?.title ?? undefined, year: identified.year ?? undefined, url: capture.url ?? undefined, ...og, file_as: fileAs, visibility: capture.visibility as 'public' | 'private', confidence: resolved.match === 'confident' ? 0.95 : 0.7, connections: [] };
  });

  // 5+6. enrich + commit happen inside capture_organize (the same tool an external agent would call)
  const result = await callTool({ env, principal: { kind: 'builtin' } }, 'capture_organize', { capture_id: capture.id, decision });
  await run(env.DB, "UPDATE captures SET status = 'done', result_json = ?, error = NULL, updated_at = ? WHERE id = ?", JSON.stringify(result), now(), capture.id);
}

/** A product the identify step left without a section (bot wall, no model pick): one small model call files it under
 *  one of the site's sections, else a short shoppers' word. Never "Other": that is what the owner complained about. */
async function pickCategory(llm: ReturnType<typeof llmFor>, sections: string[], t: { title: string; brand?: string; shopType?: string; description?: string; url?: string | null }): Promise<string | undefined> {
  if (!llm || !t.title) return undefined;
  try {
    const r = await llm.structured({
      name: 'categorize',
      schema: z.object({ category: z.string() }),
      system: 'You file products on a personal wishlist into sections. Answer with the section name only.',
      user: `Product: ${t.title}\nBrand: ${t.brand ?? '?'}\nShop's own type: ${t.shopType ?? '?'}\nDescription: ${(t.description ?? '').slice(0, 300)}\nURL: ${t.url ?? ''}\n\nSections: ${sections.join(', ')}. Pick the one that fits; if none fits, give a short plural shoppers' word (Accessories, Kitchenware, Wellness). Never "Other".`,
    });
    const c = r.category.trim();
    if (!c || /^other$/i.test(c)) return undefined;
    return sections.find((x) => x.toLowerCase() === c.toLowerCase()) ?? c;
  } catch { return undefined; }
}

export async function askOwner(env: Env, capture: { id: string }, q: NeedsOwner, askedBy = 'builtin'): Promise<void> {
  await run(env.DB, 'INSERT INTO questions (id, capture_id, question, options_json, status, asked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', newId('q'), capture.id, q.question, JSON.stringify(q.options), 'open', askedBy, now());
  await run(env.DB, "UPDATE captures SET status = 'needs_owner', updated_at = ? WHERE id = ?", now(), capture.id);
}
