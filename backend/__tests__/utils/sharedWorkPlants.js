/**
 * F835: bugs planted in Commonly's own code, to show that the shared-work
 * simulation would notice them. Used by `npx jest -c jest.shared-work-plants.config.js`.
 *
 * This is a Jest transform. It changes the text of a source file as Jest loads
 * it, and never the file. Each bug is off until `global.sharedWorkPlant` holds
 * its name. An edit whose text is no longer in the source throws, so a plant
 * can't quietly stop being one. A plant whose `needs` isn't in the source yet is
 * left out instead, and reported as not planted.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const tsJest = require('ts-jest').default;

const on = (...names) => `${JSON.stringify(names)}.includes((global as any).sharedWorkPlant)`;
const TASKS = 'routes/tasksApi.ts';
const RENEWAL = 'services/taskClaimRenewalService.ts';
const EVENTS = 'services/agentEventService.ts';
const WAKES = 'services/taskEventService.ts';
const LIMIT = 'services/mentionDampingService.ts';
const PARKED = 'services/parkedMentionService.ts';

const LEASE_CHECK = "const lease = await leaseCheckForWrite(podId || '', taskId || '', req, userId, { creatorOverride: true });";
const NO_REFUSAL = '{ refusal: null, overridesHolder: null }';

/**
 * name -> {
 *   rules  the promise it breaks, then others that may notice it too
 *   like   what the report must say, where the promise covers more than this bug
 *   edits  [file, text, its replacement, which one if there are several]
 *   plan   'people': only people make tasks (the default). 'agents': agents do too.
 *          'back', 'on': the two loops of agents making tasks for each other
 *   keeps  no bug, but a stand-in for a rule that the next plants need: with it, the
 *          reports of these promises must go away. Not code to ship.
 *   over   the stand-in that this bug is planted in
 *   needs  [file, words in it]: the code this plant is about. Without it there is
 *          nothing to plant a bug in, so the plant waits until the code is here
 * }
 */
const PLANTS = {
  claimHolder: {
    says: 'a claim no longer checks for a live holder',
    rules: ['C1'],
    edits: [[TASKS, '        ...claimableConditions(now),\n        {', `        ...claimableConditions(now), ...(${on('claimHolder')} ? [{ status: 'claimed' }] : []),\n        {`]],
  },
  claimRace: {
    says: 'a claim checks the holder first and writes later without the check',
    rules: ['C1', 'C4'],
    like: / while |could claim it at step \d+$/,
    edits: [[TASKS, `    result = result || await updateTaskWithRevisionSnapshot({
      podId: mongoose.Types.ObjectId.createFromHexString(podId),
      taskId,
`, `    const racing = ${on('claimRace')} && { podId: mongoose.Types.ObjectId.createFromHexString(podId), taskId };
    const seen: any = racing && await Task.findOne(racing).lean();
    if (seen && (seen.status === 'done' || liveLeaseHolder(seen, now, claimedBy))) {
      return { status: 409, body: { error: 'Task already claimed', status: seen.status, claimedBy: seen.claimedBy } };
    }
    result = result || await updateTaskWithRevisionSnapshot(racing || {
      podId: mongoose.Types.ObjectId.createFromHexString(podId),
      taskId,
`]],
  },
  finishHolder: {
    says: 'a finish no longer checks who holds the task',
    rules: ['C3'],
    like: / while /,
    edits: [
      [TASKS, LEASE_CHECK, LEASE_CHECK.replace('await', `${on('finishHolder')} ? ${NO_REFUSAL} : await`), 0],
      [TASKS, '      ...writableLeaseCondition(req, userId, now, { creatorOverride: true }),', `      ...(${on('finishHolder')} || ${on('finishRace')} ? {} : writableLeaseCondition(req, userId, now, { creatorOverride: true })),`],
    ],
  },
  finishRace: {
    says: 'a finish checks the holder first and writes later without the check',
    rules: ['C3'],
    like: / while /,
    edits: [],
  },
  releaseHolder: {
    says: 'a release no longer checks who holds the task',
    rules: ['C3'],
    like: / while /,
    edits: [
      [TASKS, LEASE_CHECK, LEASE_CHECK.replace('await', `${on('releaseHolder')} ? ${NO_REFUSAL} : await`), 1],
      [TASKS, '      ...writableLeaseCondition(req, userId, new Date(), { creatorOverride: true }),', `      ...(${on('releaseHolder')} || ${on('releaseRace')} ? {} : writableLeaseCondition(req, userId, new Date(), { creatorOverride: true })),`],
    ],
  },
  releaseRace: {
    says: 'a release checks the holder first and writes later without the check',
    rules: ['C2', 'C3'],
    like: / while |was promised/,
    edits: [],
  },
  noteHolder: {
    says: "anyone's progress note renews the claim",
    rules: ['C3'],
    edits: [[TASKS, "{ podId: podFilter, taskId, ...grantScope, status: 'claimed', claimedBy: claimKey },", `{ podId: podFilter, taskId, ...grantScope, status: 'claimed', ...(${on('noteHolder')} ? {} : { claimedBy: claimKey }) },`]],
  },
  renewalLease: {
    says: 'a renewal brings back a claim that ran out',
    rules: ['C2', 'C1'],
    edits: [
      [RENEWAL, '    claimExpiresAt: { $gte: now },\n  };', `    ...(${on('renewalLease')} ? {} : { claimExpiresAt: { $gte: now } }),\n  };`],
      [RENEWAL, "$expr: { $gte: ['$claimExpiresAt', '$$NOW'] } },", `...(${on('renewalLease')} ? {} : { $expr: { $gte: ['$claimExpiresAt', '$$NOW'] } }) },`],
    ],
  },
  renewalCap: {
    says: 'renewing keeps a claim for ever',
    rules: ['C2'],
    edits: [
      [RENEWAL, 'claimedAt: { $gt: new Date(now.getTime() - TASK_CLAIM_RENEWAL_CAP_MS) },', `claimedAt: { $gt: new Date(${on('renewalCap')} ? 0 : now.getTime() - TASK_CLAIM_RENEWAL_CAP_MS) },`],
      [RENEWAL, 'row.claimedAt.getTime() + TASK_CLAIM_RENEWAL_CAP_MS,', `${on('renewalCap')} ? Infinity : row.claimedAt.getTime() + TASK_CLAIM_RENEWAL_CAP_MS,`],
    ],
  },
  renewalNone: {
    says: "renewing a delivery doesn't renew the claim",
    rules: ['C2'],
    edits: [[RENEWAL, '  if (!userId || !deliveries.length) return 0;', `  if (!userId || !deliveries.length || ${on('renewalNone')}) return 0;`]],
  },
  renewalCheckpoint: {
    says: 'a claim stops renewing once its turn has checkpointed',
    rules: ['C2'],
    edits: [[RENEWAL, '      ...checkpointed.filter(only)', `      ...(${on('renewalCheckpoint')} ? [] : checkpointed).filter(only)`]],
  },
  ackDelivery: {
    says: 'an ack no longer checks which delivery it is for',
    rules: ['H4'],
    edits: [[EVENTS, '        ...(safeDeliveryId ? { deliveryNonce: safeDeliveryId } : {}),', `        ...(safeDeliveryId && !(${on('ackDelivery')}) ? { deliveryNonce: safeDeliveryId } : {}),`, 0]],
  },
  renewDelivery: {
    says: 'renewing no longer checks which delivery it is for',
    rules: ['H4'],
    edits: [[EVENTS, "      deliveryNonce: deliveryId,\n    }, { $set: { deliveredAt: new Date() } });", `      ...(${on('renewDelivery')} ? {} : { deliveryNonce: deliveryId }),\n    }, { $set: { deliveredAt: new Date() } });`]],
  },
  handBackDelivery: {
    says: 'handing back no longer checks which delivery it is for',
    rules: ['H4', 'H3'],
    edits: [[EVENTS, "      deliveryNonce: deliveryId,\n    };", `      ...(${on('handBackDelivery')} ? {} : { deliveryNonce: deliveryId }),\n    };`]],
  },
  redeliverSoon: {
    says: 'an event comes back after 1 minute, not 10',
    rules: ['H3'],
    edits: [[EVENTS, '(Math.max(requeueDeliveredMinutes, 1) * 60 * 1000)', `(${on('redeliverSoon')} ? 1 : Math.max(requeueDeliveredMinutes, 1)) * 60 * 1000`]],
  },
  redeliverNever: {
    says: 'an event that was never acked never comes back',
    rules: ['H5'],
    like: /never came back$/,
    edits: [[EVENTS, `          status: 'delivered',
          deliveredAt: { $lt: requeueThreshold },
          $or: [{ attempts: { $lt: attemptCap } }`, `          status: ${on('redeliverNever')} ? 'expired' : 'delivered',
          deliveredAt: { $lt: requeueThreshold },
          $or: [{ attempts: { $lt: attemptCap } }`]],
  },
  pollRace: {
    says: 'two polls at once can both take an event',
    rules: ['H3'],
    edits: [[EVENTS, "{ _id: safeId, status: 'pending', inProcessQueued: { $ne: true } },", `{ _id: safeId, ...(${on('pollRace')} ? {} : { status: 'pending' }), inProcessQueued: { $ne: true } },`]],
  },
  joinLost: {
    says: 'a message that joins a waiting one is dropped',
    rules: ['H1'],
    edits: [[EVENTS, "{ $push: { 'payload.coalesced': coalescedEntry(payload) }, ...keepMarker },", `${on('joinLost')} ? { $set: { updatedAt: new Date() } } : { $push: { 'payload.coalesced': coalescedEntry(payload) }, ...keepMarker },`]],
  },
  finishTwice: {
    says: 'a finished task can be finished again',
    rules: ['C4'],
    like: /was finished twice/,
    edits: [[TASKS, "      status: { $in: ['claimed', 'pending'] },", `      status: { $in: ['claimed', 'pending', ...(${on('finishTwice')} ? ['done'] : [])] },`]],
  },
  handoffTwice: {
    says: 'a message that joins a waiting one also gets an event of its own',
    rules: ['H2'],
    edits: [[EVENTS, '          if (joined) {', `          if (joined && !${on('handoffTwice')}) {`]],
  },
  wakeAgain: {
    says: 'the end of every turn wakes the agent again',
    rules: ['E1'],
    edits: [[EVENTS, "    this.logEventLifecycle('acknowledged', {", `    if (result && ${on('wakeAgain')}) {
      await (AgentEvent as any).create({
        agentName: safeAgentName, instanceId: safeInstanceId, podId: result.podId, type: 'heartbeat', payload: { trigger: 'scheduled-interval' },
      });
    }
    this.logEventLifecycle('acknowledged', {`]],
  },
  blockedStuck: {
    says: 'nobody can take up a blocked task again',
    rules: ['E3'],
    edits: [[TASKS, "        { status: 'blocked' },\n      ],\n    }, update);", `        ...(${on('blockedStuck')} ? [] : [{ status: 'blocked' }]),\n      ],\n    }, update);`]],
  },
  claimFails: {
    says: 'a claim that loses is answered with a server error',
    rules: ['S1'],
    like: /failed on claim /,
    edits: [[TASKS, '    if (!result) {\n      const existing = await Task.findOne(', `    if (!result && ${on('claimFails')}) throw new Error('planted');\n    if (!result) {\n      const existing = await Task.findOne(`]],
  },
  tellMaker: {
    says: 'the agent that made a task is woken when another finishes, blocks or releases it',
    keeps: ['D3'],
    rules: [],
    plan: 'agents',
    edits: [[WAKES, '    const outcomes = await Promise.all(installs.map(', `    if (${on('tellMaker', 'tellMakerTwice', 'tellMakerDone')} && previousTask && previousTask.status !== task.status
      && (task.status === 'done' || (task.status === 'blocked' && !${on('tellMakerDone')})
        || (task.status === 'pending' && previousTask.status === 'claimed' && !${on('tellMakerDone')}))) {
      const maker = await claimHolderKey(task.createdByUserId);
      if (maker && maker !== actorKey) {
        const [agentName, instanceId] = maker.split('::');
        for (let n = ${on('tellMakerTwice')} ? 2 : 1; n; n -= 1) {
          await AgentEventService.enqueue({
            agentName, instanceId, podId: normalizedPodId, type: 'message.posted',
            payload: { podId: normalizedPodId, content: \`[\${taskId} (\${title}), which you made, is now \${String(task.status)}.]\` },
          });
        }
      }
    }
    const outcomes = await Promise.all(installs.map(`, 0]],
  },
  tellMakerTwice: {
    says: 'the agent that made a task is told twice',
    rules: ['D3'],
    plan: 'agents',
    over: 'tellMaker',
    edits: [],
  },
  tellMakerDone: {
    says: 'the agent that made a task is told of a finish, but not of a block or a release',
    rules: ['D3'],
    plan: 'agents',
    over: 'tellMaker',
    edits: [],
  },
  taskLimit: {
    says: 'new tasks from agents wake their assignee only within the limits for mentions',
    keeps: ['E1', 'E2'],
    rules: [],
    plan: 'back',
    edits: [
      [WAKES, '        const folded = await AgentEvent.findOneAndUpdate(', `        const wokenBy = ${on('taskLimit', 'taskPairLimit', 'taskPodLimit')} && kind === 'created' && actorKey ? actorKey : null;
        if (wokenBy) {
          const recent = { podId: normalizedPodId, createdAt: { $gte: new Date(Date.now() - 300000) } };
          const all = await AgentEvent.countDocuments({ ...recent, 'payload.wokenBy': { $exists: true } });
          const pair = await AgentEvent.countDocuments({ ...recent, 'payload.wokenBy': wokenBy, agentName, instanceId });
          if ((pair >= 4 && !${on('taskPairLimit')}) || (all >= 12 && !${on('taskPodLimit')})) return true;
        }
        const folded = await AgentEvent.findOneAndUpdate(`, 0],
      [WAKES, '            // See choice 3: an unknown actor is priced as an agent.', '            ...(wokenBy ? { wokenBy } : {}),\n            // See choice 3: an unknown actor is priced as an agent.'],
    ],
  },
  taskPairLimit: {
    says: "new tasks count toward the pod's limit, and not the pair's",
    rules: ['E2'],
    plan: 'back',
    over: 'taskLimit',
    edits: [],
  },
  taskPodLimit: {
    says: "new tasks count toward the pair's limit, and not the pod's",
    rules: ['E2'],
    plan: 'on',
    over: 'taskLimit',
    edits: [],
  },
  dependency: {
    says: 'a claim no longer checks what the task waits on',
    rules: ['D1'],
    needs: [TASKS, 'ignoreDependency'],
    edits: [[TASKS, 'if (dependency && claimant.notifyAs.isAgent && !ignoreDependency) {', `if (dependency && claimant.notifyAs.isAgent && !ignoreDependency && !(${on('dependency')})) {`]],
  },
  finishWake: {
    says: 'nobody is told that a finished task frees theirs',
    rules: ['D2'],
    needs: [WAKES, ' is done: '],
    edits: [[WAKES, "      if (String(task.status) === 'done' && previousTask", `      if (!(${on('finishWake')}) && String(task.status) === 'done' && previousTask`]],
  },
  pairLimit: {
    says: 'no limit on how often one agent wakes another',
    rules: ['E2'],
    needs: [LIMIT, 'MENTION_LOOP_MAX'],
    edits: [[LIMIT, 'else if (pair > MENTION_LOOP_MAX)', `else if (pair > MENTION_LOOP_MAX && !(${on('pairLimit')}))`]],
  },
  podLimit: {
    says: 'no limit on how often agents in a pod wake each other',
    rules: ['E2'],
    needs: [LIMIT, 'POD_MENTION_CEILING'],
    edits: [[LIMIT, 'if (pod + allowedHere >= POD_MENTION_CEILING)', `if (pod + allowedHere >= POD_MENTION_CEILING && !(${on('podLimit')}))`]],
  },
  heldForever: {
    says: 'a held mention is never sent on',
    rules: ['H1'],
    like: /held and never sent on$/,
    needs: [PARKED, 'releaseParkedMentions'],
    edits: [[PARKED, '): Promise<void> => {\n  try {\n    const rows', `): Promise<void> => {\n  if (${on('heldForever')}) return;\n  try {\n    const rows`]],
  },
};

const replaceNth = (text, find, into, nth, file) => {
  const parts = text.split(find);
  const found = parts.length - 1;
  if (nth === undefined ? found !== 1 : found <= nth) throw new Error(`${file}: found ${found} of: ${find.trim().slice(0, 90)}`);
  const at = nth || 0;
  return parts.slice(0, at + 1).join(find) + into + parts.slice(at + 1).join(find);
};

const BACKEND = path.join(__dirname, '../..');
/** Whether the code that a plant is about is in this checkout. */
const isHere = ({ needs }) => {
  if (!needs) return true;
  const file = path.join(BACKEND, needs[0]);
  return fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(needs[1]);
};
const absent = Object.keys(PLANTS).filter((name) => !isHere(PLANTS[name]));

function plant(text, source) {
  let planted = text;
  // The later of two edits to the same words goes first, so the count still holds.
  const edits = Object.keys(PLANTS).filter((name) => !absent.includes(name)).flatMap((name) => PLANTS[name].edits)
    .filter(([file]) => source.endsWith(`/${file}`)).sort((a, b) => (b[3] || 0) - (a[3] || 0));
  for (const [file, find, into, nth] of edits) planted = replaceNth(planted, find, into, nth, file);
  return planted;
}

const SELF = fs.readFileSync(__filename, 'utf8');
module.exports = {
  PLANTS,
  absent,
  plant,
  createTransformer: (options) => {
    const real = tsJest.createTransformer(options);
    return {
      process: (text, source, more) => real.process(plant(text, source), source, more),
      getCacheKey: (text, source, more) => crypto.createHash('sha256').update(SELF)
        .update(real.getCacheKey(plant(text, source), source, more)).digest('hex'),
    };
  },
};
