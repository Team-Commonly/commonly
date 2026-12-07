/**
 * F719: the pods left behind by accounts deleted before F718 that hold nothing
 * from anyone else, deleted by the same rule and the same delete as F718
 * (soloPodService). Three runs, each its own step:
 *
 *   node dist/scripts/backfill-solo-pods.js --out plan.json
 *     Dry run. Prints counts only (no ids, no names) and freezes the solo set
 *     in plan.json (pod and person ids, 0600). Also prints, for the agents
 *     those people installed, whether F722's rule would take their memory.
 *   node dist/scripts/backfill-solo-pods.js --plan plan.json --export backup.json
 *     Writes every row the delete would remove for each planned pod to a new
 *     0600 file (never over an existing one).
 *   node dist/scripts/backfill-solo-pods.js --apply --plan plan.json --export backup.json
 *     Refuses without an export of this plan, readable by its owner alone.
 *     Each pod is deleted by F718's delete, which checks it twice, at least
 *     soloPodSettle (15 minutes) apart: the first --apply marks the pods still
 *     solo, and the same --apply run again after the wait deletes the ones
 *     that still are. Run it until nothing is waiting.
 *
 * "The person" for an earlier deletion is the receipt's id: the account it
 * deleted. Its User row is gone, its memberships of shared pods were removed,
 * and the pods it created still name it, as do its DMs. A receipt whose User
 * row still exists is a deletion still running, and is left to it.
 *
 * Runbook: docs/runbooks/solo-pod-backfill.md.
 */
/* eslint-disable no-console */
import fs from 'fs';
import mongoose from 'mongoose';
import { soloVerdict, deleteSoloPod, soloPodSettle } from '../services/soloPodService';
import {
  memoryVerdict, identitiesWithMemoryInstalledBy, type MemoryVerdict, type PodCheck,
} from '../services/agentMemoryRetention';

// Loaded on first use, so the script's own tests can load it without every model.
/* eslint-disable global-require, @typescript-eslint/no-require-imports */
const MODELS: Record<string, () => any> = { // eslint-disable-line @typescript-eslint/no-explicit-any
  AccountDeletion: () => require('../models/AccountDeletion'),
  User: () => require('../models/User'),
  Pod: () => require('../models/Pod'),
  Message: () => require('../models/Message'),
  Post: () => require('../models/Post'),
  Summary: () => require('../models/Summary'),
  PodAsset: () => require('../models/PodAsset'),
  Integration: () => require('../models/Integration'),
  AgentRegistry: () => require('../models/AgentRegistry'),
  AgentProfile: () => require('../models/AgentProfile'),
  ExternalLink: () => require('../models/ExternalLink'),
  DecisionRequest: () => require('../models/DecisionRequest'),
  AttentionItem: () => require('../models/AttentionItem'),
  Task: () => require('../models/Task'),
  Announcement: () => require('../models/Announcement'),
  AgentEvent: () => require('../models/AgentEvent'),
  AgentRun: () => require('../models/AgentRun'),
  ApprovalAction: () => require('../models/ApprovalAction'),
  PodMemberFirstMessage: () => require('../models/PodMemberFirstMessage'),
  OnboardingSilenceEpisode: () => require('../models/OnboardingSilenceEpisode'),
};
/* eslint-enable global-require, @typescript-eslint/no-require-imports */
const requireModel = (name: string) => {
  const load = MODELS[name];
  if (!load) throw new Error(`backfill-solo-pods: no model ${name}`);
  return load();
};

const POD_FIELDS = '_id type members createdBy createdAt __v';

type Counts = Record<string, number>;
const bump = (counts: Counts, key: string | undefined) => {
  const name = key || 'unknown';
  counts[name] = (counts[name] || 0) + 1;
};

export type PlannedPod = { podId: string; personId: string };

export type BackfillPlan = {
  kind: 'solo-pod-backfill-plan';
  createdAt: string;
  deletions: number;
  stillRunning: number;
  pods: {
    solo: number; shared: number; unclear: number; sharedBecause: Counts; unclearBecause: Counts;
    // Solo pods holding an agent-made asset changed after it was created. An
    // edit from before PodAsset.writers existed names nobody, so one of these
    // may hold a former member's edit (the bound in docs/api/account-deletion.md).
    soloWithChangedAgentAssets: number;
  };
  agents: {
    goes: number; stays: number; unclear: number;
    staysBecause: Counts; unclearBecause: Counts;
    // Agents whose only blocker is that they predate the installer ledger.
    onlyBeforeTheLedger: number;
  };
  planned: PlannedPod[];
};

/** The earlier deletions: receipts from before F718's opt-in whose account is gone. */
export const earlierDeletions = async (): Promise<{ done: string[]; stillRunning: number }> => {
  const AccountDeletion = requireModel('AccountDeletion');
  const User = requireModel('User');
  const receipts = await AccountDeletion.find({ soloPodsDue: { $ne: true } }).select('_id').lean();
  const done: string[] = [];
  let stillRunning = 0;
  for (const receipt of receipts) {
    // eslint-disable-next-line no-await-in-loop
    if (await User.exists({ _id: receipt._id })) stillRunning += 1;
    else done.push(String(receipt._id));
  }
  return { done, stillRunning };
};

/** The dry run: every candidate pod's verdict, and F722's verdict for each agent with memory. */
export const planBackfill = async (now: Date = new Date()): Promise<BackfillPlan> => {
  const Pod = requireModel('Pod');
  const { done, stillRunning } = await earlierDeletions();
  const verdicts = new Map<string, { verdict: string; because?: string; personId: string }>();
  // A pod is solo for one person at most (anyone else in it makes it shared),
  // so the strongest verdict across people is the pod's.
  const rank: Record<string, number> = { solo: 2, unclear: 1, shared: 0 };
  const checks = new Map<string, Map<string, Promise<'solo' | 'shared' | 'unclear' | 'gone'>>>();
  const podCheckFor = (personId: string): PodCheck => (podId: string) => {
    if (!checks.has(personId)) checks.set(personId, new Map());
    const cache = checks.get(personId)!;
    if (!cache.has(podId)) {
      cache.set(podId, (async () => {
        if (!mongoose.isValidObjectId(podId)) return 'gone';
        const pod = await Pod.findById(podId).select(POD_FIELDS).lean();
        return pod ? (await soloVerdict(pod, personId)).verdict : 'gone';
      })());
    }
    return cache.get(podId)!;
  };

  for (const personId of done) {
    // eslint-disable-next-line no-await-in-loop
    const pods = await Pod.find({ $or: [{ createdBy: personId }, { members: personId }] }).select(POD_FIELDS).lean();
    for (const pod of pods) {
      const podId = String(pod._id);
      // eslint-disable-next-line no-await-in-loop
      const found = await soloVerdict(pod, personId);
      const seen = verdicts.get(podId);
      if (!seen || rank[found.verdict] > rank[seen.verdict]) verdicts.set(podId, { ...found, personId });
    }
  }

  const agentVerdicts = new Map<string, MemoryVerdict>();
  const agentRank: Record<string, number> = { goes: 2, unclear: 1, stays: 0 };
  for (const personId of done) {
    // eslint-disable-next-line no-await-in-loop
    const identities = await identitiesWithMemoryInstalledBy(personId);
    for (const identity of identities) {
      const key = `${identity.agentName}:${identity.instanceId.toLowerCase()}`;
      // eslint-disable-next-line no-await-in-loop
      const found = await memoryVerdict(identity, personId, podCheckFor(personId));
      const seen = agentVerdicts.get(key);
      if (!seen || agentRank[found.verdict] > agentRank[seen.verdict]) agentVerdicts.set(key, found);
    }
  }

  const plan: BackfillPlan = {
    kind: 'solo-pod-backfill-plan',
    createdAt: now.toISOString(),
    deletions: done.length,
    stillRunning,
    pods: { solo: 0, shared: 0, unclear: 0, sharedBecause: {}, unclearBecause: {}, soloWithChangedAgentAssets: 0 },
    agents: { goes: 0, stays: 0, unclear: 0, staysBecause: {}, unclearBecause: {}, onlyBeforeTheLedger: 0 },
    planned: [],
  };
  const PodAsset = requireModel('PodAsset');
  verdicts.forEach((found, podId) => {
    if (found.verdict === 'solo') {
      plan.pods.solo += 1;
      plan.planned.push({ podId, personId: found.personId });
    } else if (found.verdict === 'shared') {
      plan.pods.shared += 1;
      bump(plan.pods.sharedBecause, found.because);
    } else {
      plan.pods.unclear += 1;
      bump(plan.pods.unclearBecause, found.because);
    }
  });
  for (const { podId, personId } of plan.planned) {
    // In a solo pod every maker is an agent or the person, so an asset made by
    // anyone but the person, or marked agent-made, is an agent's. Changed means
    // saved more than a second after it was made.
    // eslint-disable-next-line no-await-in-loop
    const changed = await PodAsset.exists({
      podId: new mongoose.Types.ObjectId(podId),
      $or: [{ createdByType: 'agent' }, { createdBy: { $nin: [null, new mongoose.Types.ObjectId(personId)] } }],
      $expr: { $gt: ['$updatedAt', { $add: ['$createdAt', 1000] }] },
    });
    if (changed) plan.pods.soloWithChangedAgentAssets += 1;
  }
  agentVerdicts.forEach((found) => {
    plan.agents[found.verdict] += 1;
    if (found.verdict === 'stays') found.blockers.forEach((kind) => bump(plan.agents.staysBecause, kind));
    if (found.verdict === 'unclear') found.blockers.forEach((kind) => bump(plan.agents.unclearBecause, kind));
    if (found.blockers.length === 1 && found.blockers[0] === 'before the ledger') plan.agents.onlyBeforeTheLedger += 1;
  });
  return plan;
};

/** The counts for the report: no pod, person or agent ids. */
export const summarize = (plan: BackfillPlan): string => [
  `earlier deletions: ${plan.deletions} (${plan.stillRunning} still running, left to them)`,
  `pods solo (to delete): ${plan.pods.solo}`,
  `  of those, holding an agent-made asset changed after it was made: ${plan.pods.soloWithChangedAgentAssets}`
    + ' (an edit before PodAsset.writers existed names nobody; see the bound in docs/api/account-deletion.md)',
  `pods shared (kept): ${plan.pods.shared} ${JSON.stringify(plan.pods.sharedBecause)}`,
  `pods unclear (kept): ${plan.pods.unclear} ${JSON.stringify(plan.pods.unclearBecause)}`,
  `agents with memory, memory goes (F722 rule, not applied here): ${plan.agents.goes}`,
  `agents with memory, memory stays: ${plan.agents.stays} ${JSON.stringify(plan.agents.staysBecause)}`,
  `agents with memory, unclear (memory stays): ${plan.agents.unclear} ${JSON.stringify(plan.agents.unclearBecause)}`,
  `agents held back only by predating the installer ledger: ${plan.agents.onlyBeforeTheLedger}`,
].join('\n');

// Every store the delete clears for a pod (deletePodCascade and the leftovers
// deleteSoloPod removes first), and how each is keyed. Settings that can hold
// credentials are left out of the copy: an integration's config and ingest
// tokens, an install's config and runtime tokens. The pod's content doesn't
// depend on them, and a backup file must never hold a live secret.
const MONGO_EXPORTS: { model: string; filter: (podId: string) => Record<string, unknown>; select?: string }[] = [
  { model: 'Pod', filter: (podId) => ({ _id: podId }) },
  { model: 'Message', filter: (podId) => ({ podId }) },
  { model: 'Post', filter: (podId) => ({ podId }) },
  { model: 'Summary', filter: (podId) => ({ podId }) },
  { model: 'PodAsset', filter: (podId) => ({ podId }) },
  { model: 'Integration', filter: (podId) => ({ podId }), select: '-config -ingestTokens' },
  { model: 'AgentInstallation', filter: (podId) => ({ podId }), select: '-config -runtimeTokens' },
  { model: 'AgentProfile', filter: (podId) => ({ podId }) },
  { model: 'ExternalLink', filter: (podId) => ({ podId }) },
  { model: 'DecisionRequest', filter: (podId) => ({ podId }) },
  { model: 'AttentionItem', filter: (podId) => ({ podId, 'source.type': { $ne: 'spend_cap' } }) },
  { model: 'Task', filter: (podId) => ({ podId }) },
  { model: 'Announcement', filter: (podId) => ({ podId }) },
  { model: 'AgentEvent', filter: (podId) => ({ podId }) },
  { model: 'AgentRun', filter: (podId) => ({ podId }) },
  { model: 'ApprovalAction', filter: (podId) => ({ podId }) },
  { model: 'PodMemberFirstMessage', filter: (podId) => ({ podId }) },
  { model: 'OnboardingSilenceEpisode', filter: (podId) => ({ podId }) },
];

const PG_EXPORTS: { table: string; sql: string }[] = [
  { table: 'pods', sql: 'SELECT * FROM pods WHERE id = $1' },
  { table: 'pod_members', sql: 'SELECT * FROM pod_members WHERE pod_id = $1' },
  { table: 'messages', sql: 'SELECT * FROM messages WHERE pod_id = $1' },
  {
    table: 'message_reactions',
    sql: 'SELECT r.* FROM message_reactions r JOIN messages m ON m.id = r.message_id WHERE m.pod_id = $1',
  },
  { table: 'hand_backs', sql: 'SELECT * FROM hand_backs WHERE pod_id = $1' },
  { table: 'message_claims', sql: 'SELECT * FROM message_claims WHERE pod_id = $1' },
];

const modelOf = (name: string) => {
  if (name === 'AgentInstallation') return requireModel('AgentRegistry').AgentInstallation;
  const loaded = requireModel(name);
  return loaded.default || loaded;
};

/** Every row the delete would remove for one pod. */
export const exportPod = async (planned: PlannedPod): Promise<Record<string, unknown>> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  const mongo: Record<string, unknown[]> = {};
  for (const { model, filter, select } of MONGO_EXPORTS) {
    const query = modelOf(model).find(filter(planned.podId));
    // eslint-disable-next-line no-await-in-loop
    mongo[model] = await (select ? query.select(select) : query).lean();
  }
  const pg: Record<string, unknown[]> = {};
  if (pool) {
    for (const { table, sql } of PG_EXPORTS) {
      // eslint-disable-next-line no-await-in-loop
      pg[table] = (await pool.query(sql, [planned.podId])).rows;
    }
  }
  return { ...planned, mongo, pg };
};

const OWNER_ONLY = 0o600;

/** Writes the export of a plan to a new file, readable by its owner alone. */
export const exportPlan = async (plan: BackfillPlan, path: string, now: Date = new Date()): Promise<number> => {
  const pods = [];
  for (const planned of plan.planned) {
    // eslint-disable-next-line no-await-in-loop
    pods.push(await exportPod(planned));
  }
  const body = JSON.stringify({
    kind: 'solo-pod-backfill-export', planCreatedAt: plan.createdAt, createdAt: now.toISOString(), pods,
  });
  // 'wx' fails if the file exists, so an export never overwrites a backup.
  fs.writeFileSync(path, body, { mode: OWNER_ONLY, flag: 'wx' });
  return pods.length;
};

const readJson = (path: string) => JSON.parse(fs.readFileSync(path, 'utf8'));

/** Why an apply may not start with this plan and export, or null when it may. */
export const applyRefusal = (plan: BackfillPlan, exportPath: string | undefined): string | null => {
  if (plan?.kind !== 'solo-pod-backfill-plan') return 'the plan file is not a dry run plan';
  if (!exportPath || !fs.existsSync(exportPath)) return 'no export: run --export with this plan first';
  // eslint-disable-next-line no-bitwise
  if ((fs.statSync(exportPath).mode & 0o077) !== 0) return 'the export is readable by others than its owner';
  const backup = readJson(exportPath);
  if (backup?.kind !== 'solo-pod-backfill-export') return 'the export file is not an export';
  if (backup.planCreatedAt !== plan.createdAt) return 'the export was made from a different plan';
  const exported = new Set((backup.pods || []).map((pod: { podId?: unknown }) => String(pod.podId)));
  if (plan.planned.some((planned) => !exported.has(planned.podId))) return 'the export is missing a planned pod';
  return null;
};

export type ApplyReport = {
  planned: number; deleted: number; kept: number; waiting: number; alreadyGone: number; failed: number;
};

const OUTCOME_LINE = {
  deleted: 'deleted',
  kept: 'kept (no longer solo)',
  waiting: 'waiting (checked again on an --apply after the wait)',
  alreadyGone: 'alreadyGone',
} as const;

/**
 * Runs F718's delete on each planned pod; logs one line per pod. A pod is
 * 'waiting' until a run after its wait (soloPodSettle) checks it again.
 */
export const applyPlan = async (plan: BackfillPlan): Promise<ApplyReport> => {
  const Pod = requireModel('Pod');
  const report: ApplyReport = {
    planned: plan.planned.length, deleted: 0, kept: 0, waiting: 0, alreadyGone: 0, failed: 0,
  };
  for (const { podId, personId } of plan.planned) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const existed = Boolean(await Pod.exists({ _id: podId }));
      // eslint-disable-next-line no-await-in-loop
      const result = await deleteSoloPod(podId, personId);
      // A pod already gone still has its leftovers swept; it's counted apart.
      const outcome = existed ? result : 'alreadyGone';
      report[outcome] += 1;
      console.log(`[backfill-solo-pods] ${podId} ${OUTCOME_LINE[outcome]}`);
    } catch (error) {
      report.failed += 1;
      console.log(`[backfill-solo-pods] ${podId} failed: ${(error as Error).message}`);
    }
  }
  return report;
};

export type RunOptions = { apply: boolean; outPath?: string; planPath?: string; exportPath?: string };

/** Everything main does once connected; throws on a refusal or a failed delete. */
export const runBackfill = async (options: RunOptions): Promise<BackfillPlan | ApplyReport | number> => {
  const { apply, outPath, planPath, exportPath } = options;
  if (apply) {
    if (!planPath) throw new Error('--apply needs --plan <file from the dry run>');
    const plan = readJson(planPath) as BackfillPlan;
    const refusal = applyRefusal(plan, exportPath);
    if (refusal) throw new Error(`refusing to apply: ${refusal}`);
    const report = await applyPlan(plan);
    console.log(`[backfill-solo-pods] ${JSON.stringify(report)}`);
    if (report.failed) throw new Error(`${report.failed} pod(s) failed; re-run the same plan to retry them`);
    if (report.waiting) {
      const after = new Date(Date.now() + soloPodSettle.ms).toISOString();
      console.log(`[backfill-solo-pods] ${report.waiting} pod(s) waiting: run the same --apply again after ${after}`);
    }
    return report;
  }
  if (planPath && exportPath) {
    const count = await exportPlan(readJson(planPath) as BackfillPlan, exportPath);
    console.log(`[backfill-solo-pods] exported ${count} pod(s) to ${exportPath}`);
    return count;
  }
  const plan = await planBackfill();
  console.log(summarize(plan));
  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify(plan, null, 2), { mode: OWNER_ONLY, flag: 'wx' });
    console.log(`[backfill-solo-pods] froze ${plan.planned.length} pod(s) in ${outPath}`);
  }
  console.log('DRY RUN: nothing deleted. Next: --plan <file> --export <new file>, then --apply, run again until '
    + 'nothing is waiting.');
  return plan;
};

const argValue = (flag: string): string | undefined => {
  const at = process.argv.indexOf(flag);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

export async function main(): Promise<void> {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  try {
    await runBackfill({
      apply: process.argv.includes('--apply'),
      outPath: argValue('--out'),
      planPath: argValue('--plan'),
      exportPath: argValue('--export'),
    });
  } finally {
    await mongoose.disconnect();
    if (pool) await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('solo pod backfill failed:', error.message);
    process.exit(1);
  });
}
