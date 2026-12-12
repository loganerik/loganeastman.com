// When an item next comes out, from its own facts alone (no index, no theme): Horizon reads these.
import type { Item } from '@lem/vault-core';

const ORDER = ['theatrical_limited', 'theatrical', 'digital', 'physical', 'tv'] as const;

export function nextRelease(d: Item, today: string): { date: string; kind: string } | null {
  const cands: Array<{ date: string; kind: string }> = [];
  for (const k of ORDER) {
    const v = d.release_dates?.[k];
    if (typeof v === 'string' && v >= today) cands.push({ date: v, kind: k });
  }
  // a new series' first episode is its premiere: listed first so it wins the tie (the sort is stable)
  if (d.kind === 'tv' && d.first_air_date && d.first_air_date >= today) cands.push({ date: d.first_air_date, kind: 'premiere' });
  if (d.kind === 'tv' && d.next_episode?.air_date && d.next_episode.air_date >= today) cands.push({ date: d.next_episode.air_date, kind: 'episode' });
  cands.sort((a, b) => a.date.localeCompare(b.date));
  return cands[0] ?? null;
}

/** Coming, but with no date to file it under: its year (this year or later), 'tba' when there is no year, else null. */
export function undated(d: Item, today: string): number | 'tba' | null {
  if (d.finished) return null;
  const dated = Object.values(d.release_dates ?? {}).some((v) => typeof v === 'string' && v) || !!d.first_air_date || !!d.next_episode?.air_date;
  if (dated) return null; // it has come out, or its date is beyond the window
  if (d.year === undefined) return 'tba';
  return d.year >= Number(today.slice(0, 4)) ? d.year : null;
}
