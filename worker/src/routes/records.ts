// Owner-facing records API used by the editor and the private hub. Every save carries the blob sha it was
// loaded from; a mismatch returns 409 with the current file so the editor can merge, never overwrite.
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireOwner } from '../auth/access';
import { one, all, run, now, json, type RecordRow } from '../db';
import { afterWrite, afterDelete } from './publish';
import { vaultFor } from '../vault/github';
import { vaultCommit } from '../do/VaultWriter';
import { indexFile } from './github';
import { parseNote, serializeNote, validateRecord, siteConfigSchema, collectionsConfigSchema, listTypesConfigSchema, newId, slugify, itemSlug, datedSlug, itemPath, listPath, listEntryPath, feedPath, reviewPath, writingPath, normalizeTarget, keepOldAddress, pagePath, conflictSides, resolveConflict, parseConflict, hasConflictMarkers, ITEM_KINDS, type ItemKind } from '@lem/vault-core';
import { loadVaultConfig } from '../vault/config';

export const records = new Hono<AppEnv>();


const slim = (r: RecordRow) => {
  const fm = json<Record<string, unknown>>(r.frontmatter_json, {});
  return { id: r.id, path: r.path, type: r.type, kind: r.kind, title: r.title, visibility: r.visibility, draft: !!fm.draft, date: fm.date ?? fm.created ?? null, collection: fm.collection ?? null, slug: fm.slug ?? null, list_type: fm.list_type ?? null, year: fm.year ?? null, conflict: !!r.conflict, excerpt: r.body_excerpt, tags: fm.tags ?? [], indexed_at: r.indexed_at };
};

records.get('/api/records', requireOwner, async (c) => {
  const q = c.req.query();
  const where: string[] = [];
  const binds: unknown[] = [];
  if (q.type) { where.push('type = ?'); binds.push(q.type); }
  if (q.kind) { where.push('kind = ?'); binds.push(q.kind); }
  if (q.visibility) { where.push('visibility = ?'); binds.push(q.visibility); }
  if (q.status === 'draft') where.push("json_extract(frontmatter_json, '$.draft') = 1");
  if (q.status === 'published') where.push("visibility = 'public' AND (json_extract(frontmatter_json, '$.draft') IS NULL OR json_extract(frontmatter_json, '$.draft') = 0)");
  if (q.conflict === '1') where.push('conflict = 1');
  if (q.q) { where.push('(instr(lower(title), ?) > 0 OR instr(path, ?) > 0 OR instr(lower(body_excerpt), ?) > 0)'); binds.push(q.q.toLowerCase(), q.q.toLowerCase(), q.q.toLowerCase()); }
  if (q.list) { where.push("(path LIKE ? OR json_extract(frontmatter_json, '$.list') LIKE ?)"); binds.push(`lists/${q.list.split('/').pop()}/%`, `%[[${q.list.replace(/^\[\[|\]\]$/g, '')}]]%`); }
  if (q.ids) { const ids = q.ids.split(',').filter(Boolean).slice(0, 100); if (ids.length) { where.push(`id IN (${ids.map(() => '?').join(',')})`); binds.push(...ids); } }
  const limit = Math.min(Number(q.limit ?? 100), 500);
  const offset = Math.max(0, Number(q.offset ?? 0));
  const rows = await all<RecordRow>(c.env.DB, `SELECT * FROM records ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY COALESCE(json_extract(frontmatter_json, '$.date'), json_extract(frontmatter_json, '$.created'), indexed_at) DESC LIMIT ? OFFSET ?`, ...binds, limit, offset);
  return c.json({ records: rows.map(slim) });
});

records.get('/api/index/:what', requireOwner, async (c) => {
  const what = c.req.param('what');
  if (what === 'tags') {
    const rows = await all<{ tag: string; n: number }>(c.env.DB, "SELECT j.value AS tag, COUNT(*) AS n FROM records, json_each(json_extract(records.frontmatter_json, '$.tags')) j GROUP BY j.value ORDER BY n DESC");
    const tagRecords = await all<RecordRow>(c.env.DB, "SELECT * FROM records WHERE type = 'tag'");
    const q = (c.req.query('q') ?? '').toLowerCase();
    return c.json({ tags: rows.filter((r) => !q || r.tag.toLowerCase().includes(q)).map((r) => ({ tag: r.tag, count: r.n, private: r.tag.startsWith('private') || tagRecords.some((t) => t.title === r.tag && t.visibility === 'private') })) });
  }
  if (what === 'people') {
    const q = (c.req.query('q') ?? '').toLowerCase();
    const rows = await all<RecordRow>(c.env.DB, "SELECT * FROM records WHERE type = 'person' ORDER BY title");
    return c.json({ people: rows.filter((r) => !q || (r.title ?? '').toLowerCase().includes(q) || (JSON.parse(r.frontmatter_json ?? '{}') as { public_alias?: string }).public_alias?.toLowerCase().includes(q)).map(slim) });
  }
  if (what === 'lists') {
    const rows = await all<RecordRow & { entries: number }>(c.env.DB, "SELECT r.*, (SELECT COUNT(*) FROM records e WHERE e.type = 'list-entry' AND e.path LIKE 'lists/' || substr(r.path, 7) || '/%') AS entries FROM records r WHERE r.type = 'list' ORDER BY r.title");
    return c.json({ lists: rows.map((r) => ({ ...slim(r), entries: r.entries })) });
  }
  return c.json({ error: 'unknown index' }, 404);
});

/** Numbers for the private home: what needs you, what is in progress, what there is. */
records.get('/api/counts', requireOwner, async (c) => {
  const n = async (sql: string, ...b: unknown[]) => (await one<{ n: number }>(c.env.DB, sql, ...b))?.n ?? 0;
  const [inbox, questions, drafts, priv, conflicts, suggestions, byType] = await Promise.all([
    n("SELECT COUNT(*) AS n FROM captures WHERE status NOT IN ('done', 'cancelled')"),
    n("SELECT COUNT(*) AS n FROM questions WHERE status = 'open'"),
    n("SELECT COUNT(*) AS n FROM records WHERE json_extract(frontmatter_json, '$.draft') = 1"),
    n("SELECT COUNT(*) AS n FROM records WHERE visibility = 'private' AND type != 'person'"),
    n('SELECT COUNT(*) AS n FROM records WHERE conflict = 1'),
    n("SELECT COUNT(*) AS n FROM suggestions WHERE status = 'open'"),
    all<{ type: string; n: number }>(c.env.DB, 'SELECT type, COUNT(*) AS n FROM records GROUP BY type'),
  ]);
  return c.json({ inbox, questions, drafts, private: priv, conflicts, suggestions, by_type: Object.fromEntries(byType.map((r) => [r.type, r.n])) });
});

records.get('/api/config', requireOwner, async (c) => c.json(await loadVaultConfig(c.env, { fresh: c.req.query('fresh') === '1' })));

records.get('/api/records/:id', requireOwner, async (c) => {
  const row = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ? OR path = ?', c.req.param('id'), normalizeTarget(c.req.param('id')));
  if (!row) return c.json({ error: 'not found' }, 404);
  const blob = await vaultFor(c.env).readFile(`${row.path}.md`);
  if (!blob) return c.json({ error: 'file missing in vault' }, 404);
  const note = parseNote(blob.text);
  const conflict = hasConflictMarkers(blob.text) ? { ...conflictSides(blob.text), hunks: parseConflict(blob.text).hunks } : null;
  return c.json({ id: row.id, path: row.path, type: row.type, frontmatter: note.frontmatter, body: note.body, raw: blob.text, sha: blob.sha, conflict });
});

const saveInput = z.object({ frontmatter: z.record(z.string(), z.unknown()).optional(), body: z.string().optional(), raw: z.string().optional(), base_sha: z.string().optional(), message: z.string().max(200).optional() });

records.put('/api/records/:id', requireOwner, async (c) => {
  const parsed = saveInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);
  const row = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ?', c.req.param('id'));
  if (!row) return c.json({ error: 'not found' }, 404);
  const file = `${row.path}.md`;
  const { frontmatter, body, raw, base_sha, message } = parsed.data;
  let contents: string;
  let forwarded: string | null = null;
  if (typeof raw === 'string') contents = raw;
  else {
    if (!frontmatter) return c.json({ error: 'frontmatter or raw required' }, 400);
    const before = json<Record<string, unknown>>(row.frontmatter_json, {});
    // a changed web address: the old one keeps working, and two pages can't share one
    const kept = keepOldAddress(row, before, { ...frontmatter, id: row.id, updated: now() });
    const fm = kept.frontmatter;
    forwarded = kept.forwarded;
    const next = pagePath({ ...row, frontmatter: fm });
    if (next && next !== pagePath({ ...row, frontmatter: before })) {
      const same = await all<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE type = ? AND id != ?', row.type, row.id);
      const taken = same.find((o) => pagePath({ ...o, frontmatter: json<Record<string, unknown>>(o.frontmatter_json, {}) }) === next);
      if (taken) return c.json({ error: `${next} is already the address of "${taken.title ?? taken.path}"` }, 400);
    }
    const v = validateRecord(fm);
    if (!v.ok) return c.json({ error: v.error }, 400);
    contents = serializeNote(fm, body ?? '');
  }
  if (hasConflictMarkers(contents)) return c.json({ error: 'the text still contains conflict markers' }, 400);
  // an item whose kind changed (a "link" that is really a book) moves to its new kind's folder; everything that
  // points at it (list entries, reviews, notes) follows in the same commit
  const newKind = row.type === 'item' && frontmatter && typeof raw !== 'string' ? String(frontmatter.kind ?? '') : '';
  if (newKind && newKind !== row.kind && (ITEM_KINDS as readonly string[]).includes(newKind)) {
    const moved = await moveItemKind(c.env, row, newKind as ItemKind, contents, base_sha);
    if (!moved.ok) return c.json({ error: moved.error }, moved.status as 409);
    return c.json({ ok: true, sha: moved.sha, commit: moved.commit, status: 'moved', path: moved.path });
  }
  const commit = await vaultCommit(c.env, { message: message ?? `edit: ${row.title ?? row.path}`, ops: [{ op: 'write', path: file, contents, baseSha: base_sha }] });
  const r = commit.results[0];
  if (r?.status === 'conflict') {
    const current = await vaultFor(c.env).readFile(file);
    const note = parseNote(current?.text ?? '');
    return c.json({ error: 'changed since you loaded it', current: { frontmatter: note.frontmatter, body: note.body, raw: current?.text, sha: current?.sha } }, 409);
  }
  const fresh = await vaultFor(c.env).readFile(file);
  if (fresh) await afterWrite(c.env, c.executionCtx, { before: row, path: file, text: fresh.text, sha: fresh.sha });
  return c.json({ ok: true, sha: fresh?.sha ?? null, commit: commit.oid, status: r?.status, path: row.path, forwarded, redirect_from: (parseNote(contents).frontmatter.redirect_from as string[] | undefined) ?? null });
});

/** Keys that describe a shop page or a web link; they mean nothing on a book, film, series or album. */
const SHOP_KEYS = ['brand', 'price', 'currency', 'category', 'subtype', 'details', 'site_name', 'og_title', 'og_description', 'source_image'];

/** Move an item to another kind's folder (same file name, same id) and repoint every record that links to it. */
async function moveItemKind(env: AppEnv['Bindings'], row: RecordRow, kind: ItemKind, contents: string, baseSha?: string): Promise<{ ok: true; path: string; sha: string | null; commit: string | null } | { ok: false; error: string; status: number }> {
  const stem = row.path.split('/').pop()!;
  const oldFile = `${row.path}.md`;
  const newFile = itemPath(kind, stem);
  const newPath = normalizeTarget(newFile);
  if (await one(env.DB, 'SELECT 1 FROM records WHERE path = ?', newPath)) return { ok: false, error: `a ${kind} already exists at ${newPath}`, status: 409 };
  const cur = await vaultFor(env).readFile(oldFile);
  if (baseSha && cur && cur.sha !== baseSha) return { ok: false, error: 'changed since you loaded it', status: 409 };
  const note = parseNote(contents);
  const fm: Record<string, unknown> = { ...note.frontmatter, kind };
  if (['film', 'tv', 'book', 'album'].includes(kind)) for (const k of SHOP_KEYS) delete fm[k];
  const text = serializeNote(fm, note.body);
  const ops: Array<{ op: 'create'; path: string; contents: string; ifAbsent: boolean } | { op: 'delete'; path: string } | { op: 'setKeys'; path: string; keys: Record<string, unknown> }> = [
    { op: 'create', path: newFile, contents: text, ifAbsent: true },
    { op: 'delete', path: oldFile },
  ];
  const oldRef = `[[${row.path}]]`, newRef = `[[${newPath}]]`;
  const pointing = await all<RecordRow>(env.DB, "SELECT * FROM records WHERE type IN ('list-entry', 'review', 'feed') AND frontmatter_json LIKE ?", `%${row.path}%`);
  const repointed: Array<{ row: RecordRow; file: string }> = [];
  for (const p of pointing) {
    const pf = json<Record<string, unknown>>(p.frontmatter_json, {});
    const keys: Record<string, unknown> = {};
    for (const k of ['item', 'about']) if (typeof pf[k] === 'string' && (pf[k] as string).replace(/\|.*\]\]$/, ']]') === oldRef) keys[k] = newRef;
    if (!Object.keys(keys).length) continue;
    ops.push({ op: 'setKeys', path: `${p.path}.md`, keys });
    repointed.push({ row: p, file: `${p.path}.md` });
  }
  const commit = await vaultCommit(env, { message: `${row.title ?? stem}: now a ${kind}`, ops });
  if (commit.results[0]?.status !== 'added') return { ok: false, error: `could not move the file to ${newFile}`, status: 409 };
  await run(env.DB, 'UPDATE records SET path = ? WHERE id = ?', newPath, row.id);
  const gh = vaultFor(env);
  const fresh = await gh.readFile(newFile);
  if (fresh) await afterWrite(env, undefined, { before: row, path: newFile, text: fresh.text, sha: fresh.sha });
  for (const r of repointed) { const f = await gh.readFile(r.file); if (f) await afterWrite(env, undefined, { before: r.row, path: r.file, text: f.text, sha: f.sha }); }
  return { ok: true, path: newPath, sha: fresh?.sha ?? null, commit: commit.oid };
}

/** Flip a record public or private in one step. A list may cascade to its entries. */
records.post('/api/records/:id/visibility', requireOwner, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { visibility?: string; cascade?: boolean };
  if (body.visibility !== 'public' && body.visibility !== 'private') return c.json({ error: 'visibility must be public or private' }, 400);
  const row = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ?', c.req.param('id'));
  if (!row) return c.json({ error: 'not found' }, 404);
  const targets: RecordRow[] = [row];
  if (body.cascade && row.type === 'list') targets.push(...(await all<RecordRow>(c.env.DB, "SELECT * FROM records WHERE type = 'list-entry' AND path LIKE ?", `lists/${row.path.split('/').pop()}/%`)));
  const t = now();
  const changed = targets.filter((r) => r.visibility !== body.visibility);
  if (changed.length) {
    await vaultCommit(c.env, { message: `${body.visibility}: ${row.title ?? row.path}${changed.length > 1 ? ` (+${changed.length - 1} entries)` : ''}`, ops: changed.map((r) => ({ op: 'setKeys' as const, path: `${r.path}.md`, keys: { visibility: body.visibility, updated: t } })) });
    const gh = vaultFor(c.env);
    for (const r of changed) { const fresh = await gh.readFile(`${r.path}.md`); if (fresh) await afterWrite(c.env, c.executionCtx, { before: r, path: `${r.path}.md`, text: fresh.text, sha: fresh.sha }); }
  }
  return c.json({ ok: true, changed: changed.map((r) => r.path), skipped: targets.filter((r) => r.visibility === body.visibility).map((r) => r.path) });
});

const createInput = z.object({
  type: z.enum(['writing', 'feed', 'review', 'list', 'list-entry', 'item', 'person', 'tag']),
  frontmatter: z.record(z.string(), z.unknown()).default({}),
  body: z.string().default(''),
});

/** Create a record with a generated id and the conventional path for its type. Returns the record ready to edit. */
records.post('/api/records', requireOwner, async (c) => {
  const parsed = createInput.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);
  const { type, body } = parsed.data;
  const fm: Record<string, unknown> = { ...parsed.data.frontmatter };
  const t = now();
  const day = t.slice(0, 10);
  const cfg = await loadVaultConfig(c.env);
  let path: string;
  const title = String(fm.title ?? fm.name ?? '').trim();
  switch (type) {
    case 'writing': {
      const coll = cfg.collections.find((x) => x.key === fm.collection) ?? cfg.collections[0];
      if (!coll) return c.json({ error: 'no writing collection configured' }, 400);
      fm.id = newId('post'); fm.type = 'writing'; fm.collection = coll.key; fm.title = title || 'Untitled'; fm.date ??= day; fm.draft ??= true; fm.visibility ??= 'public';
      path = writingPath(coll.path ?? `writing/${coll.key}`, String(fm.date), slugify(String(fm.title)) || String(fm.id).slice(5));
      break;
    }
    case 'feed':
      fm.id = newId('feed'); fm.type = 'feed'; fm.date ??= t; fm.visibility ??= 'public';
      path = feedPath(String(fm.date), String(fm.id));
      break;
    case 'review': {
      fm.id = newId('review'); fm.type = 'review'; fm.date ??= day; fm.draft ??= true; fm.visibility ??= 'public';
      if (!fm.item) return c.json({ error: 'review needs item' }, 400);
      const it = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ? OR path = ?', String(fm.item), normalizeTarget(String(fm.item).replace(/^\[\[|\]\]$/g, '')));
      if (!it) return c.json({ error: 'item not found' }, 404);
      fm.item = `[[${it.path}]]`;
      path = reviewPath(String(fm.date), it.path.split('/').pop()!);
      break;
    }
    case 'list': {
      const lt = cfg.listTypes.find((x) => x.key === fm.list_type) ?? cfg.listTypes[0];
      if (!lt) return c.json({ error: 'no list types configured' }, 400);
      fm.id = newId('list'); fm.type = 'list'; fm.list_type = lt.key; fm.title = title || lt.title; fm.visibility ??= lt.private_default ? 'private' : 'public'; fm.sort ??= 'added-desc';
      path = listPath(slugify(String(fm.title)) || lt.key);
      break;
    }
    case 'list-entry': {
      const list = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ? OR path = ?', String(fm.list ?? ''), normalizeTarget(String(fm.list ?? '').replace(/^\[\[|\]\]$/g, '')));
      const it = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ? OR path = ?', String(fm.item ?? ''), normalizeTarget(String(fm.item ?? '').replace(/^\[\[|\]\]$/g, '')));
      if (!list || !it) return c.json({ error: 'list and item required' }, 400);
      fm.id = newId('entry'); fm.type = 'list-entry'; fm.list = `[[${list.path}]]`; fm.item = `[[${it.path}]]`; fm.added ??= day; fm.state ??= 'active'; fm.visibility ??= list.visibility ?? 'public';
      path = listEntryPath(list.path.split('/').pop()!, it.path.split('/').pop()!);
      break;
    }
    case 'item': {
      const kind = String(fm.kind ?? 'link') as ItemKind;
      if (!title) return c.json({ error: 'item needs a title' }, 400);
      fm.id = newId(kind); fm.type = 'item'; fm.kind = kind; fm.title = title; fm.visibility ??= 'public';
      path = itemPath(kind, itemSlug(title, typeof fm.year === 'number' ? fm.year : undefined));
      break;
    }
    case 'person':
      if (!title) return c.json({ error: 'person needs a name' }, 400);
      fm.id = newId('person'); fm.type = 'person'; fm.name = title; delete fm.title; fm.visibility ??= 'private';
      path = `people/${slugify(title)}.md`;
      break;
    case 'tag':
      if (!title) return c.json({ error: 'tag needs a name' }, 400);
      fm.id = newId('tag'); fm.type = 'tag'; fm.name = title; delete fm.title; fm.visibility ??= 'public';
      path = `tags/${slugify(title)}.md`;
      break;
  }
  fm.created = t;
  const v = validateRecord(fm);
  if (!v.ok) return c.json({ error: v.error }, 400);
  const contents = serializeNote(fm, body);
  const commit = await vaultCommit(c.env, { message: `new ${type}: ${title || fm.id}`, ops: [{ op: 'create', path, contents, ifAbsent: true }] });
  if (commit.results[0]?.status === 'skipped') return c.json({ error: `a file already exists at ${path}` }, 409);
  const fresh = await vaultFor(c.env).readFile(path);
  if (fresh) await afterWrite(c.env, c.executionCtx, { before: null, path, text: fresh.text, sha: fresh.sha });
  return c.json({ id: fm.id, path: normalizeTarget(path), sha: fresh?.sha ?? null, frontmatter: fm, body }, 201);
});

/** What a delete would take with it: a list's entries; an item's entries (its reviews stay). */
async function deleteFootprint(env: AppEnv['Bindings'], row: RecordRow): Promise<{ entries: RecordRow[]; reviews: RecordRow[] }> {
  const stem = row.path.split('/').pop()!;
  if (row.type === 'list') return { entries: await all<RecordRow>(env.DB, "SELECT * FROM records WHERE type = 'list-entry' AND (path LIKE ? OR json_extract(frontmatter_json, '$.list') LIKE ?)", `lists/${stem}/%`, `%[[${row.path}]]%`), reviews: [] };
  if (row.type === 'item') {
    const like = [`%[[${row.path}]]%`, `%[[${stem}]]%`];
    return {
      entries: await all<RecordRow>(env.DB, "SELECT * FROM records WHERE type = 'list-entry' AND (json_extract(frontmatter_json, '$.item') LIKE ? OR json_extract(frontmatter_json, '$.item') LIKE ?)", ...like),
      reviews: await all<RecordRow>(env.DB, "SELECT * FROM records WHERE type = 'review' AND (json_extract(frontmatter_json, '$.item') LIKE ? OR json_extract(frontmatter_json, '$.item') LIKE ?)", ...like),
    };
  }
  return { entries: [], reviews: [] };
}

/** Delete a record. `?dry_run=1` only reports the footprint; a list or an item on lists needs `?cascade=1`. */
records.delete('/api/records/:id', requireOwner, async (c) => {
  const row = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ?', c.req.param('id'));
  if (!row) return c.json({ error: 'not found' }, 404);
  const foot = await deleteFootprint(c.env, row);
  if (c.req.query('dry_run')) return c.json({ type: row.type, title: row.title, entries: foot.entries.length, items_kept: row.type === 'list' ? foot.entries.length : 0, reviews: foot.reviews.length, paths: [row.path, ...foot.entries.map((e) => e.path)].slice(0, 20) });
  if (foot.entries.length && !c.req.query('cascade')) return c.json({ error: `${row.type === 'list' ? 'list has' : 'item is on'} ${foot.entries.length} ${foot.entries.length === 1 ? 'entry' : 'entries'}; pass cascade=1 to remove them too`, entries: foot.entries.length }, 409);
  const gone = [row, ...foot.entries];
  await vaultCommit(c.env, { message: `delete: ${row.title ?? row.path}${foot.entries.length ? ` (+${foot.entries.length} entries)` : ''}`, ops: gone.map((r) => ({ op: 'delete' as const, path: `${r.path}.md` })) });
  await run(c.env.DB, `DELETE FROM records WHERE id IN (${gone.map(() => '?').join(',')})`, ...gone.map((r) => r.id));
  await afterDelete(c.env, c.executionCtx, gone);
  return c.json({ ok: true, deleted: gone.map((r) => r.path), dangling_reviews: foot.reviews.map((r) => r.path) });
});

/** Resolve a conflicted file: choices per hunk, or a full raw replacement. */
records.post('/api/records/:id/resolve', requireOwner, async (c) => {
  const row = await one<RecordRow>(c.env.DB, 'SELECT * FROM records WHERE id = ?', c.req.param('id'));
  if (!row) return c.json({ error: 'not found' }, 404);
  const file = `${row.path}.md`;
  const blob = await vaultFor(c.env).readFile(file);
  if (!blob) return c.json({ error: 'file missing' }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { choices?: Array<'ours' | 'theirs' | 'both' | { text: string }>; raw?: string };
  const contents = typeof body.raw === 'string' ? body.raw : resolveConflict(parseConflict(blob.text), body.choices ?? []);
  if (hasConflictMarkers(contents)) return c.json({ error: 'still conflicted' }, 400);
  const commit = await vaultCommit(c.env, { message: `resolve: ${row.title ?? row.path}`, ops: [{ op: 'write', path: file, contents, baseSha: blob.sha }] });
  const fresh = await vaultFor(c.env).readFile(file);
  if (fresh) await indexFile(c.env, file, fresh.text, fresh.sha);
  return c.json({ ok: true, commit: commit.oid });
});

// ---- suggestions & dismissals ----
records.get('/api/suggestions', requireOwner, async (c) => {
  const rows = await all<{ id: string; from_id: string; to_id: string; kind: string; reason: string | null; confidence: number; created_at: string; from_title: string | null; to_title: string | null; from_path: string; to_path: string }>(c.env.DB,
    "SELECT s.*, a.title AS from_title, a.path AS from_path, b.title AS to_title, b.path AS to_path FROM suggestions s LEFT JOIN records a ON a.id = s.from_id LEFT JOIN records b ON b.id = s.to_id WHERE s.status = 'open' ORDER BY s.created_at DESC");
  return c.json({ suggestions: rows });
});
records.post('/api/suggestions/:id/:verb', requireOwner, async (c) => {
  const s = await one<{ id: string; from_id: string; to_id: string; kind: string; reason: string | null }>(c.env.DB, 'SELECT * FROM suggestions WHERE id = ?', c.req.param('id'));
  if (!s) return c.json({ error: 'not found' }, 404);
  const verb = c.req.param('verb');
  if (verb === 'dismiss') {
    await run(c.env.DB, "UPDATE suggestions SET status = 'dismissed' WHERE id = ?", s.id);
    await run(c.env.DB, 'INSERT OR REPLACE INTO dismissals (from_id, to_id, kind, dismissed_at) VALUES (?, ?, ?, ?)', s.from_id, s.to_id, s.kind, now());
    return c.json({ ok: true });
  }
  if (verb === 'accept') {
    const { callTool } = await import('../tools');
    await callTool({ env: c.env, principal: c.get('principal')! }, 'records_link', { from_id: s.from_id, to_id: s.to_id, kind: s.kind, note: s.reason ?? undefined, mode: 'related' });
    await run(c.env.DB, "UPDATE suggestions SET status = 'accepted' WHERE id = ?", s.id);
    return c.json({ ok: true });
  }
  return c.json({ error: 'verb must be accept or dismiss' }, 400);
});

// ---- config notes: _config/site|collections|list-types, edited as raw text ----
const CONFIG_FILES: Record<string, string> = { site: '_config/site.md', collections: '_config/collections.md', 'list-types': '_config/list-types.md' };
/** How many records use each collection and list type, so the forms can lock keys that are in use. */
records.get('/api/config/usage', requireOwner, async (c) => {
  const cols = await all<{ k: string; n: number }>(c.env.DB, "SELECT json_extract(frontmatter_json, '$.collection') AS k, COUNT(*) AS n FROM records WHERE type = 'writing' GROUP BY k");
  const lts = await all<{ k: string; n: number }>(c.env.DB, "SELECT json_extract(frontmatter_json, '$.list_type') AS k, COUNT(*) AS n FROM records WHERE type = 'list' GROUP BY k");
  return c.json({ collections: Object.fromEntries(cols.filter((r) => r.k).map((r) => [r.k, r.n])), list_types: Object.fromEntries(lts.filter((r) => r.k).map((r) => [r.k, r.n])) });
});

/** The config as the file holds it (no defaults filled in), with its sha, for the forms. */
records.get('/api/config/:name', requireOwner, async (c) => {
  const file = CONFIG_FILES[c.req.param('name')];
  if (!file) return c.json({ error: 'unknown config' }, 404);
  const blob = await vaultFor(c.env).readFile(file);
  const note = parseNote(blob?.text ?? '---\ntype: config\n---\n');
  return c.json({ path: file, frontmatter: note.frontmatter, body: note.body, sha: blob?.sha ?? null });
});

/** Save config from a form: the given keys replace the file's frontmatter keys; the note body is kept. */
records.put('/api/config/:name', requireOwner, async (c) => {
  const name = c.req.param('name');
  const file = CONFIG_FILES[name];
  if (!file) return c.json({ error: 'unknown config' }, 404);
  const { data, base_sha } = (await c.req.json().catch(() => ({}))) as { data?: Record<string, unknown>; base_sha?: string };
  if (!data || typeof data !== 'object') return c.json({ error: 'data required' }, 400);
  const cur = await vaultFor(c.env).readFile(file);
  const note = parseNote(cur?.text ?? '---\ntype: config\n---\n');
  const fm: Record<string, unknown> = { ...note.frontmatter, ...data, type: 'config' };
  try {
    if (name === 'collections') collectionsConfigSchema.parse(fm);
    else if (name === 'list-types') listTypesConfigSchema.parse(fm);
    else siteConfigSchema.parse(fm);
  } catch (e) { return c.json({ error: `invalid config: ${(e as Error).message.slice(0, 300)}` }, 400); }
  const commit = await vaultCommit(c.env, { message: `config: ${file.split('/').pop()}`, ops: [{ op: 'write', path: file, contents: serializeNote(fm, note.body), baseSha: base_sha ?? cur?.sha }] });
  if (commit.results[0]?.status === 'conflict') { const fresh = await vaultFor(c.env).readFile(file); return c.json({ error: 'changed since you loaded it', current: { frontmatter: parseNote(fresh?.text ?? '').frontmatter, sha: fresh?.sha } }, 409); }
  await c.env.KV.delete(`vault-config:${c.env.VAULT_BRANCH}`).catch(() => {});
  const fresh = await vaultFor(c.env).readFile(file);
  return c.json({ ok: true, sha: fresh?.sha ?? null });
});

records.get('/api/config/raw/:name', requireOwner, async (c) => {
  const file = CONFIG_FILES[c.req.param('name')];
  if (!file) return c.json({ error: 'unknown config' }, 404);
  const blob = await vaultFor(c.env).readFile(file);
  return c.json({ path: file, raw: blob?.text ?? '', sha: blob?.sha ?? null });
});
records.put('/api/config/raw/:name', requireOwner, async (c) => {
  const file = CONFIG_FILES[c.req.param('name')];
  if (!file) return c.json({ error: 'unknown config' }, 404);
  const { raw, base_sha } = (await c.req.json().catch(() => ({}))) as { raw?: string; base_sha?: string };
  if (typeof raw !== 'string') return c.json({ error: 'raw required' }, 400);
  const fm = parseNote(raw).frontmatter;
  try {
    if (file.endsWith('collections.md')) collectionsConfigSchema.parse(fm);
    else if (file.endsWith('list-types.md')) listTypesConfigSchema.parse(fm);
    else siteConfigSchema.parse(fm);
  } catch (e) {
    return c.json({ error: `invalid config: ${(e as Error).message.slice(0, 300)}` }, 400);
  }
  const commit = await vaultCommit(c.env, { message: `config: ${file.split('/').pop()}`, ops: [{ op: 'write', path: file, contents: raw, baseSha: base_sha }] });
  if (commit.results[0]?.status === 'conflict') return c.json({ error: 'changed since you loaded it' }, 409);
  await c.env.KV.delete(`vault-config:${c.env.VAULT_BRANCH}`).catch(() => {});
  return c.json({ ok: true, commit: commit.oid });
});
