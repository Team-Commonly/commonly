import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useV2Api } from '../hooks/useV2Api';
import { useV2Confirm } from '../hooks/useV2Confirm';
import { notifyAttentionChanged } from '../hooks/useV2PodAttention';
import { renderPlainWithMentions } from './V2MentionChip';
import { nameList } from '../utils/nameList';
import { answerText, DELETED_CONTENT } from '../utils/deletedMessages';
import V2LinkifiedText from './V2LinkifiedText';

export interface V2DecisionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface V2DecisionAllowedValue {
  value: string;
  reasonRequired?: boolean;
}

/** F687: one step of a hand-back attempt, in the order it happened. */
export interface V2HandBackStep {
  kind: 'asked' | 'planSent' | 'planAccepted' | 'planRefused' | 'handedBack' | 'waiting' | 'accepted' | 'refused'
    | 'withdrawn' | 'overdue';
  /** Who took the step, or who it waits on. */
  name: string;
  reason?: string;
  /** ADR-037 §3, an `overdue` step: how long the stage had waited when the people below were told. */
  waited?: { unit: 'hours' | 'days'; count: number };
  /** The reviewer and the requester, by name, when each was told. */
  told?: { reviewer?: string; requester?: string };
}

/** F687: one attempt in a chain of hand-backs linked by `supersedes`. */
export interface V2HandBackAttempt {
  id: string;
  /** The attempt this card decides. */
  current: boolean;
  steps: V2HandBackStep[];
}

/**
 * F765 (ADR-038 §8): the work its computer reported just after the agent
 * handed back. Under `branch` its owner shares no paths.
 */
export interface V2HandBackObserved {
  mode: 'branch' | 'files';
  branch?: string;
  headSha?: string;
  paths?: string[];
  pathsTruncated?: boolean;
  untrackedCount?: number;
  /** Its computer said the list holds every committed change; only then is a claim checked against it. */
  committedRead?: boolean;
}

/** ADR-037: the hand-back record a card decides, as the shell shows it. */
export interface V2HandBackView {
  status: string;
  stage: 'plan' | 'result';
  asked: { text: string; provenance: 'message' | 'task' | 'owner'; requesterName?: string };
  plan?: string;
  changed?: Array<{ kind: string; ref: string; note?: string }> | null;
  checked?: Array<{ what: string; how: string }> | null;
  unverified?: Array<{ what: string; why?: string }> | null;
  nextAgent?: string;
  /** F687: "<agent> for <owner>", the reviewer, and whether this redoes an earlier attempt. */
  agentName?: string;
  ownerName?: string;
  reviewerName?: string;
  isRedo?: boolean;
  /** F687: every attempt in this card's chain, oldest first. */
  history?: V2HandBackAttempt[];
  /** F765: present only when its owner shared work with this pod when it handed back. */
  observed?: V2HandBackObserved;
}

/** F735: who closed a card, when a person did. `you`: the viewer did. */
export interface V2DecisionClosedBy {
  name?: string;
  you?: boolean;
}

/**
 * F735: a card a person closed says who did, and one its agent withdrew or a
 * sweep closed reads withdrawn. The Activity row shares it.
 */
export const decisionClosedCopy = (t: TFunction, by?: V2DecisionClosedBy | null): string => {
  if (by?.you) return t('activity.decision.closedByYou');
  if (by?.name) return t('activity.decision.closedBy', { name: by.name });
  return t('activity.decision.closed');
};

export interface V2DecisionCardData {
  id: string;
  title: string;
  detail?: string;
  actorName?: string;
  options: V2DecisionOption[];
  /** Server-set (ADR-037 §2): only these values rule the card. */
  allowedValues?: V2DecisionAllowedValue[];
  handBack?: V2HandBackView;
  /** F687: a card already ruled, shown settled with its record. */
  ruling?: V2DecisionRuling | null;
  /** F711: `closed` is a card withdrawn before anyone ruled (ADR-037 §2), read back from history. */
  status?: 'pending' | 'ruled' | 'closed';
  /** F735: the person who closed it, when a person did (read back from history). */
  closedBy?: V2DecisionClosedBy;
  /**
   * F655: false when this viewer may not rule the card. `owner`: it approves
   * the viewer's own agent's work, so a teammate decides it.
   */
  viewerMayRule?: boolean;
  viewerReason?: 'owner';
  // F655: the viewer owns the asking agent, so they may close the card (or
  // withdraw its hand-back) whether or not they may also rule it.
  viewerIsOwner?: boolean;
  /**
   * When the read that gave this card began (ms). A refused ruling clears only
   * on a read that began after the refusal and lets the viewer rule.
   */
  readStartedAt?: number;
  /** What the card decides; a hand-back card's close withdraws the hand-back. */
  subject?: { type?: string; id?: string; stage?: string };
  /**
   * F709: an open card for someone who can't rule it (a hand-back's
   * requester). It shows who it waits on in place of the choices.
   */
  readOnly?: boolean;
  /**
   * F709: the names of the people it waits on. Empty when nobody is named (every
   * decider left, or none were): the line then says only that nobody has decided.
   */
  waitingOn?: string[];
}

export interface V2DecisionRuling {
  value: string;
  reason?: string;
  /** The ruler's handle: the stable key, never shown when a name is known. */
  by?: string;
  /** The ruler's display name, which people read (F645). */
  byName?: string;
  at?: string;
  messageId?: string;
}

const PROVENANCE_KEY = {
  message: 'activity.decision.handBack.requesterMessage',
  task: 'activity.decision.handBack.requesterTask',
  owner: 'activity.decision.handBack.requesterOwner',
} as const;

const isWebLink = (ref: string): boolean => /^https?:\/\//i.test(ref);

/** F729: a message a hand-back names, as the thread has it loaded. */
export interface V2HandBackMessagePreview {
  author: string;
  text: React.ReactNode;
}

/** F729: how a card in a thread shows and opens a message it names. */
export interface V2HandBackMessageLinks {
  messagePreview?: (messageId: string) => V2HandBackMessagePreview | null;
  onOpenMessage?: (messageId: string) => void;
}

// F729: the message a changed `message` ref names in this pod: a bare id (what
// an agent's post returns) or a `#message-<id>` anchor. A message id is a
// Postgres serial number, or a 24-hex ObjectId on the Mongo fallback. Anything
// else ("summary", "standup-notes") is the agent's own words and stays plain
// text, so a word is never swapped for a link that finds nothing. An ObjectId
// comes back lowercase, the way the transcript writes it, so a ref an agent
// wrote in capitals still finds its row.
const MESSAGE_ID = /^(?:\d{1,20}|[a-f0-9]{24})$/i;
export const changedMessageId = (ref: string): string | null => {
  const trimmed = String(ref || '').trim();
  const id = /^#?message-(.+)$/.exec(trimmed)?.[1] ?? trimmed;
  return MESSAGE_ID.test(id) ? id.toLowerCase() : null;
};

// F729: a changed message is a pointer to the pod's own transcript, so it reads
// like a quote: who wrote it and how it starts, and a click lands on it. A
// message the thread hasn't loaded still links; landing pages back to it.
const ChangedMessage: React.FC<{ id: string; note?: string; links: V2HandBackMessageLinks }> = ({ id, note, links }) => {
  const { t } = useTranslation();
  const preview = links.messagePreview?.(id) || null;
  const open = () => links.onOpenMessage?.(id);
  return (
    <li className="v2-decision-card__handback-message-item">
      <div
        className="v2-msg__quote v2-decision-card__handback-message"
        role="link"
        tabIndex={0}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
        }}
      >
        {preview ? (
          <>
            {preview.author && <span className="v2-msg__quote-author">{preview.author}</span>}
            <span className="v2-msg__quote-text">{preview.text}</span>
          </>
        ) : <span className="v2-msg__quote-author">{t('activity.decision.handBack.openMessage')}</span>}
      </div>
      {note ? <span className="v2-decision-card__handback-note">{note}</span> : null}
    </li>
  );
};

// F765: a claimed file as its computer would list it: forward slashes, no
// leading `./`, relative to the repo, and (unless `literal`) no trailing `:12`,
// `:12-20` or `#L12-L20`.
const claimedPath = (ref: string, literal = false): string => {
  const slashed = String(ref || '').trim().replace(/\\/g, '/');
  const path = (literal ? slashed : slashed
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?:[-:]\d+)?$/, ''))
    .replace(/^(?:\.\/)+/, '');
  // One pass from the end, not /\/+$/, which backtracks on a long run of slashes.
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
};

const ABSOLUTE = /^(?:\/|~\/|[A-Za-z]:\/)/;
// ADR-038 §3 "Never sent": no report lists a path under one of these names,
// so a claim under one can't be checked and is never marked.
const NEVER_LISTED = /^(?:\.env(?:\..*)?|\.npmrc|\.yarnrc.*|\.commonly|\.codex)$/i;

/**
 * F765: whether its computer reported this claimed file. A claim may be the
 * path, a folder holding one, the path written as a diff writes it (`a/…`,
 * `b/…`), or an absolute path ending in it. A relative path that only ends
 * the same way (`lib/a.ts` for `a.ts`) is another file. A claim under a name
 * no report lists counts as reported: there is nothing to check it against.
 * A name that really ends in `:12` or `#L12` matches as written, as well as
 * read as a line reference.
 */
export const reportedClaim = (paths: string[], ref: string): boolean => {
  const claim = claimedPath(ref);
  if (!claim) return true;
  // Also with only a `#L` reference dropped: `notes/build:12#L3` is line 3 of
  // a file named `notes/build:12`.
  const withoutLine = claimedPath(String(ref || '').trim().replace(/#L\d+(?:-L?\d+)?$/i, ''), true);
  const claims = [...new Set([claimedPath(ref, true), withoutLine, claim])].filter(Boolean);
  if (claims.some((one) => one.split('/').some((segment) => NEVER_LISTED.test(segment)))) return true;
  return claims.some((one) => {
    const forms = /^[ab]\//.test(one) ? [one, one.slice(2)] : [one];
    return paths.some((path) => forms.some((form) => form === path || path.startsWith(`${form}/`))
      || (ABSOLUTE.test(one) && one.endsWith(`/${path}`)));
  });
};

const ObservedWork: React.FC<{ observed: V2HandBackObserved }> = ({ observed }) => {
  const { t } = useTranslation();
  const { paths } = observed;
  let files: string | null = null;
  if (observed.mode === 'files' && paths) {
    if (paths.length === 0) {
      files = t(observed.pathsTruncated ? 'inspector.workspace.work.filesUnlisted' : 'inspector.workspace.work.noFiles');
    } else {
      files = observed.pathsTruncated
        ? t('inspector.workspace.work.filesAtLeast', { count: paths.length })
        : t('inspector.workspace.work.files', { count: paths.length });
    }
  }
  const line = [observed.branch, observed.headSha?.slice(0, 7), files].filter(Boolean).join(' · ');
  return (
    <>
      <p className="v2-decision-card__handback-label">{t('activity.decision.handBack.observed')}</p>
      {observed.mode === 'files' && paths && paths.length > 0 ? (
        <details className="v2-decision-card__handback-observed">
          <summary>{line}</summary>
          <ul>{paths.map((path) => <li key={path}>{path}</li>)}</ul>
        </details>
      ) : line && <p className="v2-decision-card__handback-observed">{line}</p>}
      {observed.mode === 'branch' && (
        <p className="v2-decision-card__handback-provenance">{t('inspector.workspace.work.branchOnly')}</p>
      )}
      {(observed.untrackedCount || 0) > 0 && (
        <p className="v2-decision-card__handback-provenance">
          {t('inspector.workspace.work.untracked', { count: observed.untrackedCount })}
        </p>
      )}
      <p className="v2-decision-card__handback-provenance">{t('activity.decision.handBack.observedNote')}</p>
    </>
  );
};

const HandBackFields: React.FC<{ handBack: V2HandBackView; links?: V2HandBackMessageLinks }> = ({ handBack, links = {} }) => {
  const { t } = useTranslation();
  const { asked, observed } = handBack;
  // F765: a claimed file is checked only against a full list of paths: under
  // `files`, not cut short, and with the committed changes read (a computer
  // that couldn't read them, or an older one that doesn't say, never marks).
  // A commit, PR, message or link claim is never flagged.
  const comparable = observed?.mode === 'files' && !observed.pathsTruncated && observed.committedRead === true
    && Array.isArray(observed.paths) ? observed.paths : null;
  const notReported = (item: { kind: string; ref: string }): boolean => (
    Boolean(comparable) && item.kind === 'file' && !isWebLink(item.ref) && !reportedClaim(comparable!, item.ref)
  );
  return (
    <div className="v2-decision-card__handback">
      <p className="v2-decision-card__handback-label">{t('activity.decision.handBack.asked')}</p>
      <p>{asked.text}</p>
      <p className="v2-decision-card__handback-provenance">
        {t(PROVENANCE_KEY[asked.provenance] || PROVENANCE_KEY.owner, { name: asked.requesterName || '?' })}
      </p>
      {handBack.plan && (
        <>
          <p className="v2-decision-card__handback-label">{t('activity.decision.handBack.plan')}</p>
          <p>{handBack.plan}</p>
        </>
      )}
      {handBack.stage === 'result' && (
        <>
          <p className="v2-decision-card__handback-label">{t('activity.decision.handBack.changed')}</p>
          <ul>
            {(handBack.changed || []).map((item) => {
              const messageId = item.kind === 'message' && links.onOpenMessage ? changedMessageId(item.ref) : null;
              if (messageId) {
                return <ChangedMessage key={`${item.kind}:${item.ref}`} id={messageId} note={item.note} links={links} />;
              }
              return (
                <li key={`${item.kind}:${item.ref}`} data-not-reported={notReported(item) ? 'true' : undefined}>
                  {item.kind}: {isWebLink(item.ref)
                    ? <a href={item.ref} target="_blank" rel="noopener noreferrer">{item.ref}</a>
                    : item.ref}
                  {item.note ? ` (${item.note})` : ''}
                  {notReported(item) && (
                    <span className="v2-decision-card__handback-flag">
                      {t((observed?.untrackedCount || 0) > 0
                        ? 'activity.decision.handBack.notSeenUntracked'
                        : 'activity.decision.handBack.notSeen')}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {observed && <ObservedWork observed={observed} />}
          <p className="v2-decision-card__handback-label">{t('activity.decision.handBack.checked')}</p>
          <ul>
            {(handBack.checked || []).map((item) => <li key={item.what}>{item.what}: {item.how}</li>)}
          </ul>
          <p className="v2-decision-card__handback-label">{t('activity.decision.handBack.unverified')}</p>
          {(handBack.unverified || []).length ? (
            <ul>
              {(handBack.unverified || []).map((item) => (
                <li key={item.what}>{item.what}{item.why ? `: ${item.why}` : ''}</li>
              ))}
            </ul>
          ) : <p>{t('activity.decision.handBack.nothingUnverified')}</p>}
        </>
      )}
      {handBack.nextAgent && (
        <p className="v2-decision-card__handback-provenance">{t('activity.decision.handBack.next', { agent: handBack.nextAgent })}</p>
      )}
    </div>
  );
};

const STEP_KEY: Record<V2HandBackStep['kind'], string> = {
  asked: 'activity.decision.handBack.stepAsked',
  planSent: 'activity.decision.handBack.stepPlanSent',
  planAccepted: 'activity.decision.handBack.stepPlanAccepted',
  planRefused: 'activity.decision.handBack.stepPlanRefused',
  handedBack: 'activity.decision.handBack.stepHandedBack',
  waiting: 'activity.decision.handBack.stepWaiting',
  accepted: 'activity.decision.handBack.stepAccepted',
  refused: 'activity.decision.handBack.stepRefused',
  withdrawn: 'activity.decision.handBack.stepWithdrawn',
  overdue: 'activity.decision.handBack.stepOverdue',
};

/** ADR-037 §3: "No ruling after 2 days · told Bea and Carl". */
const overdueText = (step: V2HandBackStep, t: TFunction): string => {
  const waited = step.waited
    ? t(step.waited.unit === 'days'
      ? 'activity.decision.handBack.stepOverdueDays'
      : 'activity.decision.handBack.stepOverdueHours', { count: step.waited.count })
    : t('activity.decision.handBack.stepOverdueLate');
  const { reviewer, requester } = step.told || {};
  let told = t('activity.decision.handBack.overdueToldNobody');
  if (reviewer && requester) told = t('activity.decision.handBack.overdueToldBoth', { reviewer, requester });
  else if (reviewer || requester) told = t('activity.decision.handBack.overdueToldOne', { name: reviewer || requester });
  return t('activity.decision.handBack.stepOverdue', { waited, told });
};

/**
 * F687: the chain of attempts behind a hand-back card, oldest first. Open
 * from the start when there is more than one attempt, so a redo shows why
 * the earlier one was refused.
 */
const HandBackHistory: React.FC<{ handBack: V2HandBackView; history: V2HandBackAttempt[] }> = ({ handBack, history }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(history.length > 1);
  // A redo that arrives on a later poll opens the history once, unless the
  // reader has already opened or closed it themselves.
  const toggledByReader = useRef(false);
  useEffect(() => {
    if (history.length > 1 && !toggledByReader.current) setOpen(true);
  }, [history.length]);
  const unknown = '?';
  return (
    <details
      className="v2-decision-card__history"
      data-testid="handback-history"
      open={open}
      onToggle={(event) => {
        const next = (event.currentTarget as HTMLDetailsElement).open;
        if (next !== open) toggledByReader.current = true;
        setOpen(next);
      }}
    >
      <summary>
        {history.length === 1
          ? t('activity.decision.handBack.historyOne')
          : t('activity.decision.handBack.historyOther', { count: history.length })}
      </summary>
      <p className="v2-decision-card__handback-provenance">
        {t('activity.decision.handBack.historyPeople', {
          requester: handBack.asked.requesterName || unknown,
          reviewer: handBack.reviewerName || unknown,
        })}
      </p>
      <ol className="v2-decision-card__attempts">
        {history.map((attempt, index) => (
          <li key={attempt.id} data-attempt={attempt.id} className={attempt.current ? 'v2-decision-card__attempt--current' : undefined}>
            <p className="v2-decision-card__handback-label">
              {index === 0
                ? t('activity.decision.handBack.attempt', { attempt: index + 1 })
                : t('activity.decision.handBack.redoAttempt', { attempt: index + 1 })}
              {attempt.current && <span className="v2-decision-card__attempt-here">{t('activity.decision.handBack.thisCard')}</span>}
            </p>
            <ol className="v2-decision-card__steps">
              {attempt.steps.map((step, stepIndex) => (
                // eslint-disable-next-line react/no-array-index-key
                <li key={`${step.kind}-${stepIndex}`} data-step={step.kind}>
                  {step.kind === 'overdue' ? overdueText(step, t) : t(STEP_KEY[step.kind], { name: step.name || unknown })}
                  {step.reason ? (
                    <>
                      {' '}
                      <span className="v2-decision-card__step-reason">
                        {step.reason === DELETED_CONTENT ? answerText(step.reason, t)
                          : t('activity.decision.handBack.stepReason', { reason: step.reason })}
                      </span>
                    </>
                  ) : null}
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ol>
    </details>
  );
};

const RULING_STEPS = {
  plan: { accept: 'planAccepted', refuse: 'planRefused', waiting: 'planSent' },
  result: { accept: 'accepted', refuse: 'refused', waiting: 'waiting' },
} as const;

/**
 * The card's own ruling, put into the current attempt's history the way
 * `stepsOf` will once the record is polled, so the history doesn't keep
 * saying "Waiting on Bea" after the card has settled. A history that already
 * shows the ruling, or an attempt that was withdrawn, is returned as it is.
 */
export const withCardRuling = (
  history: V2HandBackAttempt[],
  stage: V2HandBackView['stage'],
  ruling: V2DecisionRuling | null | undefined,
  reviewerName?: string,
): V2HandBackAttempt[] => {
  const verdict = ruling?.value?.trim().toLowerCase();
  if (verdict !== 'accept' && verdict !== 'refuse') return history;
  const kinds = RULING_STEPS[stage];
  const index = history.findIndex((attempt) => attempt.current);
  const current = history[index];
  if (!current || current.steps.some((step) => (
    step.kind === kinds.accept || step.kind === kinds.refuse || step.kind === 'withdrawn'
  ))) return history;
  const last = current.steps.length - 1;
  // A result's waiting step always goes once it's ruled. A plan's sent step
  // goes only when nothing came after it, as in stepsOf.
  const steps = current.steps.filter((step, at) => (
    step.kind !== kinds.waiting || (stage === 'plan' && at !== last)
  ));
  steps.push({
    kind: verdict === 'accept' ? kinds.accept : kinds.refuse,
    // The ruler's name, then the reviewer's, as stepsOf names it; the handle
    // only when neither is known.
    name: ruling?.byName || reviewerName || ruling?.by || '',
    ...(ruling?.reason ? { reason: ruling.reason } : {}),
  });
  return history.map((attempt, at) => (at === index ? { ...attempt, steps } : attempt));
};

interface V2DecisionCardProps {
  decision: V2DecisionCardData;
  onRuled?: (decisionId: string, ruling: V2DecisionRuling) => void;
  // F729: how a hand-back's changed message shows and opens, in a thread.
  messageLinks?: V2HandBackMessageLinks;
}

/**
 * The in-thread face of an agent DecisionRequest. The decision is durable
 * server state: a successful choice settles from the response, and a 409
 * shows the standing ruling rather than inviting a second choice.
 */
const V2DecisionCard: React.FC<V2DecisionCardProps> = ({ decision, onRuled, messageLinks }) => {
  const { t, i18n } = useTranslation();
  const api = useV2Api();
  const [ruling, setRuling] = useState<V2DecisionRuling | null>(decision.ruling || null);
  // A card the thread learns is ruled (another tab, a later poll) settles too,
  // and one whose reply was deleted since then loses its words.
  useEffect(() => {
    if (decision.ruling) setRuling(decision.ruling);
  }, [decision.ruling]);
  const [otherOpen, setOtherOpen] = useState(false);
  const [otherValue, setOtherValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  // F655: the server says the viewer owns the asking agent (on the card, or
  // as the 403 a ruling gets), so the card waits on a teammate.
  const [ownerRefusedAt, setOwnerRefusedAt] = useState<number | null>(null);
  // A read that now lets the viewer rule (the teammate left) overturns an
  // earlier refusal. A read stamped with its start time counts only when it
  // began after the refusal, even if the value never read false in between,
  // and never when it began before: polls can land out of order, so an older
  // true read landing after a newer false one is stale. Without a stamp, only
  // a change counts: the value the card held when the ruling was refused is
  // the stale one.
  const lastMayRule = useRef(decision.viewerMayRule);
  useEffect(() => {
    if (decision.viewerMayRule === true && lastMayRule.current !== true
      && typeof decision.readStartedAt !== 'number') setOwnerRefusedAt(null);
    lastMayRule.current = decision.viewerMayRule;
  }, [decision.viewerMayRule, decision.readStartedAt]);
  const ownerRefused = ownerRefusedAt !== null && !(
    decision.viewerMayRule === true
    && typeof decision.readStartedAt === 'number'
    && decision.readStartedAt > ownerRefusedAt
  );
  const [closedHere, setClosed] = useState(false);
  // F735: who closed it, learned here: the viewer, or the closer a refusal named.
  const [closedByHere, setClosedByHere] = useState<V2DecisionClosedBy | undefined>(undefined);
  // F711: a card the server already closed reads closed, so a reload reads the
  // same as the moment it was withdrawn.
  const closed = closedHere || decision.status === 'closed';
  // The hand-back is withdrawn but its card's close hasn't landed (the sweep
  // closes it): nothing left to do here.
  const [closePending, setClosePending] = useState(false);
  const waitsOnTeammate = ownerRefused || (decision.viewerMayRule === false && decision.viewerReason === 'owner');
  const ownerMayClose = waitsOnTeammate || decision.viewerIsOwner === true;
  const waitingId = `${decision.id}-waiting`.replace(/[^a-zA-Z0-9_-]/g, '-');
  // Closing a hand-back card withdraws the whole hand-back, so it says so and asks first.
  const isHandBack = Boolean(decision.handBack) || decision.subject?.type === 'hand_back';
  const { confirm, dialog: confirmDialog } = useV2Confirm(decision.id);
  const allowed = decision.allowedValues?.length ? decision.allowedValues : null;
  const reasonFor = (value: string): boolean => Boolean(allowed?.some((item) => (
    item.reasonRequired && item.value.toLowerCase() === value.trim().toLowerCase()
  )));
  const asksReason = Boolean(allowed?.some((item) => item.reasonRequired));
  const otherInputRef = useRef<HTMLInputElement | null>(null);
  const otherSubmitRef = useRef<HTMLButtonElement | null>(null);
  const otherSubmissionRef = useRef(false);

  useEffect(() => {
    if (!error || !otherOpen || !otherSubmissionRef.current) return undefined;
    const frame = globalThis.window.requestAnimationFrame(() => {
      const active = document.activeElement;
      // A disabled submit button can blur to body while the request settles.
      // Restore the custom-answer field in that case, but respect a reader
      // who deliberately moved to another control during the failed request.
      if (active === document.body || active === otherInputRef.current || active === otherSubmitRef.current) {
        otherInputRef.current?.focus({ preventScroll: true });
      }
    });
    return () => globalThis.window.cancelAnimationFrame(frame);
  }, [error, otherOpen]);

  const choose = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || saving || ruling || waitsOnTeammate || closed) return;
    const why = reason.trim();
    if (reasonFor(trimmed) && !why) {
      setError(t('activity.decision.reasonRequired'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const response = await api.post<{
        decision?: { ruling?: V2DecisionRuling | null };
      }>(`/api/activity/decisions/${encodeURIComponent(decision.id)}/choose`, why && asksReason
        ? { value: trimmed, reason: why }
        : { value: trimmed });
      const settled = response?.decision?.ruling;
      const settledReason = settled?.reason || (asksReason ? why : '');
      const next = {
        value: settled?.value || trimmed,
        ...(settledReason ? { reason: settledReason } : {}),
        ...(settled?.by ? { by: settled.by } : {}),
        ...(settled?.byName ? { byName: settled.byName } : {}),
        ...(settled?.at ? { at: settled.at } : {}),
        ...(settled?.messageId ? { messageId: settled.messageId } : {}),
      };
      setRuling(next);
      onRuled?.(decision.id, next);
      notifyAttentionChanged();
    } catch (caught) {
      const response = (caught as {
        response?: {
          status?: number;
          data?: { code?: string; decision?: { ruling?: V2DecisionRuling; closedBy?: V2DecisionClosedBy } };
        };
      }).response;
      const code = response?.data?.code;
      const standing = response?.data?.decision?.ruling;
      if (response?.status === 409 && standing?.value) {
        const next = {
          value: standing.value,
          ...(standing.reason ? { reason: standing.reason } : {}),
          ...(standing.by ? { by: standing.by } : {}),
          ...(standing.byName ? { byName: standing.byName } : {}),
          ...(standing.at ? { at: standing.at } : {}),
          ...(standing.messageId ? { messageId: standing.messageId } : {}),
        };
        setRuling(next);
        onRuled?.(decision.id, next);
        notifyAttentionChanged();
      } else if (code === 'owner_cannot_rule') {
        setOwnerRefusedAt(Date.now());
      } else if (code === 'decision_closed') {
        setError(decisionClosedCopy(t, response?.data?.decision?.closedBy));
      } else if (code === 'subject_stage_mismatch' || code === 'subject_check_missing') {
        setError(t('activity.decision.movedOn'));
      } else if (code === 'reason_required') {
        setError(t('activity.decision.reasonRequired'));
      } else {
        setError(t('activity.decision.actionFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  // F655: the owner's way out when the teammate is away. The server closes
  // only a pending card, and never one a ruling is posting.
  const closeOwn = async () => {
    if (saving || ruling || closed || closePending) return;
    if (isHandBack && !(await confirm({
      message: t('activity.decision.withdrawHandBackConfirm'),
      confirmLabel: t('activity.decision.withdrawHandBack'),
    }))) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.post<{ decision?: { status?: string } }>(
        `/api/activity/decisions/${encodeURIComponent(decision.id)}/close`,
        {},
      );
      // Only a card the server says closed reads closed. A withdrawn hand-back
      // whose card close failed answers pending, and the sweep closes it.
      if (result?.decision?.status === 'pending') setClosePending(true);
      else {
        setClosedByHere({ you: true });
        setClosed(true);
      }
      notifyAttentionChanged();
    } catch (caught) {
      const response = (caught as {
        response?: {
          status?: number;
          data?: { code?: string; decision?: { ruling?: V2DecisionRuling; closedBy?: V2DecisionClosedBy } };
        };
      }).response;
      const standing = response?.data?.decision?.ruling;
      if (response?.status === 409 && standing?.value) {
        setRuling(standing);
        onRuled?.(decision.id, standing);
      } else if (response?.data?.code === 'decision_closed') {
        setClosedByHere(response.data.decision?.closedBy);
        setClosed(true);
      } else {
        setError(t('activity.decision.actionFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  // Option order is part of the asking agent's fork. The artboard gives the
  // first rendered option the one cobalt action treatment; do not silently
  // reorder the alternatives around the legacy `recommended` hint.
  // A card with allowed values (ADR-037 §2) offers exactly those, in order.
  const options: V2DecisionOption[] = allowed
    ? allowed.map((item) => decision.options.find((option) => (
      option.label.toLowerCase() === item.value.toLowerCase()
    )) || { label: item.value })
    : decision.options;

  const history = decision.handBack?.history?.length
    ? (
      <HandBackHistory
        handBack={decision.handBack}
        history={withCardRuling(decision.handBack.history, decision.handBack.stage, ruling, decision.handBack.reviewerName)}
      />
    )
    : null;

  return (
    <article className={`v2-decision-card${ruling ? ' v2-decision-card--ruled' : ''}`} data-testid="decision-card">
      <div className="v2-decision-card__head">
        {(decision.handBack?.agentName || decision.actorName) && (
          <span className="v2-decision-card__agent">{decision.handBack?.agentName || decision.actorName}</span>
        )}
        <h3>{decision.title}</h3>
      </div>
      {decision.handBack?.agentName && decision.handBack.ownerName && (
        <p className="v2-decision-card__handback-for">
          {t('activity.decision.handBack.agentFor', { agent: decision.handBack.agentName, owner: decision.handBack.ownerName })}
        </p>
      )}
      {decision.handBack?.isRedo && (
        <p className="v2-decision-card__handback-redo">{t('activity.decision.handBack.redo')}</p>
      )}
      {/* F729: a hand-back's question is the server's plain-text copy of the
          plan or the result, which its fields show, so it shows only when the
          record isn't loaded. */}
      {decision.detail && !decision.handBack && (
        <p className="v2-decision-card__question">{renderPlainWithMentions(decision.detail)}</p>
      )}
      {decision.handBack && <HandBackFields handBack={decision.handBack} links={messageLinks} />}
      {/* F687: a ruled card shows its ruling (a closed one, that it closed), then
          the history; an open one the history, then the choice. The history keeps
          one slot either way, so a ruling arriving never remounts it and the
          reader's open/closed choice holds. */}
      {ruling && (
        <p className="v2-decision-card__settled" role="status">
          {/* Never undefined: a formatted placeholder (zh `{{by, gap}}`) prints itself raw
              when its value is undefined, where a plain one printed nothing. */}
          {ruling.reason
            ? t('activity.decision.ruledWithReason', {
              by: ruling.byName || ruling.by || '', value: answerText(ruling.value, t), reason: answerText(ruling.reason, t),
            })
            : t('activity.decision.ruled', { by: ruling.byName || ruling.by || '', value: answerText(ruling.value, t) })}
        </p>
      )}
      {!ruling && closed && (
        <p className="v2-decision-card__settled" role="status">
          {/* A close made here says "you". Otherwise the card's own record of
              who closed it wins once it arrives: a close that met another's
              may only have learned their handle. */}
          {decisionClosedCopy(t, closedByHere?.you ? closedByHere : (decision.closedBy ?? closedByHere))}
        </p>
      )}
      {!ruling && !closed && closePending && (
        <p className="v2-decision-card__settled" role="status">{t('activity.decision.withdrawnClosing')}</p>
      )}
      {history}
      {!ruling && !closed && !closePending && decision.readOnly && (
        <p className="v2-decision-card__waiting" role="status" data-testid="decision-card-waiting">
          {decision.waitingOn?.length
            ? t('activity.decision.waitingOn', {
              names: nameList(decision.waitingOn, i18n.resolvedLanguage || i18n.language || 'en'),
            })
            : t('activity.decision.notDecided')}
        </p>
      )}
      {!ruling && !closed && !closePending && !decision.readOnly && (
        <div className="v2-decision-card__options">
          {waitsOnTeammate && (
            <p id={waitingId} className="v2-decision-card__waiting" role="status">
              {t(isHandBack ? 'activity.decision.ownerCannotRuleHandBack' : 'activity.decision.ownerCannotRule')}
            </p>
          )}
          {asksReason && !waitsOnTeammate && (
            <label className="v2-decision-card__reason">
              <span>{t('activity.decision.reasonLabel')}</span>
              <textarea
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder={t('activity.decision.reasonPlaceholder')}
                maxLength={2000}
                rows={2}
                disabled={saving}
                required
              />
            </label>
          )}
          {options.map((option, index) => {
            const optionId = `${decision.id}-${index}`.replace(/[^a-zA-Z0-9_-]/g, '-');
            const recommendedId = `${optionId}-recommended`;
            const descriptionId = `${optionId}-description`;
            // A disabled choice says why: it points at the waiting line.
            const describedBy = [option.description ? descriptionId : '', waitsOnTeammate ? waitingId : '']
              .filter(Boolean).join(' ') || undefined;
            return (
              <div className="v2-decision-card__option" key={option.label}>
                <button
                  type="button"
                  className={index === 0 ? 'v2-decision-card__choice v2-decision-card__choice--primary' : 'v2-decision-card__choice'}
                  onClick={() => { void choose(option.label); }}
                  disabled={waitsOnTeammate || saving || (reasonFor(option.label) && !reason.trim())}
                  aria-label={option.recommended
                    ? t('activity.decision.ruleOptionRecommended', { option: option.label })
                    : undefined}
                  aria-describedby={describedBy}
                >
                  {saving ? t('activity.decision.working') : option.label}
                </button>
                {option.recommended && <span id={recommendedId} className="v2-decision-card__option-recommended">{t('activity.decision.recommended')}</span>}
                {option.description && <span id={descriptionId} className="v2-decision-card__option-description"><V2LinkifiedText text={option.description} /></span>}
              </div>
            );
          })}
          {/* One footer row: Other, when the card takes free answers and the
              viewer may rule, then the owner's close. */}
          {((!allowed && !waitsOnTeammate) || ownerMayClose) && <div className="v2-decision-card__footer">
            {!allowed && !waitsOnTeammate && (
              <button
                type="button"
                className="v2-decision-card__other"
                onClick={() => setOtherOpen((open) => !open)}
                disabled={saving}
              >
                {t('activity.decision.other')}
              </button>
            )}
            {ownerMayClose && !closePending && (
              <button type="button" className="v2-decision-card__other" onClick={() => { void closeOwn(); }} disabled={saving}>
                {t(isHandBack ? 'activity.decision.withdrawHandBack' : 'activity.decision.ownerClose')}
              </button>
            )}
            {otherOpen && !allowed && !waitsOnTeammate && (
              <div className="v2-decision-card__other-form">
                <input
                  ref={otherInputRef}
                  aria-label={t('activity.decision.otherPlaceholder')}
                  value={otherValue}
                  onChange={(event) => setOtherValue(event.target.value)}
                  disabled={saving}
                />
                <button
                  ref={otherSubmitRef}
                  type="button"
                  onClick={() => { otherSubmissionRef.current = true; void choose(otherValue); }}
                  disabled={saving || !otherValue.trim()}
                >
                  {saving ? t('activity.decision.working') : t('activity.decision.sendOther')}
                </button>
              </div>
            )}
          </div>}
        </div>
      )}
      {error && <p className="v2-decision-card__error" role="alert">{error}</p>}
      {confirmDialog}
    </article>
  );
};

interface HandBackRulingWire { verdict?: string; reason?: string; byUserId?: string; at?: string }

interface HandBackRecordWire {
  id: string;
  status: string;
  asked?: { text?: string; provenance?: string; requesterUserId?: string } | null;
  plan?: { text?: string } | null;
  next?: { agentName?: string; agentUserId?: string | null } | null;
  instanceId?: string | null;
  changed?: V2HandBackView['changed'];
  checked?: V2HandBackView['checked'];
  unverified?: V2HandBackView['unverified'];
  // F687: who and when, for the "<agent> for <owner>" line and the history.
  supersedes?: string | null;
  createdAt?: string;
  authorAgentUserId?: string;
  agentName?: string;
  ownerInstalledBy?: string | null;
  ownerUserId?: string | null;
  reviewerUserId?: string;
  planRuling?: HandBackRulingWire | null;
  handbackRuling?: HandBackRulingWire | null;
  handedBackAt?: string | null;
  withdrawnBy?: { kind?: string; userId?: string; reason?: string } | null;
  // ADR-037 §3 overdue cards: when each stage went overdue, and the people told.
  planOverdueAt?: string | null;
  planOverdueTold?: string[] | null;
  handbackOverdueAt?: string | null;
  handbackOverdueTold?: string[] | null;
  // F765 (ADR-038 §8): only on the people's read, and only while it may be shown.
  workSnapshot?: {
    mode?: string;
    branch?: string | null;
    headSha?: string | null;
    paths?: unknown;
    pathsTruncated?: boolean;
    untrackedCount?: number;
    committedRead?: boolean;
  } | null;
}

/** F765: the stored snapshot as the card draws it, or nothing when it is not one. */
const observedOf = (snapshot: HandBackRecordWire['workSnapshot']): V2HandBackObserved | undefined => {
  if (!snapshot || (snapshot.mode !== 'files' && snapshot.mode !== 'branch')) return undefined;
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const observed: V2HandBackObserved = {
    mode: snapshot.mode,
    ...(text(snapshot.branch) ? { branch: text(snapshot.branch) } : {}),
    ...(text(snapshot.headSha) ? { headSha: text(snapshot.headSha) } : {}),
  };
  if (snapshot.mode === 'files') {
    if (Array.isArray(snapshot.paths)) {
      observed.paths = snapshot.paths.filter((path): path is string => typeof path === 'string' && Boolean(path));
    }
    observed.pathsTruncated = snapshot.pathsTruncated === true;
    if (snapshot.committedRead === true) observed.committedRead = true;
    if (Number.isInteger(snapshot.untrackedCount) && (snapshot.untrackedCount as number) > 0) {
      observed.untrackedCount = snapshot.untrackedCount;
    }
  }
  return observed;
};

/** F687: what toHandBackView needs to draw the chain: the records it read, and the names people read. */
interface HandBackChainContext {
  byId?: Map<string, HandBackRecordWire>;
  names?: Record<string, string>;
}

const CHAIN_LIMIT = 50;

/**
 * F687: oldest-first attempts linked to `record` by `supersedes`, among the
 * records read: earlier attempts, later redos, and both branches of a fork
 * (two redos of one refused attempt). Nearest attempts win when the limit bites.
 * F708: an attempt always comes before its redos, even when a clock or a
 * backdated row says it is newer; otherwise time sets the order, branches of a
 * fork included.
 */
const chainOf = (record: HandBackRecordWire, byId: Map<string, HandBackRecordWire>): HandBackRecordWire[] => {
  const redosOf = new Map<string, HandBackRecordWire[]>();
  byId.forEach((item) => {
    if (item.supersedes) redosOf.set(item.supersedes, [...(redosOf.get(item.supersedes) || []), item]);
  });
  const found = new Map<string, HandBackRecordWire>([[record.id, record]]);
  const queue = [record];
  while (queue.length && found.size < CHAIN_LIMIT) {
    const item = queue.shift() as HandBackRecordWire;
    const earlier = item.supersedes ? byId.get(item.supersedes) : undefined;
    [earlier, ...(redosOf.get(item.id) || [])].forEach((next) => {
      if (!next || found.has(next.id) || found.size >= CHAIN_LIMIT) return;
      found.set(next.id, next);
      queue.push(next);
    });
  }
  // Oldest first, but an attempt waits until the one it redoes is placed.
  // Equal or missing times fall back to the id, so every render gives one order.
  const pending = [...found.values()].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    || a.id.localeCompare(b.id));
  const placed = new Set<string>();
  const ordered: HandBackRecordWire[] = [];
  // An attempt waits on its parent only when that parent is another attempt in
  // this chain: no parent, one not in this chain, or itself (bad data) frees it.
  const waitsOn = (item: HandBackRecordWire) => (
    item.supersedes && item.supersedes !== item.id && found.has(item.supersedes) ? item.supersedes : null
  );
  // On a cycle: following what each attempt redoes comes back to it.
  const onCycle = (item: HandBackRecordWire) => {
    let parent = waitsOn(item);
    for (let steps = 0; parent && steps < found.size; steps += 1) {
      if (parent === item.id) return true;
      const above = found.get(parent);
      parent = above ? waitsOn(above) : null;
    }
    return false;
  };
  while (pending.length) {
    let next = pending.findIndex((item) => {
      const parent = waitsOn(item);
      return !parent || placed.has(parent);
    });
    // Only a cycle (bad data) and the attempts that descend from it can be
    // left waiting. The cycle is broken at its oldest attempt, so each
    // descendant still comes after the attempt it redoes.
    if (next < 0) next = pending.findIndex(onCycle);
    if (next < 0) return [...ordered, ...pending];
    const [item] = pending.splice(next, 1);
    placed.add(item.id);
    ordered.push(item);
  }
  return ordered;
};

const RESULT_STATUSES = new Set(['handed_back', 'accepted', 'refused']);

const HOUR_MS = 60 * 60 * 1000;

/** ADR-037 §3: a stage that waited past the overdue time, or null when it never did. */
const overdueStepOf = (
  record: HandBackRecordWire, since: string | null | undefined, at: string | null | undefined,
  toldIds: string[] | null | undefined, nameOf: (id?: string | null) => string,
): V2HandBackStep | null => {
  if (!at) return null;
  const elapsed = Date.parse(at) - Date.parse(since || '');
  const hours = Number.isFinite(elapsed) ? Math.max(1, Math.floor(elapsed / HOUR_MS)) : null;
  const told = new Set(toldIds || []);
  const reviewerId = record.reviewerUserId;
  const requesterId = record.asked?.requesterUserId;
  return {
    kind: 'overdue',
    name: nameOf(reviewerId),
    ...(hours ? { waited: hours < 24 ? { unit: 'hours', count: hours } : { unit: 'days', count: Math.floor(hours / 24) } } : {}),
    told: {
      ...(reviewerId && told.has(reviewerId) ? { reviewer: nameOf(reviewerId) || '?' } : {}),
      ...(requesterId && told.has(requesterId) ? { requester: nameOf(requesterId) || '?' } : {}),
    },
  } as V2HandBackStep;
};

/** F687: what happened to one attempt, in order, with the person who did each step. */
const stepsOf = (record: HandBackRecordWire, nameOf: (id?: string | null) => string): V2HandBackStep[] => {
  const steps: V2HandBackStep[] = [];
  const agent = nameOf(record.authorAgentUserId) || '';
  const reviewer = nameOf(record.reviewerUserId);
  const planOverdue = overdueStepOf(record, record.createdAt, record.planOverdueAt, record.planOverdueTold, nameOf);
  const resultOverdue = overdueStepOf(
    record, record.handedBackAt, record.handbackOverdueAt, record.handbackOverdueTold, nameOf,
  );
  const ruled = (accept: V2HandBackStep['kind'], refuse: V2HandBackStep['kind'], ruling: HandBackRulingWire) => ({
    kind: ruling.verdict === 'Accept' ? accept : refuse,
    name: nameOf(ruling.byUserId) || reviewer,
    ...(ruling.reason ? { reason: ruling.reason } : {}),
  });
  // An overdue stage sits after the wait it ended and before any ruling that
  // came later. A plan that went overdue keeps its "sent" step once ruled, so
  // the wait has something to hang on.
  steps.push({ kind: 'asked', name: nameOf(record.asked?.requesterUserId) });
  if ((record.status === 'plan_sent' && !record.planRuling?.verdict) || planOverdue) {
    steps.push({ kind: 'planSent', name: reviewer });
  }
  if (planOverdue) steps.push(planOverdue);
  if (record.planRuling?.verdict) steps.push(ruled('planAccepted', 'planRefused', record.planRuling));
  if (record.handedBackAt || RESULT_STATUSES.has(record.status)) steps.push({ kind: 'handedBack', name: agent });
  if (record.status === 'handed_back' && !record.handbackRuling?.verdict) steps.push({ kind: 'waiting', name: reviewer });
  if (resultOverdue) steps.push(resultOverdue);
  if (record.handbackRuling?.verdict) steps.push(ruled('accepted', 'refused', record.handbackRuling));
  if (record.status === 'withdrawn') {
    const by = record.withdrawnBy;
    steps.push({
      kind: 'withdrawn',
      name: by?.kind === 'agent' ? agent : nameOf(by?.userId),
      ...(by?.reason ? { reason: by.reason } : {}),
    });
  }
  return steps;
};

/** A GET /api/pods/:podId/hand-backs record, as one card stage shows it. */
export const toHandBackView = (
  record: HandBackRecordWire,
  people: Record<string, string>,
  stage: string | undefined,
  context: HandBackChainContext = {},
): V2HandBackView => {
  const names = context.names || {};
  // The label people read first (F645), then the handle.
  const nameOf = (id?: string | null): string => (id ? names[id] || people[id] || '' : '');
  const provenance = record.asked?.provenance;
  const chain = chainOf(record, context.byId || new Map([[record.id, record]]));
  return {
    status: record.status,
    stage: stage === 'result' ? 'result' : 'plan',
    asked: {
      text: record.asked?.text || '',
      provenance: provenance === 'message' || provenance === 'task' ? provenance : 'owner',
      requesterName: nameOf(record.asked?.requesterUserId) || undefined,
    },
    plan: record.plan?.text || undefined,
    changed: record.changed || null,
    checked: record.checked || null,
    unverified: record.unverified || null,
    // F729: the label people read, as for the author; the name it was
    // handed to only when the pod has no label for it.
    // The agent's label, then its install name; a username from `people` only
    // when the record carries neither.
    nextAgent: (record.next?.agentUserId ? names[record.next.agentUserId] : '')
      || record.next?.agentName || nameOf(record.next?.agentUserId) || undefined,
    // Never the runtime agentName when a label is known (agentIdentityService).
    // The label people read; never the runtime name (openclaw, claude-code).
    // Without the agent's user row, a named instance is the next best label.
    agentName: nameOf(record.authorAgentUserId)
      || (record.instanceId && record.instanceId !== 'default' ? record.instanceId : undefined),
    ownerName: nameOf(record.ownerInstalledBy) || nameOf(record.ownerUserId) || undefined,
    reviewerName: nameOf(record.reviewerUserId) || undefined,
    isRedo: Boolean(record.supersedes),
    history: chain.map((item) => ({ id: item.id, current: item.id === record.id, steps: stepsOf(item, nameOf) })),
    ...(observedOf(record.workSnapshot) ? { observed: observedOf(record.workSnapshot) } : {}),
  };
};

export type { HandBackRecordWire };

export default V2DecisionCard;
