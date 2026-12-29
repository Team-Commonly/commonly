/**
 * Bring back every agent the old nightly job marked `stale` for being quiet.
 * An agent also comes back by itself when its key next calls. This is for the
 * ones that wait to be called.
 *
 * Dry run is the default and prints counts:
 *   npm run revive:stale-installations
 * Apply:
 *   npm run revive:stale-installations -- --apply
 *
 * The rules are services/quietInstallationService.ts, plus one here: an agent
 * that calls with a key must hold one that still works. An agent whose key was
 * revoked or has expired stays stale. One that runs in our own process needs none.
 */
/* eslint-disable no-console, no-await-in-loop */
import mongoose from 'mongoose';
import AgentCredential from '../models/AgentCredential';
import { AgentInstallation } from '../models/AgentRegistry';
import User from '../models/User';
import AgentIdentityService from '../services/agentIdentityService';
import { installationIdentityFilter } from '../services/agentInstallationIdentity';
import { configRunsInProcess } from '../services/hostedEngine';
import { makersItAnswersTo, reviveInstallations, wakeableAgent } from '../services/quietInstallationService';
import { runtimeCredentialRefusalReason } from '../services/runtimeCredentialGate';

export type ReviveStaleResult = {
  apply: boolean;
  stale: number;
  revivable: number;
  revived: number;
  leftWithoutKey: number;
  leftByRule: number;
};

type HeldKey = { tokenHash?: string; expiresAt?: Date | null };

/** Whether one of the agent's keys would get in now and wake it, by the rules agentRuntimeAuth applies. */
const holdsWorkingKey = async (agentName: string, instanceId: string, owner?: string): Promise<boolean> => {
  const username = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(agentName), instanceId);
  const agentUser = await User.findOne({ username, isBot: true })
    .select('agentRuntimeTokens').lean<{ _id: unknown; agentRuntimeTokens?: HeldKey[] } | null>();
  const rows = await AgentInstallation.find(installationIdentityFilter(agentName, instanceId))
    .select('runtimeTokens').lean<Array<{ runtimeTokens?: HeldKey[] }>>();
  const keys = [...(agentUser?.agentRuntimeTokens || []), ...rows.flatMap((row) => row.runtimeTokens || [])];
  // A key can be stored on both, and only one copy may carry its expiry.
  const expired = new Set(keys.filter((key) => key.expiresAt && new Date(key.expiresAt) < new Date()).map((key) => key.tokenHash));
  for (const tokenHash of new Set(keys.map((key) => key.tokenHash))) {
    if (tokenHash && !expired.has(tokenHash)) {
      const credential = await AgentCredential.findOne({ tokenHash });
      if (!credential) return true;
      const maker = String(credential.ownerUserId);
      if (!await runtimeCredentialRefusalReason(credential)
        // On record under the agent itself: no maker on record (reviveInstallations).
        && (!owner || maker === String(agentUser?._id)
          || (await makersItAnswersTo(agentName, instanceId, owner, [maker])).has(maker))) return true;
    }
  }
  return false;
};

export const reviveStaleInstallations = async (options: { apply?: boolean } = {}): Promise<ReviveStaleResult> => {
  const apply = options.apply === true;
  const identities = await AgentInstallation.aggregate<{
    _id: { agentName: string; instanceId: string }; configs: unknown[];
  }>([
    { $match: { status: 'stale' } },
    {
      $group: {
        _id: { agentName: '$agentName', instanceId: { $ifNull: ['$instanceId', 'default'] } },
        configs: { $push: { $ifNull: ['$config', {}] } },
      },
    },
  ]);
  const result: ReviveStaleResult = {
    apply, stale: 0, revivable: 0, revived: 0, leftWithoutKey: 0, leftByRule: 0,
  };
  for (const { _id: { agentName, instanceId }, configs } of identities) {
    result.stale += configs.length;
    const quiet = await wakeableAgent(agentName, instanceId);
    // Only the rows that may wake say whether the agent needs a key.
    const asked = quiet ? quiet.rows.map((row) => row.config) : configs;
    if (!asked.every(configRunsInProcess) && !await holdsWorkingKey(agentName, instanceId, quiet?.owner)) {
      result.leftWithoutKey += asked.length;
      result.leftByRule += configs.length - asked.length;
    } else {
      const revivable = quiet?.rows.length ?? 0;
      result.revivable += revivable;
      result.leftByRule += configs.length - revivable;
      if (apply && revivable) result.revived += await reviveInstallations(agentName, instanceId);
    }
  }
  return result;
};

export const main = async (): Promise<void> => {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const result = await reviveStaleInstallations({ apply: process.argv.includes('--apply') });
    console.log(JSON.stringify(result, null, 2));
    if (!result.apply) console.log('DRY RUN: nothing was changed. Re-run with --apply.');
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error('revive-stale-installations failed:', error);
    process.exit(1);
  });
}
