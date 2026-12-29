import { useCallback, useLayoutEffect, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useV2Api } from './useV2Api';
import { useV2Confirm } from './useV2Confirm';
import type { V2Message } from './useV2PodDetail';

/** What will happen to a file: null when it goes with the message. */
interface FileForecast { name: string; stays: null | 'used' | 'unknown' | 'earlier' }
interface FileOutcome { name: string; outcome: 'deleted' | 'used' | 'unknown' | 'earlier' | 'retrying' }

interface UseDeleteMessageOptions {
  podId: string | null;
  /** Takes the row out of the open pod's list. `left` is the row the server put in its place. */
  onDeleted: (messageId: string, left?: V2Message | null) => void;
  /** Asks whether somebody else deleted it, and takes the row out if so. */
  checkDeleted?: (messageId: string) => Promise<boolean>;
  /** Shows what went wrong or turned out differently. Null clears it. */
  report: (text: string | null) => void;
}

const stayingSentences = (t: TFunction, used: string[], unknown: string[], earlier: string[]): string[] => [
  ...(used.length === 1 ? [t('podChat.deleteMessage.fileUsed', { name: used[0] })] : []),
  ...(used.length > 1 ? [t('podChat.deleteMessage.filesUsed', { count: used.length })] : []),
  ...unknown.map((name) => t('podChat.deleteMessage.fileUnknown', { name })),
  ...earlier.map((name) => t('podChat.deleteMessage.fileEarlier', { name })),
];

const forecastSentences = (t: TFunction, files: FileForecast[]): string[] => {
  const named = (stays: FileForecast['stays']) => files.filter((file) => file.stays === stays).map((file) => file.name);
  const going = named(null);
  return [
    ...(going.length === 1 ? [t('podChat.deleteMessage.fileGoes', { name: going[0] })] : []),
    ...(going.length > 1 ? [t('podChat.deleteMessage.filesGo', { count: going.length })] : []),
    ...stayingSentences(t, named('used'), named('unknown'), named('earlier')),
  ];
};

/** A sentence for each file that ended differently from what the dialog said. */
const surpriseSentences = (t: TFunction, forecast: FileForecast[], outcomes: FileOutcome[]): string[] => {
  // Two files of one message can share a name, so each forecast is used once.
  const unmatched = [...forecast];
  const staying: Record<'used' | 'unknown' | 'earlier', string[]> = { used: [], unknown: [], earlier: [] };
  const others: string[] = [];
  outcomes.forEach(({ name, outcome }) => {
    const index = unmatched.findIndex((file) => file.name === name);
    const stays = index === -1 ? null : unmatched.splice(index, 1)[0].stays;
    if (outcome === 'retrying') others.push(t('podChat.deleteMessage.fileRetrying', { name }));
    else if (outcome === 'deleted') {
      if (stays) others.push(t('podChat.deleteMessage.fileWentToo', { name }));
    } else if (!stays) staying[outcome].push(name);
  });
  return [...stayingSentences(t, staying.used, staying.unknown, staying.earlier), ...others];
};

/** The rows to hand focus to once this one is gone, nearest first. */
const focusHeirs = (messageId: string): string[] => {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[id^="message-"]')).map((row) => row.id);
  const at = rows.indexOf(`message-${messageId}`);
  return at === -1 ? [] : [rows[at], rows[at + 1], rows[at - 1]].filter(Boolean);
};

// The focused key went with the row. Keep a keyboard reader at this spot in the
// list instead of back at the top of the page.
const handFocusOn = (heirs: string[]) => {
  window.setTimeout(() => {
    if (document.activeElement && document.activeElement !== document.body) return;
    heirs.map((id) => document.getElementById(id)).find(Boolean)?.focus({ preventScroll: true });
  }, 0);
};

const isGone = (err: unknown): boolean => (
  (err as { response?: { status?: number } } | undefined)?.response?.status === 404
);

/**
 * Deleting your own message: ask what happens to its files, confirm with that
 * said, delete, then say which file ended differently. It lives above the
 * message rows because the row is usually gone before the answer is back.
 *
 * Render `dialog` wherever `deleteMessage` can be called.
 */
export const useDeleteMessage = ({ podId, onDeleted, checkDeleted, report }: UseDeleteMessageOptions) => {
  const api = useV2Api();
  const { t } = useTranslation();
  const { confirm, dialog } = useV2Confirm(podId || undefined);
  const openPodRef = useRef(podId);
  useLayoutEffect(() => { openPodRef.current = podId; }, [podId]);
  const askRef = useRef(0);

  const deleteMessage = useCallback(async (message: V2Message) => {
    const messageId = String(message.id);
    const url = `/api/messages/${encodeURIComponent(messageId)}`;
    askRef.current += 1;
    const ask = askRef.current;
    const stillHere = () => openPodRef.current === podId;
    report(null);
    // Trying again can't work on a message somebody already deleted, so a 404
    // is an error only if the server doesn't confirm that.
    const failed = async (err: unknown) => {
      if (!stillHere()) return;
      const heirs = focusHeirs(messageId);
      const alreadyDeleted = isGone(err) && await checkDeleted?.(messageId).catch(() => false);
      if (!stillHere()) return;
      if (alreadyDeleted) handFocusOn(heirs);
      else report(t('podChat.deleteMessage.failed'));
    };

    let forecast: FileForecast[];
    try {
      const answer = await api.get<{ files?: FileForecast[] }>(`${url}/deletion`);
      forecast = answer?.files || [];
    } catch (err) {
      await failed(err);
      return;
    }
    // A slow answer must not open a question over another pod, or over the
    // question for a message picked after this one.
    if (!stillHere() || ask !== askRef.current) return;

    const confirmed = await confirm({
      message: t('podChat.deleteMessage.title'),
      details: [t('podChat.deleteMessage.body'), ...forecastSentences(t, forecast)],
      confirmLabel: t('podChat.deleteMessage.confirm'),
    });
    if (!confirmed) return;

    const heirs = focusHeirs(messageId);
    try {
      const answer = await api.del<{ message?: V2Message | null; files?: FileOutcome[] }>(url);
      if (!stillHere()) return;
      onDeleted(messageId, answer?.message);
      const surprises = surpriseSentences(t, forecast, answer?.files || []);
      if (surprises.length) report(surprises.join('\n'));
    } catch (err) {
      await failed(err);
      return;
    }
    handFocusOn(heirs);
  }, [api, checkDeleted, confirm, onDeleted, podId, report, t]);

  return { deleteMessage, dialog };
};
