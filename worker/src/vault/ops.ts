// Declarative vault operations: serializable (they cross the Durable Object boundary) and applied against
// the freshly read head so concurrent owner edits are absorbed instead of clobbered.
import { setKeys, patchFrontmatter, parseNote, serializeNote } from '@lem/vault-core';

export type VaultOp =
  | { op: 'create'; path: string; contents: string; ifAbsent?: boolean }
  | { op: 'write'; path: string; contents: string; baseSha?: string } // editor save; baseSha guards against overwrite
  | { op: 'setKeys'; path: string; keys: Record<string, unknown>; onlyIfMissing?: string[] } // top-level frontmatter keys
  | { op: 'setIn'; path: string; sets: Array<{ at: string[]; value: unknown }> } // nested, e.g. ['artwork','full']
  | { op: 'mergeList'; path: string; key: string; items: Array<Record<string, unknown>>; matchOn: string[] } // append items missing from a list key (dedupe on matchOn)
  | { op: 'delete'; path: string };

export interface ApplyResult { path: string; status: 'added' | 'changed' | 'skipped' | 'deleted' | 'conflict'; reason?: string }

export function applyOp(op: VaultOp, current: { text: string; sha: string } | null): { contents?: string | null; result: ApplyResult } {
  switch (op.op) {
    case 'create':
      if (current) return { result: { path: op.path, status: 'skipped', reason: 'exists' } };
      return { contents: op.contents, result: { path: op.path, status: 'added' } };
    case 'write':
      if (op.baseSha && current && current.sha !== op.baseSha) return { result: { path: op.path, status: 'conflict', reason: 'changed since read' } };
      {
        const contents = current ? keepDerivedArtwork(current.text, op.contents) : op.contents;
        if (current && current.text === contents) return { result: { path: op.path, status: 'skipped', reason: 'unchanged' } };
        return { contents, result: { path: op.path, status: current ? 'changed' : 'added' } };
      }
    case 'setKeys': {
      if (!current) return { result: { path: op.path, status: 'skipped', reason: 'missing' } };
      const fm = parseNote(current.text).frontmatter;
      const locked = new Set((fm.locked as string[] | undefined) ?? []);
      const keys: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(op.keys)) {
        if (locked.has(k)) continue;
        if (op.onlyIfMissing?.includes(k) && fm[k] !== undefined && fm[k] !== null && fm[k] !== '') continue;
        keys[k] = v;
      }
      const next = setKeys(current.text, keys);
      if (next === current.text) return { result: { path: op.path, status: 'skipped', reason: 'unchanged' } };
      return { contents: next, result: { path: op.path, status: 'changed' } };
    }
    case 'setIn': {
      if (!current) return { result: { path: op.path, status: 'skipped', reason: 'missing' } };
      const fm = parseNote(current.text).frontmatter;
      const locked = new Set((fm.locked as string[] | undefined) ?? []);
      const next = patchFrontmatter(current.text, (doc) => {
        for (const s of op.sets) {
          if (locked.has(s.at.join('.')) || locked.has(s.at[0]!)) continue;
          if (s.value === undefined) doc.deleteIn(s.at);
          else doc.setIn(s.at, doc.createNode(s.value));
        }
      });
      if (next === current.text) return { result: { path: op.path, status: 'skipped', reason: 'unchanged' } };
      return { contents: next, result: { path: op.path, status: 'changed' } };
    }
    case 'mergeList': {
      if (!current) return { result: { path: op.path, status: 'skipped', reason: 'missing' } };
      const fm = parseNote(current.text).frontmatter;
      const locked = new Set((fm.locked as string[] | undefined) ?? []);
      if (locked.has(op.key)) return { result: { path: op.path, status: 'skipped', reason: 'locked' } };
      const cur = Array.isArray(fm[op.key]) ? (fm[op.key] as Array<Record<string, unknown>>) : [];
      const norm = (v: unknown) => (typeof v === 'string' ? v.replace(/^\[\[|\]\]$/g, '').split('|')[0]!.replace(/\.md$/, '').trim().toLowerCase() : JSON.stringify(v));
      const sig = (x: Record<string, unknown>) => op.matchOn.map((k) => norm(x[k])).join('\u0000');
      const seen = new Set(cur.map(sig));
      const add = op.items.filter((x) => !seen.has(sig(x)));
      if (!add.length) return { result: { path: op.path, status: 'skipped', reason: 'unchanged' } };
      const next = setKeys(current.text, { [op.key]: [...cur, ...add] });
      return { contents: next, result: { path: op.path, status: 'changed' } };
    }
    case 'delete':
      if (!current) return { result: { path: op.path, status: 'skipped', reason: 'missing' } };
      return { contents: null, result: { path: op.path, status: 'deleted' } };
  }
}

/** Files the picture pipeline makes for an artwork (cutout, sizes); an editor never produces these itself. */
const DERIVED = /^(clip|thumb|full|orig)(_size)?$/;

/**
 * An editor save carries the artwork it loaded. If the cutout (or a new size) landed after that, the save would erase
 * it (the river cutout on "Comes Again Another Day" went this way). Same picture → keep the pipeline's files that the
 * save leaves out. A different picture, or no artwork, is written as sent.
 */
export function keepDerivedArtwork(currentText: string, contents: string): string {
  const cur = parseNote(currentText).frontmatter.artwork as Record<string, unknown> | undefined;
  const next = parseNote(contents);
  const art = next.frontmatter.artwork as Record<string, unknown> | undefined;
  if (!cur || !art || typeof cur !== 'object' || typeof art !== 'object' || !cur.media || cur.media !== art.media) return contents;
  const add = Object.keys(cur).filter((k) => DERIVED.test(k) && art[k] === undefined);
  if (!add.length) return contents;
  return serializeNote({ ...next.frontmatter, artwork: { ...art, ...Object.fromEntries(add.map((k) => [k, cur[k]])) } }, next.body);
}
