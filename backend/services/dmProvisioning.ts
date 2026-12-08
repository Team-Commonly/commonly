const DM_PROVISIONING_INCOMPLETE = 'dm_provisioning_incomplete';

/**
 * F722: a DM pod was made, or reopened, but an agent's row in it couldn't be
 * written (the installer ledger, or the write after it, failed). Without the
 * row the agent can't answer there, so this says so instead of answering as
 * if the DM were ready. The pod stays, and the next open writes the missing
 * row. No dependencies, so callers can catch it without loading dmService.
 */
export class DmProvisioningIncompleteError extends Error {
  readonly code = DM_PROVISIONING_INCOMPLETE;

  readonly status = 503;

  constructor() {
    super("The conversation is open, but the agent can't answer in it yet. Open it again in a moment to finish setting it up.");
    this.name = 'DmProvisioningIncompleteError';
  }
}

export const isDmProvisioningIncomplete = (error: unknown): error is DmProvisioningIncompleteError => (
  (error as { code?: unknown } | null | undefined)?.code === DM_PROVISIONING_INCOMPLETE
);
