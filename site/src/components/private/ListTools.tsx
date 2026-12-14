// Owner tools on a list page: the list's own row (visibility, edit, delete) and, for every entry, Edit item /
// Edit note / Done (or Got it) / shelf / Remove, all handled here through one delegated click listener. One editor opens for
// whichever entry or item you pick.
import { useEffect, useRef, useState } from 'preact/hooks';
import Editor from './editor/Editor';
import { api, getRecord, saveRecord } from './api';
import VisibilityPill from './ui/VisibilityPill';
import DeleteButton from './ui/DeleteButton';
import { deleteWithUndo } from './ui/useDelete';
import { toast } from './ui/toast';

export default function ListTools({ listId, listTitle, visibility = 'public' }: { listId?: string; listTitle?: string; visibility?: string }) {
  const [edit, setEdit] = useState<{ id: string; title: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onClick = async (ev: MouseEvent) => {
      const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-edit], button[data-remove], button[data-state], button[data-complete], button[data-shelf]');
      if (!b) return;
      const row = b.closest<HTMLElement>('[data-entry], .entry');
      if (b.dataset.edit) {
        setEdit({ id: b.dataset.edit, title: b.dataset.editTitle ?? '' });
        setTimeout(() => box.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
        return;
      }
      if (b.dataset.remove) {
        deleteWithUndo({ id: b.dataset.remove, title: b.dataset.removeTitle, type: 'list-entry' }, row);
        return;
      }
      if (b.dataset.complete) {
        const want = b.dataset.review !== undefined;
        b.disabled = true;
        try {
          const r = await api<{ moved: boolean; already?: boolean; review?: { id: string; path: string }; sent_to?: { title: string; shelf?: string } }>(`/api/entries/${b.dataset.complete}/complete`, { method: 'POST', body: JSON.stringify({ review: want }) });
          if (r.moved && row) row.hidden = true; else if (row) { row.classList.add('entry--done'); row.dataset.state = 'done'; }
          const label = b.textContent?.trim() || 'Finished';
          toast(r.already ? 'Already finished'
            : r.sent_to ? `${label} · “${b.dataset.completeTitle}” leaves this list for ${r.sent_to.title}${r.sent_to.shelf ? ` (${r.sent_to.shelf})` : ''} after the next build`
            : r.moved ? `Finished · “${b.dataset.completeTitle}” is on its done list after the next build`
            : b.dataset.finishTitle ? `${label} · it moves under ${b.dataset.finishTitle} after the next build` : 'Marked finished');
          if (r.review) { setEdit({ id: r.review.id, title: `Review · ${b.dataset.completeTitle}` }); setTimeout(() => box.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }
        } catch (e) { b.disabled = false; toast('Could not finish it: ' + (e as Error).message); }
        return;
      }
      if (b.dataset.shelf) {
        b.disabled = true;
        try {
          const r = await getRecord(b.dataset.shelf);
          const { shelf: _was, ...fm } = r.frontmatter as Record<string, unknown>;
          await saveRecord(r.id, b.dataset.shelfTo === 'on' ? { ...fm, shelf: true } : fm, r.body, r.sha);
          toast(`Moved to ${b.dataset.shelfTitle} · the page catches up after the next build`);
        } catch (e) { b.disabled = false; toast('Could not move it: ' + (e as Error).message); }
        return;
      }
      if (b.dataset.state) {
        b.disabled = true;
        try {
          const r = await getRecord(b.dataset.state);
          const next = b.dataset.stateTo ?? 'done';
          await saveRecord(r.id, { ...r.frontmatter, state: next, ...(next === 'done' ? { finished: new Date().toISOString().slice(0, 10) } : {}) }, r.body, r.sha);
          if (row) { row.classList.toggle('entry--done', next === 'done'); row.dataset.state = next; }
          toast(next === 'done' ? 'Marked finished · it moves under Finished after the next build' : 'Back on the list · after the next build');
        } catch (e) { b.disabled = false; toast('Could not change it: ' + (e as Error).message); }
      }
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);
  return (
    <div ref={box} class="list-tools">
      {listId && !edit && (
        <p class="chips owner-row owner-row--tight">
          <VisibilityPill id={listId} value={visibility} type="list" />
          <button type="button" class="btn btn--soft btn--small" data-edit={listId} data-edit-title={listTitle ?? 'This list'}>Edit list</button>
          <DeleteButton rec={{ id: listId, title: listTitle, type: 'list' }} target={() => document.querySelector<HTMLElement>('main') ?? null} onDone={() => { location.href = '/lists/'; }} />
        </p>
      )}
      {edit && (
        <div class="inline-edit">
          <p class="mono muted">Editing · {edit.title}</p>
          <Editor key={edit.id} id={edit.id} inline onDone={(saved) => { setEdit(null); if (saved) toast('Saved · the page updates after the next build'); }} onDeleted={() => setEdit(null)} />
        </div>
      )}
    </div>
  );
}
