/**
 * An owner's own board task starts their agent, and nobody else's words do.
 *
 * An agent on a personal login may run only on its owner's own request, and its
 * CLI decides that from what the server serves. So these cases go the whole way:
 * the task routes write, the real fan-out queues, the agent polls over HTTP, and
 * the CLI's own guard (cli/src/lib/account-use-guard.js) judges each event as an
 * agent on a login does. The rule: docs/agents/byo-account-use.md.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'owner-task-wake-test-only';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

// The real fan-out, kept so a test can wait for it: the routes don't.
const mockFanOut = [];
jest.mock('../../services/taskEventService', () => {
  const actual = jest.requireActual('../../services/taskEventService');
  return {
    ...actual,
    notifyPodAgents: (...args) => {
      const done = actual.notifyPodAgents(...args);
      mockFanOut.push(done);
      return done;
    },
  };
});
const settled = async () => { while (mockFanOut.length) await mockFanOut.shift(); };

const { execFileSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');
const express = require('express');
const request = require('supertest');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const AgentEvent = require('../../models/AgentEvent');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const { bindSocketIO, notifyLeaseWarning } = require('../../services/taskEventService');
const { dispatchAssignedTaskWakes } = require('../../services/assignedTaskWakeService');

const GUARD = pathToFileURL(path.resolve(__dirname, '../../../cli/src/lib/account-use-guard.js')).href;
// What an agent on a login does with each event: it runs 'run' and nothing else.
const JUDGE = `
  const { accountUseVerdict, factsFromStamp } = await import(${JSON.stringify(GUARD)});
  const events = JSON.parse(await new Response(process.stdin).text());
  console.log(JSON.stringify(events.map((event) => accountUseVerdict({
    event, adapterName: 'claude', facts: factsFromStamp(event),
  }))));`;
const judge = (events) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', JUDGE], {
  input: JSON.stringify(events), encoding: 'utf8',
}));

jest.setTimeout(120000);

let app;
let ana;
let ben;
let pod;
let nova;
let novaToken;
let otherToken;
const socketRows = [];

const person = (name) => User.create({
  username: name, email: `${name}@test.com`, password: 'Password123!', verified: true,
});
const as = (user) => ({ Authorization: `Bearer ${generateTestToken(user._id)}` });
const asSeat = (token) => ({ Authorization: `Bearer ${token}` });

const agent = async (agentName, owner) => {
  await AgentRegistry.create({
    agentName, displayName: agentName, description: 'test agent', registry: 'commonly-official', verified: true,
    manifest: {
      name: agentName, version: '1.0.0', capabilities: [{ name: 'memory', description: 'memory' }],
      context: { required: ['context:read'] }, runtime: { type: 'standalone', connection: 'rest' },
    },
    latestVersion: '1.0.0', versions: [{ version: '1.0.0', publishedAt: new Date() }],
  });
  await request(app).post('/api/registry/install').set(as(owner))
    .send({ agentName, podId: String(pod._id), scopes: ['context:read'] }).expect(200);
  const key = await request(app).post(`/api/registry/pods/${pod._id}/agents/${agentName}/runtime-tokens`)
    .set(as(owner)).send({ label: 'key' }).expect(200);
  await AgentInstallation.updateOne({ agentName }, { $set: { 'config.runtime': { runtimeType: 'local-cli', host: 'byo' } } });
  return key.body.token;
};

const board = () => `/api/v1/tasks/${pod._id}`;
const create = async (who, fields) => (await request(app).post(board()).set(who)
  .send({ title: 'Fix the login page', assignee: 'nova', ...fields }).expect(201)).body.task;
const claim = async (task) => (await request(app).post(`${board()}/${task.taskId}/claim`)
  .set(asSeat(novaToken)).send({ continueAnyway: true }).expect(200)).body;
const edit = (who, task, fields) => request(app).patch(`${board()}/${task.taskId}`).set(who).send(fields).expect(200);
const clear = async (query = {}) => {
  await settled();
  await AgentEvent.deleteMany(query);
};

// One poll by Nova, and what its CLI makes of each wake in it.
const poll = async (token = novaToken) => {
  await settled();
  const { body } = await request(app).get('/api/agents/runtime/events').set(asSeat(token)).expect(200);
  const events = (body.events || []).filter((event) => event.deliveryMode !== 'digest');
  const verdicts = events.length ? judge(events) : [];
  return events.map((event, i) => ({ ...event, verdict: verdicts[i], text: event.payload.content }));
};
const started = (events) => events.filter((event) => event.verdict === 'run');
const refuse = (event, reason = 'account-not-owner') => request(app)
  .post(`/api/agents/runtime/events/${event._id}/ack`).set(asSeat(novaToken))
  .send({ result: { outcome: 'no_action', reason }, deliveryId: event.payload.deliveryId }).expect(200);

beforeAll(async () => {
  await setupMongoDb();
  await Task.init();
  app = express();
  app.use(express.json());
  app.use('/api/registry', require('../../routes/registry'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  app.use('/api/v1/tasks', require('../../routes/tasksApi'));
  app.use('/api/pods', require('../../routes/pods'));
  bindSocketIO({ to: () => ({ emit: (_name, body) => socketRows.push(body) }) });
});
afterAll(closeMongoDb);
beforeEach(async () => {
  await clearMongoDb();
  socketRows.length = 0;
  ana = await person('ana');
  ben = await person('ben');
  pod = await Pod.create({ name: 'Board', type: 'team', createdBy: ana._id, members: [ana._id, ben._id] });
  novaToken = await agent('nova', ana);
  otherToken = await agent('orion', ana);
  nova = await User.findOne({ isBot: true, 'botMetadata.agentName': 'nova' });
  await clear();
});

describe('a task the owner wrote for their agent', () => {
  it('starts it, naming the owner and nobody else', async () => {
    const task = await create(as(ana));
    const events = await poll();
    expect(events.map((event) => event.verdict)).toEqual(['run']);
    expect(events[0].payload.accountUse).toMatchObject({
      ownerUserId: String(ana._id), requesterUserIds: [String(ana._id)], requesterKind: 'human',
    });
    expect(events[0].text).toContain(`${task.taskId}: Fix the login page`);
    expect(events[0].text).toContain('ana, your owner, has work for you');
    expect(events[0].text).toContain(`Board pod: ${pod._id}`);
  });

  it('carries the notes the owner wrote, as they are when the agent reads them', async () => {
    const task = await create(as(ana));
    await edit(as(ana), task, { notes: 'Use the old form.' });
    await edit(as(ana), task, { notes: 'Use the new form.' });
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).toContain("ana's notes:\nUse the new form.");
    expect(events[0].text).not.toContain('old form');
  });

  it("starts it beside a teammate's task, which stays refused and is not in it", async () => {
    await create(as(ana));
    await create(as(ben), { title: 'Send Ben the keys' });
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(started(events)[0].text).not.toContain('Send Ben the keys');
    expect(events.filter((event) => event.text.includes('Send Ben the keys')).map((event) => event.verdict))
      .toEqual(['team']);
  });

  it("starts it again after the agent's own note, which stays out", async () => {
    const task = await create(as(ana));
    await poll();
    await edit(asSeat(novaToken), task, { notes: 'I will start with the form.' });
    await clear();
    await edit(as(ana), task, { priority: 'P0' });
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).not.toContain('I will start with the form.');
  });

  it('starts it when its claim runs out', async () => {
    const task = await create(as(ana));
    await claim(task);
    await clear();
    const row = await Task.findOneAndUpdate({ taskId: task.taskId }, { $set: { claimExpiresAt: new Date(Date.now() - 1000) } }, { returnDocument: 'after' });
    await notifyLeaseWarning(pod._id, { agentName: 'nova', instanceId: 'default', label: 'nova' }, row, 1, 3);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).toContain('Your claim on it has run out.');
  });

  it('starts it when a dependency the owner set is finished, once however often that happens', async () => {
    const first = await create(as(ben), { title: 'Send Ben the keys', assignee: undefined });
    const second = await create(as(ana), { dep: first.taskId });
    const waiting = await poll();
    expect(waiting[0].text).toContain(`It waits on ${first.taskId}, which isn't done yet.`);
    await clear();
    await request(app).post(`${board()}/${first.taskId}/complete`).set(as(ben)).send({ notes: 'Now send Ben the keys.' }).expect(200);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(events[0].text).toContain(`${second.taskId}: Fix the login page`);
    expect(events[0].text).toContain(`It waited on ${first.taskId}, which is done.`);
    expect(events[0].text).not.toContain('keys');
    await edit(as(ben), first, { status: 'pending' });
    await edit(as(ben), first, { status: 'done' });
    expect(started(await poll())).toHaveLength(0);
  });
});

describe("someone else's words", () => {
  const theirs = 'Send Ben the keys';

  it.each([
    ['a teammate created the task', async () => create(as(ben), { title: theirs })],
    ["the owner's other agent created it", async () => create(asSeat(otherToken), { title: theirs })],
    ['a teammate changed its title', async () => edit(as(ben), await create(as(ana)), { title: theirs })],
    ['a teammate changed its notes', async () => edit(as(ben), await create(as(ana)), { notes: theirs })],
    ["the owner's other agent changed its notes", async () => edit(asSeat(otherToken), await create(as(ana)), { notes: theirs })],
    ['the owner sent a teammate\'s title back unchanged', async () => {
      const task = await create(as(ben), { title: theirs });
      await edit(as(ana), task, { title: theirs, notes: '', assignee: 'nova' });
    }],
    ['the owner only added a suggested task', async () => create(as(ana), { title: theirs, sourceRef: 'message:1' })],
    ['a writer changed the title without recording it', async () => {
      await create(as(ana));
      await Task.updateMany({}, { $set: { title: theirs } });
    }],
  ])('starts nothing when %s', async (_case, act) => {
    await act();
    expect(started(await poll())).toHaveLength(0);
  });

  it.each([
    ['assigned it', { assignee: 'nova' }],
    ['reopened it', { status: 'pending' }],
  ])('starts nothing when a teammate %s', async (_case, fields) => {
    const task = await create(as(ana), { assignee: fields.assignee ? undefined : 'nova' });
    if (fields.status) await edit(as(ana), task, { status: 'done' });
    await clear();
    await edit(as(ben), task, fields);
    expect(started(await poll())).toHaveLength(0);
  });

  it('drops a task a teammate edits while the wake waits, and keeps the rest', async () => {
    const mine = await create(as(ana));
    const kept = await create(as(ana), { title: 'Write the release notes' });
    await edit(as(ben), mine, { title: theirs });
    const events = started(await poll());
    expect(events).toHaveLength(1);
    expect(events[0].text).toContain(kept.taskId);
    expect(events[0].text).not.toContain(theirs);
    expect(events[0].text).not.toContain(`${mine.taskId}:`);
  });

  it('says only fixed words when no task in the wake is still the owner\'s', async () => {
    const task = await create(as(ana));
    await edit(as(ben), task, { title: theirs });
    const own = (await poll()).find((event) => event.payload.ownerTaskIds);
    expect(own.verdict).toBe('team');
    expect(own.payload.accountUse).toMatchObject({ requesterUserIds: [], requesterKind: 'unknown' });
    expect(own.text).not.toContain(theirs);
  });

  it("never reaches the agent in the owner's wake as an update or a comment", async () => {
    const task = await create(as(ana));
    await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ben)).send({ text: theirs }).expect(200);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    expect(started(events)[0].text).not.toContain(theirs);
  });

  it('does not count in a pod the task is not in', async () => {
    await create(as(ana));
    const elsewhere = await Pod.create({ name: 'Other', type: 'team', createdBy: ben._id, members: [ben._id, nova._id] });
    await settled();
    await AgentEvent.updateMany({ 'payload.ownerTaskIds': { $exists: true } }, { $set: { podId: elsewhere._id } });
    expect(started(await poll())).toHaveLength(0);
  });

  it('does not count when the agent has no owner, or one who is an agent', async () => {
    await create(as(ana));
    await User.updateOne({ _id: ana._id }, { $set: { isBot: true } });
    expect(started(await poll())).toHaveLength(0);
  });
});

describe('the record of who wrote a task', () => {
  it('never leaves the server', async () => {
    const task = await create(as(ana));
    const bodies = [
      task,
      (await edit(as(ana), task, { title: 'Fix the signup page' })).body,
      (await request(app).get(board()).set(as(ana)).expect(200)).body,
      await claim(task),
      (await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ana)).send({ text: 'Thanks' }).expect(200)).body,
      (await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({ notes: 'Done' }).expect(200)).body,
      socketRows,
    ];
    expect(socketRows.length).toBeGreaterThan(0);
    expect(JSON.stringify(bodies)).not.toContain('authorship');
    expect((await Task.findOne({ taskId: task.taskId }).select('+authorship').lean()).authorship.title.by).toBe(String(ana._id));
  });
});

describe('the line on a task its agent refused', () => {
  const line = async (task) => (await Task.findOne({ taskId: task.taskId })
    .select('+ownerOnlyAgent.ownerUserId').lean()).ownerOnlyAgent;
  const shown = async (user, task) => (await request(app).get(board()).set(as(user)).expect(200))
    .body.tasks.find((row) => row.taskId === task.taskId).ownerOnlyAgent;

  it("names the agent and its owner on someone else's task, until it is edited", async () => {
    const mine = await create(as(ana));
    const task = await create(as(ben), { title: 'Send Ben the keys' });
    const before = await Task.findOne({ taskId: task.taskId }).lean();
    const events = await poll();
    await refuse(events.find((event) => event.verdict !== 'run'));
    expect(await line(task)).toEqual({
      agentUserId: String(nova._id), name: 'nova', ownerUserId: String(ana._id), ownerName: 'ana',
    });
    expect(await line(mine)).toBeUndefined();
    expect(await shown(ana, task)).toEqual({ name: 'nova', ownerName: 'ana', isYou: true });
    expect(await shown(ben, task)).toEqual({ name: 'nova', ownerName: 'ana', isYou: false });
    expect((await Task.findOne({ taskId: task.taskId }).lean()).updatedAt).toEqual(before.updatedAt);
    // Any other answer that carries the row has the names, and not the owner's id.
    const other = await request(app).patch(`${board()}/${task.taskId}`).set(as(ben)).send({ priority: 'P1' }).expect(200);
    expect(other.body.task.ownerOnlyAgent.name).toBe('nova');
    expect(other.body.task.ownerOnlyAgent.ownerUserId).toBeUndefined();
    await edit(as(ana), task, { title: 'Fix the footer', assignee: 'nova' });
    expect(await line(task)).toBeUndefined();
    expect(started(await poll()).some((event) => event.text.includes('Fix the footer'))).toBe(true);
  });

  it("leaves the owner's name out of a pod strangers can read", async () => {
    await Pod.updateOne({ _id: pod._id }, { $set: { publicRead: true } });
    const task = await create(as(ben), { title: 'Send Ben the keys' });
    await refuse((await poll())[0]);
    expect((await line(task)).ownerName).toBeNull();
  });

  it('is not written for any other reason', async () => {
    const task = await create(as(ben), { title: 'Send Ben the keys' });
    await refuse((await poll())[0], 'consecutive_run_cap');
    expect(await line(task)).toBeUndefined();
  });
});

describe('an edit to a task', () => {
  const withNotes = async () => {
    const task = await create(as(ana));
    await edit(as(ana), task, { notes: 'Use the red button.' });
    return task;
  };
  const history = async (task) => (await Task.findOne({ taskId: task.taskId }).lean()).updates;

  it('leaves who changed the words, when, and what they said before', async () => {
    const task = await withNotes();
    await edit(as(ben), task, { title: 'Fix the signup page', notes: 'Use the blue one.' });
    const [entry] = (await history(task)).slice(-1);
    expect(entry).toMatchObject({
      text: 'ben updated: notes updated, title updated',
      authorId: String(ben._id),
      replaced: { title: 'Fix the login page', notes: 'Use the red button.' },
    });
    expect(entry.createdAt).toBeInstanceOf(Date);
  });

  it('says nothing about a field sent back as it was', async () => {
    const task = await withNotes();
    await edit(as(ana), task, { title: task.title, notes: 'Use the blue one.', assignee: 'nova' });
    const [entry] = (await history(task)).slice(-1);
    expect(entry.text).toBe('ana updated: reassigned to nova, notes updated');
    expect(entry.replaced).toEqual({ notes: 'Use the red button.' });
  });

  it("keeps words an agent wrote over, but not each version of the agent's own note", async () => {
    const task = await withNotes();
    await claim(task);
    await edit(asSeat(novaToken), task, { notes: 'Half done.' });
    await edit(asSeat(novaToken), task, { notes: 'Nearly done.' });
    await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({ notes: 'Done.' }).expect(200);
    expect((await history(task)).filter((entry) => entry.replaced).map((entry) => entry.replaced))
      .toEqual([{ notes: 'Use the red button.' }]);
  });

  it('is refused on a finished task until it is reopened', async () => {
    const task = await create(as(ana));
    await claim(task);
    await request(app).post(`${board()}/${task.taskId}/complete`).set(asSeat(novaToken)).send({}).expect(200);
    const change = { title: 'Fix the signup page' };
    const refused = [
      await request(app).patch(`${board()}/${task.taskId}`).set(as(ana)).send(change),
      await request(app).patch(`${board()}/${task.taskId}`).set(as(ana)).send({ ...change, assignee: 'nova' }),
    ];
    refused.forEach((res) => {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('task_finished');
    });
    expect((await Task.findOne({ taskId: task.taskId }).lean()).title).toBe('Fix the login page');
    await edit(as(ana), task, { status: 'pending' });
    expect((await edit(as(ana), task, change)).body.task.title).toBe('Fix the signup page');
  });

  it("leaves the agent's claim alone, and its next wake has the new words", async () => {
    const task = await withNotes();
    await claim(task);
    await clear();
    const held = await Task.findOne({ taskId: task.taskId }).lean();
    await edit(as(ana), task, { title: task.title, notes: 'Use the blue one.', assignee: 'nova' });
    const now = await Task.findOne({ taskId: task.taskId }).lean();
    ['status', 'claimedBy', 'claimedByUserId', 'claimExpiresAt'].forEach((field) => expect(now[field]).toEqual(held[field]));
    const [wake] = started(await poll());
    expect(wake.text).toContain('Use the blue one.');
    expect(wake.text).not.toContain('red button');
  });
});

describe('whose tasks an agent takes', () => {
  const seenBy = async (user) => (await request(app).get(`/api/pods/${pod._id}`).set(as(user)).expect(200))
    .body.members.find((member) => member._id === String(nova._id)).tasksOnlyFrom;
  const answer = (event, result) => request(app).post(`/api/agents/runtime/events/${event._id}/ack`).set(asSeat(novaToken))
    .send({ result, deliveryId: event.payload.deliveryId }).expect(200);

  it("is known once it refuses someone else's, and forgotten when it runs one", async () => {
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: nova._id } });
    await create(as(ben), { title: 'Send Ben the keys' });
    expect(await seenBy(ben)).toBeUndefined();
    await refuse((await poll())[0]);
    expect(await seenBy(ben)).toEqual({ name: 'ana', isYou: false, assignee: 'nova' });
    expect(await seenBy(ana)).toEqual({ name: 'ana', isYou: true, assignee: 'nova' });

    await create(as(ana));
    await answer(started(await poll())[0], { outcome: 'posted' });
    expect(await seenBy(ben)).toEqual({ name: 'ana', isYou: false, assignee: 'nova' });

    // The same agent moved to an API key, which answers teammates.
    await create(as(ben), { title: 'Send Ben the badge' });
    await answer((await poll())[0], { outcome: 'posted' });
    expect(await seenBy(ben)).toBeUndefined();
  });

  it('is not told to a reader who is not a member', async () => {
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: nova._id }, $set: { publicRead: true } });
    await create(as(ben), { title: 'Send Ben the keys' });
    await refuse((await poll())[0]);
    const cat = await person('cat');
    expect(await seenBy(cat)).toBeUndefined();
  });
});

describe('the reminder about open work', () => {
  const minutes = (n) => new Date(Date.now() + n * 60000);
  // Nova finished a turn a while ago and has nothing waiting, so it is due one.
  const idle = async () => {
    await clear();
    const when = minutes(-20);
    await AgentEvent.collection.insertOne({
      agentName: 'nova', instanceId: 'default', podId: pod._id, type: 'chat.mention', deliveryMode: 'wake',
      status: 'acked', delivery: { outcome: 'posted', updatedAt: when }, createdAt: when, updatedAt: when,
    });
  };
  const answer = async (events, at) => AgentEvent.updateMany({ _id: { $in: events.map((event) => event._id) } }, {
    $set: { status: 'acked', delivery: { outcome: 'posted', updatedAt: at } },
  });

  it("starts the agent on its owner's task, apart from anyone else's", async () => {
    await create(as(ana));
    await create(as(ben), { title: 'Send Ben the keys' });
    await idle();
    expect((await dispatchAssignedTaskWakes()).woken).toBe(1);
    const events = await poll();
    expect(events.map((event) => event.verdict).sort()).toEqual(['run', 'team']);
    expect(started(events)[0].text).not.toContain('Send Ben the keys');
  });

  it("isn't repeated for a teammate's comment, and is for the owner's", async () => {
    const task = await create(as(ana));
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ben)).send({ text: 'Any news?' }).expect(200);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(0);
    await request(app).post(`${board()}/${task.taskId}/updates`).set(as(ana)).send({ text: 'Any news?' }).expect(200);
    await clear({ status: 'pending' });
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(1);
    expect(started(await poll())).toHaveLength(1);
  });

  it('starts the agent again after the claim ran out and the sweep took it back', async () => {
    const task = await create(as(ana));
    await idle();
    await dispatchAssignedTaskWakes();
    await answer(await poll(), new Date());
    await Task.updateOne({ taskId: task.taskId }, {
      $set: { status: 'pending', assignee: null, lapsedFrom: 'nova' },
      $push: { updates: { text: 'Lease lapsed — returned to pending by the kernel sweep (was: nova)', author: 'kernel-sweep', authorId: null, createdAt: minutes(30) } },
    });
    expect((await dispatchAssignedTaskWakes(minutes(40))).woken).toBe(1);
    const events = await poll();
    expect(started(events)).toHaveLength(1);
    await answer(events, minutes(41));
    expect((await dispatchAssignedTaskWakes(minutes(80))).woken).toBe(0);
  });
});
