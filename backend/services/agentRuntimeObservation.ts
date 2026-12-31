import { Request, Response } from 'express';
import mongoose from 'mongoose';
import AgentRuntimeObservation, { SPAWN_FAILURE_REASONS } from '../models/AgentRuntimeObservation';
import { OWNER_FIX_FAILURE_REASONS, turnNeverStarted } from '../config/spawnFailureReasons';
import { machineRunnerContext } from './agentProviderKey';
import { noteTurnNeverStarted } from './oneMessageAtATime';
import { normalizeWorkReport, workSharingForReport, workSnapshotOf } from './agentWorkState';
import { AgentInstallation } from '../models/AgentRegistry';

import { WALKED_HARNESSES } from './runtimeInventory';
const scalar = (value: unknown, max = 256): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= max
  && !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

export const recordRuntimeObservation = async (req: Request, res: Response): Promise<Response> => {
  const target = await machineRunnerContext(req);
  if (!target) return res.status(403).json({ code: 'machine_runner_required' });
  const machineId = target.bot.botMetadata!.machineId;
  const body = req.body;
  const fields = ['agentName', 'instanceId', 'event', 'harness', 'version', 'model', 'effort', 'outcome', 'reason', 'at'];
  // ADR-038: a `work` event names its pod and carries the report (or null).
  const workFields = ['agentName', 'instanceId', 'event', 'podId', 'work', 'at'];
  const isWork = body?.event === 'work';
  if (!body || !['connected', 'spawn', 'settled', 'work'].includes(body.event)
    || Object.keys(body).some((key) => !(isWork ? workFields : fields).includes(key))
    || (isWork && (typeof body.podId !== 'string' || !mongoose.isValidObjectId(body.podId) || !('work' in body)))
    || (body.at !== undefined && (typeof body.at !== 'string' || body.at.length > 40
      || !Number.isFinite(new Date(body.at).getTime())))
    || (body.outcome !== undefined && (body.event !== 'settled' || !['completed', 'failed'].includes(body.outcome)))
    || (body.reason !== undefined && (body.outcome !== 'failed'
      || !(SPAWN_FAILURE_REASONS as readonly string[]).includes(body.reason)))
    || (body.event === 'spawn' && (!WALKED_HARNESSES.includes(body.harness)
      || ![body.version, body.model, body.effort].every((value) => value === null || scalar(value))))) {
    return res.status(400).json({ code: 'invalid_runner_observation' });
  }
  const now = new Date();
  if (isWork) return recordWorkReport(res, target.bot._id, machineId, body, now);
  const set: Record<string, unknown> = { machineId, lastSeenAt: now };
  if (body.event === 'connected') Object.assign(set, { connectedAt: now, turnRunning: false });
  if (body.event === 'spawn') Object.assign(set, {
    turnRunning: true, lastSpawnOutcome: null, lastSpawnFailure: null,
    lastSpawn: { harness: body.harness, version: body.version, model: body.model, effort: body.effort,
      at: body.at ? new Date(body.at) : now },
  });
  if (body.event === 'settled') Object.assign(set, { turnRunning: false, lastTurnAt: now,
    ...(body.outcome ? { lastSpawnOutcome: body.outcome, lastSpawnFailure: body.reason || null } : {}),
    ...(body.outcome === 'completed' ? { lastCompletedAt: now } : {}) });
  await AgentRuntimeObservation.updateOne({ agentUserId: target.bot._id }, {
    $set: set,
    // A new wrapper process starts with no work record (ADR-038 §3).
    ...(body.event === 'connected' ? { $unset: { work: 1 } } : { $setOnInsert: { connectedAt: now } }),
  }, { upsert: true });
  if (body.event === 'settled' && body.outcome === 'failed' && OWNER_FIX_FAILURE_REASONS.includes(body.reason)) {
    // F783: tell the owner outside the app; never on the runner's path, so
    // even a load failure lands in the catch, not the observation's answer.
    const agentUserId = target.bot._id;
    Promise.resolve()
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      .then(() => require('./agentDownNoticeService').noteAgentSignedOut({ agentUserId, reason: body.reason }))
      .catch((error: Error) => console.warn('[agent-down] owner notice failed:', error.message));
  }
  if (body.event === 'settled' && turnNeverStarted(body)) {
    // F873: known before this answers, so the next poll gets one message.
    const agentUserId = target.bot._id;
    await noteTurnNeverStarted(agentUserId, now);
    // Then tell the person who wrote, off the runner's path as above. This report
    // has no failure facts, so it counts only when the CLI names the cause.
    Promise.resolve()
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      .then(() => require('./turnNotStartedLineService').noteTurnNotStarted({ agentUserId, report: body, olderCli: false }))
      .catch((error: Error) => console.warn('[turn-not-started] notice failed:', error.message));
  }
  return res.json({ recorded: true });
};

/**
 * ADR-038 §2-4: one `work` report. It lands only for a pod the agent is
 * installed in, whose owner turned sharing on, and that carries work (private,
 * not a DM): an unconfined seat can read the daemon credential and forge one,
 * so these checks are what keep a forgery to things about the agent itself, in
 * a pod its owner opened. `work: null` (no repo found) clears the record, and
 * so does a report the normalizer drops, so a stale record never outlives a
 * bad one. Under `branch`, paths are never stored. The record carries the
 * computer that sent it, so a move to another computer hides it.
 *
 * The record carries the consent it was written under (`grantId`), and the
 * pod read shows it only while that consent stands, so a record never shows
 * past a change of mode. The consent is read again after the write too: a
 * change that lands between the two reads ran its own cleanup before this
 * record existed, so the second read sees the new grant and removes this
 * record here, by this write's own id. A change after the second read cleans
 * up after this write itself.
 *
 * A report that read an older consent can still arrive after one that read
 * the newer consent. So the write itself keeps a record written under a
 * later consent of the same installation (a higher revision, which the
 * consent write takes by $inc, so no clock decides it), and that report
 * answers `recorded: false`. The same consent always replaces: the later
 * report wins, and so does a report for another pod.
 *
 * A stored record for this pod from another installation row is replaced only
 * once that row's consent can never stand again: the row is gone, uninstalled
 * (a return resets consent), or under another grant. A grant never comes back,
 * and a pod holds one row per agent. A paused, failed or stale row can be set
 * active again with its grant, so it still counts. While it does, that row is
 * the one installed, so this report's row was replaced and the report is
 * refused.
 */
const recordWorkReport = async (
  res: Response, agentUserId: mongoose.Types.ObjectId, machineId: unknown, body: Record<string, any>, now: Date,
): Promise<Response> => {
  const instanceId = typeof body.instanceId === 'string' && body.instanceId ? body.instanceId : 'default';
  const consent = await workSharingForReport(body.agentName, instanceId, body.podId);
  if (!consent) return res.status(403).json({ code: 'work_report_refused' });
  const report = body.work === null ? null : normalizeWorkReport(body.work);
  const filter = { agentUserId };
  const grantId = consent.grantId ? new mongoose.Types.ObjectId(consent.grantId) : null;
  const podId = new mongoose.Types.ObjectId(String(body.podId));
  const installationId = new mongoose.Types.ObjectId(consent.installationId);
  const { revision } = consent;
  type Work = {
    podId?: unknown; installationId?: mongoose.Types.ObjectId; grantId?: mongoose.Types.ObjectId | null; revision?: unknown;
    writeId?: unknown;
  };
  type Stored = { work?: Work } | null;
  // The stored record is from this installation (so this pod), under another
  // consent with a higher revision than the one this report read. A record
  // for another pod, or from before revisions, is replaced (the latest report
  // wins, ADR-038 §7).
  const sameRowNewer = (work: Work) => String(work.installationId) === String(installationId)
    && String(work.grantId ?? '') !== String(grantId ?? '')
    && (Number(work.revision) || 0) > revision;
  const otherRow = (work: Work) => String(work.podId) === String(podId)
    && Boolean(work.installationId) && String(work.installationId) !== String(installationId);
  // A pipeline update stores its values as given, so every value from the
  // report goes in through $literal and a string can't be read as a field.
  const write = (work: unknown, replaceable: unknown) => AgentRuntimeObservation.findOneAndUpdate(filter, [{
    $set: {
      machineId: { $literal: machineId },
      lastSeenAt: now,
      connectedAt: { $ifNull: ['$connectedAt', now] },
      // A pipeline write applies no schema defaults or createdAt on insert.
      createdAt: { $ifNull: ['$createdAt', now] },
      // Evaluated inside the write, so nothing lands in between: it keeps a
      // newer record of this row, and any record of another row in this pod
      // except the one found below to be from a consent that no longer stands.
      work: {
        $cond: [{
          $or: [
            {
              $and: [
                { $eq: ['$work.installationId', installationId] },
                { $ne: [{ $ifNull: ['$work.grantId', null] }, grantId] },
                { $gt: [{ $ifNull: ['$work.revision', 0] }, revision] },
              ],
            },
            {
              $and: [
                { $eq: ['$work.podId', podId] },
                { $ne: [{ $ifNull: ['$work.installationId', null] }, null] },
                { $ne: ['$work.installationId', installationId] },
                { $ne: [{ $ifNull: ['$work.writeId', null] }, { $literal: replaceable }] },
              ],
            },
          ],
        }, '$work', work],
      },
    },
  }], {
    upsert: true, returnDocument: 'before', projection: { work: 1 }, updatePipeline: true,
  }).lean() as Promise<Stored>;
  // True when the write landed. A record of another row in this pod that
  // landed after the look below is looked at again.
  const land = async (work: unknown): Promise<boolean> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const stored = (await AgentRuntimeObservation.findOne(filter).select('work').lean() as Stored)?.work;
      let replaceable: unknown = null;
      if (stored && otherRow(stored)) {
        // eslint-disable-next-line no-await-in-loop
        // Not only active: install() sets a paused row active again, consent kept.
        const stands = await AgentInstallation.exists({
          _id: stored.installationId, status: { $ne: 'uninstalled' }, 'workSharing.grantId': stored.grantId ?? null,
        });
        if (stands) return false;
        replaceable = stored.writeId ?? null;
      }
      // eslint-disable-next-line no-await-in-loop
      const kept = (await write(work, replaceable))?.work;
      if (!kept) return true;
      if (sameRowNewer(kept)) return false;
      if (!otherRow(kept) || String(kept.writeId ?? '') === String(replaceable ?? '')) return true;
    }
    return false;
  };
  // F765 (ADR-038 §8): the first report after a hand-back is that hand-back's
  // snapshot, if it is under the grant the hand-back was filed under. A
  // report that finds no repo stores none and ends the wait. A failure here
  // never fails the report; the hand-back keeps waiting until its window ends.
  const fillHandBackSnapshots = async (work: Parameters<typeof workSnapshotOf>[0] | null) => {
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const handBacks = require('../repositories/handBackRepository');
      await handBacks.fillWorkSnapshots({
        agentUserId: String(agentUserId),
        podId: String(body.podId),
        grantId: consent.grantId,
        now,
        snapshot: work ? workSnapshotOf(work, consent.mode, now) : null,
        installationId: consent.installationId,
        generation: consent.generation,
        giver: consent.giver,
      });
    } catch (error) {
      console.warn('[work] hand-back snapshot not stored:', (error as Error).message);
    }
  };
  if (!report) {
    // A clear that a newer record from the same row refused stored nothing.
    const cleared = await land('$$REMOVE');
    if (body.work === null) await fillHandBackSnapshots(null);
    return body.work === null ? res.json({ recorded: cleared }) : res.status(400).json({ code: 'invalid_work_report' });
  }
  // `committedRead` is only for a hand-back's snapshot (ADR-038 §8): the live
  // record keeps the fields it always had.
  const {
    paths, pathsTruncated, committedRead: _snapshotOnly, ...rest
  } = report;
  const writeId = new mongoose.Types.ObjectId();
  const record = Object.fromEntries(Object.entries({
    ...rest,
    ...(consent.mode === 'files' ? { paths, pathsTruncated } : {}),
    podId,
    machineId,
    receivedAt: now,
    grantId,
    installationId,
    revision,
    writeId,
  }).filter(([, value]) => value !== undefined));
  if (!await land({ $literal: record })) return res.json({ recorded: false });
  const after = await workSharingForReport(body.agentName, instanceId, body.podId);
  if (!after || after.grantId !== consent.grantId) {
    // Only this write's record: a newer report's may have replaced it since.
    await AgentRuntimeObservation.updateOne({ agentUserId, 'work.writeId': writeId }, { $unset: { work: 1 } });
  } else {
    await fillHandBackSnapshots(report);
  }
  return res.json({ recorded: true });
};
