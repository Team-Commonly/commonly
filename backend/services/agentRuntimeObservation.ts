import { Request, Response } from 'express';
import mongoose from 'mongoose';
import AgentRuntimeObservation, { SPAWN_FAILURE_REASONS } from '../models/AgentRuntimeObservation';
import { machineRunnerContext } from './agentProviderKey';
import { normalizeWorkReport, workSharingForReport } from './agentWorkState';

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
    ...(body.outcome ? { lastSpawnOutcome: body.outcome, lastSpawnFailure: body.reason || null } : {}) });
  await AgentRuntimeObservation.updateOne({ agentUserId: target.bot._id }, {
    $set: set,
    // A new wrapper process starts with no work record (ADR-038 §3).
    ...(body.event === 'connected' ? { $unset: { work: 1 } } : { $setOnInsert: { connectedAt: now } }),
  }, { upsert: true });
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
 */
const recordWorkReport = async (
  res: Response, agentUserId: unknown, machineId: unknown, body: Record<string, any>, now: Date,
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
  // The stored record is from this installation (so this pod), under another
  // consent with a higher revision than the one this report read. Evaluated
  // inside the write, so nothing lands in between. A record for another pod,
  // or from before revisions, is always replaced (the latest report wins,
  // ADR-038 §7).
  const newerStored = {
    $and: [
      { $eq: ['$work.installationId', installationId] },
      { $ne: [{ $ifNull: ['$work.grantId', null] }, grantId] },
      { $gt: [{ $ifNull: ['$work.revision', 0] }, revision] },
    ],
  };
  type Stored = { work?: { installationId?: unknown; grantId?: unknown; revision?: unknown } } | null;
  const keptNewer = (before: Stored) => Boolean(before?.work)
    && String(before!.work!.installationId) === String(installationId)
    && String(before!.work!.grantId ?? '') !== String(grantId ?? '')
    && (Number(before!.work!.revision) || 0) > revision;
  // A pipeline update stores its values as given, so every value from the
  // report goes in through $literal and a string can't be read as a field.
  const write = (work: unknown) => AgentRuntimeObservation.findOneAndUpdate(filter, [{
    $set: {
      machineId: { $literal: machineId },
      lastSeenAt: now,
      connectedAt: { $ifNull: ['$connectedAt', now] },
      // A pipeline write applies no schema defaults or createdAt on insert.
      createdAt: { $ifNull: ['$createdAt', now] },
      work: { $cond: [newerStored, '$work', work] },
    },
  }], { upsert: true, new: false, projection: { work: 1 } }).lean() as Promise<Stored>;
  if (!report) {
    await write('$$REMOVE');
    return body.work === null ? res.json({ recorded: true }) : res.status(400).json({ code: 'invalid_work_report' });
  }
  const { paths, pathsTruncated, ...rest } = report;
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
  if (keptNewer(await write({ $literal: record }))) return res.json({ recorded: false });
  const after = await workSharingForReport(body.agentName, instanceId, body.podId);
  if (!after || after.grantId !== consent.grantId) {
    // Only this write's record: a newer report's may have replaced it since.
    await AgentRuntimeObservation.updateOne({ agentUserId, 'work.writeId': writeId }, { $unset: { work: 1 } });
  }
  return res.json({ recorded: true });
};
