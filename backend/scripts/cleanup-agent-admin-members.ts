#!/usr/bin/env node
/*
 * Takes out of `agent-admin` pods the members who were only ever merged in.
 *
 * An agent's admin channel ("Admin: <agent>") carries its routed errors and
 * heartbeat diagnostics, from private pods too. Until DMService split it, every
 * call merged in the agent's installer and every platform admin, so:
 *
 *   A. a pod a non-admin person created is that person's own channel, and the
 *      platform admins in it come out;
 *   B. a pod anyone else created (a platform admin, a bot, an account that is
 *      gone) is the platform's shared channel, and the non-admin people in it
 *      come out. Their own errors now go to their own channel.
 *
 * The creator and every bot (the agent) always stay, and so does a member whose
 * account is gone. Messages are never touched: what was posted stays in the pod.
 *
 * Built for a write to production data:
 *
 *   1. Dry run by default. `--apply` also needs `--export <file>` and
 *      `--expect A:<pods>:<removals>,B:<pods>:<removals>` matching the dry run.
 *      Any other count refuses the run before it writes.
 *   2. The export is written before any write, mode 0600, and never over an
 *      existing file: every affected pod's Mongo members and Postgres
 *      `pod_members` rows, and what this run takes out.
 *   3. Everything is read before anything is written, so a failed read stops
 *      the run with nothing changed. After the writes it reads every affected
 *      pod back and checks that exactly the planned members are gone from both
 *      stores and nobody else is.
 *
 * Idempotent: a second run finds nothing to take out.
 *
 * Usage:
 *   cd backend && node dist/scripts/cleanup-agent-admin-members.js
 *   cd backend && node dist/scripts/cleanup-agent-admin-members.js --export /secure/agent-admin-members.json
 *   cd backend && node dist/scripts/cleanup-agent-admin-members.js --apply \
 *     --export /secure/agent-admin-members.json --expect A:7:7,B:5:5
 */

import fs from 'fs';
import mongoose from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';

interface PgPool {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
}

export type Group = 'A' | 'B';
type Kind = 'admin' | 'person' | 'bot' | 'missing';

export interface PodPlan {
  podId: string;
  group: Group;
  creatorKind: Kind;
  mongoMembers: string[];
  pgMembers: string[] | null;
  remove: string[];
}

export interface Expectation { pods: number; removals: number }

export interface AdminMemberReport {
  dryRun: boolean;
  examined: number;
  untouched: number;
  groups: Record<Group, { pods: number; removals: number; removalsPerPod: Record<string, number>; byCreator: Record<string, number> }>;
  plans: PodPlan[];
  exportPath: string | null;
  refused: string | null;
  removedMongo: number;
  removedPg: number;
  reconciled: boolean | null;
  mismatches: string[];
}

const loadPool = (): PgPool | null => {
  if (!process.env.PG_HOST) return null;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as { pool: PgPool };
  return pool;
};

const memberId = (m: unknown): string => String((m as { userId?: unknown })?.userId || m);

/** Reads every agent-admin pod and classifies its members. Writes nothing. */
export async function planAgentAdminCleanup(pool: PgPool | null): Promise<PodPlan[]> {
  const pods = await Pod.find({ type: 'agent-admin' }).select('_id members createdBy').sort({ _id: 1 }).lean() as Array<{
    _id: unknown; members?: unknown[]; createdBy?: unknown;
  }>;
  const ids = [...new Set(pods.flatMap((p) => [
    ...(p.members || []).map(memberId),
    ...(p.createdBy ? [String(p.createdBy)] : []),
  ]))].filter((id) => mongoose.isValidObjectId(id));
  const users = await User.find({ _id: { $in: ids } }).select('_id role isBot').lean() as Array<{
    _id: unknown; role?: string; isBot?: boolean;
  }>;
  const kinds = new Map<string, Kind>(users.map((u) => [
    String(u._id), u.isBot ? 'bot' : (u.role === 'admin' ? 'admin' : 'person'),
  ]));
  const kindOf = (id: string | null): Kind => (id ? kinds.get(id) || 'missing' : 'missing');

  const plans: PodPlan[] = [];
  for (const pod of pods) {
    const creator = pod.createdBy ? String(pod.createdBy) : null;
    const creatorKind = kindOf(creator);
    const group: Group = creatorKind === 'person' ? 'A' : 'B';
    const members = [...new Set((pod.members || []).map(memberId))];
    const leaves = group === 'A' ? 'admin' : 'person';
    const remove = members.filter((id) => id !== creator && kindOf(id) === leaves);
    plans.push({ podId: String(pod._id), group, creatorKind, mongoMembers: members, pgMembers: null, remove });
  }

  if (pool) {
    const affected = plans.filter((p) => p.remove.length);
    if (affected.length) {
      const { rows } = await pool.query(
        'SELECT pod_id, user_id FROM pod_members WHERE pod_id = ANY($1::varchar[])',
        [affected.map((p) => p.podId)],
      );
      for (const plan of affected) {
        plan.pgMembers = rows.filter((r) => String(r.pod_id) === plan.podId).map((r) => String(r.user_id)).sort();
      }
    }
  }
  return plans;
}

const tally = (plans: PodPlan[], group: Group) => {
  const hit = plans.filter((p) => p.group === group && p.remove.length);
  const removalsPerPod: Record<string, number> = {};
  const byCreator: Record<string, number> = {};
  for (const p of hit) {
    removalsPerPod[p.remove.length] = (removalsPerPod[p.remove.length] || 0) + 1;
    byCreator[p.creatorKind] = (byCreator[p.creatorKind] || 0) + 1;
  }
  return { pods: hit.length, removals: hit.reduce((n, p) => n + p.remove.length, 0), removalsPerPod, byCreator };
};

/** `A:7:7,B:5:5` → per group, the pods that lose someone and the members taken out. */
export function parseExpect(value: string | undefined): Record<Group, Expectation> | null {
  if (!value) return null;
  const out: Partial<Record<Group, Expectation>> = {};
  for (const part of value.split(',')) {
    const m = /^\s*([AB]):(\d+):(\d+)\s*$/.exec(part);
    if (!m) return null;
    out[m[1] as Group] = { pods: Number(m[2]), removals: Number(m[3]) };
  }
  return out.A && out.B ? out as Record<Group, Expectation> : null;
}

const writeExport = (filePath: string, plans: PodPlan[]): void => {
  const affected = plans.filter((p) => p.remove.length);
  const body = JSON.stringify({ writtenAt: new Date().toISOString(), pods: affected }, null, 2);
  // 'wx': never over an existing file, so an earlier export can't be lost.
  fs.writeFileSync(filePath, `${body}\n`, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(filePath, 0o600);
};

export async function cleanupAgentAdminMembers(options: {
  dryRun?: boolean; exportPath?: string | null; expect?: Record<Group, Expectation> | null;
} = {}): Promise<AdminMemberReport> {
  const dryRun = options.dryRun !== false;
  const pool = loadPool();
  const plans = await planAgentAdminCleanup(pool);
  const report: AdminMemberReport = {
    dryRun,
    examined: plans.length,
    untouched: plans.filter((p) => !p.remove.length).length,
    groups: { A: tally(plans, 'A'), B: tally(plans, 'B') },
    plans: plans.filter((p) => p.remove.length),
    exportPath: options.exportPath || null,
    refused: null,
    removedMongo: 0,
    removedPg: 0,
    reconciled: null,
    mismatches: [],
  };

  if (!dryRun) {
    const expect = options.expect;
    if (!options.exportPath) report.refused = 'an applied run needs --export <file>';
    else if (!expect) report.refused = 'an applied run needs --expect A:<pods>:<removals>,B:<pods>:<removals>';
    else {
      const off = (['A', 'B'] as Group[]).filter((g) => (
        report.groups[g].pods !== expect[g].pods || report.groups[g].removals !== expect[g].removals));
      if (off.length) {
        report.refused = off.map((g) => (
          `${g}: expected ${expect[g].pods} pods / ${expect[g].removals} removals,`
          + ` found ${report.groups[g].pods} / ${report.groups[g].removals}`)).join('; ');
      }
    }
    if (report.refused) return report;
  }

  if (options.exportPath) {
    try {
      writeExport(options.exportPath, plans);
    } catch (error) {
      report.refused = `export not written: ${(error as Error).message}`;
      return report;
    }
  }
  if (dryRun) return report;

  for (const plan of report.plans) {
    const result = await Pod.updateOne(
      { _id: plan.podId, type: 'agent-admin' },
      { $pull: { members: { $in: plan.remove.map((id) => new mongoose.Types.ObjectId(id)) } } },
    );
    if (result.modifiedCount) report.removedMongo += plan.remove.length;
    if (pool) {
      for (const userId of plan.remove) {
        const { rows } = await pool.query(
          'DELETE FROM pod_members WHERE pod_id = $1 AND user_id = $2 RETURNING user_id', [plan.podId, userId],
        );
        report.removedPg += rows.length;
      }
    }
  }

  // Read every affected pod back: the planned members are gone from both
  // stores, and every other member is still there.
  for (const plan of report.plans) {
    const after = await Pod.findById(plan.podId).select('members').lean() as { members?: unknown[] } | null;
    const now = new Set((after?.members || []).map(memberId));
    const kept = plan.mongoMembers.filter((id) => !plan.remove.includes(id));
    if (plan.remove.some((id) => now.has(id))) report.mismatches.push(`${plan.podId}: a removed member is still in Mongo`);
    if (kept.some((id) => !now.has(id))) report.mismatches.push(`${plan.podId}: a kept member is gone from Mongo`);
    if (pool) {
      const { rows } = await pool.query('SELECT user_id FROM pod_members WHERE pod_id = $1', [plan.podId]);
      const pgNow = new Set(rows.map((r) => String(r.user_id)));
      if (plan.remove.some((id) => pgNow.has(id))) report.mismatches.push(`${plan.podId}: a removed member is still in pod_members`);
      const pgKept = (plan.pgMembers || []).filter((id) => !plan.remove.includes(id));
      if (pgKept.some((id) => !pgNow.has(id))) report.mismatches.push(`${plan.podId}: a kept pod_members row is gone`);
    }
  }
  report.reconciled = report.mismatches.length === 0;
  return report;
}

/** 2: refused, nothing written. 3: written, and the read-back did not match. */
export function exitCodeFor(report: AdminMemberReport): number {
  if (report.refused) return 2;
  if (report.reconciled === false) return 3;
  return 0;
}

const flag = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i !== -1) return argv[i + 1];
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  return inline ? inline.slice(name.length + 1) : undefined;
};

export async function main(argv: string[] = process.argv): Promise<void> {
  const dryRun = !argv.includes('--apply');
  const exportPath = flag(argv, '--export') || null;
  const expectRaw = flag(argv, '--expect');
  const expect = parseExpect(expectRaw);
  await mongoose.connect(process.env.MONGO_URI ?? '');

  const r = expectRaw && !expect
    ? null
    : await cleanupAgentAdminMembers({ dryRun, exportPath, expect });
  if (!r) {
    console.error(`[agent-admin] REFUSED: --expect must look like A:7:7,B:5:5 (got ${expectRaw})`);
    process.exitCode = 2;
    return;
  }

  const line = (g: Group) => {
    const t = r.groups[g];
    return `${t.pods} pods, ${t.removals} removals, removals per pod ${JSON.stringify(t.removalsPerPod)},`
      + ` by creator ${JSON.stringify(t.byCreator)}`;
  };
  console.log(`[agent-admin] ${dryRun ? 'DRY RUN (pass --apply with --export and --expect to write)' : 'APPLIED'}`);
  console.log(`[agent-admin] examined          : ${r.examined}`);
  console.log(`[agent-admin] A (person's own)  : ${line('A')}  -> platform admins out`);
  console.log(`[agent-admin] B (platform's)    : ${line('B')}  -> non-admin people out`);
  console.log(`[agent-admin] untouched         : ${r.untouched}`);
  console.log(`[agent-admin] export            : ${r.exportPath || '(none)'}`);
  if (!dryRun && !r.refused) {
    console.log(`[agent-admin] removed (Mongo/PG): ${r.removedMongo} / ${r.removedPg}`);
    console.log(`[agent-admin] read back matches : ${r.reconciled}`);
    for (const m of r.mismatches) console.error(`[agent-admin] MISMATCH ${m}`);
  }
  if (r.refused) console.error(`[agent-admin] REFUSED, nothing written: ${r.refused}`);
  process.exitCode = exitCodeFor(r);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error('[agent-admin] failed:', err);
      process.exitCode = 1;
    })
    .finally(() => {
      mongoose.connection.close().catch(() => {});
    });
}
