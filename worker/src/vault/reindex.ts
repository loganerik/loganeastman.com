// What a full reindex has to do, worked out from the vault's file list and the index alone (no reads yet).
import { normalizeTarget } from '@lem/vault-core';

export interface ReindexPlan { read: string[]; drop: string[]; unchanged: number }

/**
 * Read only the files whose contents differ from what was indexed (git blob sha), and drop the rows whose file is
 * gone. A vault of hundreds of notes cannot all be re-read inside one request, and when that was tried the rows of
 * a retired list were never dropped, so the list kept being offered. `force` reads everything again.
 */
export function reindexPlan(tree: Array<{ path: string; sha: string }>, rows: Array<{ path: string; blob_sha: string | null }>, force = false): ReindexPlan {
  const files = tree.filter((f) => f.path.endsWith('.md') && !f.path.startsWith('_config/'));
  const indexed = new Map(rows.map((r) => [r.path, r.blob_sha]));
  const present = new Set(files.map((f) => normalizeTarget(f.path)));
  const read = files.filter((f) => force || indexed.get(normalizeTarget(f.path)) !== f.sha).map((f) => f.path);
  return { read, drop: rows.map((r) => r.path).filter((p) => !present.has(p)), unchanged: files.length - read.length };
}
