// The board drawer's form for a task's title and notes. It opens on the words
// the person saw, and says what the change means for the agent before they save.
import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

export interface TaskWords { title: string; notes: string }
// What the person was shown: the words, what the task waited on, and its status.
export interface TaskShown extends TaskWords { dep: string | null; status: string }
// What a save sends. With `seen`, the server can refuse words written over ones
// the person never saw, and knows whether they saw that a wait was over.
export type TaskWordsChange = Partial<TaskWords> & { seen: Omit<TaskShown, 'notes'> & { notes: string | null } };

interface Props {
  // The task as it was when the form opened.
  task: TaskShown;
  // The task now, once a save was refused because they had changed.
  changedTo: TaskShown | null;
  // The owner of the assigned agent saves the whole text as their own, so they
  // can save it unchanged too (backend services/taskAuthorship.ts).
  savesAll: boolean;
  notices: string[];
  saving: boolean;
  error: string | null;
  onSave: (change: TaskWordsChange) => void;
  onCancel: () => void;
  onDirty: (dirty: boolean) => void;
}

const V2BoardTaskEdit: React.FC<Props> = ({
  task, changedTo, savesAll, notices, saving, error, onSave, onCancel, onDirty,
}) => {
  const { t } = useTranslation();
  // The task as this form last showed it, never the row's own: a change that
  // arrives meanwhile hasn't been seen.
  const [seen, setSeen] = useState(task);
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  // Boxes whose draft differs from text that changed underneath: the person picks.
  const [conflict, setConflict] = useState({ title: false, notes: false });
  if (changedTo && changedTo !== seen) {
    // A box nobody edited takes the new text, so saving can't put the old back.
    const titleKept = title.trim() !== seen.title.trim();
    const notesKept = notes !== seen.notes;
    if (!titleKept) setTitle(changedTo.title);
    if (!notesKept) setNotes(changedTo.notes);
    setConflict({
      title: titleKept && title.trim() !== changedTo.title.trim() && (conflict.title || changedTo.title !== seen.title),
      notes: notesKept && notes !== changedTo.notes && (conflict.notes || changedTo.notes !== seen.notes),
    });
    setSeen(changedTo);
  }
  const titleChanged = title.trim() !== seen.title.trim();
  const notesChanged = notes !== seen.notes;
  const dirty = titleChanged || notesChanged;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  const changedId = useId();
  const changedRef = useRef<HTMLDivElement | null>(null);
  // The save button was disabled while it saved, so focus has nowhere to be.
  useEffect(() => { if (changedTo) changedRef.current?.focus(); }, [changedTo]);

  const save = () => onSave({
    ...(titleChanged || savesAll ? { title: titleChanged ? title.trim() : seen.title } : {}),
    ...(notesChanged || (savesAll && seen.notes) ? { notes } : {}),
    seen: { ...seen, notes: seen.notes || null },
  });

  return (
    <form className="v2-board__edit" onSubmit={(event) => { event.preventDefault(); save(); }}>
      <label className="v2-board__field">
        <span>{t('board.form.title')}</span>
        {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
        <input type="text" value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
      </label>
      <label className="v2-board__field">
        <span>{t('board.detail.notes')}</span>
        <textarea value={notes} onChange={(event) => setNotes(event.target.value)} rows={5} />
      </label>
      {changedTo && (
        <div className="v2-board__changed" role="group" aria-labelledby={changedId} tabIndex={-1} ref={changedRef}>
          <p id={changedId} className="v2-board__agent-line">
            {t(conflict.title || conflict.notes ? 'board.detail.changedSince' : 'board.detail.changedSinceCheck')}
          </p>
          {(conflict.title || conflict.notes) && (
            <dl>
              {conflict.title && <><dt>{t('board.detail.titleNow')}</dt><dd>{changedTo.title}</dd></>}
              {conflict.notes && <><dt>{t('board.detail.notesNow')}</dt><dd>{changedTo.notes || t('board.detail.noDeps')}</dd></>}
            </dl>
          )}
        </div>
      )}
      {notices.map((notice) => <p key={notice} className="v2-board__agent-line">{notice}</p>)}
      {error && <p className="v2-modal__error" role="alert">{error}</p>}
      <div className="v2-board__edit-actions">
        <button type="submit" className="v2-board__key v2-board__key--ink v2-board__key--sm" disabled={saving || !title.trim() || !(dirty || savesAll)}>
          {t(saving ? 'board.focus.saving' : 'board.detail.save')}
        </button>
        <button type="button" className="v2-board__key v2-board__key--ghost v2-board__key--sm" onClick={onCancel}>{t('common.cancel')}</button>
      </div>
    </form>
  );
};

export default V2BoardTaskEdit;
