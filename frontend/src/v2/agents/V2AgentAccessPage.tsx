import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link, useParams } from 'react-router-dom';
import { useV2Api } from '../hooks/useV2Api';
import { appDateLocale } from '../utils/appLocale';
import { answerText } from '../utils/deletedMessages';
import { RecordGlyph, ShellGlyph } from '../icons/glyphs';
import V2Avatar from '../components/V2Avatar';
import './V2AgentAccessPage.css';

// F788: one page per agent that says, in plain words, who owns it, where it
// runs and on whose key, what it can reach, its recent approvals and its review
// date. Admins ask for exactly this before they let an agent in.
//
// Contract (backend routes/agentCard.ts, F788 PR A):
//   GET /api/agent-card/:agentName/:instanceId → AgentCard (every key present)
//   PUT /api/agent-card/:agentName/:instanceId/review {reviewBy} → AgentCard['review']
// The server decides what this viewer may see; the page shows what it is given.

interface Person { userId: string; username: string }
export interface AgentCard {
  agent: { agentName: string; instanceId: string; displayName: string; avatarUrl: string | null; userId: string };
  viewer: { role: 'owner' | 'admin' | 'member'; canSetReview: boolean };
  owner: { userId: string; username: string; displayName: string } | null;
  installers: Array<{ podId: string; podName: string; userId: string; username: string }>;
  runs: {
    kind: 'hosted' | 'computer' | 'webhook' | 'native' | 'cloud' | 'unknown';
    runtimeType: string | null;
    model: string | null;
    keySource: 'commonly' | 'owner' | 'unknown';
    machineName: string | null;
    ownKey: { set: boolean; setAt: string | null } | null;
  };
  grants: Array<{
    id: string; podId: string; podName: string; connector: string; tools: string[];
    writeMode: string | null; endsAt: string | null;
    connection: { kind: 'owner' | 'person' | 'hidden'; userId: string | null; username: string | null };
  }>;
  workSharing: Array<{ podId: string; podName: string; mode: string }> | null;
  approvals: Array<{
    id: string; kind: string; summary: string;
    decision: 'approved' | 'declined' | 'resolved' | 'ruled'; detail: string | null;
    // The contract says ISO; the server sends null when a record has no time.
    decidedAt: string | null; podId: string; podName: string; decidedBy: { userId: string; username: string | null } | null;
  }>;
  review: { reviewBy: string | null; setBy: Person | null; setAt: string | null; due: boolean; dueReason: string | null };
  pods: Array<{ podId: string; name: string; type: string }>;
  hiddenPods: number;
}

export { agentAccessPath } from './agentAccessPath';

const RUN_KINDS = new Set(['hosted', 'computer', 'webhook', 'native', 'cloud']);
const WORK_MODES = new Set(['off', 'branch', 'files']);
const DUE_REASONS = new Set(['passed', 'owner_changed']);
const FILE_EXT = { json: '.json', text: '.txt' } as const;
// The server sends a closed set; a ruling's chosen value comes as detail.
const APPROVAL_WORDS = new Set(['approved', 'declined', 'resolved']);

type LoadState = 'loading' | 'ready' | 'notFound' | 'error';

const saveFile = (content: string, type: string, name: string) => {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
};

// A day as the server stores it ("YYYY-MM-DD"), shown as that same day
// wherever the reader is.
const dayLabel = (day: string, locale: string | undefined): string => {
  const date = new Date(`${day}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? day
    : date.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
};
const dateLabel = (iso: string | null, locale: string | undefined): string => {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' }) : (iso || '');
};
const stampLabel = (iso: string | null, locale: string | undefined): string | null => {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso
    : date.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

// Owner and admin only: the server sends null to anyone else.
const ownKeyLine = (ownKey: AgentCard['runs']['ownKey'], t: TFunction, locale: string | undefined): string | null => {
  if (!ownKey) return null;
  if (!ownKey.set) return t('agentCard.runs.ownKeyNone');
  return ownKey.setAt ? t('agentCard.runs.ownKeySet', { date: dateLabel(ownKey.setAt, locale) }) : t('agentCard.runs.ownKeySetNoDate');
};

/**
 * Every sentence the page shows, from the response alone. The render and the
 * text download both read these, so the file says what the page said.
 */
export const describeCard = (card: AgentCard, t: TFunction, locale: string | undefined) => {
  // Under a named connector a tool drops its namespace, as on the connectors
  // page; a grant across connectors keeps it, so each tool says whose it is.
  const tools = (list: string[], named: boolean) => list
    .map((tool) => (named && tool.includes('.') ? tool.slice(tool.indexOf('.') + 1) : tool).replace(/_/g, ' '))
    .join(t('agentCard.reach.toolSeparator'));
  const ownerName = card.owner ? (card.owner.displayName || card.owner.username) : null;
  const place = t(`agentCard.runs.place.${RUN_KINDS.has(card.runs.kind) ? card.runs.kind : 'unknown'}`);
  const runs = card.runs.keySource === 'commonly' || card.runs.keySource === 'owner'
    ? t('agentCard.runs.sentence', { place, key: t(`agentCard.runs.key.${card.runs.keySource}`) })
    : t('agentCard.runs.sentenceNoKey', { place });
  const runDetails = [
    card.runs.model ? t('agentCard.runs.model', { model: card.runs.model }) : null,
    card.runs.machineName ? t('agentCard.runs.machine', { machine: card.runs.machineName }) : null,
    ownKeyLine(card.runs.ownKey, t, locale),
  ].filter((line): line is string => Boolean(line));
  const grants = card.grants.map((grant) => {
    // The server names a connector only when every tool belongs to one, so a
    // grant with no tools never has one.
    let head = t('agentCard.reach.noTools', { pod: grant.podName });
    if (grant.tools.length && grant.connector) {
      head = t('agentCard.reach.grant', { connector: grant.connector, pod: grant.podName, tools: tools(grant.tools, true) });
    } else if (grant.tools.length) {
      head = t('agentCard.reach.grantMixed', { pod: grant.podName, tools: tools(grant.tools, false) });
    }
    let uses = t('agentCard.reach.uses.hidden');
    if (grant.connection.kind === 'owner') uses = t('agentCard.reach.uses.owner');
    else if (grant.connection.kind === 'person' && grant.connection.username) {
      uses = t('agentCard.reach.uses.person', { name: grant.connection.username });
    }
    const ends = grant.endsAt ? t('agentCard.reach.ends', { date: dateLabel(grant.endsAt, locale) }) : null;
    return { id: grant.id, text: [head, uses, ends].filter(Boolean).join(t('agentCard.sentenceGap')) };
  });
  const approvals = card.approvals.map((approval) => {
    const what = approval.decision === 'ruled' && approval.detail
      ? t('agentCard.approvals.ruled', { ruling: answerText(approval.detail, t), summary: approval.summary })
      : t(`agentCard.approvals.${APPROVAL_WORDS.has(approval.decision) ? approval.decision : 'resolved'}`, { summary: approval.summary });
    // A hidden decider, or one whose name the server no longer has, is someone in this pod.
    const who = approval.decidedBy?.username || t('agentCard.approvals.someone');
    return { id: approval.id, text: [what, who, stampLabel(approval.decidedAt, locale), approval.podName].filter(Boolean).join(' · ') };
  });
  const work = (card.workSharing || []).map((row) => ({
    id: row.podId,
    text: t('agentCard.work.row', {
      pod: row.podName,
      mode: WORK_MODES.has(row.mode) ? t(`agentSettings.workSharing.mode_${row.mode}`) : row.mode,
    }),
  }));
  const review = card.review;
  const reviewLines = [
    review.reviewBy ? t('agentCard.review.by', { date: dayLabel(review.reviewBy, locale) }) : t('agentCard.review.none'),
    review.setBy && review.setAt
      ? t('agentCard.review.setBy', { name: review.setBy.username, date: dateLabel(review.setAt, locale) }) : null,
    review.due
      ? [t('agentCard.review.due'), review.dueReason && DUE_REASONS.has(review.dueReason)
        ? t(`agentCard.review.reason.${review.dueReason}`) : null].filter(Boolean).join(t('agentCard.sentenceGap'))
      : null,
  ].filter((line): line is string => Boolean(line));
  return {
    ownerName,
    installers: card.installers.map((row) => ({
      id: `${row.podId}:${row.userId}`, text: t('agentCard.owner.installedBy', { pod: row.podName, name: row.username }),
    })),
    runs,
    runDetails,
    grants,
    approvals,
    work,
    reviewLines,
    hidden: card.hiddenPods > 0 ? t('agentCard.hiddenPods', { count: card.hiddenPods }) : null,
  };
};

/** The plain-text download: the same facts the page shows, one per line. */
export const cardText = (card: AgentCard, t: TFunction, locale: string | undefined, exportedAt: string): string => {
  const d = describeCard(card, t, locale);
  const block = (title: string, lines: string[]) => [title, ...lines.map((line) => `- ${line}`), ''];
  return [
    `${card.agent.displayName} (${card.agent.agentName}:${card.agent.instanceId})`,
    t('agentCard.title'),
    t('agentCard.download.exportedAt', { date: stampLabel(exportedAt, locale) }),
    t('agentCard.download.scope'),
    '',
    ...block(t('agentCard.owner.title'), [d.ownerName || t('agentCard.owner.none'), ...d.installers.map((row) => row.text)]),
    ...block(t('agentCard.runs.title'), [d.runs, ...d.runDetails]),
    ...block(t('agentCard.reach.title'), d.grants.length ? d.grants.map((row) => row.text) : [t('agentCard.reach.empty')]),
    ...block(t('agentCard.approvals.title'), d.approvals.length ? d.approvals.map((row) => row.text) : [t('agentCard.approvals.empty')]),
    ...(card.workSharing ? block(t('agentCard.work.title'), d.work.map((row) => row.text)) : []),
    ...block(t('agentCard.review.title'), d.reviewLines),
    ...(d.hidden ? [d.hidden, ''] : []),
  ].join('\n');
};

const reviewError = (error: unknown, t: TFunction): string => {
  const response = (error as { response?: { status?: number; data?: { code?: string } } })?.response;
  if (response?.status === 400) return t('agentCard.review.errors.invalid');
  if (response?.status === 403) return t('agentCard.review.errors.notOwner');
  return t('agentCard.review.errors.failed');
};

const V2AgentAccessPage: React.FC = () => {
  const { t, i18n } = useTranslation();
  const { agentName = '', instanceId = 'default' } = useParams<{ agentName: string; instanceId: string }>();
  const api = useV2Api();
  const base = `/api/agent-card/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId)}`;
  const [card, setCard] = useState<AgentCard | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const downloadRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const locale = appDateLocale(i18n.resolvedLanguage);

  useEffect(() => {
    let live = true;
    setState('loading');
    setCard(null);
    setSaveError(null);
    setMenuOpen(false);
    api.get<AgentCard>(base)
      .then((body) => {
        if (!live) return;
        setCard(body);
        setDraft(body.review?.reviewBy || '');
        setState('ready');
      })
      .catch((error: { response?: { status?: number } }) => {
        if (live) setState(error?.response?.status === 404 ? 'notFound' : 'error');
      });
    return () => { live = false; };
  }, [api, base, attempt]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const away = (event: MouseEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [menuOpen]);

  // A late answer (the save's own, or its recovery read) checks both before it
  // shows anything: `page` moves when the page turns to another agent or
  // closes, `latestSave` on every save. The newest save alone releases `saving`.
  const page = useRef(0);
  const latestSave = useRef(0);
  useEffect(() => {
    page.current += 1;
    setSaving(false);
    return () => { page.current += 1; };
  }, [base]);

  const saveReview = useCallback(async (reviewBy: string | null) => {
    latestSave.current += 1;
    const mine = latestSave.current;
    const onPage = page.current;
    setSaving(true);
    setSaveError(null);
    try {
      const review = await api.put<AgentCard['review']>(`${base}/review`, { reviewBy });
      if (page.current === onPage && latestSave.current === mine) {
        setCard((now) => (now ? { ...now, review } : now));
        setDraft(review?.reviewBy || '');
      }
    } catch (error) {
      if (page.current !== onPage) return;
      setSaveError(reviewError(error, t));
      // 409 review_changed: the date changed (or the agent changed hands) while
      // this saved. Read the card again, keeping the error, so the page shows
      // the date as it now stands and who may set it. The save stays busy until
      // that read lands, and its answer is dropped if a newer save went out,
      // the page moved to another agent, or the page closed meanwhile.
      if ((error as { response?: { status?: number } })?.response?.status === 409) {
        try {
          const body = await api.get<AgentCard>(base);
          if (latestSave.current === mine && page.current === onPage) {
            setCard(body);
            setDraft(body.review?.reviewBy || '');
          }
        } catch {
          // The error already shows; the page keeps what it had.
        }
      }
    } finally {
      if (latestSave.current === mine) setSaving(false);
    }
  }, [api, base, t]);

  const profilePath = `/v2/agent/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId)}`;
  const back = (
    <Link className="v2-agent-access__key v2-agent-access__key--ghost v2-agent-access__key--icon" to={profilePath}
      aria-label={t('agentCard.back')} title={t('agentCard.back')}>
      <RecordGlyph name="back" size={17} />
    </Link>
  );

  if (state !== 'ready' || !card) {
    return <div className="v2-agent-access">
      <header className="v2-agent-access__head">
        {back}
        <span className="v2-agent-access__eyebrow">{t('agentCard.title')}</span>
      </header>
      <div className="v2-agent-access__body">
        {state === 'loading' && <p className="v2-agent-access__muted" role="status">{t('agentCard.loading')}</p>}
        {state === 'notFound' && <div className="v2-agent-access__none" role="alert">
          <span className="v2-agent-access__tile" aria-hidden="true"><ShellGlyph name="lock" /></span>
          <h1>{t('agentCard.notFoundTitle')}</h1>
          <p>{t('agentCard.notFoundBody')}</p>
        </div>}
        {state === 'error' && <div className="v2-agent-access__none" role="alert">
          <span className="v2-agent-access__tile" aria-hidden="true"><ShellGlyph name="alert" /></span>
          <p>{t('agentCard.error')}</p>
          <button type="button" className="v2-agent-access__key v2-agent-access__key--soft" onClick={() => setAttempt((n) => n + 1)}>
            {t('agentCard.retry')}
          </button>
        </div>}
      </div>
    </div>;
  }

  const d = describeCard(card, t, locale);
  const fileBase = `${card.agent.agentName}-${card.agent.instanceId}.access`;
  const downloadJson = () => {
    const exportedAt = new Date().toISOString();
    saveFile(JSON.stringify({ ...card, exportedAt, scope: t('agentCard.download.scope') }, null, 2), 'application/json', `${fileBase}${FILE_EXT.json}`);
  };
  const downloadText = () => {
    saveFile(cardText(card, t, locale, new Date().toISOString()), 'text/plain;charset=utf-8', `${fileBase}${FILE_EXT.text}`);
  };
  const choose = (save: () => void) => { setMenuOpen(false); save(); };
  const today = new Date();
  const maxDay = new Date(today);
  maxDay.setUTCFullYear(maxDay.getUTCFullYear() + 2);
  // Named renderGroup so the i18n lint reads its first argument as an id (.eslintrc.js callees).
  const renderGroup = (id: string, title: string, children: React.ReactNode) => (
    <section className="v2-agent-access__group" aria-labelledby={`agent-access-${id}`}>
      <h2 id={`agent-access-${id}`} className="v2-agent-access__gtitle">{title}</h2>
      <div className="v2-agent-access__list">{children}</div>
    </section>
  );
  const rows = (items: Array<{ id: string; text: string }>, empty: string) => (items.length
    ? <ul className="v2-agent-access__rows">
      {items.map((item) => <li key={item.id} className="v2-agent-access__row">{item.text}</li>)}
    </ul>
    : <p className="v2-agent-access__row v2-agent-access__empty">{empty}</p>);

  return <div className="v2-agent-access">
    <header className="v2-agent-access__head">
      {back}
      <V2Avatar name={card.agent.displayName} src={card.agent.avatarUrl || undefined} size="md" kind="agent"
        seed={card.agent.userId || `${card.agent.agentName}:${card.agent.instanceId}`} className="v2-agent-access__av" />
      <div className="v2-agent-access__ahead">
        <h1 className="v2-agent-access__title">{card.agent.displayName}</h1>
        <span className="v2-agent-access__meta">
          {[t('agentCard.title'), t(`agentCard.viewer.${card.viewer.role}`, { defaultValue: '' })].filter(Boolean).join(' · ')}
        </span>
      </div>
      {card.review.due && <span className="v2-agent-access__pill">{t('agentCard.reviewDue')}</span>}
      <span className="v2-agent-access__sp" />
      <div className="v2-agent-access__download" ref={menuRef}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !menuOpen) return;
          // Consumed here: App.tsx's document Escape handler (setupFocusManagement)
          // would otherwise blur the button focus returns to.
          event.stopPropagation();
          setMenuOpen(false);
          downloadRef.current?.focus();
        }}>
        <button type="button" ref={downloadRef} className="v2-agent-access__key v2-agent-access__key--soft v2-agent-access__key--sm v2-agent-access__download-key"
          aria-haspopup="menu" aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined}
          aria-label={t('agentCard.download.label')} title={t('agentCard.download.label')} onClick={() => setMenuOpen((open) => !open)}>
          <RecordGlyph name="download" size={16} />
          <span className="v2-agent-access__download-word">{t('agentCard.download.label')}</span>
        </button>
        {menuOpen && <div className="v2-agent-access__menu" role="menu" id={menuId}>
          <button type="button" role="menuitem" aria-label={t('agentCard.download.json')} onClick={() => choose(downloadJson)}>
            <ShellGlyph name="file" size={15} />{t('agentCard.download.json')}<span className="v2-agent-access__ext">{FILE_EXT.json}</span>
          </button>
          <button type="button" role="menuitem" aria-label={t('agentCard.download.text')} onClick={() => choose(downloadText)}>
            <ShellGlyph name="file" size={15} />{t('agentCard.download.text')}<span className="v2-agent-access__ext">{FILE_EXT.text}</span>
          </button>
        </div>}
      </div>
    </header>

    <div className="v2-agent-access__body">
      {renderGroup('owner', t('agentCard.owner.title'), <>
        <div className="v2-agent-access__row v2-agent-access__row--pair">
          <span className="v2-agent-access__lb">{t('agentCard.owner.label')}</span>
          <span className="v2-agent-access__vl">{d.ownerName || t('agentCard.owner.none')}</span>
          {/* F788 PR B puts Reassign owner here (V2HandOverBody). PR A leaves the slot empty. */}
          <span className="v2-agent-access__slot" data-slot="reassign-owner" />
        </div>
        {d.installers.length > 0 && <ul className="v2-agent-access__rows">
          {d.installers.map((row) => <li key={row.id} className="v2-agent-access__row v2-agent-access__row--sub">{row.text}</li>)}
        </ul>}
      </>)}

      {renderGroup('runs', t('agentCard.runs.title'), <>
        <p className="v2-agent-access__row">{d.runs}</p>
        {d.runDetails.map((line) => <p key={line} className="v2-agent-access__row v2-agent-access__row--sub">{line}</p>)}
      </>)}

      {renderGroup('reach', t('agentCard.reach.title'), rows(d.grants, t('agentCard.reach.empty')))}

      {renderGroup('approvals', t('agentCard.approvals.title'), rows(d.approvals, t('agentCard.approvals.empty')))}

      {card.workSharing && renderGroup('work', t('agentCard.work.title'), rows(d.work, t('agentCard.work.empty')))}

      {renderGroup('review', t('agentCard.review.title'), <>
        {d.reviewLines.map((line, index) => (
          <p key={line} className={`v2-agent-access__row${index ? ' v2-agent-access__row--sub' : ''}${card.review.due && index === d.reviewLines.length - 1 ? ' v2-agent-access__due' : ''}`}>
            {line}
          </p>
        ))}
        {card.viewer.canSetReview && <form className="v2-agent-access__row v2-agent-access__form"
          onSubmit={(event) => { event.preventDefault(); if (draft) void saveReview(draft); }}>
          <label className="v2-agent-access__lb" htmlFor="agent-access-review-date">{t('agentCard.review.label')}</label>
          <input id="agent-access-review-date" className="v2-agent-access__input" type="date" value={draft}
            min={isoDay(today)} max={isoDay(maxDay)} onChange={(event) => setDraft(event.target.value)} disabled={saving} />
          <span className="v2-agent-access__actions">
            <button type="submit" className="v2-agent-access__key v2-agent-access__key--soft v2-agent-access__key--sm" disabled={saving || !draft}>
              {saving ? t('agentCard.review.saving') : t('agentCard.review.save')}
            </button>
            {card.review.reviewBy && <button type="button" className="v2-agent-access__key v2-agent-access__key--ghost v2-agent-access__key--sm"
              disabled={saving} onClick={() => { void saveReview(null); }}>
              {t('agentCard.review.clear')}
            </button>}
          </span>
        </form>}
        {saveError && <p className="v2-agent-access__alert" role="alert">{saveError}</p>}
      </>)}

      {d.hidden && <p className="v2-agent-access__foot">{d.hidden}</p>}
    </div>
  </div>;
};

export default V2AgentAccessPage;
