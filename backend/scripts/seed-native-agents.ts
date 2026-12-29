// Seeder for Commonly's first-party native agents.
//
// Iterates over `FIRST_PARTY_APPS` (loaded from packages/commonly-apps) and
// upserts each one into AgentRegistry + installs it into the Team
// Orchestration Demo pod. Also retires the Round-1 `hello-native` wiring
// on every boot — Registry row, Installation rows, and pod.members entries
// are cleaned up, but the agent User doc is deliberately left alone so
// historical AgentRun records stay resolvable.
//
// Idempotent: safe to call on every server boot. All DB ops are upserts or
// presence checks. If the demo pod does not exist, per-app installation is
// skipped (registry row still upserts).
//
// When an app's system prompt, model, tools, or triggers change between
// deploys, the seed UPDATES the stored config via `$set` — a restart is
// enough to pick up edits without any manual DB work.

import mongoose from 'mongoose';
import { AgentRegistry, AgentInstallation } from '../models/AgentRegistry';
import { recordInstaller } from '../repositories/agentInstallerRepository';
import { FIRST_PARTY_APPS } from '../config/native-agents/apps';
import type { NativeAgentDefinition } from '../config/native-agents/apps';
import { normalizeAvatarUrl } from '../services/avatarService';
import { configRunsInProcess } from '../services/hostedEngine';
import { identityHoldsRuntimeToken, takeBackInstallation } from '../services/runtimeIdentityOwnership';
import { refreshBridgeRow } from '../services/installable/registryReconciler';

// Lazy requires keep this file import-safe even if dependent services move
// and avoid pulling the full Mongoose model graph into typecheck.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Installable = require('../models/Installable');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('../services/agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');

const DEMO_POD_ID = '69dade8019b75dc81f51f318'; // Team Orchestration Demo pod
const INSTALLED_BY_USER_ID = '67a9ceb240f8f53015944a05'; // xcjsam admin
const VERSION = '1.0.0';
const HELLO_NATIVE_AGENT_NAME = 'hello-native';

/**
 * Project a first-party app manifest into AgentInstallation.config.
 *
 * The heartbeat block is the load-bearing part. Heartbeat dispatch is opt-in
 * (#833: `config.heartbeat.enabled === true`, nothing else fires), and a
 * manifest that declares `triggers: ['heartbeat']` IS that choice — the
 * author wrote it down. #833's migration read the unset install flag as
 * "nobody chose this" and silently unplugged pod-summarizer, whose only
 * trigger is the heartbeat: zero runs from the 2026-08-04 deploy until this
 * fix (the reviews on #891 surfaced it as an 8-day first-party outage).
 *
 * The interval rides along as `heartbeat.everyMinutes` — the key the
 * scheduler actually reads (`resolveHeartbeatIntervalMinutes`). The old
 * top-level `heartbeatIntervalMinutes` copy was read by NOTHING:
 * pod-summarizer declared 360 and ran hourly on the scheduler's default for
 * four months. One projected field, one reader, no second copy to drift.
 *
 * Apps whose manifests do not declare a heartbeat trigger (task-clerk:
 * mention, pod-welcomer: pod.join) get no heartbeat block — before #833 they
 * ran on default-on heartbeats they never asked for, and restoring that
 * would re-break #833's contract. pod-welcomer staying dark is the separate
 * `pod.join`-has-no-producer bug, not a heartbeat problem.
 */
export function buildInstallationConfig(
  app: NativeAgentDefinition,
): Record<string, unknown> {
  const configObj: Record<string, unknown> = {
    runtime: { runtimeType: 'native' },
    systemPrompt: app.systemPrompt,
    model: app.model,
    tools: app.tools || [],
    triggers: app.triggers || [],
  };
  if ((app.triggers || []).includes('heartbeat')) {
    configObj.heartbeat = {
      enabled: true,
      ...(typeof app.heartbeatIntervalMinutes === 'number'
        ? { everyMinutes: app.heartbeatIntervalMinutes }
        : {}),
    };
    if (app.heartbeatOnlyWhenNew === true) configObj.heartbeatOnlyWhenNew = true;
  }
  if (typeof app.maxTurns === 'number') configObj.maxTurns = app.maxTurns;
  if (typeof app.maxTokens === 'number') configObj.maxTokens = app.maxTokens;
  if (typeof app.maxWallClockMs === 'number') {
    configObj.maxWallClockMs = app.maxWallClockMs;
  }
  // Same manifest-is-the-choice rule as heartbeat: a declared wake-on-message
  // opt-in projects onto the flag the producer actually reads (ADR-018 D8).
  if (app.wakeOnMessage === true) configObj.wakeOnMessage = { enabled: true };
  else if (app.wakeOnMessage && typeof app.wakeOnMessage === 'object' && app.wakeOnMessage.enabled === true) {
    configObj.wakeOnMessage = {
      enabled: true,
      ...(app.wakeOnMessage.humanOnly === true ? { humanOnly: true } : {}),
    };
  }
  if (typeof app.dailyRunCap === 'number') configObj.dailyRunCap = app.dailyRunCap;
  if (typeof app.recentMessages === 'number' && app.recentMessages > 0) configObj.recentMessages = app.recentMessages;
  if (app.messagesSinceLastPost === true) configObj.messagesSinceLastPost = true;
  return configObj;
}

/**
 * Who owns each key buildInstallationConfig emits, once the install exists.
 *
 * MANIFEST keys belong to the manifest on every projection of it: a refresh
 * (refresh-native-agent-configs) rewrites them on existing installs and removes
 * any the manifest no longer declares, which is how "updates propagate"
 * (ADR-001).
 *
 * INSTALL-TIME-ONLY keys are wake policy. The manifest seeds them at install;
 * after that the install owns them, because operators turn wakes off per
 * install (the 2026-10-01 hardening wave did so for 25), and a refresh that
 * re-projected them would silently undo that. Every key on neither list
 * (autoJoinSource, per-install settings) is the install's as well.
 *
 * A drift test fails if buildInstallationConfig emits a key on neither list.
 */
export const MANIFEST_CONFIG_KEYS: readonly string[] = [
  'runtime', 'systemPrompt', 'model', 'tools', 'triggers',
  'maxTurns', 'maxTokens', 'maxWallClockMs', 'dailyRunCap', 'recentMessages', 'messagesSinceLastPost',
  // Beside `heartbeat`, not inside it: it never turns a wake on, so a refresh
  // may carry it to existing installs.
  'heartbeatOnlyWhenNew',
];
export const INSTALL_TIME_ONLY_CONFIG_KEYS: readonly string[] = ['heartbeat', 'wakeOnMessage'];

export async function seedNativeAgents(): Promise<void> {
  try {
    console.log(
      `[native-seed] starting — ${FIRST_PARTY_APPS.length} first-party app(s) to seed`,
    );

    // Step 1: retire the Round-1 hello-native validator (no-op if absent).
    await retireHelloNative();

    if (FIRST_PARTY_APPS.length === 0) {
      console.log(
        '[native-seed] no first-party apps found — nothing to seed (check packages/commonly-apps)',
      );
    }

    // Step 2: upsert registry + install each first-party app.
    for (const app of FIRST_PARTY_APPS) {
      try {
        await seedOneApp(app);
      } catch (err: unknown) {
        console.error(
          `[native-seed] failed to seed ${app?.agentName || 'unknown'}:`,
          (err as { message?: string })?.message || err,
        );
        // Continue with the next app — one bad definition shouldn't
        // block the rest.
      }
    }

    console.log('[native-seed] done');
  } catch (err: unknown) {
    console.error(
      '[native-seed] fatal:',
      (err as { message?: string })?.message || err,
    );
  }
}

/**
 * Retires the Round-1 hello-native validator. Deletes its AgentRegistry
 * row, all AgentInstallation rows, and removes it from every pod's
 * `members` array. Does NOT delete the agent User — historical AgentRun
 * records continue to reference it.
 *
 * Runs on every boot; all ops are no-ops if nothing is left to clean up.
 */
async function retireHelloNative(): Promise<void> {
  // 1. Delete AgentRegistry row.
  try {
    const regResult = await AgentRegistry.deleteOne({
      agentName: HELLO_NATIVE_AGENT_NAME,
    });
    if (regResult.deletedCount > 0) {
      console.log('[native-seed] retired hello-native AgentRegistry row');
    }
  } catch (err: unknown) {
    console.warn(
      '[native-seed] hello-native registry cleanup failed:',
      (err as { message?: string })?.message || err,
    );
  }

  // 2. Delete all AgentInstallation rows.
  try {
    const instResult = await AgentInstallation.deleteMany({
      agentName: HELLO_NATIVE_AGENT_NAME,
    });
    if (instResult.deletedCount > 0) {
      console.log(
        `[native-seed] retired ${instResult.deletedCount} hello-native AgentInstallation(s)`,
      );
    }
  } catch (err: unknown) {
    console.warn(
      '[native-seed] hello-native installation cleanup failed:',
      (err as { message?: string })?.message || err,
    );
  }

  // 3. Best-effort: strip the agent user from all pod.members arrays.
  //    getOrCreateAgentUser will fall back to creating a user if one
  //    doesn't exist — we only want to clean up existing membership,
  //    so we look up by username via a direct User.findOne first.
  try {
    const agentUser = await AgentIdentityService.getOrCreateAgentUser(
      HELLO_NATIVE_AGENT_NAME,
      { instanceId: 'default' },
    );
    if (agentUser?._id) {
      const pullResult = await Pod.updateMany(
        { members: agentUser._id },
        { $pull: { members: agentUser._id } },
      );
      if (pullResult.modifiedCount > 0) {
        console.log(
          `[native-seed] removed hello-native from ${pullResult.modifiedCount} pod.members`,
        );
      }
    }
  } catch (err: unknown) {
    console.warn(
      '[native-seed] hello-native member cleanup skipped:',
      (err as { message?: string })?.message || err,
    );
  }

  // 4. Note: the claude-code-hello-native User doc is intentionally kept.
  //    Historical AgentRun/message records reference it; removing it would
  //    orphan those records. Non-destructive teardown.
}

/**
 * The AgentRegistry manifest a first-party app publishes — and the ONE place its
 * driver identity is declared.
 *
 * Two axes, and the seeder used to conflate them: `runtime.type` is the
 * deployment shape (`standalone` / `commonly-hosted` / `hybrid`, enforced by
 * ManifestRuntimeSchema's enum) while `runtime.runtimeType` is which driver
 * actually runs the agent. The seeder wrote `type: 'native'` — not a member of
 * that enum — plus a `runtimeType` that had no schema path at all, so the
 * subdocument's `strict: true` dropped the identity and kept the invalid shape.
 * That is why `routes/registry/install.ts`'s manifest fallback read nothing:
 * a native app installed from the Hub, which sends no runtimeType of its own,
 * landed with an unset runtimeType and had its events queued for a listener that
 * does not exist (TASK-043).
 */
export function buildRegistryManifest(app: NativeAgentDefinition): Record<string, unknown> {
  return {
    name: app.agentName,
    version: VERSION,
    description: app.description,
    runtime: { runtimeType: 'native' },
  };
}

/**
 * Upserts one first-party app: AgentRegistry row, agent User, installation
 * in the demo pod, and pod membership. Config is refreshed on every run so
 * edits to system prompt / model / tools / triggers land on the next
 * backend restart.
 */
async function seedOneApp(app: NativeAgentDefinition): Promise<void> {
  if (!app?.agentName) {
    console.warn('[native-seed] skipping app with no agentName');
    return;
  }

  const appLabel = `${app.agentName} (${app.displayName})`;
  console.log(`[native-seed] seeding ${appLabel}`);

  // 1. Upsert the AgentRegistry row. Display metadata is refreshed every
  //    run so package edits propagate; stats/versions are insert-only.
  let registryRow: unknown;
  try {
    registryRow = await AgentRegistry.findOneAndUpdate(
      { agentName: app.agentName },
      {
        $set: {
          displayName: app.displayName,
          description: app.description,
          iconUrl: normalizeAvatarUrl(app.iconUrl) || '',
          registry: 'commonly-official',
          verified: app.notOpenYet !== true,
          status: 'active',
          categories: app.categories || ['utility'],
          manifest: buildRegistryManifest(app),
          latestVersion: VERSION,
        },
        $setOnInsert: {
          stats: { installs: 0, weeklyInstalls: 0, rating: 0, ratingCount: 0 },
          versions: [
            {
              version: VERSION,
              manifest: buildRegistryManifest(app),
              publishedAt: new Date(),
            },
          ],
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
  } catch (err: unknown) {
    console.error(
      `[native-seed]   failed to upsert registry for ${appLabel}:`,
      (err as { message?: string })?.message || err,
    );
    return;
  }

  // 1b. Project an Installable row (ADR-001) alongside the AgentRegistry
  //     row so first-party apps appear in the unified taxonomy. The v2
  //     marketplace detail page (`/v2/marketplace/:installableId`) hits
  //     `/api/marketplace/manifests/:id` which reads from this collection.
  //     Browse intentionally filters source=='marketplace' only — a builtin
  //     app appears via Agent Hub / direct URL, not the marketplace browse.
  //     Idempotent: a fresh app inserts; subsequent boots refresh display
  //     metadata via $set without touching stats.
  try {
    await Installable.findOneAndUpdate(
      { installableId: app.agentName.toLowerCase() },
      {
        $set: {
          name: app.displayName,
          description: app.description,
          version: VERSION,
          kind: 'app',
          source: 'builtin',
          scope: 'instance',
          status: 'active',
          components: [
            {
              name: app.agentName,
              type: 'agent',
              version: VERSION,
              description: app.description,
              runtime: 'native',
              persona: {
                displayName: app.displayName,
              },
            },
          ],
        },
        $setOnInsert: {
          installableId: app.agentName.toLowerCase(),
          stats: {
            totalInstalls: 0,
            activeInstalls: 0,
            forkCount: 0,
          },
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
  } catch (err: unknown) {
    console.warn(
      `[native-seed]   failed to project Installable for ${appLabel}:`,
      (err as { message?: string })?.message || err,
    );
    // Non-fatal — registry row is in place; marketplace projection is best-effort.
  }
  // An Installable the bridge backfilled before this seed ran keeps its mark,
  // and the $set above replaces its components; bring the rest of its display
  // fields (avatar, requires, taxonomy) in line. Unmarked rows are skipped.
  await refreshBridgeRow(registryRow as Record<string, unknown>, 'native-seed');

  // Per-user apps (the Guide) stop here: registry row + Installable
  // projection only. Their installation is per workspace, at signup
  // (authController.createDefaultWorkspacePod) — installing them into the
  // demo pod would be a second, unowned copy.
  if (app.perUser) {
    console.log(`[native-seed]   ${appLabel} is per-user — registry published, demo-pod install skipped`);
    return;
  }

  // 2. Demo pod must exist; if not, skip the install step gracefully.
  //    The registry row is still in place so the Agent Hub UI can show it.
  const podObjectId = new mongoose.Types.ObjectId(DEMO_POD_ID);
  const demoPod = await Pod.findById(podObjectId);
  if (!demoPod) {
    console.log(
      `[native-seed]   demo pod ${DEMO_POD_ID} missing — skipping install for ${appLabel}`,
    );
    return;
  }

  // 2b. One runtime per agent identity (services/runtimeIdentityOwnership),
  //     asked before and after the write, as the install routes ask. An app
  //     already active in process isn't entering, so it keeps refreshing. A
  //     boot takes no credential back, a dormant identity's included: the app
  //     is skipped and logged until someone revokes the token.
  const installKey = { agentName: app.agentName, podId: podObjectId, instanceId: 'default' };
  const previousRow = await AgentInstallation.findOne(installKey).lean() as Record<string, unknown> | null;
  const entersInProcess = !(previousRow?.status === 'active' && configRunsInProcess(previousRow.config));
  const holdsToken = async () => entersInProcess && identityHoldsRuntimeToken(app.agentName, 'default');
  const logSkip = () => console.warn(
    `[native-seed]   skipping install for ${appLabel}: the identity holds a token, so it can't run in process as well`,
  );
  if (await holdsToken()) {
    logSkip();
    return;
  }

  // 3. Provision the agent User doc (so messages posted by this agent
  //    render with the right displayName/icon).
  let agentUser: { _id: mongoose.Types.ObjectId } | null = null;
  try {
    agentUser = await AgentIdentityService.getOrCreateAgentUser(app.agentName, {
      instanceId: 'default',
      displayName: app.displayName,
      description: app.description,
    });
  } catch (err: unknown) {
    console.error(
      `[native-seed]   failed to provision agent user for ${appLabel}:`,
      (err as { message?: string })?.message || err,
    );
    return;
  }
  if (!agentUser?._id) {
    console.warn(`[native-seed]   no agent user returned for ${appLabel}`);
    return;
  }
  // getOrCreateAgentUser keeps a stored description (F739), so an edit to the
  // app's line would never reach an identity seeded before it. The platform
  // owns these identities, so the seed writes the line itself; a failed write
  // leaves the old line and the seed goes on.
  if (app.description) {
    try {
      await (User.default || User).updateOne(
        { _id: agentUser._id, 'botMetadata.description': { $ne: app.description } },
        { $set: { 'botMetadata.description': app.description } },
      );
    } catch (err: unknown) {
      console.warn(
        `[native-seed]   description not refreshed for ${appLabel}:`,
        (err as { message?: string })?.message || err,
      );
    }
  }

  // 4. Upsert the AgentInstallation. `config` (runtime, systemPrompt,
  //    model, tools, triggers, limit overrides) lives under `$set` so
  //    every deploy refreshes it — edits to the app definition propagate
  //    the next time the backend restarts. Only identity fields (podId,
  //    installedBy, createdAt…) are `$setOnInsert`.
  //
  //    Config is stored as a plain object; Mongoose's Map<String, Mixed>
  //    schema accepts POJOs transparently, matching Round-1 conventions.
  const configObj = buildInstallationConfig(app);

  try {
    // F722: the installer ledger first, so no install lands that it missed.
    await recordInstaller(app.agentName, 'default', INSTALLED_BY_USER_ID, podObjectId);
    await AgentInstallation.findOneAndUpdate(
      {
        agentName: app.agentName,
        podId: podObjectId,
        instanceId: 'default',
      },
      {
        $set: {
          status: 'active',
          version: VERSION,
          displayName: app.displayName,
          scopes: ['context:read', 'messages:write', 'memory:read', 'memory:write'],
          config: configObj,
        },
        // F659: a row this sets active drops any resume's stamp, so that
        // resume's put-back, if it fails later, can't pause the row again.
        $unset: { resumeOp: 1 },
        $setOnInsert: {
          agentName: app.agentName,
          podId: podObjectId,
          instanceId: 'default',
          installedBy: new mongoose.Types.ObjectId(INSTALLED_BY_USER_ID),
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
  } catch (err: unknown) {
    console.error(
      `[native-seed]   failed to upsert installation for ${appLabel}:`,
      (err as { message?: string })?.message || err,
    );
    return;
  }

  // What this just wrote comes back on a failed read too: nothing else re-checks
  // an active row, so an unread identity can't be left running.
  const heldAfterWrite = await holdsToken().catch((err: unknown) => {
    console.error(`[native-seed]   could not re-read ${appLabel}:`, (err as { message?: string })?.message || err);
    return true;
  });
  if (heldAfterWrite) {
    await takeBackInstallation(installKey, previousRow);
    logSkip();
    return;
  }

  // 5. Ensure the agent user is a plain-ObjectId member of the demo pod.
  //    Pod.members MUST be a flat ObjectId array (invariant from
  //    CLAUDE.md) — `pod.save()` validates before write.
  try {
    const agentIdStr = String(agentUser._id);
    const alreadyMember = (demoPod.members || []).some(
      (m: unknown) => String(m) === agentIdStr,
    );
    if (!alreadyMember) {
      demoPod.members.push(agentUser._id);
      await demoPod.save();
      console.log(`[native-seed]   added ${appLabel} to demo pod members`);
    }
  } catch (err: unknown) {
    console.warn(
      `[native-seed]   pod membership update failed for ${appLabel}:`,
      (err as { message?: string })?.message || err,
    );
    // non-fatal
  }

  console.log(`[native-seed]   ${appLabel} ready`);
}

// CJS compat so `require('./scripts/seed-native-agents').seedNativeAgents(...)`
// works the same as the rest of the backend.
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = {
  seedNativeAgents,
  buildInstallationConfig,
  buildRegistryManifest,
  MANIFEST_CONFIG_KEYS,
  INSTALL_TIME_ONLY_CONFIG_KEYS,
};
