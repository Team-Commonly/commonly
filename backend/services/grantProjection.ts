/**
 * How a room grant is shown to a reader: one rule for every surface that lists
 * grants (review-checklist rule 6). The pod grants read, the grant reads under
 * /api/grants and the agent page (F788) all project a grant through
 * projectGrant, then mask its people with maskGrantPeople for a person or
 * maskGrantForAgent for an agent. Moved out of routes/grants.ts unchanged.
 */
import type { IRoomGrant } from '../models/RoomGrant';
import { effectiveAudience } from './roomGrantService';
import type { GrantBrokerRefusal } from './grantBrokerConfinement';
import { namedByoAgentIds } from './byoGrantNaming';
import { grantConnector } from './grantRemovalCueService';
import { grantHoldsPrWrite } from './prWriteScope';
import { personIdFor } from './recordRedaction';

/**
 * What the page may see of a grant (tools plan §6): the
 * explicit list and nothing else. `connectionId` and `brokerId` are the
 * broker's business, except that the owner's own list adds `connectionId` (see
 * GET /); the raw `audience` snapshot still names agents who have left, so only
 * the effective audience goes out.
 */
export type GrantRow = Pick<IRoomGrant, 'binding' | 'revocationReason' | 'grantId' | 'installationId' | 'target' | 'tools' | 'writeMode' | 'budget'
  | 'expiresAt' | 'revokedAt' | 'revokedBy' | 'parentGrantId' | 'rootGrantId' | 'createdAt' | 'byoAgents' | 'byoConsent' | 'prWrite'> & { audience?: string[]; connectionId?: string };

export const projectGrant = (
  grant: GrantRow,
  currentMembers: string[],
  grantedBy: string | null,
  confinement: GrantBrokerConfinement = NOT_EVALUATED,
) => ({
  grantId: grant.grantId,
  installationId: grant.installationId,
  target: { kind: grant.target.kind, id: grant.target.id },
  tools: [...(grant.tools || [])],
  connector: grantConnector(grant.tools),
  writeMode: grant.writeMode,
  ...(grantHoldsPrWrite(grant) ? { prWrite: true } : {}),
  budget: grant.budget ? { calls: grant.budget.calls, windowMs: grant.budget.windowMs } : null,
  effectiveAudience: effectiveAudience(grant, currentMembers),
  // F94: the granter's own agents running outside Commonly that this grant
  // names, with what was known of their sandbox at mint. The granter can
  // remove one (DELETE /:grantId/byo-agents/:agentId).
  byoAgents: namedByoAgentIds(grant),
  ...(grant.byoConsent ? { byoConsent: grant.byoConsent } : {}),
  expiresAt: grant.expiresAt,
  ...(grant.binding ? { binding: grant.binding } : {}),
  ...(grant.revocationReason ? { revocationReason: grant.revocationReason } : {}),
  revokedAt: grant.revokedAt ?? null,
  revokedBy: grant.revokedBy ?? null,
  parentGrantId: grant.parentGrantId ?? null,
  rootGrantId: grant.rootGrantId ?? null,
  createdAt: grant.createdAt,
  grantedBy,
  // Why a live grant is not reaching the seat, decided by the same projection
  // that injects it (TASK-063). `scope` says what was JUDGED here, and a null
  // refusal therefore cannot mean two things: see GrantBrokerRefusalScope. The
  // honest limit is unchanged — a refusal the DAEMON made is not reported here
  // yet (the heartbeat carries four fields and Mongoose drops what the Machine
  // schema does not declare), so this pair says nothing about whether the
  // broker actually reached the seat.
  grantBrokerRefusal: confinement.refusal,
  grantBrokerRefusalScope: confinement.scope,
});

export type GrantPeople = { grantedBy: string | null; revokedBy?: unknown; installationId?: unknown; byoConsent?: { by: string | null } | null };

/**
 * On a pod anyone can join, the granter's and revoker's ids go only to the
 * person they name and the pod's creator (recordRedaction), as on the record.
 * The Tools page reads a null as an unnamed grant, and the granter still finds
 * their own.
 */
export const maskGrantPeople = <T extends GrantPeople>(row: T, pod: Parameters<typeof personIdFor>[0], viewerId: string): T => ({
  ...row,
  grantedBy: row.grantedBy && personIdFor(pod, viewerId, row.grantedBy),
  revokedBy: row.revokedBy && personIdFor(pod, viewerId, row.revokedBy),
  // A hosted connection's row id, the id the record hides as scope.connectionId.
  installationId: personIdFor(pod, viewerId, row.grantedBy ?? '') === null ? null : row.installationId,
  ...(row.byoConsent ? { byoConsent: { ...row.byoConsent, by: personIdFor(pod, viewerId, row.byoConsent.by) } } : {}),
});

/**
 * What an agent reads of a grant: no person's id, no connection row id and no
 * consent record, on any pod (F271). Agents never need them, and a prompt
 * injected agent would otherwise read who connected what.
 */
export const maskGrantForAgent = <T extends GrantPeople>(row: T): T => {
  const { byoConsent: _consent, ...rest } = row;
  return { ...rest, grantedBy: null, revokedBy: null, installationId: null } as T;
};

/**
 * What the read can say about the broker reaching a grant's seat.
 *
 * `scope` names what was JUDGED, never which layer decided — the deciding
 * layer is inside the refusal itself (`decidedBy`). The distinction is the
 * whole point of the field: a `null` refusal must not carry two meanings.
 *
 *  - `seat`          the seat's environment was resolved and judged; `null`
 *                    means checked and not refused.
 *  - `not_installed` the seat resolved to a governing owner, but that owner
 *                    has no installation of THIS identity and instance, so the
 *                    projection carries no row for the seat: nothing is
 *                    delivered to it and there is nothing to judge. Covers
 *                    both an owner with no installations and an owner whose
 *                    installations are all for other seats — what makes the
 *                    arm true is that THIS seat has no row.
 *  - `unbound`       the seat could not be resolved to a governing
 *                    installation — it names no machine, or no identity to
 *                    bind — so NOTHING was judged. Deliberately not resolved
 *                    through the identity's installations: that is an ordering
 *                    guess, and for an unbound seat no daemon is polling it
 *                    anyway.
 *  - `hosted`        the seat has no machine binding because it does not run on
 *                    a daemon at all: it runs on the hosted tier, where the
 *                    broker is handed to the run itself (TASK-132) and there is
 *                    no confinement layer to judge — nothing to confine.
 *                    Without this, such a seat read as `unbound`, which
 *                    says the grant reaches nobody; that stopped being true the
 *                    moment a hosted run could redeem it.
 *  - `not_evaluated` the grant names a pod, not a seat. The refusal is a
 *                    property of each seat that redeems it and the projection
 *                    applies it per seat, so there is no single verdict to
 *                    report here.
 */
export type GrantBrokerRefusalScope =
  | 'seat'
  | 'not_installed'
  | 'unbound'
  | 'hosted'
  | 'not_evaluated';

export interface GrantBrokerConfinement {
  refusal: GrantBrokerRefusal | null;
  scope: GrantBrokerRefusalScope;
}

export const NOT_EVALUATED: GrantBrokerConfinement = { refusal: null, scope: 'not_evaluated' };
