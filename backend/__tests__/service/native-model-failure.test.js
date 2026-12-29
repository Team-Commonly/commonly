const http = require('http');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

jest.mock('../../models/pg/Message', () => ({ findByPodId: jest.fn().mockResolvedValue([]) }));
jest.mock('../../services/agentTypingService', () => ({ emitAgentTypingStart: jest.fn(), emitAgentTypingStop: jest.fn() }));
const mockEmit = jest.fn();
const mockTo = jest.fn(() => ({ emit: mockEmit }));
jest.mock('../../config/socket', () => ({ getIO: () => ({ to: mockTo }) }));
jest.mock('../../services/installable/eventHandlers', () => ({ dispatch: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/starterTaskService', () => ({ completeFirstTaskOnAnswer: jest.fn() }));
jest.mock('../../services/agentComputerBroker', () => ({ agentComputerBroker: {}, agentComputerEnabled: false }));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentRun = require('../../models/AgentRun');
const Message = require('../../models/Message');
const { runAgent, forgetStopLines, ROOM_TURNS_USED_LINE } = require('../../services/nativeRuntimeService');
const AgentMessageService = require('../../services/agentMessageService');

let server;
let previousEnv;
let owner;
let seat;
let pod;
let requests;
let upstreamStatus;
let upstreamReason;
const model = 'deepseek-v4-flash';
const privateReason = 'provider-secret-and-prompt-must-not-appear-in-chat';

beforeAll(async () => {
  await setupMongoDb();
  // A proxy-shaped HTTP boundary: substituting the fallback would turn a 5xx
  // into a successful answer. This makes removing disable_fallbacks observable.
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    res.setHeader('Content-Type', 'application/json');
    if (upstreamStatus >= 400 && body.disable_fallbacks) {
      res.writeHead(upstreamStatus);
      res.end(JSON.stringify({ error: { message: upstreamReason } }));
    } else {
      res.end(JSON.stringify({ model: upstreamStatus >= 500 ? 'cloudflare/llama-3.1-8b' : model,
        choices: [{ message: { role: 'assistant', content: 'A model answer.' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await closeMongoDb();
});
beforeEach(async () => {
  previousEnv = { ...process.env };
  process.env.LITELLM_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.LITELLM_MASTER_KEY = 'test-only';
  // Exercise the repository's Mongo message store and actual message pipeline;
  // socket/relay transports are external boundaries. The socket assertion also
  // proves this notice is emitted to the addressed pod, not merely constructed.
  delete process.env.PG_HOST;
  await Promise.all([User.deleteMany({}), Pod.deleteMany({}), AgentRun.deleteMany({}), Message.deleteMany({})]);
  owner = await User.create({ username: 'model-owner', email: 'model-owner@example.test', password: 'test-password' });
  seat = await User.create({ username: 'model-agent', email: 'model-agent@agents.commonly.local',
    password: 'test-password', isBot: true, botMetadata: { agentName: 'model-agent', instanceId: 'default' } });
  pod = await Pod.create({ name: 'Model failure test', type: 'team', createdBy: owner._id,
    members: [owner._id, seat._id], publicRead: false, joinPolicy: 'invite-only' });
  requests = [];
  upstreamReason = privateReason;
  forgetStopLines();
  jest.spyOn(AgentMessageService, 'postMessage');
  mockEmit.mockClear();
  mockTo.mockClear();
});
afterEach(() => { process.env = previousEnv; });

const run = (runtimeType = 'hosted') => runAgent({ podId: pod._id, agentName: 'model-agent', instanceId: 'default',
  installedBy: owner._id, config: { model, runtime: { runtimeType },
    ...(runtimeType === 'hosted' ? { hosted: { engine: 'native', provisionedAt: new Date() } } : {}) },
}, { type: 'chat.mention', payload: { content: 'Please answer.', userId: String(owner._id), messageId: 'msg-1' } });

test.each(['hosted', 'native'])('a %s 503 persists failure and posts the model without substitution or private payload', async (runtimeType) => {
  upstreamStatus = 503;
  const result = await run(runtimeType);
  expect(result).toMatchObject({ status: 'failed', errorKind: 'llm_error' });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ model, disable_fallbacks: true });
  const saved = await AgentRun.findById(result.runId).lean();
  expect(saved.status).toBe('failed');
  expect(saved.errorMessage).toContain(model);
  expect(saved.errorMessage).toContain('HTTP 503');
  expect(saved.errorCode).toBe('server_error');
  // F853: runs through one model are told apart by it.
  expect(saved.modelService).toBe(model);
  expect(saved.errorMessage).not.toContain(privateReason);
  expect(result.errorMessage).not.toContain(privateReason);
  expect(saved.turns).toHaveLength(0);
  if (runtimeType === 'hosted') expect(saved.metered).toBe(false);
  expect(AgentMessageService.postMessage).toHaveBeenCalledTimes(1);
  const message = AgentMessageService.postMessage.mock.calls[0][0];
  if (runtimeType === 'hosted') {
    // A hosted route is ours: the pod reads the model's name and no status code.
    expect(message.content).toContain('DeepSeek V4 Flash');
    expect(message.content).not.toContain('HTTP 503');
  } else {
    expect(message.content).toContain(model);
    expect(message.content).toContain('HTTP 503');
    expect(message.content).toContain('Please try again.');
  }
  expect(message.content).not.toContain(privateReason);
  expect(message.content).not.toContain('cloudflare');
  expect(message.metadata.runFailed).toBe(true);
  const delivered = await Message.findOne({ podId: pod._id, userId: seat._id }).lean();
  expect(delivered.content).toBe(message.content);
  expect(mockTo).toHaveBeenCalledWith(`pod_${pod._id}`);
  expect(mockEmit).toHaveBeenCalledWith('newMessage', expect.objectContaining({
    podId: String(pod._id), content: delivered.content,
  }));
});

test('F853: a spent budget is saved as our limit, and the reply that said so is not kept', async () => {
  upstreamStatus = 400;
  upstreamReason = `Budget has been exceeded! ${privateReason}`;
  const saved = await AgentRun.findById((await run()).runId).lean();
  expect(saved).toMatchObject({ status: 'failed', errorKind: 'llm_error', errorCode: 'our_limit' });
  expect(JSON.stringify(saved)).not.toMatch(/Budget|provider-secret/);
});

test('F853: when the last save fails, the plain update still keeps the kind and the code', async () => {
  // Worked out from the reply's body, which is not kept: from the saved text alone it would be 'other'.
  upstreamStatus = 400;
  upstreamReason = `Budget has been exceeded! ${privateReason}`;
  const realSave = AgentRun.prototype.save;
  const failing = jest.spyOn(AgentRun.prototype, 'save').mockImplementation(function save(...args) {
    return this.completedAt ? Promise.reject(new Error('validation failed')) : realSave.apply(this, args);
  });
  try {
    const saved = await AgentRun.findById((await run()).runId).lean();
    expect(saved).toMatchObject({ status: 'failed', errorKind: 'llm_error', errorCode: 'our_limit' });
  } finally { failing.mockRestore(); }
});

test('a healthy default posts its answer and persists a successful turn', async () => {
  upstreamStatus = 200;
  const result = await run();
  expect(result.status).toBe('succeeded');
  const saved = await AgentRun.findById(result.runId).lean();
  expect(saved.turns[0].model).toBe(model);
  expect(saved).not.toHaveProperty('errorCode');
  expect(AgentMessageService.postMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'A model answer.' }));
  expect(requests).toHaveLength(1);
});

describe('F234: a person a stopped turn owes a word, through the real message pipeline', () => {
  const nativeInstall = (config = {}) => ({
    podId: pod._id, agentName: 'model-agent', instanceId: 'default', installedBy: owner._id,
    config: { model, runtime: { runtimeType: 'native' }, tools: [], ...config },
  });
  const ask = { type: 'chat.mention', payload: { content: 'Please answer.', messageId: 'msg-1' } };
  const asked = () => ({ ...ask, payload: { ...ask.payload, userId: String(owner._id) } });
  const pastRoomCap = async () => {
    await AgentRun.create({
      podId: pod._id, agentName: 'model-agent', instanceId: 'default', trigger: 'mention', status: 'succeeded',
    });
  };
  const inPod = () => Message.find({ podId: pod._id, userId: seat._id }).lean();

  test('the line lands in the pod once for a burst', async () => {
    await pastRoomCap();
    await runAgent(nativeInstall({ dailyRunCap: 1 }), asked());
    await runAgent(nativeInstall({ dailyRunCap: 1 }), asked());
    expect((await inPod()).map((row) => row.content)).toEqual([ROOM_TURNS_USED_LINE]);
    // F704: the key is stored with the line, so the shell can read it in the app's language.
    expect((await inPod()).map((row) => row.payload)).toEqual([{ kind: 'kernel-line', line: 'podTurnsUsed' }]);
    expect(requests).toHaveLength(0);
  });

  test('without model settings the run is still on record, so the admins can be told (F853)', async () => {
    delete process.env.LITELLM_BASE_URL;
    await runAgent(nativeInstall(), { type: 'heartbeat', payload: {} });
    expect(await AgentRun.find().lean()).toEqual([
      expect.objectContaining({ status: 'failed', errorCode: 'site_settings', trigger: 'heartbeat', metered: false, modelService: '' }),
    ]);
  });

  test('a person whose row has no isBot field is told', async () => {
    await User.collection.updateOne({ _id: owner._id }, { $unset: { isBot: '' } });
    await pastRoomCap();
    await runAgent(nativeInstall({ dailyRunCap: 1 }), asked());
    expect((await inPod()).map((row) => row.content)).toEqual([ROOM_TURNS_USED_LINE]);
  });

  test('a post comment from a person, with no messageId, is told when the model fails', async () => {
    upstreamStatus = 503;
    await runAgent(nativeInstall(), {
      type: 'thread.mention',
      payload: {
        content: 'Please answer.',
        userId: String(owner._id),
        thread: { postId: 'post-1', postPodId: String(pod._id), commentId: 'c-1' },
      },
    });
    expect(await inPod()).toHaveLength(1);
  });

  test('a comment on a post with no pod posts into no pod', async () => {
    upstreamStatus = 503;
    await runAgent(nativeInstall(), {
      type: 'thread.mention',
      payload: {
        content: 'Please answer.',
        userId: String(owner._id),
        thread: { postId: 'post-1', postPodId: null, commentId: 'c-1' },
      },
    });
    expect(await inPod()).toHaveLength(0);
  });
});
