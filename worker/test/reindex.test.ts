// A full reindex once tried to re-read every note and ran out of time before dropping the rows of deleted files,
// so a retired list (watchlist-2020s) kept being offered and new films were filed under it.
import { describe, expect, it } from 'vitest';
import { reindexPlan } from '../src/vault/reindex';

const tree = [
  { path: 'lists/watchlist.md', sha: 'a1' },
  { path: 'lists/watchlist/once.md', sha: 'b2' },
  { path: 'items/films/once.md', sha: 'c3' },
  { path: '_config/site.md', sha: 'd4' },
  { path: '_media/index.json', sha: 'e5' },
];
const rows = [
  { path: 'lists/watchlist', blob_sha: 'a1' },
  { path: 'lists/watchlist/once', blob_sha: null }, // written optimistically by a capture, not yet read back
  { path: 'items/films/once', blob_sha: 'old' },
  { path: 'lists/watchlist-2020s', blob_sha: 'x' },
  { path: 'lists/watchlist-2020s/tuner-2025', blob_sha: 'y' },
];

describe('reindexPlan', () => {
  it('drops the rows of files that are gone', () => {
    expect(reindexPlan(tree, rows).drop).toEqual(['lists/watchlist-2020s', 'lists/watchlist-2020s/tuner-2025']);
  });
  it('reads only what changed or was never read, and never config or media', () => {
    const p = reindexPlan(tree, rows);
    expect(p.read).toEqual(['lists/watchlist/once.md', 'items/films/once.md']);
    expect(p.unchanged).toBe(1);
  });
  it('reads every note again when forced', () => {
    expect(reindexPlan(tree, rows, true).read).toEqual(['lists/watchlist.md', 'lists/watchlist/once.md', 'items/films/once.md']);
  });
});
