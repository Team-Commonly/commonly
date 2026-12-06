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
 * The mode is read before the write and again after it. A mode change that
 * lands between the two has run its own cleanup before this write, so it
 * can't see this record; the second read sees the change and does that
 * cleanup here. A change after the second read cleans up after this write
 * itself. Either way, a report that read `files` never leaves paths behind a
 * narrowing, or a record behind `off`.
 */
const recordWorkReport = async (
  res: Response, agentUserId: unknown, machineId: unknown, body: Record<string, any>, now: Date,
): Promise<Response> => {
  const instanceId = typeof body.instanceId === 'string' && body.instanceId ? body.instanceId : 'default';
  const mode = await workSharingForReport(body.agentName, instanceId, body.podId);
  if (!mode) return res.status(403).json({ code: 'work_report_refused' });
  const report = body.work === null ? null : normalizeWorkReport(body.work);
  const filter = { agentUserId };
  if (!report) {
    await AgentRuntimeObservation.updateOne(filter, {
      $set: { machineId, lastSeenAt: now }, $unset: { work: 1 }, $setOnInsert: { connectedAt: now },
    }, { upsert: true });
    return body.work === null ? res.json({ recorded: true }) : res.status(400).json({ code: 'invalid_work_report' });
  }
  const { paths, pathsTruncated, ...rest } = report;
  await AgentRuntimeObservation.updateOne(filter, {
    $set: {
      machineId,
      lastSeenAt: now,
      work: {
        ...rest, ...(mode === 'files' ? { paths, pathsTruncated } : {}), podId: body.podId, machineId, receivedAt: now,
      },
    },
    $setOnInsert: { connectedAt: now },
  }, { upsert: true });
  const after = await workSharingForReport(body.agentName, instanceId, body.podId);
  if (after !== mode && after !== 'files') {
    // Only this report's record: a newer one may have landed since.
    await AgentRuntimeObservation.updateOne(
      // $eq: podId was checked as an ObjectId string above; this says so to the query too.
      { agentUserId, 'work.receivedAt': now, 'work.podId': { $eq: body.podId } },
      after ? { $unset: { 'work.paths': 1, 'work.pathsTruncated': 1 } } : { $unset: { work: 1 } },
    );
  }
  return res.json({ recorded: true });
};
