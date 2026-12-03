// The public address of a record, the same rule the site's pages use (site/src/lib/urls.ts): a `slug:` key wins,
// else the file name (writing and reviews drop their date prefix). Shared so the Worker (cache purges, keeping an
// old address alive when a slug changes) and the owner UI agree with the build. Depends only on slugify, so the
// browser can import it without the schemas.
import { slugify } from './slug.ts';

export const KIND_ROUTES: Record<string, string> = { film: 'film', tv: 'tv', book: 'books', album: 'albums', product: 'things', place: 'places', link: 'links', photo: 'photos' };
const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}-/;

export interface AddressOf { type: string; kind?: string | null; path: string; frontmatter?: Record<string, unknown> | null }

/** The default address segment, ignoring any `slug:` (what a blank Web address gives). */
export function fileSlug(r: Pick<AddressOf, 'type' | 'path'>): string {
  const stem = r.path.replace(/\.md$/, '').split('/').pop()!;
  return r.type === 'writing' || r.type === 'review' ? stem.replace(DATE_PREFIX, '') : stem;
}

export function slugFor(r: AddressOf): string {
  const s = r.frontmatter?.slug;
  if (typeof s === 'string' && s.trim()) return slugify(s) || r.path.replace(/\.md$/, '').split('/').pop()!;
  return fileSlug(r);
}

/** Site-relative page path ("/writing/columns/x/"), or null for records without a page of their own. */
export function pagePath(r: AddressOf, rootCollections: string[] = ['pages']): string | null {
  const fm = r.frontmatter ?? {};
  const stem = r.path.replace(/\.md$/, '').split('/').pop()!;
  switch (r.type) {
    case 'item': return `/${KIND_ROUTES[r.kind ?? String(fm.kind ?? '')] ?? r.kind ?? fm.kind}/${slugFor(r)}/`;
    case 'list': return `/lists/${slugFor(r)}/`;
    case 'writing': {
      const c = String(fm.collection ?? '');
      return rootCollections.includes(c) ? `/${slugFor(r)}/` : `/writing/${c}/${slugFor(r)}/`;
    }
    case 'feed': return `/notes/${slugFor(r)}/`;
    case 'review': return `/reviews/${slugFor(r)}/`;
    case 'person': return `/people/${stem}/`;
    case 'tag': return `/tags/${slugify(String(fm.name ?? '')) || stem}/`;
    default: return null;
  }
}

/** Types whose address the owner can change with `slug:`. */
export const ADDRESSABLE = ['writing', 'review', 'item', 'list'];

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v.trim() ? [v] : []);
const norm = (p: string) => `/${p.trim().replace(/^\/+|\/+$/g, '')}/`;

/**
 * A save that changes a live page's address keeps the old one working: the old path joins `redirect_from` (the site
 * turns those into forwarding pages). The new path is never listed, so renaming back undoes the forward instead of
 * looping. Returns the frontmatter to write and the address that now forwards, if any.
 */
export function keepOldAddress(r: { type: string; kind?: string | null; path: string }, before: Record<string, unknown> | null, after: Record<string, unknown>, rootCollections?: string[]): { frontmatter: Record<string, unknown>; forwarded: string | null } {
  if (!ADDRESSABLE.includes(r.type)) return { frontmatter: after, forwarded: null };
  const next = pagePath({ ...r, frontmatter: after }, rootCollections);
  const prev = before ? pagePath({ ...r, frontmatter: before }, rootCollections) : null;
  const wasLive = !!before && before.visibility !== 'private' && before.draft !== true;
  // a save that doesn't mention redirect_from (an editor opened before the last forward was added) keeps the file's
  const list = asList('redirect_from' in after ? after.redirect_from : before?.redirect_from).map(norm);
  const add = wasLive && prev && next && prev !== next && !list.includes(prev) ? [prev] : [];
  const kept = [...list, ...add].filter((p, i, a) => p !== next && a.indexOf(p) === i);
  const frontmatter = { ...after };
  if (kept.length) frontmatter.redirect_from = kept;
  else delete frontmatter.redirect_from;
  return { frontmatter, forwarded: add[0] ?? null };
}
