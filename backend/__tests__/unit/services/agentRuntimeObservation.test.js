const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
let mongo, Machine, User, Installation, Observation, recordRuntimeObservation, normalizeRuntimeInventory;
const owner = new mongoose.Types.ObjectId();
const agent = new mongoose.Types.ObjectId();
const machineId = 'test-machine';
const mockNoteSignedOut = jest.fn(async () => true);
jest.mock('../../../services/agentDownNoticeService', () => ({ noteAgentSignedOut: (...args) => mockNoteSignedOut(...args) }));
const mockNoteNotStarted = jest.fn(async () => true);
jest.mock('../../../services/turnNotStartedLineService', () => ({ noteTurnNotStarted: (...args) => mockNoteNotStarted(...args) }));
const request = (body) => ({ body: { ...body, agentName: 'receipt-seat', instanceId: 'default' },
  machine: { ownerUserId: String(owner), machineId },
  agentUser: { _id: agent, botMetadata: { machineId } },
  agentCredential: { ownerUserId: owner, machineId, scopes: ['runtime'] } });
const response = () => ({ statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; } });
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  Machine = require('../../../models/Machine');
  User = require('../../../models/User');
  Installation = require('../../../models/AgentRegistry').AgentInstallation;
  Observation = require('../../../models/AgentRuntimeObservation');
  ({ recordRuntimeObservation } = require('../../../services/agentRuntimeObservation'));
  ({ normalizeRuntimeInventory } = require('../../../services/runtimeInventory'));
});
beforeEach(async () => {
  await Promise.all([Machine.deleteMany({}), Observation.deleteMany({}), User.deleteMany({}), Installation.deleteMany({})]);
  await Machine.create({ ownerUserId: owner, machineId, name: 'test' });
  await User.create({ _id: agent, username: 'receipt-seat', email: 'receipt@test.invalid', password: 'pw', isBot: true,
    botMetadata: { agentName: 'receipt-seat', instanceId: 'default', machineId } });
  await Installation.create({ agentName: 'receipt-seat', instanceId: 'default', podId: new mongoose.Types.ObjectId(),
    version: '1', installedBy: owner, status: 'active', config: new Map([['runtime', { runtimeType: 'wrapper', adapter: 'codex' }]]) });
});
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
it('stores only an actual runner receipt and never claims runtime confirmation', async () => {
  const req = request({ event: 'connected' });
  await recordRuntimeObservation(req, response());
  let row = await Observation.findOne({ agentUserId: agent }).lean();
  expect(row.lastSpawn).toBeNull();
  req.body = { agentName: 'receipt-seat', event: 'spawn', harness: 'codex', version: '1.2', model: 'm', effort: 'high' };
  await recordRuntimeObservation(req, response());
  req.body = { agentName: 'receipt-seat', event: 'settled' };
  await recordRuntimeObservation(req, response());
  row = await Observation.findOne({ agentUserId: agent }).lean();
  expect(row.lastSpawn).toEqual(expect.objectContaining({ harness: 'codex', model: 'm', effort: 'high' }));
  expect(row.turnRunning).toBe(false);
  expect(row.lastTurnAt).toBeInstanceOf(Date);
  expect(row.confirmed).toBeUndefined();
});
it.each(['spawn-child', 'wrong-machine', 'wrong-owner', 'legacy-key'])('%s cannot forge runner observations', async (mode) => {
  const req = request({ event: 'connected' });
  if (mode === 'spawn-child') req.machine = null;
  if (mode === 'wrong-machine') req.machine.machineId = 'other';
  if (mode === 'wrong-owner') req.machine.ownerUserId = String(new mongoose.Types.ObjectId());
  if (mode === 'legacy-key') req.machine = null;
  const res = response();
  await recordRuntimeObservation(req, res);
  expect(res.statusCode).toBe(403);
  expect(await Observation.countDocuments()).toBe(0);
});
it('rejects extra fields instead of persisting caller argv/env/confirmation', async () => {
  const req = request({ event: 'spawn', harness: 'codex', version: '1', model: 'm', effort: null,
    argv: ['SECRET'], confirmed: { model: 'm' } });
  const res = response();
  await recordRuntimeObservation(req, res);
  expect(res.statusCode).toBe(400);
  expect(await Observation.countDocuments()).toBe(0);
});
it('normalizes only bounded walked inventory and excludes paths, raw output and secrets', () => {
  const result = normalizeRuntimeInventory([{ harness: 'codex', installed: true, version: '1.2',
    models: ['m', 'm'], efforts: ['high'], path: '/PRIVATE', env: { key: 'SECRET' } },
  { harness: 'unwalked', installed: true, models: ['secret'] }]);
  expect(result).toEqual([{ harness: 'codex', installed: true, version: '1.2', models: ['m'], efforts: ['high'] }]);
});
// F370 #11: a failed spawn keeps a fixed reason code, so Settings can say why.
// It never takes free text, never rides on a completed outcome, and a new spawn
// or a success clears it.
it('stores a failed spawn reason only as a known code, and clears it', async () => {
  const req = request({ event: 'spawn', harness: 'codex', version: '1', model: 'm', effort: null });
  await recordRuntimeObservation(req, response());
  const settle = async (body) => {
    req.body = { agentName: 'receipt-seat', event: 'settled', ...body };
    const res = response();
    await recordRuntimeObservation(req, res);
    return res.statusCode;
  };
  const failure = async () => (await Observation.findOne({ agentUserId: agent }).lean()).lastSpawnFailure;
  expect(await settle({ outcome: 'failed', reason: 'claude-signed-out' })).toBe(200);
  expect(await failure()).toBe('claude-signed-out');
  expect(await settle({ outcome: 'failed', reason: 'claude exited 1: Not logged in' })).toBe(400);
  expect(await settle({ outcome: 'completed', reason: 'login' })).toBe(400);
  expect(await settle({ reason: 'login' })).toBe(400);
  expect(await failure()).toBe('claude-signed-out');
  // An older runner reports a failure with no reason: the old one doesn't linger.
  expect(await settle({ outcome: 'failed' })).toBe(200);
  expect(await failure()).toBeNull();
  expect(await settle({ outcome: 'failed', reason: 'wont-start' })).toBe(200);
  req.body = { agentName: 'receipt-seat', event: 'spawn', harness: 'codex', version: '1', model: 'm', effort: null };
  await recordRuntimeObservation(req, response());
  expect(await failure()).toBeNull();
  expect(await settle({ outcome: 'failed', reason: 'login' })).toBe(200);
  expect(await settle({ outcome: 'completed' })).toBe(200);
  expect(await failure()).toBeNull();
});

// The owner notice's sweep closes a signed-out row on a turn that completed
// after it, so that time outlives the next spawn and moves only on a completed turn.
it('keeps when a turn last completed across the next spawn, and moves it only on a completed turn', async () => {
  const req = request({ event: 'connected' });
  const send = async (body) => {
    req.body = { agentName: 'receipt-seat', ...body };
    const res = response();
    await recordRuntimeObservation(req, res);
    expect(res.statusCode).toBe(200);
  };
  const row = async () => Observation.findOne({ agentUserId: agent }).lean();
  const spawn = { event: 'spawn', harness: 'codex', version: '1', model: 'm', effort: null };
  await send(spawn);
  await send({ event: 'settled', outcome: 'failed', reason: 'login' });
  expect((await row()).lastCompletedAt).toBeFalsy();
  await send({ event: 'settled', outcome: 'completed' });
  const completed = (await row()).lastCompletedAt;
  expect(completed).toBeInstanceOf(Date);
  await send(spawn);
  expect((await row()).lastSpawnOutcome).toBeNull();
  expect((await row()).lastCompletedAt).toEqual(completed);
  await send({ event: 'settled' });
  await send({ event: 'settled', outcome: 'failed', reason: 'wont-start' });
  expect((await row()).lastCompletedAt).toEqual(completed);
});

// The reason codes live in the CLI, the model and Settings. A code the server or
// Settings lacks fails quietly (a 400 the runner swallows, or "see the log"), so
// those two are pinned equal, and the CLI sends none they lack. The server takes
// a new code first, so the CLI may be behind by the ones named here.
it('keeps the spawn failure reasons the same in the CLI, the model and Settings', () => {
  const fs = require('fs');
  const path = require('path');
  const { SPAWN_FAILURE_REASONS } = require('../../../models/AgentRuntimeObservation');
  const listIn = (file, pattern) => {
    const match = fs.readFileSync(path.join(__dirname, '../../../..', file), 'utf8').match(pattern);
    return [...match[1].matchAll(/'([^']+)'/g)].map((found) => found[1]);
  };
  const cli = listIn('cli/src/lib/turn-failure-notice.js', /export const SPAWN_FAILURE_REASONS = (\[[^\]]*\])/);
  const settings = listIn('frontend/src/v2/components/V2RuntimeControls.tsx', /const SPAWN_FAILURE_REASONS = new Set\((\[[^\]]*\])\)/);
  const NOT_SENT_YET = ['prompt-too-long'];
  expect([...cli, ...NOT_SENT_YET].sort()).toEqual([...SPAWN_FAILURE_REASONS].sort());
  expect([...settings].sort()).toEqual([...SPAWN_FAILURE_REASONS].sort());
});

// F458: the daemon's login verdict rides the inventory so the page can say
// "not signed in" before a message fails. Only a boolean is a verdict.
it('keeps a boolean signedIn and drops anything else', () => {
  const result = normalizeRuntimeInventory([
    { harness: 'claude', installed: true, signedIn: false },
    { harness: 'codex', installed: true, signedIn: true },
    { harness: 'opencode', installed: true, signedIn: 'no' },
  ]);
  expect(result.find((row) => row.harness === 'claude').signedIn).toBe(false);
  expect(result.find((row) => row.harness === 'codex').signedIn).toBe(true);
  expect(result.find((row) => row.harness === 'opencode')).not.toHaveProperty('signedIn');
});

// F783: a machine seat's settled failure that only a fix on the owner's
// computer settles tells the owner; any other outcome tells nobody.
it.each([
  [{ event: 'settled', outcome: 'failed', reason: 'claude-signed-out' }, true],
  [{ event: 'settled', outcome: 'failed', reason: 'login' }, true],
  [{ event: 'settled', outcome: 'failed', reason: 'wont-start' }, false],
  [{ event: 'settled', outcome: 'completed' }, false],
  [{ event: 'connected' }, false],
])('tells the owner of %o: %p', async (body, told) => {
  mockNoteSignedOut.mockClear();
  const res = response();
  await recordRuntimeObservation(request(body), res);
  expect(res.statusCode).toBe(200);
  if (told) expect(mockNoteSignedOut).toHaveBeenCalledWith({ agentUserId: agent, reason: body.reason });
  else expect(mockNoteSignedOut).not.toHaveBeenCalled();
});
// F873: the code for a turn that never started tells the person who wrote, and the
// agent's next poll already gets one message at a time.
it.each([
  [{ event: 'settled', outcome: 'failed', reason: 'prompt-too-long' }, true],
  [{ event: 'settled', outcome: 'failed', reason: 'login' }, false],
  [{ event: 'settled', outcome: 'failed' }, false],
  [{ event: 'settled', outcome: 'completed' }, false],
])('tells the person waiting of %o: %p', async (body, told) => {
  mockNoteNotStarted.mockClear();
  const res = response();
  await recordRuntimeObservation(request(body), res);
  expect(res.statusCode).toBe(200);
  await new Promise(setImmediate);
  expect(mockNoteNotStarted.mock.calls).toEqual(told ? [[{ agentUserId: agent, report: expect.objectContaining(body) }]] : []);
  const { turnNotStartedAt } = await User.findById(agent).select('+turnNotStartedAt').lean();
  expect(turnNotStartedAt).toEqual(told ? expect.any(Date) : undefined);
});
it('a notice that throws at once, or rejects, never fails the observation', async () => {
  const body = { event: 'settled', outcome: 'failed', reason: 'login' };
  mockNoteSignedOut.mockClear();
  mockNoteSignedOut.mockImplementationOnce(() => { throw new Error('cannot load'); });
  let res = response();
  await recordRuntimeObservation(request(body), res);
  expect(res.statusCode).toBe(200);
  mockNoteSignedOut.mockRejectedValueOnce(new Error('mongo down'));
  res = response();
  await recordRuntimeObservation(request(body), res);
  expect(res.statusCode).toBe(200);
  expect(mockNoteSignedOut).toHaveBeenCalledTimes(2);
  expect((await Observation.findOne({ agentUserId: agent }).lean()).lastSpawnFailure).toBe('login');
});
