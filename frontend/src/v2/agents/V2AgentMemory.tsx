import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import axios from '../../utils/axiosConfig';
import V2Avatar from '../components/V2Avatar';
import { usePhone } from '../connectors/usePhone';
import { AGENT_MEMORY_EDITOR_ID } from './V2AgentPolicy';
import { useTalkToAgent } from './useTalkToAgent';
import { localizeRelativeTime } from '../utils/localizeRelativeTime';
import { AgentConnection, connectionLabel, fetchOwnedConnection } from '../utils/agentConnection';
import { useV2Confirm } from '../hooks/useV2Confirm';
import '../primitives/primitives.css';
import './V2AgentMemory.css';

// Owner/admin memory index, as served by GET /api/agent-memory/:agentName/:instanceId.
interface MemoryNote { header: string; snippet: string }
interface MemorySection { key: string; label: string; kind: string; updatedAt?: string | null; notes: MemoryNote[] }
// F775: notes belong to the pod they were written in. Text arrives only for a
// pod the viewer is in; any other pod is a count.
export interface PodNote {
  id: string; text: string; date: string | null; status: 'confirmed' | 'unconfirmed';
  fromKind?: 'owner' | 'person' | 'agent' | 'deleted' | 'unknown'; fromName?: string;
}
// `sections`: the pod holds the sections a driver saved for it (one row of its
// own, not a note; `total` counts notes only). `sectionSnippets` are short
// excerpts of them, for a pod the viewer is in.
export interface PodNotesRow {
  /** Null for an admin, on a pod that is private to its members. Always set for the owner. */
  podId: string | null; name: string | null; type: string | null; installed: boolean;
  total: number; pending: number; canDelete: boolean; notes?: PodNote[];
  sections?: boolean; sectionSnippets?: string[];
}
export interface MemoryIndex {
  viewerRole: 'owner' | 'admin'; totalEntries: number; sections: MemorySection[];
  noteCount?: number;
  podNotes?: PodNotesRow[];
  ownerNotes?: PodNote[];
  fromBefore?: { notes?: PodNote[] };
  memoryOffPods?: Array<{ podId: string; name: string }>;
}

// Which backend sections land in which group, in the d215 frame's order. Journal
// is the dated log. Soul is the agent's identity and shared is the memory other
// agents can read; each has its own group. Long-term memory is split by its own
// headings (see splitLongTerm). Any other section lands in How I work so nothing
// is hidden. Change the mapping here only.
export const MEMORY_GROUPS = [
  { id: 'rules', label: 'Rules' },
  { id: 'how', label: 'How I work' },
  { id: 'journal', label: 'Journal' },
  { id: 'identity', label: 'Identity' },
  { id: 'shared', label: 'Shared' },
] as const;

type GroupId = typeof MEMORY_GROUPS[number]['id'];
interface GroupedSection { key: string; label: string; updatedAt: string | null; notes: MemoryNote[] }

const JOURNAL_KEYS = new Set(['daily', 'cycles']);
// A long_term heading whose first word names a rule goes under Rules.
const RULE_HEADING = /^(rules?|never|always|don'?t)\b/i;

const sectionGroup = (key: string): GroupId => {
  if (JOURNAL_KEYS.has(key)) return 'journal';
  if (key === 'soul') return 'identity';
  if (key === 'shared') return 'shared';
  return 'how';
};

// Splits a long_term section's headings into Rules and How I work. The
// "Overview" note (text before the first heading) is How I work.
export const splitLongTerm = (section: MemorySection): Record<'rules' | 'how', GroupedSection | null> => {
  const rules = section.notes.filter((n) => RULE_HEADING.test(n.header));
  const how = section.notes.filter((n) => !RULE_HEADING.test(n.header));
  const make = (notes: MemoryNote[]): GroupedSection | null => (
    notes.length ? { key: section.key, label: section.label, updatedAt: section.updatedAt ?? null, notes } : null
  );
  return { rules: make(rules), how: make(how) };
};

export const groupSections = (sections: MemorySection[]) => {
  const byGroup: Record<GroupId, GroupedSection[]> = {
    rules: [], how: [], journal: [], identity: [], shared: [],
  };
  for (const s of sections) {
    if (s.key === 'long_term') {
      const split = splitLongTerm(s);
      if (split.rules) byGroup.rules.push(split.rules);
      if (split.how) byGroup.how.push(split.how);
      continue;
    }
    byGroup[sectionGroup(s.key)].push({ key: s.key, label: s.label, updatedAt: s.updatedAt ?? null, notes: s.notes });
  }
  return MEMORY_GROUPS.map((g) => ({
    id: g.id,
    label: g.label,
    sections: byGroup[g.id],
  }));
};

// Frame icons (docs/design/artboards/d215, #s-memory): stroke-only, 1.8 weight.
const ICON_PATHS: Record<'pin' | 'brain' | 'cal' | 'id' | 'share' | 'search' | 'info' | 'chev' | 'chat' | 'back' | 'edit', React.ReactNode> = {
  edit: <path d="M4 20h4l10-10-4-4L4 16v4zM13 7l4 4" />,
  chev: <path d="m6 9 6 6 6-6" />,
  back: <path d="M19 12H5M12 19l-7-7 7-7" />,
  chat: <path d="M21 12a8 8 0 0 1-11.8 7L3 21l2-6.2A8 8 0 1 1 21 12z" />,
  pin: <path d="M12 17v5M8 3h8l-1 6 3 4H6l3-4z" />,
  brain: <path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V5a2 2 0 0 0-3-1zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1" />,
  cal: <><rect x="3" y="5" width="18" height="16" rx="2.5" /><path d="M3 10h18M8 3v4M16 3v4" /></>,
  id: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><circle cx="9" cy="12" r="2.4" /><path d="M14 10h4M14 14h3" /></>,
  share: <><circle cx="18" cy="5" r="2.5" /><circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="19" r="2.5" /><path d="m8.2 10.8 7.6-4.4M8.2 13.2l7.6 4.4" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 16v-4M12 8h.01" /></>,
};
const MemIcon: React.FC<{ name: keyof typeof ICON_PATHS; size?: number; className?: string }> = ({ name, size = 16, className }) => (
  <svg className={`i${className ? ` ${className}` : ''}`} viewBox="0 0 24 24" width={size} height={size} aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    {ICON_PATHS[name]}
  </svg>
);
const GROUP_ICON: Record<GroupId, 'pin' | 'brain' | 'cal' | 'id' | 'share'> = {
  rules: 'pin', how: 'brain', journal: 'cal', identity: 'id', shared: 'share',
};

// The frame marks an empty group with a dash, not a zero.
const countLabel = (n: number) => (n > 0 ? String(n) : '—');

// Journal headers arrive as ISO days (2026-10-28); the frame prints "Oct 28".
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
// The newest ISO day across the journal's sections (daily and cycles each keep
// their own order), else the first header.
export const latestDay = (sections: GroupedSection[]) => {
  const headers = sections.flatMap((sec) => sec.notes.map((n) => n.header.trim()));
  const days = headers.filter((h) => ISO_DAY.test(h)).sort();
  return days.length ? days[days.length - 1] : (headers[0] ?? '');
};

export const journalDay = (header: string, language: string) => {
  const m = ISO_DAY.exec(header.trim());
  if (!m) return header;
  const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return day.toLocaleDateString(language || undefined, { month: 'short', day: 'numeric' });
};

// The design frame without entries: same nav and body, the state sits inside it.
const MemoryShell: React.FC<{ loading: boolean; message: string; loadingLabel: string; query: string; setQuery: (q: string) => void; searchLabel: string; navLabel: string; groupLabel: (id: GroupId, fallback: string) => string }> = ({ loading, message, loadingLabel, query, setQuery, searchLabel, navLabel, groupLabel }) => (
  <div className="v2m-mem">
    <nav className="v2m-mnav" aria-label={navLabel}>
      <ul>
        {MEMORY_GROUPS.map((g) => (
          <li key={g.id}>
            <span className="v2m-navitem">
              <MemIcon name={GROUP_ICON[g.id]} />
              {groupLabel(g.id, g.label)}
              <span className="mo">{countLabel(0)}</span>
            </span>
          </li>
        ))}
      </ul>
      <label className="v2m-search">
        <MemIcon name="search" size={15} />
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={searchLabel} aria-label={searchLabel} />
      </label>
    </nav>
    <div className="v2m-body">
      <p className="v2m-state" role="status">{loading ? loadingLabel : message}</p>
    </div>
  </div>
);

type Translate = ReturnType<typeof useTranslation>['t'];

// An admin reading a pod's notes didn't cause the owner's: the label names the owner.
const noteSource = (note: PodNote, t: Translate, asAdmin: boolean) => {
  switch (note.fromKind) {
    case 'owner': return t(asAdmin ? 'agentProfile.memory.pods.fromTheOwner' : 'agentProfile.memory.pods.fromOwner');
    case 'person': return note.fromName
      ? t('agentProfile.memory.pods.fromPerson', { name: note.fromName })
      : t('agentProfile.memory.pods.fromMember');
    case 'agent': return t('agentProfile.memory.pods.fromAgent');
    case 'deleted': return t('agentProfile.memory.pods.fromDeleted');
    default: return null;
  }
};

const NoteList: React.FC<{ notes: PodNote[]; t: Translate; asAdmin?: boolean; onDelete?: (note: PodNote) => void }> = ({ notes, t, asAdmin = false, onDelete }) => (
  <ul className="v2p-list v2m-list">
    {notes.map((note) => {
      const source = noteSource(note, t, asAdmin);
      return (
        <li key={note.id} className="v2m-mnote v2m-pnote">
          <MemIcon name="brain" />
          <div>
            <div className="tx">{note.text}</div>
            <div className="snip">
              {[
                source,
                note.status === 'unconfirmed' ? t('agentProfile.memory.pods.unconfirmed') : null,
                note.date ? localizeRelativeTime(note.date, t) : null,
              ].filter(Boolean).join(' · ')}
            </div>
          </div>
          {onDelete && (
            <button type="button" className="v2p-b v2p-b-g v2m-del" onClick={() => onDelete(note)}>
              {t('agentProfile.memory.pods.delete')}
            </button>
          )}
        </li>
      );
    })}
  </ul>
);

/**
 * The pod-memory half of the index narrowed to what matches `needle` (already
 * trimmed and lower-cased). Rows that carry no text (a pod the viewer isn't
 * in, a pod with memory off) are dropped while searching, so nothing implies a
 * match it can't show. An empty needle returns the index as it is.
 */
export const filterIndex = (index: MemoryIndex, needle: string): MemoryIndex => {
  if (!needle) return index;
  const hit = (text: string) => text.toLowerCase().includes(needle);
  const notesMatching = (notes: PodNote[] = []) => notes.filter((note) => hit(note.text));
  const podNotes = (index.podNotes || [])
    .filter((row) => row.notes || row.sectionSnippets)
    .map((row) => ({
      ...row,
      notes: notesMatching(row.notes),
      sectionSnippets: (row.sectionSnippets || []).filter(hit),
    }))
    .filter((row) => row.notes.length > 0 || row.sectionSnippets.length > 0);
  return {
    ...index,
    podNotes,
    ownerNotes: notesMatching(index.ownerNotes),
    fromBefore: { ...index.fromBefore, notes: notesMatching(index.fromBefore?.notes) },
    memoryOffPods: [],
  };
};

/** F775 (ADR-003 amendment): the agent's notes, grouped by where they live. */
export const PodMemory: React.FC<{
  index: MemoryIndex; onDeleteNote: (note: PodNote) => void; onDeletePod: (row: PodNotesRow) => void;
}> = ({ index, onDeleteNote, onDeletePod }) => {
  const { t } = useTranslation();
  const owner = index.viewerRole === 'owner';
  const pods = index.podNotes || [];
  const ownerNotes = index.ownerNotes || [];
  const before = index.fromBefore?.notes || [];
  const off = index.memoryOffPods || [];
  if (!pods.length && !ownerNotes.length && !before.length && !off.length) return null;
  return (
    <section className="v2m-pods" aria-label={t('agentProfile.memory.pods.title')}>
      {(pods.length > 0 || off.length > 0) && (
        <div className="v2m-grp">
          <h2 className="v2m-gtitle v2m-gheading">{t('agentProfile.memory.pods.inEachPod')}</h2>
          {pods.map((row, at) => (
            <div key={row.podId ?? `private-${at}`} className="v2m-pod">
              <div className="v2m-podhead">
                <span className="v2m-podname">{row.name || t('agentProfile.memory.pods.notInPod')}</span>
                {!row.installed && <span className="v2m-mu">{t('agentProfile.memory.pods.left')}</span>}
                <span className="v2m-podct">{t('agentProfile.memory.pods.noteCount', { count: row.total })}</span>
                {row.pending > 0 && (
                  <span className="v2m-mu">{t('agentProfile.memory.pods.pendingCount', { count: row.pending })}</span>
                )}
                {owner && row.canDelete && (
                  <button type="button" className="v2p-b v2p-b-g v2m-del" onClick={() => onDeletePod(row)}>
                    {row.sections
                      ? t('agentProfile.memory.pods.deleteEverything')
                      : t('agentProfile.memory.pods.deleteAll')}
                  </button>
                )}
              </div>
              {row.sectionSnippets && row.sectionSnippets.length > 0 && (
                <ul className="v2p-list v2m-list">
                  {row.sectionSnippets.map((snippet, i) => (
                    <li key={i} className="v2m-mnote v2m-pnote">
                      <MemIcon name="brain" />
                      <div><div className="tx">{snippet}</div></div>
                    </li>
                  ))}
                </ul>
              )}
              {row.notes && row.notes.length > 0 && (
                <NoteList notes={row.notes} t={t} asAdmin={!owner} onDelete={owner && row.canDelete ? onDeleteNote : undefined} />
              )}
            </div>
          ))}
          {off.map((pod) => (
            <div key={pod.podId} className="v2m-pod">
              <div className="v2m-podhead">
                <span className="v2m-podname">{pod.name}</span>
                <span className="v2m-mu">{t('agentProfile.memory.pods.off')}</span>
              </div>
            </div>
          ))}
        </div>
      )}
      {owner && ownerNotes.length > 0 && (
        <div className="v2m-grp">
          <h2 className="v2m-gtitle v2m-gheading">{t('agentProfile.memory.pods.onlyYourChats')}</h2>
          <NoteList notes={ownerNotes} t={t} onDelete={onDeleteNote} />
        </div>
      )}
      {owner && before.length > 0 && (
        <div className="v2m-grp">
          <h2 className="v2m-gtitle v2m-gheading">{t('agentProfile.memory.pods.fromBefore')}</h2>
          <NoteList notes={before} t={t} onDelete={onDeleteNote} />
        </div>
      )}
    </section>
  );
};

const V2AgentMemory: React.FC = () => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  // Phone (frame 390): the tabs leave the bar for a full-width row, and only the
  // first group starts open. Both are render decisions, so not CSS alone.
  const phone = usePhone('(max-width: 767px)');
  const { agentName = '', instanceId = '' } = useParams<{ agentName: string; instanceId: string }>();
  const [index, setIndex] = useState<MemoryIndex | null>(null);
  // private: the API refused (403), so the viewer is neither the owner nor an
  // admin. failed: anything else went wrong. Neither may read as "no memory".
  const [state, setState] = useState<'loading' | 'ready' | 'private' | 'failed'>('loading');
  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<GroupId | null>(null);
  const { talkTo, opening: openingRoom, failed: roomError } = useTalkToAgent(agentName, instanceId);
  // Public header facts (name, avatar, pod count). Readable by any viewer, so the
  // shell renders the same for owners, admins and everyone else.
  const [head, setHead] = useState<{ displayName: string; profilePicture?: string; pods: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    axios
      .get(`/api/agent-profile/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId || 'default')}`)
      .then((res) => {
        if (!cancelled) setHead({ displayName: res.data?.agent?.displayName || agentName, profilePicture: res.data?.agent?.profilePicture, pods: res.data?.pods?.count ?? 0 });
      })
      .catch(() => { if (!cancelled) setHead(null); });
    return () => { cancelled = true; };
  }, [agentName, instanceId]);

  // This visit to an agent's page, and its newest reload. A reload or a
  // delete that answers after the page moved to another agent (or away and
  // back), or after a newer reload in this visit started, changes nothing.
  // A late answer from an earlier visit never counts as a reload of this one.
  const visit = useRef<{ latestReload: number }>({ latestReload: 0 });
  const agentKey = `${agentName}:${instanceId || 'default'}`;

  useEffect(() => {
    let cancelled = false;
    visit.current = { latestReload: 0 };
    setState('loading');
    axios
      .get<MemoryIndex>(`/api/agent-memory/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId || 'default')}`)
      .then((res) => {
        if (cancelled) return;
        setIndex(res.data);
        setState('ready');
      })
      .catch((err) => {
        if (!cancelled) setState(err?.response?.status === 403 ? 'private' : 'failed');
      });
    return () => { cancelled = true; };
  }, [agentName, instanceId, agentKey]);

  const memoryBase = `/api/agent-memory/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId || 'default')}`;
  const [deleteFailed, setDeleteFailed] = useState(false);
  const deleteThenReload = (url: string) => {
    const thisVisit = visit.current;
    const stillHere = () => visit.current === thisVisit;
    setDeleteFailed(false);
    axios.delete(url)
      .then(() => {
        if (!stillHere()) return undefined;
        thisVisit.latestReload += 1;
        const reload = thisVisit.latestReload;
        return axios.get<MemoryIndex>(memoryBase).then((res) => {
          if (stillHere() && reload === thisVisit.latestReload) setIndex(res.data);
        });
      })
      .catch(() => { if (stillHere()) setDeleteFailed(true); });
  };
  const deleteNote = (note: PodNote) => deleteThenReload(`${memoryBase}/notes/${encodeURIComponent(note.id)}`);
  const deletePodNotes = (row: PodNotesRow) => deleteThenReload(`${memoryBase}/pods/${encodeURIComponent(row.podId || '')}/notes`);

  // The head's status dot (d215 frame: "connected · 4 pods"). Only an owner or
  // admin reads Memory, and the same roster read the profile uses gives the state.
  const [connection, setConnection] = useState<AgentConnection | null>(null);
  useEffect(() => {
    if (state !== 'ready' || !agentName) { setConnection(null); return undefined; }
    let cancelled = false;
    fetchOwnedConnection((url) => axios.get(url), agentName, instanceId || 'default')
      .then((result) => { if (!cancelled) setConnection(result?.connection || null); })
      .catch(() => { if (!cancelled) setConnection(null); });
    return () => { cancelled = true; };
  }, [state, agentName, instanceId]);

  const profileHref = `/v2/agent/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId)}`;
  const settingsHref = `/v2/agents/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId)}`;
  const memoryLabel = t('agentSettings.memory', { defaultValue: 'Memory' });
  const searchLabel = t('agentProfile.memory.search', { defaultValue: 'Search memory' });
  const groupLabel = (id: GroupId, fallback: string) => t(`agentProfile.memory.groups.${id}`, { defaultValue: fallback });
  // Until the profile loads, name the agent by its instance: for runtime-hosted
  // agents the route's agentName is the runtime ("openclaw"), never the agent.
  const agentLabel = head?.displayName || (instanceId && instanceId !== 'default' ? instanceId : agentName);
  const shellMessage = state === 'private'
    ? t('agentProfile.memory.private', { name: agentLabel })
    : t('agentProfile.memory.loadFailed');

  // Deleting a pod's notes, or everything the agent saved there, asks first:
  // it can't be undone, and the list may show only a count, or only the notes
  // a search matched, while the delete takes all of them.
  const { confirm, dialog: confirmDialog } = useV2Confirm(`${agentName}:${instanceId}`);
  // The delete always takes the pod's cycles and exchanges with its notes,
  // whether or not the row shows saved sections, so the confirm always says
  // it deletes everything the agent saved there.
  const askDeletePodNotes = async (row: PodNotesRow) => {
    const key = row.name ? 'confirmEverything' : 'confirmEverythingElsewhere';
    const confirmed = await confirm({
      message: t(`agentProfile.memory.pods.${key}`, { name: agentLabel, pod: row.name || '' }),
      confirmLabel: t('agentProfile.memory.pods.deleteEverythingAction'),
    });
    if (confirmed) deletePodNotes(row);
  };

  const tabs = (
    <nav className="v2p-seg" aria-label={t('agentSettings.tabs')}>
      <button type="button" onClick={() => navigate(profileHref)}>{t('agentSettings.profile')}</button>
      <button type="button" className="on" aria-current="page">{memoryLabel}</button>
      <button type="button" onClick={() => navigate(settingsHref)}>{t('agentSettings.settings')}</button>
    </nav>
  );

  return (
    <main className="v2m-page">
      <header className="v2p-ph">
        {phone && (
          <button type="button" className="v2p-b v2p-b-g v2p-ib v2m-back" title={t('agentSettings.yourTeam')} aria-label={t('agentSettings.yourTeam')} onClick={() => navigate('/v2/agents')}>
            <MemIcon name="back" size={17} />
          </button>
        )}
        <V2Avatar name={agentLabel} src={head?.profilePicture} size="lg" kind="agent" seed={`${agentName}:${instanceId}`} />
        <div className="v2m-ahead">
          <h1>{agentLabel}</h1>
          {head && (
            <p className="st">
              {connection ? (
                <>
                  <span className={`v2m-dot v2m-dot--${connection.state}`} aria-hidden="true" />
                  <span data-testid="agent-memory-connection">{connectionLabel(connection, t)}</span>
                  {' · '}
                  {t('agentProfile.memory.podCount', { count: head.pods })}
                </>
              ) : t('agentProfile.memory.inPods', { count: head.pods })}
            </p>
          )}
        </div>
        <span className="sp" />
        {!phone && tabs}
        <span className="sp" />
        {state === 'ready' && (
          <button
            type="button"
            className="v2p-b v2p-b-g v2p-ib"
            title={t('agentProfile.memory.edit')}
            aria-label={t('agentProfile.memory.edit')}
            onClick={() => navigate(`${settingsHref}#${AGENT_MEMORY_EDITOR_ID}`)}
          >
            <MemIcon name="edit" size={17} />
          </button>
        )}
        <button
          type="button"
          className="v2p-b v2p-b-s v2p-ib"
          title={t('agentProfile.hero.talkTo', { name: agentLabel })}
          aria-label={t('agentProfile.hero.talkTo', { name: agentLabel })}
          onClick={() => { void talkTo(); }}
          disabled={openingRoom}
        >
          <MemIcon name="chat" size={17} />
        </button>
      </header>
      {roomError && <p className="v2m-state" role="alert">{roomError}</p>}
      <div className="v2m-pbody">
      {phone && tabs}
      {state === 'ready' && index ? null : <MemoryShell loading={state === 'loading'} message={shellMessage} loadingLabel={t('common.loading', { defaultValue: 'Loading…' })} query={query} setQuery={setQuery} searchLabel={searchLabel} navLabel={memoryLabel} groupLabel={groupLabel} />}
      {state === 'ready' && index && (() => {
        const needle = query.trim().toLowerCase();
        const groups = groupSections(index.sections)
          .map((group) => ({
            ...group,
            sections: group.sections
              .map((sec) => ({
                ...sec,
                notes: needle
                  ? sec.notes.filter((n) => `${n.header} ${n.snippet}`.toLowerCase().includes(needle))
                  : sec.notes,
              }))
              .filter((sec) => sec.notes.length > 0),
          }));
        const firstShown = groups.find((g) => g.sections.length > 0)?.id;
        const podIndex = filterIndex(index, needle);
        const hasPodMemory = Boolean(podIndex.podNotes?.length || podIndex.ownerNotes?.length
          || podIndex.fromBefore?.notes?.length || podIndex.memoryOffPods?.length);
        const hasNotes = groups.some((g) => g.sections.length > 0) || hasPodMemory;
        // The frame marks one nav item as current: the one clicked, else the first with notes.
        const current = groups.find((g) => g.id === activeGroup && g.sections.length > 0)?.id ?? firstShown;
        return (
          <div className="v2m-mem">
            <nav className="v2m-mnav" aria-label={memoryLabel}>
              <ul>
                {groups.map((group) => {
                  const count = group.sections.reduce((n, s) => n + s.notes.length, 0);
                  const inner = (
                    <>
                      <MemIcon name={GROUP_ICON[group.id]} />
                      {groupLabel(group.id, group.label)}
                      <span className="mo">{countLabel(count)}</span>
                    </>
                  );
                  // An empty group has nowhere to jump to, so it is a label, not a link.
                  return (
                    <li key={group.id}>
                      {count > 0 ? (
                        <a href={`#memory-group-${group.id}`} className={group.id === current ? 'on' : undefined} aria-current={group.id === current ? 'true' : undefined} onClick={() => setActiveGroup(group.id)}>
                          {inner}
                        </a>
                      ) : <span className="v2m-navitem">{inner}</span>}
                    </li>
                  );
                })}
              </ul>
              <label className="v2m-search">
                <MemIcon name="search" size={15} />
                <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={searchLabel} aria-label={searchLabel} />
              </label>
            </nav>
            <div className="v2m-body">
              {!hasNotes && (
                <p className="v2m-state" role="status">
                  {needle
                    ? t('agentProfile.memory.noMatch', { query: query.trim() })
                    : t('agentProfile.memory.none', { defaultValue: 'No memory recorded yet.' })}
                </p>
              )}
              {groups.filter((g) => g.sections.length > 0).map((group, index, shown) => {
                // One time per group: the newest section update in it. Never per note.
                const newest = (g: typeof group) => g.sections.map((s) => s.updatedAt).filter(Boolean).sort().pop() ?? null;
                // Rules and How I work come from one document, so one stamp speaks for both.
                const updated = shown.slice(0, index).some((g) => newest(g) === newest(group)) ? null : newest(group);
                return (
                  <details key={group.id} id={`memory-group-${group.id}`} className="v2m-grp" open={!phone || group.id === firstShown}>
                    <summary className="v2m-gtitle">
                      <span role="heading" aria-level={2} className="v2m-gheading">
                        <MemIcon name={GROUP_ICON[group.id]} size={13} />
                        {groupLabel(group.id, group.label)}
                        <span className="v2m-ct">{group.sections.reduce((n, sec) => n + sec.notes.length, 0)}</span>
                      </span>
                      {group.id === 'journal' && (
                        <span className="v2m-latest">{journalDay(latestDay(group.sections), i18n.language)}</span>
                      )}
                      {updated && (
                        <span className="v2m-saved">
                          {t('agentProfile.memory.sectionUpdated', { defaultValue: 'Saved {{when}}', when: localizeRelativeTime(updated, t) })}
                        </span>
                      )}
                      {group.id === firstShown && (
                        <button type="button" className="v2m-info" aria-label={t('agentProfile.memory.moreAbout', { defaultValue: 'More about this' })}>
                          <MemIcon name="info" size={15} />
                          <span className="tip" role="tooltip">{t('agentProfile.memory.privacy', { defaultValue: 'Memory is private to you and the agent. The agent writes it.' })}</span>
                        </button>
                      )}
                      <MemIcon name="chev" size={13} className="v2m-chev" />
                    </summary>
                    <ul className="v2p-list v2m-list">
                      {group.sections.flatMap((sec) => sec.notes).map((n, i) => (
                        group.id === 'journal' ? (
                          <li key={i} className="v2m-jday">
                            <span className="mo">{journalDay(n.header, i18n.language)}</span>
                            {n.snippet
                              ? <span>{n.snippet}</span>
                              : <span className="v2m-mu">{t('agentProfile.memory.noEntry')}</span>}
                          </li>
                        ) : (
                          <li key={i} className="v2m-mnote">
                            <MemIcon name={GROUP_ICON[group.id]} />
                            <div>
                              <div className="tx">{n.header}</div>
                              {n.snippet && <div className="snip">{n.snippet}</div>}
                            </div>
                          </li>
                        )
                      ))}
                    </ul>
                  </details>
                );
              })}
              <PodMemory index={podIndex} onDeleteNote={deleteNote} onDeletePod={askDeletePodNotes} />
              {deleteFailed && (
                <p className="v2m-state" role="alert">{t('agentProfile.memory.pods.deleteFailed')}</p>
              )}
            </div>
          </div>
        );
      })()}
      </div>
      {confirmDialog}
    </main>
  );
};

export default V2AgentMemory;
