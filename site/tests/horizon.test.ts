import { describe, expect, it } from 'vitest';
import type { Item } from '@lem/vault-core';
import { nextRelease, undated } from '../src/lib/release.ts';

const today = '2026-12-12';
const film = (over: Partial<Item>): Item => ({ id: 'film_x', type: 'item', kind: 'film', title: 'X', visibility: 'public', ...over }) as Item;

describe('nextRelease', () => {
  it('is the earliest date still ahead', () => {
    expect(nextRelease(film({ year: 2027, release_dates: { theatrical_limited: '2027-01-15', digital: '2027-03-01' } }), today)).toEqual({ date: '2027-01-15', kind: 'theatrical_limited' });
    expect(nextRelease(film({ year: 2026, release_dates: { theatrical: '2026-05-01' } }), today)).toBeNull();
  });
  it('calls a new series\' first episode its premiere, and a returning one\'s the next episode', () => {
    expect(nextRelease(film({ kind: 'tv', first_air_date: '2027-01-21', next_episode: { air_date: '2027-01-21' } }), today)).toEqual({ date: '2027-01-21', kind: 'premiere' });
    expect(nextRelease(film({ kind: 'tv', first_air_date: '2025-03-25', next_episode: { air_date: '2027-03-16' } }), today)).toEqual({ date: '2027-03-16', kind: 'episode' });
  });
});

describe('undated', () => {
  it('files a film with a year but no date under that year', () => {
    expect(undated(film({ year: 2027 }), today)).toBe(2027);
    expect(undated(film({ year: 2026 }), today)).toBe(2026);
  });
  it('is to be announced when there is no year either', () => {
    expect(undated(film({}), today)).toBe('tba');
  });
  it('leaves out what is old, already out, or already seen', () => {
    expect(undated(film({ year: 2025 }), today)).toBeNull();
    expect(undated(film({ year: 2027, release_dates: { theatrical: '2026-11-01' } }), today)).toBeNull();
    expect(undated(film({ year: 2027, finished: '2026-12-01' }), today)).toBeNull();
    expect(undated(film({ kind: 'tv', first_air_date: '2026-01-01' }), today)).toBeNull();
  });
});
