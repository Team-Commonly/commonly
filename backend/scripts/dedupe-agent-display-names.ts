/**
 * dedupe-agent-display-names — one-shot migration to disambiguate agent
 * displayName collisions in `User.botMetadata.displayName`.
 *
 * Why: an agent's displayName drives chat author rendering, the inspector
 * card, and `resolveAgentDisplayLabel` everywhere downstream. Two agents
 * with the same `instanceId` (e.g. `pixel`) or with carelessly-set demo
 * variants (`pixel-demo` sharing displayName "Pixel" with `pixel`) render
 * identically in chat — confusing for humans and a real attribution risk
 * (you can't tell which Pixel just posted).
 *
 * What the script does:
 *   1. Group every bot User by botMetadata.displayName.
 *   2. Within a group, two agents collide only where both show (F730): when
 *      they share a pod, or when one is the default instance of a first-party
 *      agent or the platform's own bot (holdsReservedLabel), whose label is
 *      reserved on the whole instance.
 *      For each user, pick ONE canonical among it and the peers it collides
 *      with. That reserved default goes first; otherwise the shortest
 *      instanceId wins. Ties on instanceId: alphabetically first agentName,
 *      then _id. Deterministic across re-runs.
 *   3. For every user that isn't its own canonical, rewrite displayName to
 *      `<originalDisplayName> (<instanceId>)`. instanceId is humanized:
 *      `pixel-demo` → "Pixel-Demo", `inst-315667` → "Inst-315667". When a
 *      same-named agent beside it already shows that label (two agents on
 *      one instanceId), the next free one: "(<Instance> 2)", then 3 (F752).
 *      The inline resolver builds it the same way (utils/collisionLabel).
 *   4. Skip users whose displayName already ends in a parenthetical, so the
 *      script is idempotent, except a label this agent's own suffix made that
 *      a peer beside it shares: one keeps it, the rest are renumbered from its
 *      base (F752; before, the second and third agent on one instanceId all
 *      took "<base> (<Instance>)").
 *
 * What it does NOT touch:
 *   - `botMetadata.agentName` / `instanceId` — these are stable identity
 *     keys; only displayName (the human-facing label) is rewritten.
 *   - `username` — DB-unique already; collisions there are impossible.
 *
 * What it also writes (F183): each renamed bot's PG `users` row, through
 * AgentIdentityService.syncUserToPostgreSQL. PG `users.username` holds the
 * chat label (chatUsernameFor), i.e. this displayName for a bot.
 *
 * Run with: `cd backend && node dist/scripts/dedupe-agent-display-names.js`
 * (from backend/, so the compiled script and mongoose resolve from backend/node_modules).
 *
 * Idempotent: safe to re-run. New duplicates introduced later can be
 * cleaned up by re-running.
 */

/* eslint-disable no-console */
import mongoose from 'mongoose';
import { holdsReservedLabel } from '../constants/firstPartyDisplayNames';
import { baseOfSuffixedLabel, collisionSuffixedLabel, isSameBaseLabel } from '../utils/collisionLabel';

interface BotMeta {
  displayName?: string;
  instanceId?: string;
  agentName?: string;
}

interface BotUser {
  _id: mongoose.Types.ObjectId;
  username?: string;
  botMetadata?: BotMeta;
}

const looksAlreadyDisambiguated = (displayName: string): boolean => (
  /\([^)]+\)\s*$/.test(displayName.trim())
);

/** "Claude Code (Default 2)" → "Claude Code": the label without one trailing parenthetical. */
const withoutSuffix = (label: string): string => label.replace(/ \([^()]*\)$/, '');

// Opaque per-user instance tokens (`u` + sha256(userId) prefix, or the
// legacy long form) are machine identity, never human-facing copy. Their
// agents are excluded from dedup entirely: every user's Guide shares the
// displayName "Guide" by design, their pods are the owner's own surfaces
// (no co-render ambiguity), and a token suffix in a byline is exactly the
// leak the #930 convention exists to prevent. Keep this regex identical
// to isOpaquePerUserToken in agentIdentityService (the inline resolver)
// and isOpaqueInstanceToken in V2PodChat.
const isOpaquePerUserToken = (instanceId: string): boolean => (
  /^u[a-f0-9]{10}([a-f0-9]{14})?$/.test((instanceId || '').toLowerCase())
);

// Deterministic pick. A reserved default (a first-party agent's, or the
// platform bot's) keeps the bare name over any peer, as in the inline
// resolver (TASK-551). Every other
// claimant: the shortest instanceId wins (so "pixel" beats "pixel-demo"). An
// instanceId tie falls to agentName, then _id, so the pick never depends on
// the order Mongo returns rows.
const isFirstPartyDefault = (u: BotUser): boolean => (u.botMetadata?.instanceId || '') === 'default'
  && holdsReservedLabel(u.botMetadata?.agentName || '');

export const pickCanonical = (users: BotUser[]): BotUser => [...users].sort((a, b) => {
  if (isFirstPartyDefault(a) !== isFirstPartyDefault(b)) return isFirstPartyDefault(a) ? -1 : 1;
  const ai = a.botMetadata?.instanceId || '';
  const bi = b.botMetadata?.instanceId || '';
  if (ai.length !== bi.length) return ai.length - bi.length;
  return ai.localeCompare(bi)
    || (a.botMetadata?.agentName || '').localeCompare(b.botMetadata?.agentName || '')
    || String(a._id).localeCompare(String(b._id));
})[0];

interface DedupeDeps {
  // The real mongoose models in production; stand-ins in tests.
  Pod: {
    find: (q: unknown) => { select: (f: string) => { lean: <T>() => Promise<T> } };
  };
  User: {
    find: (q: unknown) => { select: (f: string) => { lean: <T>() => Promise<T> } };
    updateOne: (q: unknown, u: unknown) => Promise<unknown>;
    findById: (id: unknown) => Promise<unknown>;
  };
  /** AgentIdentityService.syncUserToPostgreSQL: true when the PG row was written. */
  syncUser: (user: unknown) => Promise<boolean>;
  log?: (line: string) => void;
}

export interface DedupeResult {
  renamed: number;
  skippedAlreadyClean: number;
  pgSyncFailed: number;
}

export async function dedupeAgentDisplayNames(deps: DedupeDeps): Promise<DedupeResult> {
  const { Pod, User, syncUser } = deps;
  const log = deps.log || ((line: string) => console.log(line));

  const bots = await User.find({ 'botMetadata.displayName': { $exists: true, $ne: '' } })
    .select('username botMetadata')
    .lean<BotUser[]>();

  const groups = new Map<string, BotUser[]>();
  // Each bot's label as this run leaves it, so a rename made earlier in the run
  // counts when the next suffix is picked.
  const labelOf = new Map<string, string>();
  const eligible: BotUser[] = [];
  for (const u of bots) {
    const display = (u.botMetadata?.displayName || '').trim();
    if (!display) continue;
    // Per-user agents neither receive a suffix nor force one on peers.
    if (isOpaquePerUserToken(u.botMetadata?.instanceId || '')) continue;
    if (!groups.has(display)) groups.set(display, []);
    groups.get(display)!.push(u);
    labelOf.set(String(u._id), display);
    eligible.push(u);
  }

  // F730: which pods each same-named claimant shows in, and (F752) each agent
  // wearing a suffix on one of their names, whose label a new suffix must skip.
  const shared = [...groups.entries()].filter(([, users]) => users.length > 1);
  const bases = new Set(shared.map(([display]) => withoutSuffix(display)));
  const claimants = eligible.filter((u) => bases.has(withoutSuffix(labelOf.get(String(u._id)) || '')));
  const podsOf = new Map<string, Set<string>>();
  if (claimants.length) {
    const pods = await Pod.find({ members: { $in: claimants.map((u) => u._id) } })
      .select('members')
      .lean<Array<{ _id: unknown; members?: unknown[] }>>();
    pods.forEach((pod) => (pod.members || []).forEach((member) => {
      const key = String(member);
      if (!podsOf.has(key)) podsOf.set(key, new Set());
      podsOf.get(key)!.add(String(pod._id));
    }));
  }
  const besides = (a: BotUser, b: BotUser): boolean => {
    const mine = podsOf.get(String(a._id));
    const theirs = podsOf.get(String(b._id));
    return Boolean(mine && theirs && [...mine].some((podId) => theirs.has(podId)));
  };

  // The labels on `base` that agents beside `u` show now.
  const takenBeside = (u: BotUser, base: string): Set<string> => new Set(claimants
    .filter((peer) => peer !== u && (isFirstPartyDefault(peer) || besides(u, peer)))
    .map((peer) => labelOf.get(String(peer._id)) || '')
    .filter((label) => isSameBaseLabel(label, base)));

  const result: DedupeResult = { renamed: 0, skippedAlreadyClean: 0, pgSyncFailed: 0 };
  for (const [display, users] of shared) {
    for (const u of users) {
      const collides = users.filter((peer) => peer !== u && (isFirstPartyDefault(peer) || besides(u, peer)));
      if (!collides.length) continue;
      const canonical = pickCanonical([u, ...collides]);
      if (u._id.equals(canonical._id)) continue;
      const instanceId = (u.botMetadata?.instanceId || '').trim();
      if (!instanceId) continue;
      // A label that already ends in a parenthetical is kept as written, unless
      // it is the suffix this agent's own instanceId makes (F752): then it is
      // renumbered from its base.
      const base = looksAlreadyDisambiguated(display) ? baseOfSuffixedLabel(display, instanceId) : display;
      if (base === null) {
        result.skippedAlreadyClean += 1;
        continue;
      }
      const newDisplay = collisionSuffixedLabel(base, instanceId, takenBeside(u, base));
      await User.updateOne(
        { _id: u._id },
        { $set: { 'botMetadata.displayName': newDisplay } },
      );
      labelOf.set(String(u._id), newDisplay);
      log(`  renamed ${String(u._id).slice(-6)} ${u.username}: "${display}" → "${newDisplay}"`);
      result.renamed += 1;
      // F183: PG `users.username` holds this label (chatUsernameFor), so the
      // mirror is re-synced from the saved user. A failed sync is counted and
      // logged; the Mongo rename stands and the nightly repair converges PG.
      const saved = await User.findById(u._id);
      const ok = saved ? await syncUser(saved) : false;
      if (!ok) {
        result.pgSyncFailed += 1;
        log(`  PG users sync failed for ${String(u._id)}; the nightly mirror repair will converge it`);
      }
    }
  }
  return result;
}

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('MONGO_URI is required');
    process.exit(2);
  }
  await mongoose.connect(uri);
  // The real model and the real sync, so the PG row is written exactly as every
  // other user write path writes it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const User = require('../models/User');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const Pod = require('../models/Pod');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AgentIdentityService = require('../services/agentIdentityService');
  const r = await dedupeAgentDisplayNames({
    Pod: Pod.default || Pod,
    User,
    syncUser: (user) => AgentIdentityService.syncUserToPostgreSQL(user),
  });
  console.log(`\nDone — ${r.renamed} users renamed, ${r.skippedAlreadyClean} already-clean entries skipped, `
    + `${r.pgSyncFailed} PG users syncs failed.`);
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}
