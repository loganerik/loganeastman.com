// Horizon: each film/series once, under its next confirmed US release date. All dates stay on the item page.
// What is coming but has no date yet waits at the end: under its year, or "to be announced" when even that is unknown.
import type { VaultIndex } from '../loaders/index';
import type { Rec } from './content';
import type { Item } from '@lem/vault-core';
import { listsContaining } from './content';
import { nextRelease, undated } from './release';

export { nextRelease, undated };

export interface HorizonEntry { item: Rec<Item>; date: string; kind: string; why: string }

/** Groups in reading order: months (`YYYY-MM`) with a date, then years (`YYYY`) without one, then `tba`. */
export function horizon(idx: VaultIndex, today: string): Array<{ month: string; entries: HorizonEntry[] }> {
  const kinds = new Set(idx.config.site.horizon.kinds);
  const limit = new Date(today);
  limit.setDate(limit.getDate() + idx.config.site.horizon.window_days);
  const max = limit.toISOString().slice(0, 10);
  const entries: HorizonEntry[] = [];
  const later: Array<{ key: string; entry: HorizonEntry }> = [];
  for (const item of idx.ofType<Item>('item')) {
    if (!kinds.has(item.data.kind)) continue;
    const why = () => listsContaining(idx, item).map((e) => e.why).find(Boolean) ?? '';
    const n = nextRelease(item.data, today);
    if (n) {
      if (n.date <= max) entries.push({ item, date: n.date, kind: n.kind, why: why() });
      continue;
    }
    const u = undated(item.data, today);
    if (u === null || (u !== 'tba' && `${u}-01-01` > max)) continue;
    later.push({ key: String(u), entry: { item, date: '', kind: 'undated', why: why() } });
  }
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.item.data.title.localeCompare(b.item.data.title));
  later.sort((a, b) => (a.key === 'tba' ? 1 : 0) - (b.key === 'tba' ? 1 : 0) || a.key.localeCompare(b.key) || a.entry.item.data.title.localeCompare(b.entry.item.data.title));
  const groups = new Map<string, HorizonEntry[]>();
  for (const e of entries) {
    const m = e.date.slice(0, 7);
    groups.set(m, [...(groups.get(m) ?? []), e]);
  }
  for (const l of later) groups.set(l.key, [...(groups.get(l.key) ?? []), l.entry]);
  return [...groups.entries()].map(([month, entries]) => ({ month, entries }));
}
