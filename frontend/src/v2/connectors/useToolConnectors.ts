// Tool connectors: state, effects and verbs of the Tools list, moved out of the
// retired tools list so the tile page and its panels share one model (TASK-733).
// The page draws it as tiles and a drawer.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useV2Api } from '../hooks/useV2Api';
import { useRelativeNow } from '../hooks/useRelativeNow';
import { useAuth } from '../../context/AuthContext';
import { V2Pod } from '../hooks/useV2Pods';
import { hostedMcpErrorNotice } from '../components/hostedMcpErrorNotice';
import { safeProviderRevokePage } from '../utils/safeProviderRevokePage';
import { grantHarnessNames } from '../utils/harnessCatalog';
import {
  USED_RECENTLY_MS,
  MODE_RANK,
  WRITE_MODES,
  FORM_OFFERS_WRITES,
  entryOffersPrWrite,
  isDead,
  entryCovers,
  boundAgentOf,
  accessStatement,
} from './toolModel';
import type {
  GrantWriteMode,
  ConnectableRepository,
  RepositoryConnect,
  ToolGrant,
  ToolOutcome,
  ToolTrail,
  ToolCatalogEntry,
  HiddenToolConnection,
  PodSeat,
  ByoCandidate,
  DraftGrant,
  GithubAppSetup,
  GithubAppIntegrationResponse,
  HostedMcpManualRevokeNotice,
  GrantNotice,
} from './toolModel';
import type { KeyAgent, OperatorKeyResult } from './OperatorKeyForm';

// Seats matching `narrowed` across every pod roster, named by display name,
// once each, never by the pods their grants reach.
/** F179: how often the grant form re-reads an agent waiting on its computer. */
const BYO_AWAIT_POLL_MS = 5000;

const seatNamesWhere = (
  seats: Record<string, PodSeat[]>,
  narrowed: (seat: PodSeat) => boolean | undefined,
): string[] => [...new Map(Object.values(seats).flat()
  .filter((seat) => narrowed(seat))
  .map((seat) => [seat.userId || `${seat.name}:${seat.instanceId || 'default'}`, seat.displayName || seat.name])).values()];

// Library codes for a provider that couldn't be reached: socket and DNS
// errnos, and axios's network and cancelled codes.
const PROVIDER_UNREACHABLE_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_NETWORK', 'ERR_CANCELED',
]);

export const useToolConnectors = (
  pods: V2Pod[],
  manualRevokeNotice: HostedMcpManualRevokeNotice | null = null,
  podListFailed = false,
) => {
  const { t } = useTranslation();
  const api = useV2Api();
  // Revoke and Change access are the granter's: the route 403s anyone else.
  const { currentUser } = useAuth();
  const viewerId = currentUser?._id ? String(currentUser._id) : '';
  const isGranter = (grant: ToolGrant): boolean => Boolean(viewerId) && grant.grantedBy === viewerId;
  const [rawGrants, setGrants] = useState<ToolGrant[] | null>(null);
  const [rawCatalog, setCatalog] = useState<ToolCatalogEntry[]>([]);
  // A connection the server confirmed removed stays removed on this page, as a stale catalogue read could bring it back.
  const [disconnectedHere, setDisconnectedHere] = useState<string[]>([]);
  const [hiddenConnections, setHiddenConnections] = useState<HiddenToolConnection[]>([]);
  const [seats, setSeats] = useState<Record<string, PodSeat[]>>({});
  const [seatLookupFailed, setSeatLookupFailed] = useState(false);
  // F94: per pod, the viewer's own agents there that run outside Commonly.
  const [byoCandidates, setByoCandidates] = useState<Record<string, ByoCandidate[]>>({});
  const [lastUse, setLastUse] = useState<Record<string, string | null>>({});
  const [trail, setTrail] = useState<ToolTrail | null>(null);
  const [trailError, setTrailError] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftGrant | null>(null);
  const [grantNotice, setGrantNotice] = useState<GrantNotice | null>(null);
  const [githubAppSetup, setGithubAppSetup] = useState<GithubAppSetup | null>(null);
  const [repositoryConnect, setRepositoryConnect] = useState<RepositoryConnect | null>(null);
  const repositoryReadRef = useRef(0);
  // Change access minted the new grant but the revoke of the old one failed: only the revoke is retried.
  const [staleAfterChange, setStaleAfterChange] = useState<{ oldGrantId: string; newGrantId: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState<string | null>(null);
  // A revoke is irreversible, so once the server has said yes the grant stays
  // revoked on this page whatever a later read returns. Without this, the card
  // kept saying "granted" when the reload came back stale or failed.
  const [revokedHere, setRevokedHere] = useState<Record<string, string>>({});
  // The same for a mint: the server said yes, so a failed re-read can't make the
  // page say nobody has it and offer it again. A good read begun after a mint
  // replaces its row; one begun before can't speak for it, so `mints` tells them apart.
  const [mintedHere, setMintedHere] = useState<Array<{ mint: number; grant: ToolGrant }>>([]);
  const mints = useRef(0);
  const [confirmHiddenRemoval, setConfirmHiddenRemoval] = useState<string | null>(null);
  // `stillListed`: the provider was never told (TASK-339), so its own page
  // still lists Commonly and the notice must say so.
  const [removedHiddenNotice, setRemovedHiddenNotice] = useState<{ label: string; revokePage: string | null; stillListed?: boolean; revoked?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joinPolicyFixPodId, setJoinPolicyFixPodId] = useState<string | null>(null);
  const [policyFixedPodId, setPolicyFixedPodId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const catalog = useMemo(() => (disconnectedHere.length === 0 ? rawCatalog : rawCatalog.map((entry) => ({
    ...entry,
    connections: entry.connections.filter((connection) => !disconnectedHere.includes(connection.connectionId)),
  }))), [rawCatalog, disconnectedHere]);
  const grants = useMemo(() => (rawGrants === null ? null : [
    ...mintedHere.map((row) => row.grant).filter((minted) => !rawGrants.some((grant) => grant.grantId === minted.grantId)),
    ...rawGrants,
  ].map((grant) => (
    revokedHere[grant.grantId] && !grant.revokedAt
      ? { ...grant, revokedAt: revokedHere[grant.grantId], revokedBy: grant.revokedBy ?? (viewerId || null) }
      : grant
  ))), [rawGrants, mintedHere, revokedHere, viewerId]);
  // Grants and trail rows carry relative ages; they must advance while the
  // page sits open and be re-read when the tab comes back (TASK-131).
  const now = useRelativeNow();

  const isAdmin = currentUser?.role === 'admin';

  const podIds = useMemo(() => pods.map((pod) => String(pod._id)), [pods]);

  // Seats a runtime-token boundary currently narrows: stopped from posting
  // anywhere, or limited to one pod.
  const blockedSeatNames = useMemo(() => seatNamesWhere(seats, (seat) => seat.runtimeNarrowedByMultipleGrantPods), [seats]);
  const onePodSeatNames = useMemo(() => seatNamesWhere(seats, (seat) => seat.runtimeNarrowedToOnePod), [seats]);
  // The agents this person can bind a pasted key to: the ones they installed,
  // read from the pod rosters this page already loads. The route refuses an
  // agent someone else installed too (the sole-installer rule), so an agent
  // another person installed in any roster the viewer can read is left out.
  // Rosters the viewer can't read stay invisible, and the route's 403 has the
  // last word for those. An agent-dm install is not ownership on the server
  // (runtimeIdentityOwnership drops them), so agent-dm seats count on neither
  // side.
  const keyAgents = useMemo<KeyAgent[]>(() => {
    const agentDmPodIds = new Set(pods.filter((pod) => pod.type === 'agent-dm').map((pod) => String(pod._id)));
    const all = Object.entries(seats).filter(([podId]) => !agentDmPodIds.has(podId)).flatMap(([, rows]) => rows);
    const sharedInstall = new Set(all
      .filter((seat) => seat.userId && seat.installedBy && seat.installedBy !== viewerId)
      .map((seat) => seat.userId as string));
    return [...new Map(all
      .filter((seat) => seat.userId && viewerId && seat.installedBy === viewerId && !sharedInstall.has(seat.userId))
      .map((seat) => [seat.userId as string, { userId: seat.userId as string, label: seat.displayName || seat.name }])).values()]
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [seats, viewerId, pods]);
  // The agent list is unknown when a pod list or roster couldn't be read.
  const keyAgentsUnavailable = podListFailed || seatLookupFailed;
  // An unreadable pod list or roster, or a roster whose census failed, leaves
  // posting status unknown. The page says so rather than implying posting works.
  const narrowingStatusUnavailable = podListFailed || seatLookupFailed || Object.values(seats).flat()
    .some((seat) => seat.runtimeNarrowingUnavailable);

  const load = useCallback(async () => {
    const mintsBeforeRead = mints.current;
    const catalogRes = await api.get<{ installables?: ToolCatalogEntry[]; hiddenToolConnections?: HiddenToolConnection[] }>('/api/installables').catch(() => null);
    setCatalog((catalogRes?.installables || []).filter((entry) => entry.list === 'tools'));
    setHiddenConnections(catalogRes?.hiddenToolConnections || []);
    const [grantRes, seatResults] = await Promise.all([
      api.get<{ grants: ToolGrant[] }>('/api/grants', { params: { connectionOwner: 'me' } }).catch(() => null),
      Promise.all(podIds.map(async (podId) => {
        // One page load reads one roster per pod, so a single dropped request
        // used to turn the whole page "unknown". A read that never got a server
        // answer, or got a 5xx, is tried once more; a 4xx would answer the same.
        const url = `/api/registry/pods/${podId}/agents`;
        const res = await api.get<{ agents?: PodSeat[] }>(url).catch((err) => {
          const status = err?.response?.status;
          return status && status < 500 ? null : api.get<{ agents?: PodSeat[] }>(url).catch(() => null);
        });
        return { podId, seats: (res?.agents ?? []).filter((seat) => !seat.internal), failed: !res };
      })),
    ]);
    const ownedGrants = grantRes?.grants || [];
    // A failed read must not blank a list the person is looking at.
    if (grantRes) {
      setGrants(ownedGrants);
      setMintedHere((current) => current.filter((row) => row.mint > mintsBeforeRead));
    } else {
      setGrants((current) => current ?? []);
    }
    setSeats(Object.fromEntries(seatResults.map((row) => [row.podId, row.seats])));
    setSeatLookupFailed(seatResults.some((row) => row.failed));
    // "used in the last 10 min" reads the newest trail row's `at` (§6).
    const uses = await Promise.all(ownedGrants.filter((grant) => !isDead(grant)).map(async (grant) => {
      const res = await api.get<ToolTrail>(`/api/grants/${grant.grantId}/calls`, { params: { limit: 1 } }).catch(() => null);
      return [grant.grantId, res?.calls?.[0]?.at ?? null] as const;
    }));
    setLastUse(Object.fromEntries(uses));
  }, [api, podIds]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [load]);

  useEffect(() => {
    if (!selectedId) { setTrail(null); return undefined; }
    let cancelled = false;
    setTrail(null);
    setTrailError(false);
    api.get<ToolTrail>(`/api/grants/${selectedId}/calls`)
      .then((res) => { if (!cancelled) setTrail(res); })
      .catch(() => { if (!cancelled) setTrailError(true); });
    return () => { cancelled = true; };
  }, [api, selectedId]);

  // F94: the draft's pod is read for agents that run outside Commonly when the
  // form opens on it. A failed read leaves none known, and the mint still
  // refuses a pod holding one that is not named.
  const draftPodId = draft?.podId || '';
  const [byoReadCount, setByoReadCount] = useState(0);
  useEffect(() => {
    if (!draftPodId) return undefined;
    let cancelled = false;
    api.get<{ agents?: ByoCandidate[] }>('/api/grants/byo-candidates', { params: { podId: draftPodId } })
      .then((res) => { if (!cancelled) setByoCandidates((current) => ({ ...current, [draftPodId]: Array.isArray(res?.agents) ? res.agents : [] })); })
      // A failed re-read keeps what the form last knew, as a fresh copy so a
      // waiting agent stays unnameable and the next read is still scheduled.
      .catch(() => {
        if (!cancelled) setByoCandidates((current) => ({ ...current, [draftPodId]: [...(current[draftPodId] || [])] }));
      });
    return () => { cancelled = true; };
  }, [api, draftPodId, byoReadCount]);
  // F179: an agent whose computer hasn't picked it up yet can't be named, and
  // the form reads again until it has, so its real sandbox state appears
  // without a reload. It stops once nothing is waiting or the form closes.
  const draftByoAwaiting = Boolean(draftPodId) && (byoCandidates[draftPodId] || []).some((agent) => agent.awaitingMachine);
  useEffect(() => {
    if (!draftByoAwaiting) return undefined;
    const timer = setTimeout(() => setByoReadCount((count) => count + 1), BYO_AWAIT_POLL_MS);
    return () => clearTimeout(timer);
  }, [draftByoAwaiting, byoCandidates]);

  // The entry a grant belongs to is the one whose namespaced tools it carries.
  // If the catalogue no longer has that entry, the name comes from the server's
  // `connector`, read from the same namespace; with neither, the row stays
  // visibly unknown, because assigning it to GitHub would misstate who owns the
  // grant and its policy.
  const entryFor = (grant: ToolGrant): ToolCatalogEntry | null => (
    catalog.find((entry) => entryCovers(entry, grant)) || null
  );
  const noticeMatchesEntry = (entry: ToolCatalogEntry | null): boolean => Boolean(
    manualRevokeNotice
    && entry?.entryId === manualRevokeNotice.entryId
    && entry.connections.some((connection) => connection.connectionId === manualRevokeNotice.connectionId),
  );
  const toolLabel = (grant: ToolGrant): string => entryFor(grant)?.label
    || grant.connector?.label
    || t('tools.unknownConnector', { defaultValue: 'Unknown connector' });

  const podName = (podId: string): string => pods.find((pod) => String(pod._id) === podId)?.name || t('tools.aPod', { defaultValue: 'a pod' });
  // A bot member takes its curated displayName, then a non-default instanceId, then its
  // username. This client does not screen leaked runtime labels the way the server's
  // resolveAgentDisplayLabel does, so a bot whose displayName is a runtime name shows it.
  const memberName = (userId: string | null): string | null => {
    if (!userId) return null;
    for (const pod of pods) {
      for (const member of pod.members || []) {
        if (typeof member !== 'object' || !member || String(member._id) !== userId) continue;
        const instanceId = member.botMetadata?.instanceId;
        const botLabel = member.botMetadata?.displayName?.trim()
          || (instanceId && instanceId !== 'default' ? instanceId : '');
        if (botLabel) return botLabel;
        if (member.username) return member.username;
      }
    }
    return null;
  };
  const seatLabel = (podId: string | null, userId: string): string => {
    const pool = podId ? (seats[podId] || []) : Object.values(seats).flat();
    const seat = pool.find((row) => row.userId === userId) || Object.values(seats).flat().find((row) => row.userId === userId);
    if (seat) return seat.displayName || seat.name;
    // `seats` is the agent list, and a pod grant's audience is a snapshot of the
    // room's members — so a human in it resolved to nothing and the row read
    // "an agent, an agent, <seat>". Name the member instead of asserting an
    // identity the server never claimed (TASK-050).
    return memberName(userId) || t('tools.aSeat', { defaultValue: 'an agent' });
  };
  const grantPodId = (grant: ToolGrant): string | null => {
    if (grant.target.kind === 'pod') return grant.target.id;
    const entry = Object.entries(seats).find(([, rows]) => rows.some((row) => row.userId === grant.target.id));
    return entry ? entry[0] : null;
  };
  // zh joins a list with 、 and en with ', ', so the separator is copy and not a
  // literal at each join site (TASK-164).
  const joinList = (items: string[]): string => items.join(t('tools.listSeparator', { defaultValue: ', ' }));
  const audienceLabels = (grant: ToolGrant): string => {
    const podId = grantPodId(grant);
    const labels = grant.effectiveAudience.map((id) => seatLabel(podId, id));
    if (labels.length === 0) return t('tools.nobody', { defaultValue: 'no agent' });
    return joinList(labels);
  };
  const irreversibleTools = (entry: ToolCatalogEntry | null, tools: string[]): string[] => (entry?.tools || [])
    .filter((tool) => tool.irreversible && tools.includes(tool.name)).map((tool) => tool.name);
  const asksFirst = (grant: ToolGrant): string => {
    if (grant.prWrite) return t('tools.asksPrWrite', { defaultValue: 'every commit, push and pull request asks you first' });
    if (grant.writeMode === 'read') return t('tools.asksNothing', { defaultValue: 'nothing asks first' });
    if (grant.writeMode === 'write-with-confirm') return t('tools.asksEveryWrite', { defaultValue: 'a write would ask first' });
    // Under `write` the floor is the tool's own irreversible flag (piece 2b): the list is the catalogue's.
    const entry = entryFor(grant);
    if (!entry) return t('tools.unknownWritePolicy', { defaultValue: 'write policy unavailable' });
    const list = irreversibleTools(entry, grant.tools);
    return list.length
      ? t('tools.asksList', { defaultValue: '{{tools}} ask first', tools: joinList(list) })
      : t('tools.asksNothing', { defaultValue: 'nothing asks first' });
  };
  const outcomeLabel = (outcome: ToolOutcome): string => ({
    ok: t('tools.outcomeOk', { defaultValue: 'ok' }),
    refused: t('tools.outcomeRefused', { defaultValue: 'refused' }),
    pending_approval: t('tools.awaiting', { defaultValue: 'awaiting a person' }),
    superseded: t('tools.outcomeSuperseded', { defaultValue: 'answered' }),
    failed: t('tools.outcomeFailed', { defaultValue: 'failed' }),
  })[outcome] || outcome;
  // Plain words for why a refused or failed call did not run. An unlabelled code shows as-is.
  const reasonLabel = (reason: string): string => {
    const labels: Record<string, string> = {
      not_in_audience: t('tools.reasonNotInAudience', { defaultValue: 'this seat is outside the grant audience' }),
      tool_not_allowed: t('tools.reasonToolNotAllowed', { defaultValue: 'this tool is not on the allow-list' }),
      write_mode_not_allowed: t('tools.reasonWriteNotAllowed', { defaultValue: 'writes are not granted' }),
      grant_revoked: t('tools.reasonGrantRevoked', { defaultValue: 'the grant was revoked' }),
      grant_expired: t('tools.reasonGrantExpired', { defaultValue: 'the grant expired' }),
      budget_exhausted: t('tools.reasonBudgetExhausted', { defaultValue: 'the call budget is spent' }),
      approval_unavailable: t('tools.reasonApprovalUnavailable', { defaultValue: 'no one could be asked to approve it' }),
      approval_declined: t('tools.reasonApprovalDeclined', { defaultValue: 'approval was declined' }),
      approval_expired: t('tools.reasonApprovalExpired', { defaultValue: 'approval expired before the call ran' }),
      invalid_tool_args: t('tools.reasonInvalidArgs', { defaultValue: 'the arguments did not validate' }),
      connection_mismatch: t('tools.reasonConnectionMismatch', { defaultValue: 'the connection no longer matches the grant' }),
      reconnect_required: t('tools.reasonReconnect', { defaultValue: 'the connection needs reconnecting' }),
      credential_missing: t('tools.reasonCredentialMissing', { defaultValue: 'no credential is stored' }),
      credential_rejected: t('tools.reasonCredentialRejected', { defaultValue: 'the provider rejected the credential' }),
      refresh_unreachable: t('tools.reasonRefreshUnreachable', { defaultValue: 'the credential could not be refreshed' }),
      // F689: a hosted connection's other credential failures (HostedMcpCredentialError codes).
      connection_error: t('tools.reasonConnectionError', { defaultValue: 'the provider refused to refresh the credential' }),
      credential_refreshing: t('tools.reasonCredentialRefreshing', { defaultValue: 'another call was refreshing the credential' }),
      // An instance fault (F688): reconnecting doesn't help, so it names who can fix it.
      client_unavailable: t('tools.reasonClientUnavailable', {
        defaultValue: 'whoever runs this Commonly instance needs to fix its connector settings',
      }),
      provider_error: t('tools.reasonProviderError', { defaultValue: 'the provider returned an error' }),
      provider_unreachable: t('tools.reasonProviderUnreachable', { defaultValue: 'the provider could not be reached' }),
      upstream_tool_error: t('tools.reasonUpstreamToolError', { defaultValue: 'the provider tool returned an error' }),
      broker_unavailable: t('tools.reasonBrokerUnavailable', { defaultValue: 'the broker was unavailable' }),
      broker_error: t('tools.reasonBrokerError', { defaultValue: 'the broker failed' }),
      approval_outcome_unknown: t('tools.reasonOutcomeUnknown', { defaultValue: 'the outcome is unknown, and the call may have run' }),
      tool_drift: t('tools.reasonToolDrift', { defaultValue: 'the provider changed this tool since Commonly checked it' }),
      tool_unavailable: t('tools.reasonToolUnavailable', { defaultValue: "this connection's tool list does not include this tool" }),
      // A write the connection never consented to (F102): the same instruction as reconnect_required.
      write_scope_required: t('tools.reasonReconnect', { defaultValue: 'the connection needs reconnecting' }),
      tool_not_found: t('tools.reasonToolNotFound', { defaultValue: 'this tool is not registered with Commonly' }),
      definition_digest_mismatch: t('tools.reasonToolChangedSinceApproval', { defaultValue: 'the tool changed after approval was asked for, so it needs asking again' }),
      args_digest_mismatch: t('tools.reasonArgsChangedSinceApproval', { defaultValue: 'the arguments no longer match the ones sent for approval' }),
      repo_mismatch: t('tools.reasonRepoChangedSinceApproval', { defaultValue: 'the connected repository changed after approval was asked for' }),
      merge_head_mismatch: t('tools.reasonPrChangedSinceApproval', { defaultValue: 'the pull request changed after approval was asked for' }),
      merge_head_unavailable: t('tools.reasonPrHeadUnavailable', { defaultValue: 'the pull request\'s latest commit could not be read' }),
      task_pod_mismatch: t('tools.reasonTaskPodMismatch', { defaultValue: 'this grant works only in its task\'s pod' }),
      task_claim_required: t('tools.reasonTaskClaimRequired', { defaultValue: 'the agent has to claim the bound task first' }),
      task_closed: t('tools.reasonTaskClosed', { defaultValue: 'the bound task closed after this grant was issued' }),
      task_not_found: t('tools.reasonTaskNotFound', { defaultValue: 'the bound task no longer exists' }),
      agent_identity_required: t('tools.reasonAgentIdentityRequired', { defaultValue: 'the call did not say which agent made it' }),
      grant_not_found: t('tools.reasonGrantNotFound', { defaultValue: 'the grant no longer exists' }),
      // F707: every other refusal or failure a call can record (grant, approval,
      // seat commit and seat push codes), so the owner's trail never shows a bare
      // code. toolTrailReasonCoverage.test.ts fails on a backend code without one.
      grant_owner_not_member: t('tools.reasonGrantOwnerNotMember', { defaultValue: 'the person who shared this grant is no longer in the pod' }),
      grant_owner_deleted: t('tools.reasonGrantOwnerDeleted', { defaultValue: 'the person who shared this grant no longer has an account' }),
      grant_invalid_lineage: t('tools.reasonGrantLineageBroken', { defaultValue: "the grant's chain of parent grants is broken" }),
      audience_context_required: t('tools.reasonAudienceUnchecked', { defaultValue: "the pod's member list was missing, so who may use the grant couldn't be checked" }),
      invalid_target: t('tools.reasonInvalidTarget', { defaultValue: "the grant doesn't name a valid pod or seat" }),
      target_not_found: t('tools.reasonTargetNotFound', { defaultValue: "the grant's pod no longer exists" }),
      hosted_no_shared_owner: t('tools.reasonHostedNoSharedOwner', { defaultValue: "no one who hosts this agent shares a pod with the connection's owner, so approval couldn't be asked" }),
      not_a_pull_request: t('tools.reasonNotAPullRequest', { defaultValue: 'that number is not a pull request in the connected repository' }),
      connection_cannot_write_issues: t('tools.reasonConnectionCannotWriteIssues', { defaultValue: "this GitHub connection can read issues but can't create, close or comment on them" }),
      branch_not_owned_by_seat: t('tools.reasonBranchNotOwnedBySeat', { defaultValue: "the branch doesn't belong to this seat" }),
      invalid_path: t('tools.reasonInvalidPath', { defaultValue: 'a file path holds an invisible or direction-changing character' }),
      invalid_content: t('tools.reasonInvalidContent', { defaultValue: "a file holds a NUL byte, so it isn't text" }),
      push_protected_path: t('tools.reasonProtectedPath', { defaultValue: "seats can't write to that path" }),
      base_not_found: t('tools.reasonNoDefaultBranch', { defaultValue: 'the connected repository reports no default branch' }),
      provider_default_branch_missing: t('tools.reasonNoDefaultBranch', { defaultValue: 'the connected repository reports no default branch' }),
      stale_branch: t('tools.reasonBranchChangedSinceApproval', { defaultValue: 'the branch moved after approval was asked for, so it needs asking again' }),
      push_args_invalid: t('tools.reasonPushArgsInvalid', { defaultValue: 'the push request was malformed' }),
      bundle_base_not_in_provider: t('tools.reasonBundleBaseMissing', { defaultValue: "the pushed commits don't start from the default branch or this branch's last accepted commit" }),
      bundle_ref_invalid: t('tools.reasonBundleRefInvalid', { defaultValue: "the pushed bundle doesn't match the branch it names" }),
      bundle_invalid: t('tools.reasonBundleInvalid', { defaultValue: 'the pushed bundle is damaged or incomplete' }),
      non_fast_forward: t('tools.reasonNonFastForward', { defaultValue: 'the push would overwrite commits already on the branch' }),
      protected_path_behind_default: t('tools.reasonProtectedPathBehindDefault', { defaultValue: "the branch's workflow or CODEOWNERS files differ from the default branch's, so merge the default branch in or start a new branch from it" }),
      provider_git_failed: t('tools.reasonProviderGitFailed', { defaultValue: "GitHub's git server failed" }),
      stale_ref: t('tools.reasonStaleRef', { defaultValue: 'the branch moved while the push ran' }),
      repository_invalid: t('tools.reasonRepositoryInvalid', { defaultValue: "the connected repository's name isn't valid" }),
      provider_ref_invalid: t('tools.reasonProviderRefInvalid', { defaultValue: "GitHub returned a branch's latest commit that could not be read" }),
      connection_unproven: t('tools.reasonConnectionUnproven', { defaultValue: "the connection owner's GitHub access couldn't be confirmed" }),
      connection_untracked: t('tools.reasonConnectionUntracked', { defaultValue: 'the grant or its connection is missing its creation date' }),
      connection_superseded: t('tools.reasonConnectionSuperseded', { defaultValue: 'the connection was replaced after this grant was made' }),
      connection_owner_changed: t('tools.reasonConnectionOwnerChanged', { defaultValue: 'this GitHub connection now belongs to someone else' }),
      github_app_not_configured: t('tools.reasonGithubAppNotConfigured', { defaultValue: "whoever runs this Commonly instance hasn't set up its GitHub app" }),
      pr_write_not_granted: t('tools.reasonPrWriteNotGranted', { defaultValue: "this grant doesn't include pull request access" }),
      write_tool_not_permitted: t('tools.reasonWriteToolNotPermitted', { defaultValue: 'opening a pull request is the only GitHub write this grant allows' }),
      args_too_long_for_card: t('tools.reasonArgsTooLongForCard', { defaultValue: 'the arguments are too long to show on an approval card' }),
      approver_not_in_pod: t('tools.reasonApproverNotInPod', { defaultValue: "the connection's owner, who approves this call, is no longer in the pod" }),
      approval_queue_full: t('tools.reasonApprovalQueueFull', { defaultValue: 'too many approvals are already waiting for the owner' }),
      approval_card_refused: t('tools.reasonApprovalCardRefused', { defaultValue: "the approval request couldn't be posted in the pod" }),
      confinement_changed: t('tools.reasonConfinementChanged', { defaultValue: "the agent's sandbox or naming changed after approval was asked for, so it needs asking again" }),
      commit_attribution_trailer: t('tools.reasonCommitAttributionTrailer', { defaultValue: "the commit message credits someone (Co-authored-by:, Signed-off-by:), which a seat can't add" }),
      base_not_default: t('tools.reasonBaseNotDefault', { defaultValue: 'a new seat branch has to start from the default branch' }),
      protected_path_unverifiable: t('tools.reasonProtectedPathUnverifiable', { defaultValue: 'the repository is too large to check its protected files' }),
      invalid_grant: t('tools.reasonGrantMalformed', { defaultValue: "the grant's stored record is malformed" }),
      invalid_task_binding: t('tools.reasonTaskBindingMalformed', { defaultValue: "the grant's task binding is malformed" }),
      grant_broker_unconfined: t('tools.reasonGrantBrokerUnconfined', { defaultValue: "Commonly couldn't confirm the agent runs in a sandbox it can enforce" }),
      host_github_push_rate_limited: t('tools.reasonPushRateLimited', { defaultValue: "too many pushes in the last minute, or the grant's call budget is spent" }),
      pr_attribution_trailer: t('tools.reasonPrAttributionTrailer', { defaultValue: "the pull request body credits someone (Co-authored-by:, Signed-off-by:), which a seat can't add" }),
      merge_attribution_trailer: t('tools.reasonMergeAttributionTrailer', { defaultValue: "the merge commit message credits someone (Co-authored-by:, Signed-off-by:), which a seat can't add" }),
      connection_owner_banned: t('tools.reasonConnectionOwnerBanned', { defaultValue: 'the person who made this connection is suspended' }),
      connection_owner_missing: t('tools.reasonConnectionOwnerMissing', { defaultValue: 'the person who made this connection no longer has an account' }),
      connection_owner_bot: t('tools.reasonConnectionOwnerBot', { defaultValue: "this connection was made by a bot account, which can't grant it" }),
      connection_owner_restricted: t('tools.reasonConnectionOwnerRestricted', { defaultValue: 'the person who made this connection is no longer allowed on this instance' }),
      connection_owner_deleting: t('tools.reasonConnectionOwnerDeleting', { defaultValue: 'the person who made this connection is deleting their account' }),
      outsider_grant_pod_required: t('tools.reasonOutsiderPodRequired', { defaultValue: 'a connector outsiders can write to needs a grant to a pod' }),
      outsider_grant_pod_not_private: t('tools.reasonOutsiderPodNotPrivate', { defaultValue: 'this pod is public, and a connector outsiders can write to needs a private one' }),
      outsider_grant_pod_joinable: t('tools.reasonOutsiderPodJoinable', { defaultValue: 'agents can join this pod on their own, and a connector outsiders can write to needs an invite-only one' }),
      outsider_grant_pod_bridged: t('tools.reasonOutsiderPodBridged', { defaultValue: 'this pod is bridged to an outside channel, and a connector outsiders can write to needs an unbridged one' }),
      outsider_grant_non_native_agent: t('tools.reasonOutsiderNonNativeAgent', { defaultValue: "this pod has an agent outside Commonly's restricted hosted runtime" }),
      outsider_grant_write_mode_unconfined: t('tools.reasonOutsiderWriteUnconfined', { defaultValue: 'the grant allows writes without asking, and a connector outsiders can write to needs ask-first writes' }),
      github_repository_required: t('tools.reasonGithubRepositoryRequired', { defaultValue: "the GitHub connection doesn't name a single repository" }),
      connector_secret_key_missing: t('tools.reasonSecretKeyMissing', { defaultValue: 'whoever runs this Commonly instance needs to restore the key its stored credentials are locked with' }),
      connector_secret_configuration_invalid: t('tools.reasonSecretConfigInvalid', { defaultValue: 'whoever runs this Commonly instance needs to fix how it stores credentials' }),
      connector_secret_not_found: t('tools.reasonSecretNotFound', { defaultValue: "Commonly couldn't find the stored credential" }),
    };
    // Own keys only: a code such as `constructor` or `__proto__` must show as itself, not as an inherited member.
    if (Object.prototype.hasOwnProperty.call(labels, reason)) return labels[reason];
    // F707: an HTTP client or network error passed through from the provider
    // call keeps its library code. Only network codes mean the provider was out
    // of reach; any other errno or Node code (a full disk, a bad argument) is
    // Commonly's own fault, so it never blames the provider.
    if (PROVIDER_UNREACHABLE_CODES.has(reason)) return labels.provider_unreachable;
    if (reason === 'ERR_BAD_REQUEST' || reason === 'ERR_BAD_RESPONSE') return labels.provider_error;
    if (/^(E[A-Z]+|ERR_[A-Z_]+)$/.test(reason)) return labels.broker_error;
    return reason;
  };
  // F94: the mint's refusals of a named agent, in the page's words. A code
  // without a key here falls back to the server's own message.
  const byoErrorLabel = (code?: string): string | null => {
    const labels: Record<string, string> = {
      byo_read_only: t('tools.byo.errors.readOnly'),
      byo_consent_required: t('tools.byo.errors.consentRequired'),
      byo_limited_use: t('tools.byo.errors.limitedUse'),
      byo_not_audience: t('tools.byo.errors.notAudience'),
      byo_not_agent: t('tools.byo.errors.notAgent'),
      byo_agent_not_owned: t('tools.byo.errors.notOwned'),
      byo_unconfined_host: t('tools.byo.errors.unconfinedHost'),
      byo_unreported_host: t('tools.byo.errors.unreportedHost'),
      byo_adapter_unsupported: t('tools.byo.errors.adapterUnsupported', { harnesses: grantHarnessNames(t) }),
      byo_public_only: t('tools.byo.errors.publicOnly'),
    };
    return code && Object.prototype.hasOwnProperty.call(labels, code) ? labels[code] : null;
  };
  const modeLabel = (mode: GrantWriteMode): string => ({
    read: t('tools.modeRead', { defaultValue: 'read' }),
    'write-with-confirm': t('tools.modeWriteConfirm', { defaultValue: 'read and write, ask first' }),
    write: t('tools.modeWrite', { defaultValue: 'read and write' }),
  })[mode];
  const grantModeLabel = (grant: ToolGrant): string => (grant.prWrite
    ? t('tools.modePrWrite', { defaultValue: 'read, plus pull requests you approve' })
    : modeLabel(grant.writeMode));

  const entryGrantModes = (entry: ToolCatalogEntry): GrantWriteMode[] => {
    if (entry.connectionType === 'hosted-mcp') {
      return entry.tools.some((tool) => tool.requiredWriteMode !== 'read')
        ? ['read', 'write-with-confirm']
        : ['read'];
    }
    return FORM_OFFERS_WRITES ? WRITE_MODES : ['read'];
  };

  const entryModeCopy = (entry: ToolCatalogEntry): string => {
    const modes = entryGrantModes(entry);
    return modes.length === 1
      ? modeLabel(modes[0])
      : t('tools.readOrWrite', { defaultValue: 'Read, or read and write' });
  };

  // F321: one sentence, for this connection's offer or its live grants. Read
  // from the modes and grants themselves, so it cannot disagree with the form.
  const accessCopy = (entry: ToolCatalogEntry): string => {
    const live = (grants || []).filter((grant) => !isDead(grant, now) && entryCovers(entry, grant));
    const label = entry.label;
    return ({
      offerRead: t('tools.access.offerRead', { label }),
      offerAsk: t('tools.access.offerAsk', { label }),
      grantedRead: t('tools.access.grantedRead', { label }),
      grantedAsk: t('tools.access.grantedAsk', { label }),
      grantedMixed: t('tools.access.grantedMixed', { label }),
    })[accessStatement(entryGrantModes(entry), live)];
  };

  const usedRecently = (grant: ToolGrant): boolean => {
    const at = lastUse[grant.grantId];
    return Boolean(at) && Date.now() - new Date(at as string).getTime() < USED_RECENTLY_MS;
  };

  const q = query.trim().toLowerCase();
  const selected = selectedId ? (grants || []).find((grant) => grant.grantId === selectedId) || null : null;

  const seatIdsIn = (podId: string): string[] => (seats[podId] || [])
    .map((seat) => seat.userId).filter((id): id is string => Boolean(id));
  // Who a draft starts with in a pod: every seat, or only the agent a key
  // connection belongs to, when that agent sits in the pod.
  const startingAudience = (entry: ToolCatalogEntry, connectionId: string, podId: string): string[] => {
    const bound = boundAgentOf(entry, connectionId);
    const ids = seatIdsIn(podId);
    return bound ? ids.filter((id) => id === bound) : ids;
  };

  const openDraft = (entry: ToolCatalogEntry, from?: ToolGrant) => {
    let podId = from ? (grantPodId(from) || podIds[0] || '') : (podIds[0] || '');
    let connectionId = entry.connections[0]?.connectionId || '';
    // A key connection starts in a pod where its agent sits: the first pod, in
    // list order, holding any keyed agent. Grant again keeps its grant's pod and
    // the key it was minted on (a hosted grant's installationId is the
    // connection's id). Other connections take neither branch.
    // A key grant whose key is gone starts with no connection and nobody, never
    // with another agent's key: that would mint for that agent and, for a live
    // grant, revoke this one.
    let keyGone = false;
    if (from) {
      const minted = entry.connections.find((connection) => connection.connectionId === from.installationId);
      if (minted && boundAgentOf(entry, minted.connectionId)) connectionId = minted.connectionId;
      else if (!minted && entry.credentialMode === 'operator_key') {
        connectionId = '';
        keyGone = true;
      }
    } else {
      const seated = podIds.flatMap((pod) => entry.connections.map((connection) => ({ pod, connectionId: connection.connectionId })))
        .find((pair) => {
          const bound = boundAgentOf(entry, pair.connectionId);
          return Boolean(bound) && seatIdsIn(pair.pod).includes(bound as string);
        });
      if (seated) {
        podId = seated.pod;
        connectionId = seated.connectionId;
      }
    }
    // Change access stays on the grant's own repository. Pull-request access goes
    // with it only from a live root grant on a connection still offered, and only
    // with the PR tools that grant named. Anything else ends it, and the form says so.
    const sameConnection = from?.connectionId && !keyGone
      ? entry.connections.find((connection) => connection.connectionId === from.connectionId)
      : undefined;
    if (sameConnection) connectionId = sameConnection.connectionId;
    const liveWithPr = Boolean(from?.prWrite) && !isDead(from as ToolGrant);
    const keepsPr = liveWithPr && Boolean(sameConnection) && !from?.parentGrantId && entryOffersPrWrite(entry);
    const modes = entryGrantModes(entry);
    const agentIds = seatIdsIn(podId);
    setDraft({
      entry,
      podId,
      connectionId,
      writeMode: from && modes.includes(from.writeMode) ? from.writeMode : modes[0] || 'read',
      prWrite: keepsPr,
      prTools: keepsPr ? (from as ToolGrant).tools : null,
      losesPrWrite: liveWithPr && !keepsPr,
      audience: keyGone ? [] : (from && !boundAgentOf(entry, connectionId)
        ? agentIds.filter((id) => from.effectiveAudience.includes(id))
        : startingAudience(entry, connectionId, podId)),
      expiryDays: 7,
      replaces: from && !isDead(from) ? from.grantId : null,
    });
    setSelectedId(null);
    setConfirmRevoke(null);
    setError(null);
    setGrantNotice(null);
    setJoinPolicyFixPodId(null);
    setPolicyFixedPodId(null);
  };
  const openGithubAppSetup = () => {
    setGithubAppSetup({ installationId: '', owner: '', repo: '' });
    setRepositoryConnect(null);
    setDraft(null);
    setSelectedId(null);
    setConfirmRevoke(null);
    setError(null);
  };
  const readConnectableRepositories = async () => {
    setError(null);
    setRepositoryConnect({ status: 'loading', repositories: [], truncated: false, selected: '' });
    // A slow read must not reopen a step that was closed, or overwrite a newer read.
    repositoryReadRef.current += 1;
    const readId = repositoryReadRef.current;
    const settle = (next: RepositoryConnect) => setRepositoryConnect((current) => (
      current && readId === repositoryReadRef.current ? next : current
    ));
    try {
      const listed = await api.get<{ repositories?: ConnectableRepository[]; truncated?: boolean }>('/api/integrations/github-app/repositories');
      const repositories = listed.repositories || [];
      const only = repositories.length === 1 ? `${repositories[0].owner}/${repositories[0].repo}` : '';
      settle({ status: 'ready', repositories, truncated: Boolean(listed.truncated), selected: only });
    } catch (err) {
      const code = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      settle({
        status: code === 'github_connect_required' ? 'needsGithub' : 'failed', repositories: [], truncated: false, selected: '',
      });
    }
  };
  // The GitHub sign-in and the App's install page both open in another tab, so
  // coming back is when the answer can have changed.
  const repositoryStepWaiting = repositoryConnect?.status === 'needsGithub'
    || (repositoryConnect?.status === 'ready' && repositoryConnect.repositories.length === 0);
  useEffect(() => {
    if (!repositoryStepWaiting) return undefined;
    const onVisibility = () => { if (document.visibilityState === 'visible') void readConnectableRepositories(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repositoryStepWaiting]);
  const openRepositoryConnect = () => {
    setDraft(null);
    setGithubAppSetup(null);
    setSelectedId(null);
    setConfirmRevoke(null);
    void readConnectableRepositories();
  };
  const submitRepositoryConnect = async () => {
    const chosen = repositoryConnect?.repositories.find((row) => `${row.owner}/${row.repo}` === repositoryConnect.selected);
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/integrations/github-app/repositories', {
        installationId: chosen.installationId, owner: chosen.owner, repo: chosen.repo,
      });
      setRepositoryConnect(null);
      await load();
    } catch (err) {
      const code = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      setError(({
        repository_write_required: t('tools.repoConnect.writeRequired', { defaultValue: 'You need write access to that repository to connect it.' }),
        connection_exists: t('tools.repoConnect.exists', { defaultValue: 'That repository is already connected.' }),
      } as Record<string, string>)[code || ''] || t('tools.repoConnect.failed', { defaultValue: 'Could not connect that repository.' }));
    } finally {
      setBusy(false);
    }
  };
  // A background catalogue read can fail or stop offering this connection.
  // Keep the open draft (and any server refusal) visible in either case. The
  // mint still checks ownership, connection state, tools, audience and pod policy.
  const draftEntry = draft
    ? catalog.find((entry) => entry.installableId === draft.entry.installableId) || draft.entry
    : null;
  // A `prWrite` grant holds no write but the PR tools (pr_write_other_writes), and
  // a grant without it can't call them, so the two sets never mix.
  const draftTools = (entry: ToolCatalogEntry | null, mode: GrantWriteMode, prWrite = false, prTools?: string[] | null): string[] => (entry?.tools || [])
    .filter((tool) => {
      if (!prWrite) return !tool.prWrite && MODE_RANK[tool.requiredWriteMode] <= MODE_RANK[mode];
      return tool.prWrite ? !prTools || prTools.includes(tool.name) : tool.requiredWriteMode === 'read';
    })
    .map((tool) => tool.name);
  const draftPrWrite = Boolean(draft?.prWrite && draftEntry && entryOffersPrWrite(draftEntry));

  const draftBoundAgent = draft && draftEntry ? boundAgentOf(draftEntry, draft.connectionId) : null;
  // On a key connection only its own agent can be submitted, whatever the
  // audience holds; the server refuses anyone else (operatorKeyAudienceRefusal).
  const draftByoCandidates = draft ? byoCandidates[draft.podId] || [] : [];
  const unnameableIds = new Set(draftByoCandidates.filter((agent) => !agent.nameable || agent.awaitingMachine).map((agent) => agent.userId));
  // An agent of the viewer's that runs outside Commonly is offered even when
  // the roster hides it as internal: a pod holding one can only be granted by
  // naming it. One no grant can name is never submitted.
  const draftSeatIds = draft ? [...new Set([
    ...(seats[draft.podId] || []).map((seat) => seat.userId),
    ...draftByoCandidates.map((agent) => agent.userId),
  ])] : [];
  const selectedAgentIds = draftSeatIds
    .filter((id): id is string => typeof id === 'string' && Boolean(id) && draft?.audience.includes(id) === true)
    .filter((id) => !draftBoundAgent || id === draftBoundAgent)
    .filter((id) => !unnameableIds.has(id));
  // The checked agents the grant would name, and whether the person has
  // consented for exactly these.
  const draftByoNamed = draftByoCandidates.filter((agent) => agent.nameable && !agent.awaitingMachine && selectedAgentIds.includes(agent.userId));
  // Pull-request access changes what the person consents to, so it is part of the key.
  // So is the repository it names.
  const draftByoKey = `${draftByoNamed.map((agent) => agent.userId).sort().join(',')}${draftPrWrite ? `:pr:${draft?.connectionId}` : ''}`;
  const draftByoConsented = draftByoNamed.length > 0 && draft?.byoConsentFor === draftByoKey;
  // Naming one is read-only (byo_read_only), so a write mode drops back to
  // read while one is checked, and an agent no grant can name is unchecked.
  useEffect(() => {
    if (!draft) return;
    const audience = draft.audience.filter((id) => !unnameableIds.has(id));
    const writeMode = draftByoNamed.length > 0 ? 'read' : draft.writeMode;
    if (audience.length !== draft.audience.length || writeMode !== draft.writeMode) {
      setDraft({ ...draft, audience, writeMode });
    }
  });

  const submitDraft = async () => {
    if (!draft || !draftEntry || !draft.connectionId || selectedAgentIds.length === 0) return;
    if (draftByoNamed.length > 0 && !draftByoConsented) return;
    setBusy(true);
    setError(null);
    setJoinPolicyFixPodId(null);
    setPolicyFixedPodId(null);
    try {
      const expiresAt = new Date(Date.now() + draft.expiryDays * 86_400_000).toISOString();
      const tools = draftTools(draftEntry, draft.writeMode, draftPrWrite, draft.prTools);
      const writeMode = draftPrWrite ? 'write-with-confirm' : draft.writeMode;
      // The mint's body, as routes/grants.ts takes it: the server names the broker
      // and takes the installation from the Connection (#1677) — neither is the caller's.
      const minted = await api.post<Partial<ToolGrant>>('/api/grants', {
        connectionId: draft.connectionId,
        target: { kind: 'pod', id: draft.podId },
        tools,
        writeMode,
        ...(draftPrWrite ? { prWrite: true } : {}),
        audience: selectedAgentIds,
        expiresAt,
        ...(draftByoNamed.length > 0
          ? { byoAgents: draftByoNamed.map((agent) => agent.userId), byoConsent: true }
          : {}),
      });
      // A resolved request alone is not a mint receipt (for example, an HTML
      // fallback or empty response). Keep the form and the old grant intact.
      if (typeof minted?.grantId !== 'string' || !minted.grantId.trim()) {
        setError(t('tools.grantError', { defaultValue: 'Could not grant it.' }));
        return;
      }
      // Before anything else can fail: the mint stands from here on. The reply is
      // the created grant; the draft fills only what a read derives and it doesn't carry.
      mints.current += 1;
      const mint = mints.current;
      const grantId = minted.grantId;
      setMintedHere((current) => [...current, {
        mint,
        grant: {
          installationId: draft.connectionId,
          connectionId: draft.connectionId,
          target: { kind: 'pod', id: draft.podId },
          tools,
          writeMode,
          budget: null,
          effectiveAudience: selectedAgentIds,
          expiresAt,
          revokedAt: null,
          revokedBy: null,
          parentGrantId: null,
          rootGrantId: null,
          createdAt: new Date().toISOString(),
          grantedBy: viewerId || null,
          connector: { id: draftEntry.installableId, label: draftEntry.label },
          ...minted,
          grantId,
        },
      }]);
      // Change access: a change is a new grant and a revoke of the old one, because `tools` is never
      // widened in place. The mint is kept whatever happens next; a failed revoke is retried alone
      // (0368992e), never by minting a third grant.
      if (draft.replaces) {
        const oldGrantId = draft.replaces;
        const newGrantId = String(minted?.grantId || '');
        try {
          await api.post(`/api/grants/${oldGrantId}/revoke`);
          markRevoked(oldGrantId);
        } catch {
          setStaleAfterChange({ oldGrantId, newGrantId });
          setDraft(null);
          setSelectedId(oldGrantId);
          await load();
          return;
        }
      }
      // Set with the draft's close, so the drawer holds through the re-read
      // even when the form opened from a tile's reveal.
      setGrantNotice({
        grantId: minted.grantId,
        installableId: draftEntry.installableId,
        tool: draftEntry.label,
        pod: podName(draft.podId),
        agents: joinList(selectedAgentIds.map((id) => seatLabel(draft.podId, id))),
        changed: Boolean(draft.replaces),
      });
      setDraft(null);
      await load();
    } catch (err) {
      const code = (err as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
      setError(byoErrorLabel(code?.error) || code?.message || code?.error || t('tools.grantError', { defaultValue: 'Could not grant it.' }));
      const creator = pods.find((pod) => pod._id === draft.podId)?.createdBy as { _id?: string } | string | undefined;
      const owner = typeof creator === 'string' ? creator : creator?._id;
      if (code?.error === 'outsider_grant_pod_joinable' && owner === viewerId) {
        setJoinPolicyFixPodId(draft.podId);
      }
    } finally {
      setBusy(false);
    }
  };

  const fixJoinPolicy = async () => {
    if (!draft || joinPolicyFixPodId !== draft.podId || busy) return;
    setBusy(true);
    try {
      await api.patch(`/api/pods/${encodeURIComponent(draft.podId)}/join-policy`, { joinPolicy: 'invite-only' });
      setJoinPolicyFixPodId(null);
      setPolicyFixedPodId(draft.podId);
      setError(null);
    } catch (requestError) {
      const data = (requestError as { response?: { data?: { message?: string; error?: string } } })?.response?.data;
      setError(data?.message || data?.error || t('tools.joinPolicyError', { defaultValue: 'Could not make this pod invite-only.' }));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Connect a hosted-MCP entry (scope §4): the start route answers with the
   * vendor's authorize URL and sets the flow's browser nonce as an httpOnly
   * cookie on the SAME response.
   *
   * `withCredentials` is what keeps that cookie: the API is a different origin
   * from the app, so without it the browser drops the `Set-Cookie` and every
   * callback refuses `invalid_state` — a person consents at the vendor and comes
   * back to a row that is still not connected. A backend test sets the cookie
   * itself and cannot witness this, which is why it is asserted here.
   */
  const connectHostedMcp = async (entry: ToolCatalogEntry) => {
    if (busy || !entry.entryId) return;
    const authorizationWindow = window.open('', '_blank');
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<{ authorizeUrl?: string }>(
        `/api/integrations/connect/hosted-mcp/${encodeURIComponent(entry.entryId)}/start`,
        {},
        { withCredentials: true },
      );
      if (!result.authorizeUrl) throw new Error('authorization URL was missing');
      if (authorizationWindow) {
        authorizationWindow.opener = null;
        authorizationWindow.location.assign(result.authorizeUrl);
      } else {
        window.location.assign(result.authorizeUrl);
      }
    } catch (err) {
      authorizationWindow?.close();
      const data = (err as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
      setError(hostedMcpErrorNotice(t, data?.error));
    } finally {
      setBusy(false);
    }
  };

  /**
   * One agent's pasted key for an operator-key entry (TASK-330). The key goes
   * only into the request body: it is never logged, kept or returned, and only
   * the route's code comes back, for the form to put in words. A success
   * re-reads the catalogue so the new connection shows, as the OAuth return does.
   */
  const submitOperatorKey = async (entry: ToolCatalogEntry, agentId: string, key: string): Promise<OperatorKeyResult> => {
    if (!entry.entryId) return { ok: false, code: 'unknown_entry' };
    let receipt: { integrationId?: unknown; status?: unknown } | null | undefined;
    try {
      receipt = await api.post<{ integrationId?: unknown; status?: unknown }>(
        `/api/integrations/connect/hosted-mcp/${encodeURIComponent(entry.entryId)}/operator-key`,
        { agentId, key },
      );
    } catch (err) {
      const code = (err as { response?: { data?: { error?: unknown } } })?.response?.data?.error;
      return { ok: false, code: typeof code === 'string' ? code : '' };
    }
    // Success is the route's own receipt. An empty body or an HTML fallback
    // from a proxy is not a connection, so it reads as a generic failure.
    if (!receipt || typeof receipt.integrationId !== 'string' || receipt.status !== 'connected') {
      return { ok: false, code: '' };
    }
    await load();
    return { ok: true };
  };

  const submitGithubAppSetup = async () => {
    if (!githubAppSetup || !isAdmin) return;
    const installationId = githubAppSetup.installationId.trim();
    const owner = githubAppSetup.owner.trim();
    const repo = githubAppSetup.repo.trim();
    if (!installationId || !owner || !repo) {
      setError(t('tools.githubAppRequired', { defaultValue: 'Enter the installation ID, owner, and repository.' }));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await api.post<GithubAppIntegrationResponse>('/api/integrations/github-app', { installationId, owner, repo });
      const createdBy = response?.integration?.createdBy;
      const createdById = typeof createdBy === 'string'
        ? createdBy
        : createdBy && typeof createdBy === 'object' && createdBy._id
          ? String(createdBy._id)
          : '';
      if (createdById && viewerId && createdById !== viewerId) {
        setError(t('tools.githubAppOwnedByOther', { defaultValue: 'This GitHub App is already installed by another administrator.' }));
        return;
      }
      setGithubAppSetup(null);
      await load();
    } catch (err) {
      const code = (err as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
      setError(code?.message || code?.error || t('tools.githubAppError', { defaultValue: 'Could not install the GitHub App.' }));
    } finally {
      setBusy(false);
    }
  };

  const markRevoked = (grantId: string) => {
    setRevokedHere((current) => ({ ...current, [grantId]: new Date().toISOString() }));
  };

  const retryStaleRevoke = async () => {
    if (!staleAfterChange) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/api/grants/${staleAfterChange.oldGrantId}/revoke`);
      markRevoked(staleAfterChange.oldGrantId);
      setStaleAfterChange(null);
      await load();
    } catch {
      setError(t('tools.revokeError', { defaultValue: 'Could not revoke the grant.' }));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (grant: ToolGrant) => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/api/grants/${grant.grantId}/revoke`);
      markRevoked(grant.grantId);
      setConfirmRevoke(null);
      await load();
    } catch {
      setError(t('tools.revokeError', { defaultValue: 'Could not revoke the grant.' }));
    } finally {
      setBusy(false);
    }
  };

  // F94: the granter takes a named agent off a grant; it leaves the audience too.
  const removeByoAgent = async (grant: ToolGrant, agentId: string, agentLabel: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.del(`/api/grants/${encodeURIComponent(grant.grantId)}/byo-agents/${encodeURIComponent(agentId)}`);
      await load();
    } catch {
      setError(t('tools.byo.removeError', { agent: agentLabel }));
    } finally {
      setBusy(false);
    }
  };

  const removeHiddenConnection = async (connection: HiddenToolConnection) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.del<{ providerRevoked?: boolean }>(`/api/integrations/${encodeURIComponent(connection.connectionId)}`);
      setConfirmHiddenRemoval(null);
      if (connection.revokePage) {
        setRemovedHiddenNotice({
          label: connection.label,
          revokePage: connection.revokePage,
          stillListed: res?.providerRevoked === false,
          revoked: res?.providerRevoked === true,
        });
      }
      await load();
    } catch {
      setError(t('tools.removeConnectionError', { defaultValue: 'Could not remove the connection.' }));
    } finally {
      setBusy(false);
    }
  };

  // A live connection of an offered hosted connector. The removal verb is the
  // same one the not-offered row uses; the server revokes the connection's grants
  // as part of it, and answers `revokeAt` when the provider's own page still
  // needs a visit.
  const disconnect = async (entry: ToolCatalogEntry, connectionId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.del<{ revokeAt?: string; providerRevoked?: boolean }>(`/api/integrations/${encodeURIComponent(connectionId)}`);
      setConfirmDisconnect(null);
      setDisconnectedHere((current) => [...current, connectionId]);
      // The removal revokes every grant on the connection, so the page says so
      // now rather than waiting on a re-read that may fail. A grant does not say
      // which connection it was minted on, so with several only the re-read can.
      const ended = entry.connections.length > 1 ? [] : (grants || []).filter((grant) => !isDead(grant) && entryCovers(entry, grant));
      setRevokedHere((current) => ({ ...current, ...Object.fromEntries(ended.map((grant) => [grant.grantId, new Date().toISOString()])) }));
      setRemovedHiddenNotice({
        label: entry.label,
        revokePage: safeProviderRevokePage(res?.revokeAt) ? res.revokeAt : null,
        stillListed: res?.providerRevoked === false,
        revoked: res?.providerRevoked === true,
      });
      await load();
    } catch (err) {
      // The route answers 502 with one of these codes when the grants are already
      // revoked and the row is disconnected, and only the provider's own revoke
      // failed. A bare 502 (ingress, a pod restarting) reached nothing, so it takes
      // the plain error below and marks nothing revoked.
      const response = (err as { response?: { status?: number; data?: { code?: string; revokeAt?: string; providerRevoked?: boolean } } })?.response;
      const partial = response?.status === 502
        && (response.data?.code === 'provider_revoke_failed' || response.data?.code === 'provider_revoked_removal_incomplete');
      if (partial) {
        const ended = entry.connections.length > 1 ? [] : (grants || []).filter((grant) => !isDead(grant) && entryCovers(entry, grant));
        setRevokedHere((current) => ({ ...current, ...Object.fromEntries(ended.map((grant) => [grant.grantId, new Date().toISOString()])) }));
        setConfirmDisconnect(null);
        setDisconnectedHere((current) => [...current, connectionId]);
        await load();
        if (safeProviderRevokePage(response?.data?.revokeAt)) {
          // `provider_revoke_failed`: the vendor did not take the revoke, so its
          // app is still listed. The other code can follow a step 3 that never
          // called the vendor (a page-only entry), so it carries the answer.
          setRemovedHiddenNotice({
            label: entry.label,
            revokePage: response?.data?.revokeAt as string,
            stillListed: response?.data?.code === 'provider_revoke_failed' || response?.data?.providerRevoked === false,
            revoked: response?.data?.providerRevoked === true,
          });
        } else {
          setError(t('tools.disconnectPartial', { defaultValue: 'Disconnected {{label}} here, but {{label}} did not confirm. Remove Commonly in its connected apps.', label: entry.label }));
        }
      } else {
        setError(t('tools.disconnectError', { defaultValue: 'Could not disconnect {{label}}.', label: entry.label }));
      }
    } finally {
      setBusy(false);
    }
  };

  return {
    manualRevokeNotice,
    viewerId,
    isGranter,
    rawGrants,
    setGrants,
    catalog,
    setCatalog,
    hiddenConnections,
    setHiddenConnections,
    seats,
    setSeats,
    blockedSeatNames,
    onePodSeatNames,
    narrowingStatusUnavailable,
    lastUse,
    setLastUse,
    trail,
    setTrail,
    trailError,
    setTrailError,
    selectedId,
    setSelectedId,
    draft,
    setDraft,
    grantNotice,
    setGrantNotice,
    githubAppSetup,
    repositoryConnect,
    setRepositoryConnect,
    readConnectableRepositories,
    openRepositoryConnect,
    submitRepositoryConnect,
    setGithubAppSetup,
    staleAfterChange,
    setStaleAfterChange,
    confirmRevoke,
    setConfirmRevoke,
    confirmDisconnect,
    setConfirmDisconnect,
    revokedHere,
    setRevokedHere,
    confirmHiddenRemoval,
    setConfirmHiddenRemoval,
    removedHiddenNotice,
    setRemovedHiddenNotice,
    busy,
    setBusy,
    error,
    setError,
    joinPolicyFixPodId,
    setJoinPolicyFixPodId,
    policyFixedPodId,
    setPolicyFixedPodId,
    query,
    setQuery,
    grants,
    now,
    isAdmin,
    podIds,
    load,
    entryFor,
    noticeMatchesEntry,
    toolLabel,
    podName,
    memberName,
    seatLabel,
    grantPodId,
    joinList,
    audienceLabels,
    irreversibleTools,
    asksFirst,
    outcomeLabel,
    reasonLabel,
    modeLabel,
    grantModeLabel,
    entryGrantModes,
    entryModeCopy,
    accessCopy,
    usedRecently,
    q,
    selected,
    openDraft,
    openGithubAppSetup,
    draftEntry,
    draftTools,
    draftPrWrite,
    draftBoundAgent,
    startingAudience,
    selectedAgentIds,
    draftByoCandidates,
    draftByoNamed,
    draftByoKey,
    draftByoConsented,
    removeByoAgent,
    submitDraft,
    fixJoinPolicy,
    connectHostedMcp,
    keyAgents,
    keyAgentsUnavailable,
    submitOperatorKey,
    submitGithubAppSetup,
    markRevoked,
    retryStaleRevoke,
    revoke,
    removeHiddenConnection,
    disconnect,
  };
};

export type ToolConnectorsModel = ReturnType<typeof useToolConnectors>;
