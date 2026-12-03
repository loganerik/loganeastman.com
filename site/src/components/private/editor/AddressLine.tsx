// The page's web address, right under the title: see it, change it, or make it match a new title. A live page that
// moves keeps its old address working (the Worker adds it to redirect_from on save).
import { useState } from 'preact/hooks';
import { ADDRESSABLE, fileSlug, pagePath, slugFor } from '@lem/vault-core/urls';
import { slugify } from '@lem/vault-core/slug';
import type { Loaded } from '../api';

const clean = (v: string) => v.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '');

export default function AddressLine({ rec, fm, saved, onSlug }: { rec: Loaded; fm: Record<string, unknown>; saved: Record<string, unknown>; onSlug: (slug: string | undefined) => void }) {
  const [text, setText] = useState<string | null>(null);
  if (!ADDRESSABLE.includes(rec.type)) return null;
  const r = { type: rec.type, kind: (fm.kind as string | undefined) ?? null, path: rec.path };
  const now = pagePath({ ...r, frontmatter: fm });
  const was = pagePath({ ...r, frontmatter: saved });
  if (!now) return null;
  const live = saved.visibility !== 'private' && saved.draft !== true;
  const current = slugFor({ ...r, frontmatter: fm });
  const byTitle = ['writing', 'review', 'list'].includes(rec.type) ? slugify(String(fm.title ?? '')) : '';
  const set = (v: string) => onSlug(v && v !== fileSlug(r) ? v : undefined);
  const forwards = (Array.isArray(fm.redirect_from) ? fm.redirect_from : []).map(String);
  return (
    <div class="address">
      <span class="mono muted address__label">Address</span>
      {text !== null
        ? (
          <span class="address__edit mono">
            <span class="muted">{now.replace(/[^/]+\/$/, '')}</span>
            <input autoFocus aria-label="Web address" value={text} placeholder={fileSlug(r)} onFocus={(e) => (e.target as HTMLInputElement).select()}
              onInput={(e) => { const v = clean((e.target as HTMLInputElement).value); setText(v); set(v.replace(/-+$/, '')); }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); setText(null); } }} />
            <span class="muted">/</span>
          </span>
        )
        : live && was === now ? <a class="mono address__url" href={now} target="_blank" rel="noopener">{now}</a> : <span class="mono address__url">{now}</span>}
      <span class="chips address__tools">
        <button type="button" class="btn btn--small" onClick={() => setText(text === null ? current : null)}>{text === null ? 'Change' : 'Done'}</button>
        {byTitle && byTitle !== current && <button type="button" class="btn btn--small" onClick={() => { set(byTitle); setText(null); }}>Match the title</button>}
      </span>
      {live && was && was !== now && <p class="mono muted address__note">Saving moves it from {was}. The old address will keep working and forward here.</p>}
      {forwards.length > 0 && was === now && <p class="mono muted address__note">Old addresses that forward here: {forwards.join(', ')}</p>}
    </div>
  );
}
