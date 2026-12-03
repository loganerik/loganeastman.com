import { describe, expect, it } from 'vitest';
import { keepOldAddress, pagePath } from '../src/urls.ts';

const col = { type: 'writing', path: 'writing/columns/2026-12-03-path-of-least-resilience' };
const live = { title: 'Comes Again Another Day', collection: 'columns', visibility: 'public' };

describe('pagePath', () => {
  it('drops the date prefix and lets slug: win (the renamed column)', () => {
    expect(pagePath({ ...col, frontmatter: live })).toBe('/writing/columns/path-of-least-resilience/');
    expect(pagePath({ ...col, frontmatter: { ...live, slug: 'comes-again-another-day' } })).toBe('/writing/columns/comes-again-another-day/');
  });
  it('matches the site for items, root pages and tags', () => {
    expect(pagePath({ type: 'item', kind: 'product', path: 'items/products/weekly-case' })).toBe('/things/weekly-case/');
    expect(pagePath({ type: 'writing', path: 'writing/pages/2026-01-01-about', frontmatter: { collection: 'pages' } })).toBe('/about/');
    expect(pagePath({ type: 'tag', path: 'tags/x', frontmatter: { name: 'Los Angeles' } })).toBe('/tags/los-angeles/');
  });
});

describe('keepOldAddress', () => {
  it('forwards the old address when a live page moves', () => {
    const r = keepOldAddress(col, live, { ...live, slug: 'comes-again-another-day' });
    expect(r.forwarded).toBe('/writing/columns/path-of-least-resilience/');
    expect(r.frontmatter.redirect_from).toEqual(['/writing/columns/path-of-least-resilience/']);
  });
  it('keeps earlier forwards on a later save that does not mention them', () => {
    const before = { ...live, slug: 'comes-again-another-day', redirect_from: ['/writing/columns/path-of-least-resilience/'] };
    const r = keepOldAddress(col, before, { ...live, slug: 'comes-again-another-day', summary: 'x' });
    expect(r.forwarded).toBeNull();
    expect(r.frontmatter.redirect_from).toEqual(['/writing/columns/path-of-least-resilience/']);
  });
  it('moving back drops the forward instead of looping', () => {
    const before = { ...live, slug: 'comes-again-another-day', redirect_from: ['/writing/columns/path-of-least-resilience/'] };
    const r = keepOldAddress(col, before, { ...live, redirect_from: ['/writing/columns/path-of-least-resilience/'] });
    expect(r.frontmatter.redirect_from).toEqual(['/writing/columns/comes-again-another-day/']);
  });
  it('drafts, private pages and types without addresses get no forward', () => {
    expect(keepOldAddress(col, { ...live, draft: true }, { ...live, slug: 'new' }).forwarded).toBeNull();
    expect(keepOldAddress(col, { ...live, visibility: 'private' }, { ...live, slug: 'new' }).forwarded).toBeNull();
    expect(keepOldAddress({ type: 'person', path: 'people/a' }, { name: 'A' }, { name: 'B', slug: 'b' }).frontmatter.redirect_from).toBeUndefined();
  });
});
