// The board drawer's form for a task's title and notes. It opens on the words
// the person saw, and says what the change means for the agent before they save.
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

export interface TaskWords { title: string; notes: string }

interface Props {
  words: TaskWords;
  // The owner of the assigned agent saves the whole text as their own, so they
  // can save it unchanged too (backend services/taskAuthorship.ts).
  savesAll: boolean;
  notices: string[];
  saving: boolean;
  error: string | null;
  onSave: (change: Partial<TaskWords>) => void;
  onCancel: () => void;
  onDirty: (dirty: boolean) => void;
}

const V2BoardTaskEdit: React.FC<Props> = ({
  words, savesAll, notices, saving, error, onSave, onCancel, onDirty,
}) => {
  const { t } = useTranslation();
  const [opened] = useState(words);
  const [title, setTitle] = useState(words.title);
  const [notes, setNotes] = useState(words.notes);
  const titleChanged = title.trim() !== opened.title.trim();
  const notesChanged = notes !== opened.notes;
  const dirty = titleChanged || notesChanged;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  const save = () => onSave({
    ...(titleChanged || savesAll ? { title: titleChanged ? title.trim() : opened.title } : {}),
    ...(notesChanged || (savesAll && opened.notes) ? { notes } : {}),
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
