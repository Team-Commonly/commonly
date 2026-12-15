#!/usr/bin/env node
/*
 * Takes out of agents' admin channels the members who were only ever merged in.
 *
 * An agent's admin channel ("Admin: <agent>", type `agent-admin`) carries its
 * routed errors and heartbeat diagnostics, from private pods too. Until
 * DMService split it, every call merged the agent's installer and every
 * platform admin into one channel, so:
 *
 *   A. a channel a non-admin person created is now that person's own, and
 *      everyone else in it comes out: platform admins, and any other person
 *      the old merge added (a second installer of a shared agent);
 *   B. a channel anyone else created (a platform admin, a bot, an account
 *      that is gone) is the platform's shared channel, and the non-admin
 *      people in it come out. Their own errors now go to their own channel.
 *
 * Only channels DMService made are planned: named "Admin: <label>" with the
 * description "Admin & owner channel for <label>". Other agent-admin pods (the
 * "DM: <agent>" debug channels, and ones people created or joined by invite)
 * are counted and left alone. A person can create an agent-admin pod with any
 * name and description, so the shape alone is not proof: the applied run acts
 * only on the exact plan the operator reviewed (point 1). In a planned channel
 * the creator and every bot (the agent) stay, and so does a member whose
 * account is gone. Messages are never touched.
 *
 * Built for a write to production data:
 *
 *   1. Dry run by default. It prints every pod it would change, with the kind
 *      of each member it would take out, and a fingerprint of that plan (the
 *      pods and the members). `--apply` also needs `--export <file>`,
 *      `--expect A:<pods>:<removals>,B:<pods>:<removals>` and `--plan <fingerprint>`
 *      matching the reviewed dry run; anything else refuses before a write.
 *   2. The export is written before any write, mode 0600, and never over an
 *      existing file: every affected pod's Mongo members and Postgres
 *      `pod_members` rows, and what this run takes out.
 *   3. Everything is read before anything is written, so a failed read stops
 *      the run with nothing changed. Each pod's Postgres rows go before its
 *      Mongo members, so a write that fails leaves that pod's Mongo members in
 *      place and a later run plans it again; they go once more after the Mongo
 *      write, since a member's message read can warm their row back in
 *      between. After the writes it reads every
 *      affected pod back from both stores and checks that exactly the planned
 *      members are gone and nobody else is.
 *
 * Mongo is the source of truth and the plan comes from it. A Postgres row in a
 * planned pod for a user Mongo doesn't list is mirror drift: it is counted, not
 * deleted, and the mirror repair owns it.
 *
 * Idempotent: a second run finds nothing to take out.
 *
 * Usage:
 *   cd backend && node dist/scripts/cleanup-agent-admin-members.js            # dry run
 *   cd backend && node dist/scripts/cleanup-agent-admin-members.js --apply \
 *     --export /secure/agent-admin-members-<date>.json \
 *     --expect A:<pods>:<removals>,B:<pods>:<removals> --plan <fingerprint from the dry run>
 */

import crypto from 'crypto';
import fs from 'fs';
import mongoose from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';

interface PgPool {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
}

export type Group = 'A' | 'B';
type Kind = 'admin' | 'person' | 'bot' | 'missing';

const ADMIN_CHANNEL_PREFIX = 'Admin: ';

/** The name and description DMService gives every admin channel it makes. */
export const isGeneratedAdminChannel = (pod: { name?: string; description?: string }): boolean => {
  const name = pod.name || '';
  if (!name.startsWith(ADMIN_CHANNEL_PREFIX)) return false;
  return pod.description === `Admin & owner channel for ${name.slice(ADMIN_CHANNEL_PREFIX.length)}`;
};

export interface PodPlan {
  podId: string;
  name: string;
  group: Group;
  creatorKind: Kind;
  mongoMembers: string[];
  pgMembers: string[] | null;
  remove: string[];
  removeKinds: Kind[];
}

export interface Expectation { pods: number; removals: number }

interface GroupTally {
  pods: number;
  removals: number;
  removalsPerPod: Record<string, number>;
  removedKinds: Record<string, number>;
  byCreator: Record<string, number>;
}

export interface AdminMemberReport {
  dryRun: boolean;
  examined: number;
  /** agent-admin pods DMService didn't make as admin channels, left alone. */
  outOfScope: number;
  /** Fingerprint of the plan: every affected pod and the members it loses. */
  fingerprint: string;
  untouched: number;
  groups: Record<Group, GroupTally>;
  plans: PodPlan[];
  /** pod_members rows in planned pods whose user Mongo doesn't list. Counted, not deleted. */
  pgOnlyRows: number;
  exportPath: string | null;
  refused: string | null;
  removedMongo: number;
  removedPg: number;
  /** pod_members rows deleted a second time, after the Mongo write: re-added in between. */
  reDeletedPg: number;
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

/** Reads every agent-admin pod and plans the admin channels. Writes nothing. */
export async function planAgentAdminCleanup(pool: PgPool | null): Promise<{ plans: PodPlan[]; outOfScope: number }> {
  const all = await Pod.find({ type: 'agent-admin' }).select('_id name description members createdBy').sort({ _id: 1 }).lean() as Array<{
    _id: unknown; name?: string; description?: string; members?: unknown[]; createdBy?: unknown;
  }>;
  const pods = all.filter(isGeneratedAdminChannel);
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
    const leaves = (id: string): boolean => {
      if (id === creator) return false;
      const kind = kindOf(id);
      return group === 'A' ? kind === 'admin' || kind === 'person' : kind === 'person';
    };
    const remove = members.filter(leaves);
    plans.push({
      podId: String(pod._id),
      name: pod.name || '',
      group,
      creatorKind,
      mongoMembers: members,
      pgMembers: null,
      remove,
      removeKinds: remove.map(kindOf),
    });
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
  return { plans, outOfScope: all.length - pods.length };
}

const tally = (plans: PodPlan[], group: Group): GroupTally => {
  const hit = plans.filter((p) => p.group === group && p.remove.length);
  const t: GroupTally = { pods: hit.length, removals: 0, removalsPerPod: {}, removedKinds: {}, byCreator: {} };
  for (const p of hit) {
    t.removals += p.remove.length;
    t.removalsPerPod[p.remove.length] = (t.removalsPerPod[p.remove.length] || 0) + 1;
    t.byCreator[p.creatorKind] = (t.byCreator[p.creatorKind] || 0) + 1;
    for (const kind of p.removeKinds) t.removedKinds[kind] = (t.removedKinds[kind] || 0) + 1;
  }
  return t;
};

/** The plan's identity: the affected pods and, for each, the members it loses. */
export const planFingerprint = (plans: PodPlan[]): string => {
  const lines = plans.filter((p) => p.remove.length)
    .map((p) => `${p.podId}:${[...p.remove].sort().join(',')}`)
    .sort();
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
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
  const body = JSON.stringify({ writtenAt: new Date().toISOString(), pods: plans }, null, 2);
  // 'wx': never over an existing file, so an earlier export can't be lost.
  fs.writeFileSync(filePath, `${body}\n`, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(filePath, 0o600);
};

export async function cleanupAgentAdminMembers(options: {
  dryRun?: boolean; exportPath?: string | null; expect?: Record<Group, Expectation> | null; plan?: string | null;
} = {}): Promise<AdminMemberReport> {
  const dryRun = options.dryRun !== false;
  const pool = loadPool();
  const { plans, outOfScope } = await planAgentAdminCleanup(pool);
  const affected = plans.filter((p) => p.remove.length);
  const report: AdminMemberReport = {
    dryRun,
    examined: plans.length,
    outOfScope,
    fingerprint: planFingerprint(plans),
    untouched: plans.length - affected.length,
    groups: { A: tally(plans, 'A'), B: tally(plans, 'B') },
    plans: affected,
    pgOnlyRows: affected.reduce((n, p) => n + (p.pgMembers || []).filter((id) => !p.mongoMembers.includes(id)).length, 0),
    exportPath: options.exportPath || null,
    refused: null,
    removedMongo: 0,
    removedPg: 0,
    reDeletedPg: 0,
    reconciled: null,
    mismatches: [],
  };

  if (!dryRun) {
    const expect = options.expect;
    if (!options.exportPath) report.refused = 'an applied run needs --export <file>';
    else if (!expect) report.refused = 'an applied run needs --expect A:<pods>:<removals>,B:<pods>:<removals>';
    else if (!options.plan) report.refused = 'an applied run needs --plan <fingerprint from the reviewed dry run>';
    else if (options.plan !== report.fingerprint) {
      report.refused = `the plan changed since it was reviewed: --plan ${options.plan}, now ${report.fingerprint}`;
    } else {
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
      writeExport(options.exportPath, affected);
    } catch (error) {
      report.refused = `export not written: ${(error as Error).message}`;
      return report;
    }
  }
  if (dryRun) return report;

  for (const plan of affected) {
    // Postgres first: if a delete fails, this pod's Mongo members are still
    // there, so the next run plans the pod again. A delete that already
    // landed then matches no row, and the read-back still checks it.
    const deletePg = async (): Promise<number> => {
      let n = 0;
      for (const userId of plan.remove) {
        const { rows } = await pool!.query(
          'DELETE FROM pod_members WHERE pod_id = $1 AND user_id = $2 RETURNING user_id', [plan.podId, userId],
        );
        n += rows.length;
      }
      return n;
    };
    if (pool) report.removedPg += await deletePg();
    await Pod.updateOne(
      { _id: plan.podId, type: 'agent-admin' },
      { $pull: { members: { $in: plan.remove.map((id) => new mongoose.Types.ObjectId(id)) } } },
    );
    // Until the Mongo write, the member still passes the Mongo check, and a
    // message read warms their pod_members row again (pgMessageController's
    // isPodMemberInMongo). Delete once more now that Mongo no longer lists
    // them; a read still in flight that lands later shows in the read-back.
    if (pool) report.reDeletedPg += await deletePg();
  }

  // Read every affected pod back: the planned members are gone from both
  // stores, and every other member is still there.
  for (const plan of affected) {
    const after = await Pod.findById(plan.podId).select('members').lean() as { members?: unknown[] } | null;
    const now = new Set((after?.members || []).map(memberId));
    const kept = plan.mongoMembers.filter((id) => !plan.remove.includes(id));
    report.removedMongo += plan.remove.filter((id) => !now.has(id)).length;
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
  const plan = flag(argv, '--plan') || null;
  const expect = parseExpect(expectRaw);
  if (expectRaw && !expect) {
    console.error(`[agent-admin] REFUSED: --expect must look like A:7:7,B:5:5 (got ${expectRaw})`);
    process.exitCode = 2;
    return;
  }
  await mongoose.connect(process.env.MONGO_URI ?? '');

  const r = await cleanupAgentAdminMembers({ dryRun, exportPath, expect, plan });
  const line = (g: Group) => {
    const t = r.groups[g];
    return `${t.pods} pods, ${t.removals} removals; per pod ${JSON.stringify(t.removalsPerPod)};`
      + ` removed ${JSON.stringify(t.removedKinds)}; creator ${JSON.stringify(t.byCreator)}`;
  };
  console.log(`[agent-admin] ${dryRun ? 'DRY RUN (pass --apply with --export, --expect and --plan to write)' : 'APPLIED'}`);
  console.log(`[agent-admin] admin channels     : ${r.examined} (other agent-admin pods, left alone: ${r.outOfScope})`);
  console.log(`[agent-admin] A (a person's)     : ${line('A')}`);
  console.log(`[agent-admin] B (the platform's) : ${line('B')}`);
  console.log(`[agent-admin] untouched          : ${r.untouched}`);
  console.log(`[agent-admin] pg drift (kept)    : ${r.pgOnlyRows}`);
  for (const p of r.plans) {
    console.log(`[agent-admin]   ${p.group} pod=${p.podId} "${p.name}" members=${p.mongoMembers.length} out=${p.removeKinds.join('+')}`);
  }
  console.log(`[agent-admin] plan fingerprint   : ${r.fingerprint}`);
  console.log(`[agent-admin] export             : ${r.exportPath || '(none)'}`);
  if (!dryRun && !r.refused) {
    console.log(`[agent-admin] removed Mongo / PG : ${r.removedMongo} / ${r.removedPg} (re-added and removed again: ${r.reDeletedPg})`);
    console.log(`[agent-admin] read back matches  : ${r.reconciled}`);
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
