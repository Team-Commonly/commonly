import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useV2Api } from './useV2Api';
import type { V2Message } from './useV2PodDetail';

// Some agents take requests only from their owner. When a teammate asks one,
// the owner can open that request here as a draft: the request quoted, their
// own words above it. Opening or closing a draft posts nothing, and an unedited
// one can't be sent, so an agent never runs words its owner didn't write.

interface OwnerAskDraft {
  id: string;
  podId: string;
  status: 'open' | 'sent';
  threadRootId: string | null;
  replyToMessageId: string | null;
  agent: { handle: string; name: string };
  asker: { name: string };
  request: string;
}

interface OpenAsk {
  id: string;
  podId: string;
  threadId: string | null;
  handle: string;
  agentName: string;
  askerName: string;
  /** "Ben asked:", as it was written into the draft. */
  heading: string;
  quote: string;
  /** What the composer held before the draft opened. */
  before: string;
}

const isQuoted = (line: string) => line.trimStart().startsWith('>');

const handlePattern = (handle: string) => new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi');

/** True once the draft holds words beside the quote, its heading, the agent's handle and attached files. */
const hasOwnWords = (draft: string, ask: OpenAsk) => draft.split('\n').some((line) => !isQuoted(line)
  && line.trim() !== ask.heading && line.replace(handlePattern(ask.handle), '').replace(/\[\[upload:[^\]]*\]\]/g, '').trim() !== '');

/** The draft without its quote. An address with nothing written after it goes too. */
const withoutQuote = (draft: string, ask: OpenAsk) => {
  let inQuote = false;
  const rest = draft.split('\n').filter((line) => {
    inQuote = line.trim() === ask.heading || (isQuoted(line) && (inQuote || ask.quote.includes(line)));
    return !inQuote;
  }).join('\n').trimEnd();
  const address = `@${ask.handle}`;
  return rest === address || rest.endsWith(`\n${address}`) ? rest.slice(0, -address.length).trimEnd() : rest;
};

interface UseOwnerAskOptions {
  podId: string | null;
  messages: V2Message[];
  draft: string;
  setDraft: (value: string) => void;
  threadId: string | null;
  replyingTo: string | null;
  /** Points the composer at a thread, or at the pod for null. */
  aim: (threadId: string | null) => void;
  inputRef: React.RefObject<HTMLTextAreaElement>;
}

export const useOwnerAsk = ({
  podId, messages, draft, setDraft, threadId, replyingTo, aim, inputRef,
}: UseOwnerAskOptions) => {
  const { t } = useTranslation();
  const api = useV2Api();
  const location = useLocation();
  const navigate = useNavigate();
  const [ask, setAsk] = useState<OpenAsk | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef({ podId, draft, ask });
  useLayoutEffect(() => { latest.current = { podId, draft, ask }; });
  // Words written for a request, kept while the person looks at another pod.
  const leftBehind = useRef(new Map<string, string>());
  const opening = useRef(0);

  // Which requests here are the viewer's own to send. Only the server says so:
  // a line never tells anyone whose account an agent belongs to.
  const [ownedAskIds, setOwnedAskIds] = useState<Set<string>>(new Set());
  const askIds = useMemo(() => messages.map((message) => message.payload?.askId).filter(Boolean).join(), [messages]);
  useEffect(() => {
    if (!podId || !askIds) return undefined;
    let live = true;
    api.get<{ asks?: Array<{ id: string; status: string }> }>(`/api/owner-asks?podId=${encodeURIComponent(podId)}`)
      .then((data) => {
        if (live) setOwnedAskIds(new Set((data?.asks || []).filter((row) => row.status === 'open').map((row) => row.id)));
      })
      // Without an answer the lines read as they do for everyone else.
      .catch(() => {});
    return () => { live = false; };
  }, [api, podId, askIds]);

  // Sent once, a request has no button left on any line that shows it.
  const forget = (askId: string) => setOwnedAskIds((ids) => new Set([...ids].filter((id) => id !== askId)));

  const openAsk = useCallback(async (askId: string): Promise<OwnerAskDraft | null> => {
    const fromPod = latest.current.podId;
    const turn = ++opening.current;
    setNotice(null);
    if (latest.current.ask?.id === askId) {
      inputRef.current?.focus();
      return null;
    }
    const stale = () => turn !== opening.current || latest.current.podId !== fromPod;
    try {
      const data = await api.get<OwnerAskDraft>(`/api/owner-asks/${encodeURIComponent(askId)}/draft`);
      if (stale()) return null;
      if (data.podId !== fromPod) throw new Error('request from another pod');
      if (data.status === 'sent') {
        forget(askId);
        setNotice(t('podChat.ownerAsk.sent', { agent: data.agent.name }));
        return data;
      }
      const heading = t('podChat.ownerAsk.heading', { asker: data.asker.name });
      const quote = data.request.split('\n').map((line) => (line.trim() ? `> ${line}` : '>')).join('\n');
      const { draft: current, ask: previous } = latest.current;
      const before = previous ? withoutQuote(current, previous) : current.trimEnd();
      const handle = data.agent.handle.replace(/^@/, '');
      const top = [before, handlePattern(handle).test(before) ? '' : `@${handle} `].filter(Boolean).join('\n\n');
      const kept = leftBehind.current.get(askId);
      leftBehind.current.delete(askId);
      const text = !kept ? `${top}\n\n${heading}\n${quote}` : (kept.startsWith(before) ? kept : `${before}\n\n${kept}`);
      const thread = data.threadRootId || data.replyToMessageId;
      const threadToOpen = thread ? String(thread) : null;
      aim(threadToOpen);
      setAsk({
        id: askId, podId: data.podId, threadId: threadToOpen, handle, agentName: data.agent.name, askerName: data.asker.name, heading, quote, before,
      });
      setDraft(text);
      const cursor = Math.max(0, text.indexOf(`\n\n${heading}`));
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(cursor, cursor);
        // The box opens scrolled to the end of a long quote, away from where to write.
        if (inputRef.current) inputRef.current.scrollTop = 0;
      });
      return data;
    } catch (err) {
      if (stale()) return null;
      const gone = (err as { response?: { status?: number } })?.response?.status === 410;
      setNotice(t(gone ? 'podChat.ownerAsk.gone' : 'podChat.ownerAsk.failed'));
      return null;
    }
  }, [api, aim, inputRef, setDraft, t]);

  const closeAsk = useCallback(() => {
    const { ask: open, draft: current } = latest.current;
    setNotice(null);
    if (!open) return;
    setAsk(null);
    setDraft(withoutQuote(current, open));
    aim(null);
  }, [aim, setDraft]);

  // The draft belongs to its pod and thread. In another pod it is put aside; a
  // composer pointed anywhere else in this one keeps only the person's words.
  useLayoutEffect(() => {
    if (!ask || !podId) return;
    if (ask.podId !== podId) {
      leftBehind.current.set(ask.id, latest.current.draft);
      setAsk(null);
      setDraft(ask.before);
      aim(null);
    } else if (replyingTo || ask.threadId !== threadId) {
      setAsk(null);
      setDraft(withoutQuote(latest.current.draft, ask));
    }
  }, [ask, podId, threadId, replyingTo, aim, setDraft]);
  useEffect(() => { setNotice(null); }, [podId]);

  // `?ask=<id>` opens a request from Activity, an email or a task. It leaves the
  // address once read, so a reload doesn't fill the box again, and the page
  // moves to the request itself.
  const linked = useRef<string | null>(null);
  useEffect(() => {
    const search = new URLSearchParams(location.search);
    const askId = search.get('ask');
    // While moving between pods, the last pod can still be here for a moment.
    if (!podId || !askId || linked.current === location.key || !location.pathname.includes(podId)) return;
    linked.current = location.key;
    void openAsk(askId).then((data) => {
      if (latest.current.podId !== podId) return;
      search.delete('ask');
      const landOn = data?.replyToMessageId || data?.threadRootId;
      const rest = search.toString();
      navigate(`${location.pathname}${rest ? `?${rest}` : ''}${landOn ? `#message-${landOn}` : location.hash}`, { replace: true });
    });
    // Keyed on the navigation and the pod arriving, nothing else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key, podId]);

  return {
    ownedAskIds,
    openAsk,
    closeAsk,
    askId: ask?.id,
    /** Nothing but the quote so far, so there is nothing of the owner's to send. */
    needsWords: Boolean(ask && !hasOwnWords(draft, ask)),
    note: ask ? t('podChat.ownerAsk.note', { agent: ask.agentName, asker: ask.askerName }) : notice,
    /** Puts an attached file with the owner's words, above the quote. */
    withFile: (current: string, file: string) => {
      const open = latest.current.ask;
      const at = open ? current.indexOf(`\n\n${open.heading}`) : -1;
      const own = at < 0 ? current : current.slice(0, at);
      return `${own.trimEnd()}${own.trim() ? ' ' : ''}${file}${at < 0 ? '' : current.slice(at)}`;
    },
    /** The owner's message went out. */
    finishAsk: () => {
      if (ask) forget(ask.id);
      setAsk(null);
    },
  };
};
