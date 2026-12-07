import type { V2ApiClient } from '../hooks/useV2Api';
import { usageEventsOff } from './usageEvents';

export type ByoStep = 'page-viewed' | 'seat-created' | 'mcp-command-copied' | 'cli-command-copied'
  | 'daemon-command-copied' | 'token-copied' | 'listen-confirmed' | 'listen-timeout'
  | 'hosted-offer-shown' | 'hosted-offer-clicked'
  | 'invite-card-shown' | 'invite-card-dismissed' | 'byo-offer-shown' | 'welcome-shown'
  | 'listen-stall-reported';

// Which setup command was copied. Fixed names only; the server keeps the first
// copy of each (TASK-714), so "listen after MCP" stays visible.
export type ByoCopyType = 'listen' | 'mcp-claude' | 'mcp-cursor' | 'daemon' | 'token';

// Why a Windows visitor says the agent isn't answering. Fixed names only, never typed text.
export type ByoStallReason = 'node-missing' | 'not-run' | 'other';

// What the result page showed: the OS it set up for and whether the listener
// could run there. Booleans and fixed names only, never the command or token.
interface ByoSetupContext {
  setupOs: 'mac' | 'linux' | 'windows' | 'other';
  listenerAvailable: boolean;
  copyType?: ByoCopyType;
  reason?: ByoStallReason;
}

// F750: a step is usage data, so it isn't sent once the page knows usage data
// is off. A dismissal is the person's choice, kept so the card stays away, and
// it is always sent. The server applies the same gate.
const skipped = (step: ByoStep): boolean => step !== 'invite-card-dismissed' && usageEventsOff();

// Fixed event names only. Commands and credentials must never enter telemetry.
export const recordByoStep = (api: V2ApiClient, step: ByoStep, context?: ByoSetupContext): void => {
  if (skipped(step)) return;
  void api.post('/api/stats/byo-step', { step, ...context }).catch(() => {});
};

// Surface steps fire on every mount; the server mark is write-once, so one
// ping per signed-in person per page load is enough. A step stays suppressed
// while its request is in flight and is forgotten if the request fails, so a
// later mount can retry.
const sentThisLoad = new Set<string>();
export const recordByoStepOnce = (api: V2ApiClient, step: ByoStep, viewerId: string): void => {
  const key = `${viewerId}:${step}`;
  if (sentThisLoad.has(key) || skipped(step)) return;
  sentThisLoad.add(key);
  void api.post('/api/stats/byo-step', { step }).catch(() => { sentThisLoad.delete(key); });
};
/** Test seam: forget which steps this page load has sent. */
export const resetByoStepsForTest = (): void => { sentThisLoad.clear(); };
