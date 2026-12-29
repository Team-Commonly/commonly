// The words an edit replaced, on its line in a task's history: shown on request,
// and removable by the people the server allows.
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TaskWords } from './V2BoardTaskEdit';

export type ReplacedWords = Partial<TaskWords> & { canRemove?: true };

interface Props {
  replaced?: ReplacedWords;
  removed?: { by: string; at: string };
  timeLabel: (time: number) => string;
  // Asks, then removes. False when the person kept the words.
  onRemove: () => Promise<boolean>;
}

const V2BoardReplacedText: React.FC<Props> = ({ replaced, removed, timeLabel, onRemove }) => {
  const { t } = useTranslation();
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [removedHere, setRemovedHere] = useState(0);
  const removedRef = useRef<HTMLSpanElement | null>(null);
  // The button goes with the words, so focus moves to the line that replaces them.
  useEffect(() => { if (removedHere) removedRef.current?.focus(); }, [removedHere]);

  const remove = async () => {
    if (removing) return;
    setRemoving(true);
    setFailed(false);
    try {
      if (await onRemove()) setRemovedHere((count) => count + 1);
    } catch {
      setFailed(true);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <>
      {removed && (
        <span className="v2-board__replaced-removed" tabIndex={-1} ref={removedRef}>
          {t('board.detail.oldTextRemoved', { name: removed.by })}
          {Number.isFinite(Date.parse(removed.at)) && <> <span className="v2-board__update-time">{timeLabel(Date.parse(removed.at))}</span></>}
        </span>
      )}
      {replaced && (
        <details className="v2-board__replaced">
          <summary>{t('board.detail.oldText')}</summary>
          {[replaced.title, replaced.notes].filter(Boolean).map((words) => <p key={words}>{words}</p>)}
          {replaced.canRemove && (
            // Not `disabled` while it removes: that would drop keyboard focus.
            <button type="button" className="v2-board__replaced-remove v2-board__key v2-board__key--soft v2-board__key--sm" aria-disabled={removing} onClick={remove}>
              {t('board.detail.removeOldText')}
            </button>
          )}
          {failed && <p className="v2-modal__error" role="alert">{t('board.detail.removeOldTextError')}</p>}
        </details>
      )}
    </>
  );
};

export default V2BoardReplacedText;
