// ADR-020 D3 — the approval card, first payload-driven message component.
//
// Renders the ApprovalAction's authoritative face from `message.payload`
// (kind 'approval-card'). Action buttons show ONLY for the card's owner
// (payload.ownerUserId — shared state, compared client-side to the viewer;
// never a broadcast per-viewer flag). Click → POST /api/approvals/:id/resolve
// → server rewrites the payload → `messageCardUpdated` patches every client.
// No optimistic update: an approval is exactly the kind of state where the
// server's word is the only honest one (same discipline as reactions).
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import { useV2Api } from '../hooks/useV2Api';
import { notifyAttentionChanged } from '../hooks/useV2PodAttention';
import type { V2Message } from '../hooks/useV2PodDetail';
import { canShowToolCall, prWriteView, showInvisibles, withoutInvisibles, toolCallView } from './toolCallView';

interface V2ApprovalCardProps {
  message: V2Message;
  authorLabel: string;
  time: string | null;
  /** Opens the held request as the owner's own draft. Set only for the owner it belongs to. */
  onOwnerAsk?: () => void;
}

interface ToolCallEnvelope {
  grantId?: string;
  callId?: string;
  tool?: string;
  canonicalArgs?: Record<string, unknown>;
  // A PR write sends this in place of canonicalArgs (buildOwnerCardPayload).
  summary?: Record<string, unknown>;
  argsDigest?: string;
}

interface PendingApproval {
  approvalId?: string;
  messageId?: string | null;
  toolCall?: ToolCallEnvelope;
}

interface PendingApprovalsResponse {
  approvals?: PendingApproval[];
}

interface ResolveApprovalResponse {
  approval?: {
    actionType?: string;
    status?: string;
    decision?: string;
    executionError?: string;
    executionResult?: { connectPath?: string };
  };
}

// The consent line is derived from the fields the executor actually reads —
// `actionType` + `params` — and never from `summary`.
//
// `summary` is caller-supplied prose whose entire server-side validation is
// empty-reject plus 500-truncate (approvalActionService:151-152, :176).
// Nothing checks that the sentence describes the action, so an agent can send
// actionType 'create_pod' with summary "just tidying up your notes" and the
// human consents to the sentence while the params execute. That gap is live
// today — it is not a BYO-only forecast (sprint-review, fleet review
// 2026-08-13).
//
// The prose stays: it is the agent's reason for asking, and that is worth
// reading. It renders as a pitch beneath the action, never as the headline.
const describeAction = (
  actionType?: string | null,
  params?: Record<string, unknown> | null,
): { key: string; vars: Record<string, string> } | null => {
  if (!actionType) return null;
  const p = params || {};
  if (actionType === 'create_pod') {
    return {
      key: 'approvalCard.action.createPod',
      vars: { name: String(p.name ?? ''), type: String(p.type || 'chat') },
    };
  }
  if (actionType === 'connect_local_agent') {
    return {
      key: 'approvalCard.action.connectLocalAgent',
      vars: { name: String(p.name ?? '') },
    };
  }
  // An actionType we have no phrasing for is still not licence to promote
  // prose back into the action slot. Name it and show the params verbatim:
  // ugly beats wrong on a consent surface, and it degrades safely when the
  // kernel gains an action type before the shell learns its wording.
  return {
    key: 'approvalCard.action.unknown',
    vars: { actionType, params: JSON.stringify(p) },
  };
};

// F371: what the agent can reach in the pod, as reach codes the server sends.
// A code with no wording shows as itself, so a new grant is never hidden.
const reachKey = (code: string) => `approvalCard.runRequest.reach_${code.replace(/[^a-z]/gi, '_')}`;

const V2ApprovalCard: React.FC<V2ApprovalCardProps> = ({ message, authorLabel, time, onOwnerAsk }) => {
  const { t } = useTranslation();
  const { currentUser } = useAuth();
  const api = useV2Api();
  const navigate = useNavigate();
  const [deciding, setDeciding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const payload = message.payload || {};
  // F371: the server said this request already ended, so an old open page stops offering answers.
  const [ended, setEnded] = useState(false);
  const status = ended ? 'expired' : payload.status || 'flagged';
  const isOwner = !!currentUser?._id && String(currentUser._id) === String(payload.ownerUserId || '');
  const isToolCall = payload.actionType === 'tool_call';
  // F371: someone else's request to this agent, held for its owner.
  const isRunRequest = payload.actionType === 'run_request';
  const runParams = (isRunRequest ? payload.params || {} : {}) as {
    requesterName?: string; request?: string; post?: string; reach?: unknown; narrowedTo?: string;
  };
  // A character that draws nothing still reaches the agent, so it shows as its code.
  const request = showInvisibles(runParams.request || '');
  const reach = Array.isArray(runParams.reach) ? runParams.reach.map(String) : [];
  const [narrowing, setNarrowing] = useState(false);
  const [narrowText, setNarrowText] = useState('');
  // The card re-renders itself at the expiry moment. Its row is memoized, so
  // nothing else is guaranteed to render it again while the pod stays open.
  const expiresMs = status === 'flagged' && payload.expiresAt ? new Date(payload.expiresAt).getTime() : NaN;
  const [expiryTick, setExpiryTick] = useState(0);
  useEffect(() => {
    const wait = expiresMs - Date.now();
    if (!Number.isFinite(wait) || wait < 0) return undefined;
    // setTimeout caps near 24.8 days; a longer wait re-arms on the tick.
    const timer = window.setTimeout(() => setExpiryTick((n) => n + 1), Math.min(wait + 1, 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [expiresMs, expiryTick]);
  const aged = Number.isFinite(expiresMs) && expiresMs < Date.now();
  // The ring and the badge ask for an answer, so they last only while one can be given. Past
  // that, the state line says what happened. An aged proposal stays decidable; an aged tool call doesn't.
  const decidable = status === 'flagged' && !(isToolCall && aged);
  const needsToolCall = isOwner && status === 'flagged' && isToolCall && !aged;
  const [pendingToolCall, setPendingToolCall] = useState<ToolCallEnvelope | null>(null);
  const [toolCallLoading, setToolCallLoading] = useState(false);
  const [toolCallError, setToolCallError] = useState(false);

  // Raw canonicalArgs are deliberately omitted from the shared message
  // payload. Fetch the durable pending index only for the owner, and only
  // while the action is flagged; GET /pending applies the same owner gate on
  // the server. Approval buttons must not allow an owner to approve blind.
  useEffect(() => {
    if (!needsToolCall) {
      setPendingToolCall(null);
      setToolCallLoading(false);
      setToolCallError(false);
      return undefined;
    }

    let cancelled = false;
    setPendingToolCall(null);
    setToolCallLoading(true);
    setToolCallError(false);
    const podId = String(message.pod_id || '');
    api.get<PendingApprovalsResponse>(`/api/approvals/pending?podId=${encodeURIComponent(podId)}`)
      .then((response) => {
        if (cancelled) return;
        const cardApprovalId = String(payload.approvalId || '').trim();
        const cardMessageId = String(message.id || '').trim();
        const match = (response.approvals || []).find((approval) => (
          (cardApprovalId && String(approval.approvalId || '').trim() === cardApprovalId)
          || (cardMessageId && String(approval.messageId || '').trim() === cardMessageId)
        ));
        const envelope = match?.toolCall;
        if (!canShowToolCall(envelope)) {
          throw new Error('approval details unavailable');
        }
        setPendingToolCall(envelope as ToolCallEnvelope);
      })
      .catch(() => {
        if (!cancelled) setToolCallError(true);
      })
      .finally(() => {
        if (!cancelled) setToolCallLoading(false);
      });

    return () => { cancelled = true; };
  }, [api.get, message.id, message.pod_id, needsToolCall, payload.approvalId]);
  // ADR-017:201 keeps legacy proposals decidable when aged. A parked tool
  // call expires closed; the next decision or sweep persists its terminal face.
  const execution = payload.executionResult as
    | {
      isError?: boolean;
      podId?: string;
      agentJoined?: boolean;
      agentJoinError?: string;
      connectPath?: string;
      alreadyInstalled?: boolean;
    }
    | undefined;
  // Old message payloads remain in pod history. Their tool-call rows predate
  // broker endings, so read the old execution fields without displaying vendor text.
  const legacyToolCall = isToolCall && !payload.toolCallEnding;
  const toolCallEnding = payload.toolCallEnding || (legacyToolCall
    ? (payload.executionError || execution?.isError === true ? 'failed'
      : payload.executionResult !== undefined ? 'ran' : undefined)
    : undefined);
  const toolCallCode = payload.toolCallCode || (legacyToolCall ? 'legacy_execution_failed' : 'broker_error');
  // connect_local_agent's result carries a connectPath — the seat exists,
  // but the token step is a human-in-browser act on the connect page; the
  // card's job is to hand the user there, never to carry a credential.
  // Payload is DB data: only navigate an in-app /v2/ path, never a value
  // that could steer the click off-origin.
  const rawConnectPath = execution?.connectPath;
  const connectPath = rawConnectPath && rawConnectPath.startsWith('/v2/') ? rawConnectPath : undefined;
  const resultPodId = connectPath ? undefined : execution?.podId;
  // Partial success is its own truth: the pod exists (user owns it) but the
  // agent couldn't join and would 403 on every post — say so, don't say done.
  const agentJoinFailed = execution?.agentJoined === false;
  const action = describeAction(payload.actionType, payload.params);
  const prose = payload.summary || message.content;
  const toolCallReady = !needsToolCall || !!pendingToolCall;
  const hasArgs = !!pendingToolCall?.canonicalArgs && typeof pendingToolCall.canonicalArgs === 'object'
    && !Array.isArray(pendingToolCall.canonicalArgs);
  const readable = !pendingToolCall?.tool ? null
    : hasArgs ? toolCallView(pendingToolCall.tool, pendingToolCall.canonicalArgs as Record<string, unknown>)
      : prWriteView(pendingToolCall.tool, pendingToolCall.summary as Record<string, unknown>);

  const ownerAskNames = { owner: payload.ownerName || t('podChat.systemActions.requestNotTakenOwner'), name: authorLabel };

  const decide = async (decision: 'approved' | 'declined', narrowedTo?: string) => {
    if (
      deciding
      || !payload.approvalId
      || (decision === 'approved' && needsToolCall && !pendingToolCall)
    ) return;
    setDeciding(true);
    setError(null);
    try {
      const response = await api.post<ResolveApprovalResponse>(
        `/api/approvals/${encodeURIComponent(payload.approvalId)}/resolve`,
        // The digest says which arguments this approval is for; the server
        // refuses a parked call's approval that doesn't name the ones it holds.
        decision === 'approved' && pendingToolCall?.argsDigest
          ? { decision, argsDigest: pendingToolCall.argsDigest }
          : decision === 'approved' && narrowedTo ? { decision, narrowedTo } : { decision },
      );
      // The card's own state lands via messageCardUpdated. The attention counts
      // (nav rail, pod inspector) refresh only on this event or window focus; a
      // resolved approval kept reading "1 waiting on you" until then (2026-10-14).
      notifyAttentionChanged();
      setNarrowing(false);
      const resolved = response.approval;
      const path = resolved?.executionResult?.connectPath;
      if (
        decision === 'approved'
        && resolved?.actionType === 'connect_local_agent'
        && resolved.status === 'resolved'
        && resolved.decision === 'approved'
        && !resolved.executionError
        && path?.startsWith('/v2/agents/byo?')
      ) navigate(path);
    } catch (err) {
      const response = (err as { response?: { status?: number; data?: { error?: string; approval?: { status?: string } } } })?.response;
      if (isRunRequest && response?.data?.approval?.status === 'expired') {
        setEnded(true);
        setNarrowing(false);
        notifyAttentionChanged();
      } else if (response?.data?.error === 'approval_needs_review') setError(t('approvalCard.errors.needsReview'));
      else setError(response?.status === 410 ? t('approvalCard.errors.expired') : t('approvalCard.errors.failed'));
    } finally {
      setDeciding(false);
    }
  };

  return (
    <div className="v2-msg v2-msg--system v2-msg--card" data-testid="approval-card">
      <div className={`v2-approval${decidable ? ' v2-approval--open' : ''}`}>
        <div className="v2-approval__head">
          {decidable && <span className="v2-approval__badge">{t('approvalCard.badge')}</span>}
          <span className="v2-approval__agent">{authorLabel}</span>
          {time && <span className="v2-approval__time">{time}</span>}
        </div>
        {pendingToolCall ? (
          <>
            {readable?.verb ? (
              <div className="v2-approval__action v2-approval__action--tool" data-testid="approval-action">
                <span>{t(readable.verb.key, readable.verb.vars)}</span>
                <span className="v2-approval__tool-name">{pendingToolCall.tool}</span>
              </div>
            ) : (
              <div className="v2-approval__action" data-testid="approval-action">{pendingToolCall.tool}</div>
            )}
            {/* Every pinned argument, relabelled but never dropped (toolCallView). */}
            {readable && readable.rows.length > 0 && (
              <dl className="v2-approval__args" data-testid="approval-args">
                {readable.rows.map((row) => (
                  <div className="v2-approval__arg" key={JSON.stringify(row.keys)} data-testid={`approval-arg-${row.keys.join('-')}`}>
                    <dt>
                      {row.labelKey ? t(row.labelKey) : row.label}
                      {row.fullLength !== undefined && (
                        <span className="v2-approval__arg-length">
                          {t('approvalCard.toolCall.longValue', { length: row.fullLength })}
                        </span>
                      )}
                    </dt>
                    <dd className={`v2-approval__arg-value v2-approval__arg-value--${row.kind}`} title={row.title}>
                      {row.href
                        ? <a href={row.href} target="_blank" rel="noopener noreferrer">{row.value}</a>
                        : (row.valueKey ? t(row.valueKey) : row.value)}
                      {row.note && <div className="v2-approval__pitch">{t(row.note.key, row.note.vars)}</div>}
                      {row.detail !== undefined && (
                        <pre className="v2-approval__tool-call v2-approval__arg-value--block">{row.detail}</pre>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {readable?.notices?.map((notice) => (
              <div className="v2-approval__state v2-approval__state--attention" data-testid="approval-notice" key={notice.key}>
                {t(notice.key, notice.vars)}
              </div>
            ))}
            {hasArgs && (
              <details className="v2-approval__exact">
                <summary>{t('approvalCard.toolCall.exactArgs')}</summary>
                <pre className="v2-approval__tool-call" data-testid="approval-tool-call">
                  {showInvisibles(JSON.stringify(pendingToolCall.canonicalArgs, null, 2))}
                </pre>
              </details>
            )}
          </>
        ) : isToolCall ? (
          <>
            <div className="v2-approval__action" data-testid="approval-action">
              {payload.toolCall?.tool || t('approvalCard.toolCall.name')}
            </div>
            {isToolCall && aged ? null : needsToolCall ? (
              <div className="v2-approval__state" data-testid="approval-tool-call-state">
                {toolCallLoading
                  ? t('approvalCard.toolCall.loading')
                  : toolCallError
                    ? t('approvalCard.toolCall.unavailable')
                    : t('approvalCard.toolCall.loading')}
              </div>
            ) : isOwner ? null : (
              <div className="v2-approval__pitch" data-testid="approval-tool-call-owner-only">
                {t('approvalCard.toolCall.ownerOnly')}
              </div>
            )}
          </>
        ) : isRunRequest ? (
          <>
            <div className="v2-approval__action" data-testid="approval-action">
              {t('approvalCard.runRequest.asked', { requester: runParams.requesterName || t('approvalCard.runRequest.someone'), agent: authorLabel })}
            </div>
            {request && (
              <blockquote className="v2-approval__request" data-testid="approval-request">{request}</blockquote>
            )}
            {runParams.post && (
              <>
                <div className="v2-approval__label">{t('approvalCard.runRequest.onPost', { agent: authorLabel })}</div>
                <blockquote className="v2-approval__request" data-testid="approval-post">{showInvisibles(runParams.post)}</blockquote>
              </>
            )}
            {reach.length > 0 && (
              <div className="v2-approval__reach" data-testid="approval-reach">
                <span className="v2-approval__reach-label">{t('approvalCard.runRequest.reach', { agent: authorLabel })}</span>
                <ul>
                  {reach.map((code) => <li key={code}>{t(reachKey(code), { defaultValue: code })}</li>)}
                </ul>
              </div>
            )}
          </>
        ) : action ? (
          <>
            <div className="v2-approval__action" data-testid="approval-action">
              {t(action.key, action.vars)}
            </div>
            {prose && <div className="v2-approval__pitch">{prose}</div>}
          </>
        ) : (
          // Only reachable for a payload with no actionType at all, which the
          // server never mints. Rendering the prose alone beats rendering
          // nothing, and there is no action to misrepresent.
          <div className="v2-approval__summary">{prose}</div>
        )}

        {status === 'flagged' && (
          <>
            {aged && (
              <div className="v2-approval__state v2-approval__state--expired">
                {isToolCall ? t('approvalCard.toolCall.expiredPending') : t('approvalCard.aged')}
              </div>
            )}
            {isOwner && isRunRequest && narrowing ? (
              <form
                className="v2-approval__narrow"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (narrowText.trim()) void decide('approved', narrowText.trim());
                }}
              >
                <label className="v2-approval__label" htmlFor={`narrow-${payload.approvalId}`}>
                  {t('approvalCard.runRequest.narrowLabel', { agent: authorLabel })}
                </label>
                <textarea
                  id={`narrow-${payload.approvalId}`}
                  className="v2-approval__narrow-text"
                  value={narrowText}
                  rows={3}
                  onChange={(event) => setNarrowText(event.target.value)}
                />
                <div className="v2-approval__actions">
                  <button type="submit" className="v2-approval__btn v2-approval__btn--approve" disabled={deciding || !narrowText.trim()}>
                    {deciding ? t('approvalCard.deciding') : t('approvalCard.runRequest.narrowApprove')}
                  </button>
                  <button type="button" className="v2-approval__btn v2-approval__btn--decline" disabled={deciding}
                    onClick={() => setNarrowing(false)}>
                    {t('approvalCard.runRequest.narrowCancel')}
                  </button>
                </div>
              </form>
            ) : isOwner && payload.ownerMustAsk ? (
              <>
                <div className="v2-approval__state">{t('approvalCard.runRequest.ownerMustAsk', { agent: authorLabel })}</div>
                <div className="v2-approval__actions">
                  {onOwnerAsk && (
                    <button type="button" className="v2-approval__btn v2-approval__btn--approve" disabled={deciding} onClick={onOwnerAsk}>
                      {t('podChat.ownerAsk.button')}
                    </button>
                  )}
                  <button type="button" className="v2-approval__btn v2-approval__btn--decline" disabled={deciding} onClick={() => decide('declined')}>
                    {t('approvalCard.decline')}
                  </button>
                </div>
              </>
            ) : isOwner ? (
              <div className="v2-approval__actions">
                <button
                  type="button"
                  className="v2-approval__btn v2-approval__btn--approve"
                  disabled={deciding || !toolCallReady || (isToolCall && aged)}
                  onClick={() => decide('approved')}
                >
                  {deciding ? t('approvalCard.deciding') : t('approvalCard.approve')}
                </button>
                {isRunRequest && (
                  <button
                    type="button"
                    className="v2-approval__btn v2-approval__btn--narrow"
                    disabled={deciding}
                    onClick={() => { setNarrowText(withoutInvisibles(runParams.request || '')); setNarrowing(true); }}
                  >
                    {t('approvalCard.runRequest.narrow')}
                  </button>
                )}
                <button
                  type="button"
                  className="v2-approval__btn v2-approval__btn--decline"
                  disabled={deciding || (isToolCall && aged)}
                  onClick={() => decide('declined')}
                >
                  {t('approvalCard.decline')}
                </button>
              </div>
            ) : (
              <div className="v2-approval__state">
                {payload.ownerMustAsk ? t('podChat.systemActions.ownerAsked', ownerAskNames)
                  : isRunRequest ? t('approvalCard.runRequest.waiting', { agent: authorLabel }) : t('approvalCard.waitingForOwner')}
              </div>
            )}
          </>
        )}

        {status === 'resolved' && payload.decision === 'approved' && (
          <div className={`v2-approval__state ${payload.executionError || agentJoinFailed || (isToolCall && toolCallEnding && toolCallEnding !== 'ran') ? 'v2-approval__state--attention' : 'v2-approval__state--approved'}`}>
            {isRunRequest
              ? payload.executionError
                ? t('approvalCard.approvedButFailed', { error: payload.executionError })
                : runParams.narrowedTo
                ? t('approvalCard.runRequest.approvedNarrowed', { text: runParams.narrowedTo })
                : t('approvalCard.runRequest.approved', { agent: authorLabel })
              : isToolCall && toolCallEnding
              ? toolCallEnding === 'ran'
                ? t('approvalCard.toolCall.ran')
                : toolCallCode === 'approval_outcome_unknown'
                  ? t('approvalCard.toolCall.outcomeUnknown')
                : toolCallEnding === 'failed'
                  ? t('approvalCard.toolCall.failed', { code: toolCallCode })
                  : toolCallCode === 'definition_digest_mismatch'
                    ? t('approvalCard.toolCall.pinChanged')
                    : t('approvalCard.toolCall.refused', { code: toolCallCode })
              : isToolCall
                ? t('approvalCard.approved')
              : payload.executionError
              ? t('approvalCard.approvedButFailed', { error: payload.executionError })
              : agentJoinFailed
                ? t('approvalCard.approvedAgentJoinFailed', { agent: payload.agentName || 'agent' })
                : connectPath
                  ? t('approvalCard.approvedSeatReady')
                  : t('approvalCard.approved')}
            {connectPath && !payload.executionError && (
              <button
                type="button"
                className="v2-approval__result-link"
                onClick={() => navigate(connectPath)}
              >
                {t('approvalCard.openConnect')}
              </button>
            )}
            {resultPodId && !payload.executionError && (
              <button
                type="button"
                className="v2-approval__result-link"
                onClick={() => navigate(`/v2/pods/${resultPodId}`)}
              >
                {t('approvalCard.openResult')}
              </button>
            )}
          </div>
        )}

        {status === 'resolved' && payload.decision === 'declined' && (
          <div className="v2-approval__state v2-approval__state--declined">
            {isRunRequest ? t('approvalCard.runRequest.declined', { agent: authorLabel }) : t('approvalCard.declined')}
          </div>
        )}

        {status === 'expired' && (
          <div className="v2-approval__state v2-approval__state--expired">
            {isRunRequest
              ? t('approvalCard.runRequest.ended', { requester: runParams.requesterName || t('approvalCard.runRequest.someone') })
              : t('approvalCard.expired')}
          </div>
        )}
        {/* 'moot' shows only once the owner has asked the agent themselves. Its
            other writer is a failed delivery, where no card exists to render. */}
        {status === 'moot' && payload.ownerMustAsk && (
          <div className="v2-approval__state">{t('podChat.systemActions.ownerAskedSent', ownerAskNames)}</div>
        )}

        {error && <div className="v2-approval__error" role="alert">{error}</div>}
      </div>
    </div>
  );
};

export default V2ApprovalCard;
