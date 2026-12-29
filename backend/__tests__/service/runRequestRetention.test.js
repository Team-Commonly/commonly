/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F371: a request nobody answered ends with its card. The daily clean-up deletes
 * the card; without this the request stayed open where nobody could see it, and
 * every later request from that person folded into it. The copy of the message a
 * held request keeps goes too, once the request is over.
 *
 * The clean-up is the real one (runMessageRetention and the model's delete) and
 * Mongo is real. The message store is the tier's: pg-mem on the shipped tables at
 * Tier 0, migrated Postgres at Tier 1. Only posting the card is stood in for, by
 * a plain insert, since the poster's own rules are not under test.
 */
const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb,
} = require('../utils/testUtils');

const REAL_PG = process.env.INTEGRATION_TEST === 'true';

const mockDbPg = {};
const mockEmit = jest.fn();
const mockEnqueue = jest.fn();
const mockPostMessage = jest.fn();
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../config/socket', () => ({
  getIO: () => ({ to: () => ({ emit: (...args) => mockEmit(...args) }) }),
}));
jest.mock('../../services/agentEventService', () => ({ enqueue: (...args) => mockEnqueue(...args) }));
jest.mock('../../services/agentMessageService', () => ({ postMessage: (...args) => mockPostMessage(...args) }));

const mongoose = require('mongoose');
const { newDb } = require('pg-mem');
const { applyTable } = require('../utils/schemaTable');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const ApprovalAction = require('../../models/ApprovalAction');
const AttentionItem = require('../../models/AttentionItem');
const AgentEvent = require('../../models/AgentEvent');
const SystemSetting = require('../../models/SystemSetting');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { run: heldCopies } = require('../../scripts/held-request-copies');

const createPgMemPool = async () => {
  const pool = new (newDb().adapters.createPg().Pool)();
  await applyTable(pool, 'pods');
  await applyTable(pool, 'users');
  await applyTable(pool, 'messages');
  await applyTable(pool, 'pg_retention_runs');
  return pool;
};

const RETENTION_ENV = [
  'PG_HOST', 'PG_MESSAGE_RETENTION_DAYS', 'PG_RETENTION_EXEMPT_POD_IDS', 'PG_RETENTION_TEAM_USER_IDS',
  'PG_RETENTION_STEP_DAYS',
];
const GIB = 1024 ** 3;

jest.setTimeout(60000);

describe('a held request, its card and its copy of the message', () => {
  const env = Object.fromEntries(RETENTION_ENV.map((key) => [key, process.env[key]]));
  let pool;
  let runMessageRetention;
  let holdRunRequest;
  let resolveApproval;
  let RealEvents;
  let owner;
  let asker;
  let pod;

  const restoreEnv = () => RETENTION_ENV.forEach((key) => {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  });

  beforeAll(async () => {
    await setupMongoDb();
    pool = REAL_PG ? await setupPgDb() : await createPgMemPool();
    mockDbPg.pool = pool;
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    ({ runMessageRetention } = require('../../services/pgRetentionService'));
    ({ holdRunRequest } = require('../../services/runRequestService'));
    ({ resolveApproval } = require('../../services/approvalActionService'));
    RealEvents = jest.requireActual('../../services/agentEventService');
    /* eslint-enable global-require */
  });
  afterAll(async () => {
    restoreEnv();
    if (REAL_PG) await closePgDb();
    await closeMongoDb();
  });

  const say = async (userId, content, { type = 'text', payload = null } = {}) => {
    const { rows } = await pool.query(
      `INSERT INTO messages (pod_id, user_id, content, message_type, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id`,
      [String(pod._id), String(userId), content, type, payload ? JSON.stringify(payload) : null],
    );
    return String(rows[0].id);
  };

  // An agent in the pod, owned by `installedBy`.
  const addAgent = async (agentName, installedBy) => {
    const bot = await User.create({
      username: agentName, email: `${agentName}@example.test`, password: 'x'.repeat(12),
      isBot: true, botMetadata: { agentName, instanceId: 'default' },
    });
    const install = await AgentInstallation.create({
      agentName, instanceId: 'default', podId: pod._id, displayName: agentName[0].toUpperCase() + agentName.slice(1),
      version: '1.0.0', status: 'active', installedBy: installedBy._id,
    });
    return { bot, install };
  };

  // Hold one request, as the mention path does, and hand back its row.
  const hold = async (agent, from = asker, threadRootId = null, more = {}) => {
    const { agentName } = agent.install;
    const messageId = await say(from._id, `@${agentName} summarize the notes`);
    mockPostMessage.mockImplementation(async (post) => {
      const id = await say(agent.bot._id, post.content, { type: 'card', payload: post.payload });
      return { success: true, message: { _id: id } };
    });
    const held = await holdRunRequest({
      install: agent.install.toObject(),
      event: {
        agentName, instanceId: 'default', podId: String(pod._id), type: 'chat.mention',
        payload: {
          messageId, content: 'summarize the notes', rawContent: 'summarize the notes', userId: String(from._id), threadRootId, ...more,
        },
      },
      ownerUserId: String(agent.install.installedBy),
      requesterUserId: String(from._id),
      requesterName: from.username,
      request: 'summarize the notes',
    });
    if (held !== true) return { held };
    const row = await ApprovalAction.findOne({}).sort({ createdAt: -1, _id: -1 }).lean();
    return { held, row, messageId };
  };

  const age = async (days, ids = null) => {
    const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    if (!ids) await pool.query('UPDATE messages SET created_at = $1', [at]);
    else for (const id of ids) await pool.query('UPDATE messages SET created_at = $1 WHERE id = $2::int', [at, id]);
  };
  const messages = async () => (await pool.query('SELECT * FROM messages ORDER BY id')).rows;
  const ids = async () => (await messages()).map((row) => String(row.id));
  const endedLines = async () => (await messages()).filter((row) => row.payload?.action === 'run-request-ended');
  const reread = (row) => ApprovalAction.findById(row._id).lean();

  let nova;
  beforeEach(async () => {
    restoreEnv();
    process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';
    RETENTION_ENV.filter((key) => key !== 'PG_HOST').forEach((key) => { delete process.env[key]; });
    ['log', 'warn', 'error'].forEach((level) => jest.spyOn(console, level).mockImplementation(() => {}));
    await clearMongoDb();
    await pool.query('DELETE FROM messages');
    await pool.query('DELETE FROM pods');
    owner = await User.create({ username: 'ana', email: 'ana@example.test', password: 'x'.repeat(12) });
    asker = await User.create({ username: 'ben', email: 'ben@example.test', password: 'x'.repeat(12) });
    pod = await Pod.create({ name: 'Launch', type: 'team', createdBy: owner._id, members: [owner._id, asker._id] });
    await pool.query('INSERT INTO pods (id, name, type, created_by) VALUES ($1, $2, $3, $4)',
      [String(pod._id), 'Launch', 'team', String(owner._id)]);
    nova = await addAgent('nova', owner);
  });

  test('the waiting request ends as its own ending, the answered one is untouched, and all the messages go', async () => {
    const answered = await hold(nova);
    await resolveApproval({ approvalId: String(answered.row._id), callerUserId: String(owner._id), decision: 'approved' });
    const answeredRow = await reread(answered.row);
    const waiting = await hold(nova);
    expect(await AttentionItem.countDocuments({ 'source.id': String(waiting.row._id), status: 'open' })).toBe(1);
    await say(asker._id, 'just talking');
    await age(31);
    const old = await ids();
    mockEmit.mockClear();
    mockEnqueue.mockClear();

    await runMessageRetention();

    const left = await ids();
    old.forEach((id) => expect(left).not.toContain(id));
    const ended = await reread(waiting.row);
    expect(ended.status).toBe('expired');
    expect(ended.resolvedAt).toBeInstanceOf(Date);
    ['decision', 'resolvedBy', 'decidedBy', 'executedAt'].forEach((field) => expect(ended[field]).toBeUndefined());
    expect(await reread(answered.row)).toEqual(answeredRow);
    // An open page gets the ended card before its message goes.
    expect(mockEmit).toHaveBeenCalledWith('messageCardUpdated', expect.objectContaining({
      messageId: waiting.row.messageId, payload: expect.objectContaining({ status: 'expired', actionType: 'run_request' }),
    }));
    expect(await AttentionItem.countDocuments({ 'source.id': String(waiting.row._id), status: 'open' })).toBe(0);
    expect(mockEnqueue).not.toHaveBeenCalled();

    // The person who asked is told, though their own message went in the same run.
    const lines = await endedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      user_id: String(nova.bot._id), message_type: 'system', thread_root_id: null,
      content: "ben's request to Nova ended without an answer. ben can ask again.",
    });
    expect(lines[0].payload).toMatchObject({ requesterName: 'ben', agentLabel: 'Nova' });
    // pg-mem leaves the reference to a deleted row in place; Postgres clears it.
    if (REAL_PG) expect(lines[0].reply_to_message_id).toBeNull();
  });

  test('a second run does not tell them again', async () => {
    await hold(nova);
    await age(31);
    await runMessageRetention();
    await runMessageRetention();
    expect(await endedLines()).toHaveLength(1);
  });

  test('the line still posts when the request and its thread were already gone', async () => {
    const root = await say(owner._id, 'root');
    const { messageId } = await hold(nova, asker, root);
    await age(31);
    await pool.query('DELETE FROM messages WHERE id = $1::int OR id = $2::int', [root, messageId]);
    await runMessageRetention();
    expect(await endedLines()).toEqual([expect.objectContaining({ reply_to_message_id: null, thread_root_id: null })]);
  });

  test('a line that cannot be posted does not stop the clean-up', async () => {
    const { row } = await hold(nova);
    await age(31);
    const query = pool.query.bind(pool);
    const spy = jest.spyOn(pool, 'query').mockImplementation((sql, params) => (
      /INSERT INTO messages/.test(sql) ? Promise.reject(new Error('insert refused')) : query(sql, params)));
    await runMessageRetention();
    spy.mockRestore();
    expect((await reread(row)).status).toBe('expired');
    expect(await ids()).toEqual([]);
  });

  test('a request asked afterwards gets its own card', async () => {
    const first = await hold(nova);
    expect((await hold(nova)).held).toBe('pending');
    await age(31);
    await runMessageRetention();
    const next = await hold(nova);
    expect(next.held).toBe(true);
    expect(String(next.row._id)).not.toBe(String(first.row._id));
    expect(await ids()).toContain(next.row.messageId);
  });

  test('an answer that arrives during the clean-up wins', async () => {
    const { row } = await hold(nova);
    await age(31);
    const real = ApprovalAction.findOneAndUpdate.bind(ApprovalAction);
    // The clean-up has picked the card; the owner's answer lands before its close.
    const close = jest.spyOn(ApprovalAction, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const res = await resolveApproval({ approvalId: String(row._id), callerUserId: String(owner._id), decision: 'approved' });
      expect(res.status).toBe(200);
      return real(...args);
    });
    await runMessageRetention();
    expect(close).toHaveBeenCalledTimes(2);
    expect(await reread(row)).toMatchObject({ status: 'resolved', decision: 'approved' });
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(await endedLines()).toHaveLength(0);
    expect(await ids()).not.toContain(row.messageId);
  });

  test('a request that cannot be closed keeps its card until a run can close it', async () => {
    const { row, messageId } = await hold(nova);
    await age(31);
    jest.spyOn(ApprovalAction, 'findOneAndUpdate').mockRejectedValueOnce(new Error('store down'));
    await runMessageRetention();
    expect(await ids()).toEqual([row.messageId]);
    expect(await ids()).not.toContain(messageId);
    expect((await reread(row)).status).toBe('flagged');
    await runMessageRetention();
    expect(await ids()).not.toContain(row.messageId);
    expect((await reread(row)).status).toBe('expired');
  });

  test('a card inside the window stays, and so does its request', async () => {
    const { row } = await hold(nova);
    await age(20);
    await runMessageRetention();
    expect(await ids()).toContain(row.messageId);
    expect((await reread(row)).status).toBe('flagged');
  });

  test('one run ends only the request whose own card is past the window', async () => {
    const visitor = await User.create({ username: 'cy', email: 'cy@example.test', password: 'x'.repeat(12) });
    const old = await hold(nova);
    const recent = await hold(nova, visitor);
    // The recent request's message is past the window, its card is not. The
    // third message is old and names that request, but is not its card.
    const stray = await say(nova.bot._id, 'copy', {
      type: 'card', payload: { actionType: 'run_request', approvalId: String(recent.row._id) },
    });
    await age(31, [old.row.messageId, old.messageId, recent.messageId, stray]);
    await age(29, [recent.row.messageId]);
    await runMessageRetention();
    const left = await ids();
    expect(left).toContain(recent.row.messageId);
    [old.row.messageId, recent.messageId, stray].forEach((id) => expect(left).not.toContain(id));
    expect((await reread(old.row)).status).toBe('expired');
    expect(await reread(recent.row)).toMatchObject({ status: 'flagged', messageId: recent.row.messageId });
    expect(await endedLines()).toHaveLength(1);
  });

  test('a card whose id was never saved on its request still ends it', async () => {
    const { row } = await hold(nova);
    await ApprovalAction.updateOne({ _id: row._id }, { $unset: { messageId: 1 } });
    await age(31);
    await runMessageRetention();
    expect(await reread(row)).toMatchObject({ status: 'expired', messageId: row.messageId });
  });

  const openItems = (row) => AttentionItem.countDocuments({ 'source.id': String(row._id), status: 'open' });
  // `createdAt` is immutable to mongoose, so the row is aged under it.
  const ageRow = (row, days) => ApprovalAction.collection.updateOne(
    { _id: row._id }, { $set: { createdAt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) } },
  );
  const dropCard = (row) => pool.query('DELETE FROM messages WHERE id = $1::int', [row.messageId]);

  test('a request past the window whose card is already gone ends, and the next one gets a card', async () => {
    const { row } = await hold(nova);
    await dropCard(row);
    await ageRow(row, 31);
    await runMessageRetention();
    const ended = await reread(row);
    expect(ended.status).toBe('expired');
    expect(ended.decision).toBeUndefined();
    expect(await openItems(row)).toBe(0);
    expect(await endedLines()).toHaveLength(1);
    const next = await hold(nova);
    expect(next.held).toBe(true);
    expect(await ids()).toContain(next.row.messageId);
  });

  test('a request inside the window whose card is gone stays', async () => {
    const { row } = await hold(nova);
    await dropCard(row);
    await ageRow(row, 29);
    await runMessageRetention();
    expect((await reread(row)).status).toBe('flagged');
    expect(await openItems(row)).toBe(1);
  });

  test('a request whose card is stored under another id stays while that card does', async () => {
    const { row } = await hold(nova);
    await ApprovalAction.updateOne({ _id: row._id }, { $set: { messageId: '6b0000000000000000000001' } });
    await ageRow(row, 31);
    await runMessageRetention();
    expect((await reread(row)).status).toBe('flagged');
    await age(31);
    await runMessageRetention();
    expect(await ids()).not.toContain(row.messageId);
    expect((await reread(row)).status).toBe('expired');
  });

  test('requests with no card are left alone when the cards cannot be read', async () => {
    const { row } = await hold(nova);
    await dropCard(row);
    await ageRow(row, 31);
    const query = pool.query.bind(pool);
    const spy = jest.spyOn(pool, 'query').mockImplementation((sql, params) => (
      /approvalId' IN/.test(sql) ? Promise.reject(new Error('read refused')) : query(sql, params)));
    await runMessageRetention();
    spy.mockRestore();
    expect((await reread(row)).status).toBe('flagged');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('requests with no card'), 'read refused');
  });

  // Fail the first write that closes this request's inbox item.
  const failInboxOnce = (row) => {
    const real = AttentionItem.updateMany.bind(AttentionItem);
    let failed = false;
    jest.spyOn(AttentionItem, 'updateMany').mockImplementation((filter, ...rest) => {
      if (!failed && String(filter['source.id']) === String(row._id)) {
        failed = true;
        return Promise.reject(new Error('inbox down'));
      }
      return real(filter, ...rest);
    });
  };

  test('an inbox item that cannot be closed keeps the card, and the next run closes both', async () => {
    const { row } = await hold(nova);
    await age(31);
    failInboxOnce(row);
    await runMessageRetention();
    expect(await ids()).toContain(row.messageId);
    expect(await openItems(row)).toBe(1);
    await runMessageRetention();
    expect(await ids()).not.toContain(row.messageId);
    expect(await openItems(row)).toBe(0);
    expect((await reread(row)).status).toBe('expired');
    expect(await endedLines()).toHaveLength(1);
  });

  test('with no card to keep, a failed inbox write leaves the request for the next run', async () => {
    const { row } = await hold(nova);
    await dropCard(row);
    await ageRow(row, 31);
    failInboxOnce(row);
    await runMessageRetention();
    expect((await reread(row)).status).toBe('flagged');
    await runMessageRetention();
    expect((await reread(row)).status).toBe('expired');
    expect(await openItems(row)).toBe(0);
    expect(await endedLines()).toHaveLength(1);
  });

  test('with no card to keep, a request whose own write fails after its inbox item closed is ended by the next run', async () => {
    const { row } = await hold(nova);
    await dropCard(row);
    await ageRow(row, 31);
    jest.spyOn(ApprovalAction, 'findOneAndUpdate').mockRejectedValueOnce(new Error('store down'));
    await runMessageRetention();
    expect(await openItems(row)).toBe(0);
    const waiting = await reread(row);
    expect(waiting.status).toBe('flagged');
    expect(waiting.params.request).toBe('summarize the notes');
    expect(waiting.heldEvent.payload.content).toBe('summarize the notes');
    expect(await endedLines()).toHaveLength(0);
    await runMessageRetention();
    const ended = await reread(row);
    expect(ended.status).toBe('expired');
    expect(JSON.stringify(ended)).not.toContain('summarize');
    expect(await openItems(row)).toBe(0);
    expect(await endedLines()).toHaveLength(1);
  });

  test('a run that stopped after the close is finished by the next one, with no second line', async () => {
    const { row } = await hold(nova);
    await ApprovalAction.updateOne({ _id: row._id }, { $set: { status: 'expired', resolvedAt: new Date() } });
    await age(31);
    await runMessageRetention();
    expect(await ids()).not.toContain(row.messageId);
    expect(await openItems(row)).toBe(0);
    expect(await endedLines()).toHaveLength(0);
  });

  test('a late answer closes an inbox item the ending left open', async () => {
    const { row } = await hold(nova);
    await ApprovalAction.updateOne({ _id: row._id }, { $set: { status: 'expired', resolvedAt: new Date() } });
    expect(await openItems(row)).toBe(1);
    const res = await resolveApproval({ approvalId: String(row._id), callerUserId: String(owner._id), decision: 'approved' });
    expect(res.status).toBe(409);
    expect(await openItems(row)).toBe(0);
    expect(await AttentionItem.findOne({ 'source.id': String(row._id) }).lean()).not.toHaveProperty('detail');
  });

  test('a shorter window, when the disk is full, ends the requests whose cards it takes', async () => {
    const { row } = await hold(nova);
    await age(20);
    process.env.PG_RETENTION_STEP_DAYS = '15';
    const sizes = [8 * GIB, 8 * GIB, GIB];
    const query = pool.query.bind(pool);
    const spy = jest.spyOn(pool, 'query').mockImplementation((sql, params) => (
      /pg_database_size/.test(sql) ? Promise.resolve({ rows: [{ size: String(sizes.shift()) }] }) : query(sql, params)));
    await runMessageRetention();
    spy.mockRestore();
    expect(await ids()).not.toContain(row.messageId);
    expect((await reread(row)).status).toBe('expired');
  });

  // pg-mem doesn't match the array parameters the listed-pod rule uses.
  (REAL_PG ? test : test.skip)('a listed pod: a kept card keeps its request, and one that expires by author ends its request', async () => {
    const visitor = await User.create({ username: 'cy', email: 'cy@example.test', password: 'x'.repeat(12) });
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: visitor._id } });
    const theirs = await addAgent('milo', visitor);
    const kept = await hold(nova);
    // The team asked the visitor's agent: the card goes, the request it answers stays.
    const expiring = await hold(theirs, owner);
    await age(31);
    process.env.PG_RETENTION_EXEMPT_POD_IDS = String(pod._id);
    process.env.PG_RETENTION_TEAM_USER_IDS = String(owner._id);

    await runMessageRetention();

    const left = await ids();
    expect(left).toContain(kept.row.messageId);
    expect((await reread(kept.row)).status).toBe('flagged');
    expect(left).not.toContain(expiring.row.messageId);
    expect((await reread(expiring.row)).status).toBe('expired');
    expect(left).toContain(expiring.messageId);
    expect(await endedLines()).toEqual([expect.objectContaining({ reply_to_message_id: Number(expiring.messageId) })]);
  });

  test.each([
    ['Approve', { decision: 'approved' }],
    ['Narrow', { decision: 'approved', narrowedTo: 'only the first' }],
    ['Decline', { decision: 'declined' }],
  ])('a late %s is told the request ended, and nothing runs', async (_name, answer) => {
    const { row } = await hold(nova);
    await age(31);
    await runMessageRetention();
    const res = await resolveApproval({ approvalId: String(row._id), callerUserId: String(owner._id), ...answer });
    expect(res.status).toBe(409);
    expect(res.body.approval).toMatchObject({ actionType: 'run_request', status: 'expired', params: { requesterName: 'ben' } });
    expect(res.body.approval.decision).toBeUndefined();
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect((await reread(row)).status).toBe('expired');
  });

  describe('the copy of the message', () => {
    const WORDS = 'summarize the notes';
    const answer = (row, how) => resolveApproval({
      approvalId: String(row._id), callerUserId: String(owner._id), ...how,
    });
    const cardOf = async (row) => (await messages()).find((message) => String(message.id) === row.messageId);
    const expectOnlyIdsLeft = async (row, messageId, threadRootId = null, more = {}) => {
      const left = await reread(row);
      expect(JSON.stringify(left)).not.toContain('summarize');
      expect(left.heldEvent).toEqual({ type: 'chat.mention', payload: { messageId, threadRootId, ...more } });
      expect(left.params).toEqual({
        requesterUserId: String(asker._id), requesterName: 'ben', podName: 'Launch', reach: ['pod:read', 'pod:post'],
      });
      return left;
    };
    const claim = () => RealEvents.list({ agentName: 'nova', instanceId: 'default', podIds: [String(pod._id)] });

    beforeEach(() => { mockEnqueue.mockImplementation((...args) => RealEvents.enqueue(...args)); });

    test('declined: it goes with the answer; who asked, who answered, the line and the card stay', async () => {
      const root = await say(owner._id, 'root');
      const { row, messageId } = await hold(nova, asker, root);
      const res = await answer(row, { decision: 'declined' });
      expect(res.body.approval).toMatchObject({ status: 'resolved', params: { request: WORDS } });
      const left = await expectOnlyIdsLeft(row, messageId, root);
      expect(left).toMatchObject({ status: 'resolved', decision: 'declined', resolvedBy: owner._id });
      expect(left.resolvedAt).toBeInstanceOf(Date);
      expect((await cardOf(row)).payload).toMatchObject({ decision: 'declined', params: { request: WORDS } });
      expect((await messages()).find((message) => message.payload?.action === 'run-request-declined'))
        .toMatchObject({ reply_to_message_id: Number(messageId) });
    });

    test('ended with its card: it goes, and an open page still gets the words the card had', async () => {
      const { row, messageId } = await hold(nova);
      await age(31);
      mockEmit.mockClear();
      await runMessageRetention();
      expect((await expectOnlyIdsLeft(row, messageId)).status).toBe('expired');
      expect(mockEmit).toHaveBeenCalledWith('messageCardUpdated', expect.objectContaining({
        payload: expect.objectContaining({ status: 'expired', params: expect.objectContaining({ request: WORDS }) }),
      }));
      const late = await answer(row, { decision: 'approved' });
      expect(late.status).toBe(409);
      expect(late.body.approval.params).toMatchObject({ requesterName: 'ben' });
      expect(late.body.approval.params).not.toHaveProperty('request');
    });

    test('ended after its card was gone: it goes', async () => {
      const { row, messageId } = await hold(nova);
      await dropCard(row);
      await ageRow(row, 31);
      await runMessageRetention();
      expect((await expectOnlyIdsLeft(row, messageId)).status).toBe('expired');
    });

    test('no card could be posted: it goes', async () => {
      mockPostMessage.mockImplementation(async () => ({ success: false }));
      expect(await holdRunRequest({
        install: nova.install.toObject(),
        event: {
          agentName: 'nova', instanceId: 'default', podId: String(pod._id), type: 'chat.mention',
          payload: { messageId: '900', content: WORDS, rawContent: WORDS, userId: String(asker._id) },
        },
        ownerUserId: String(owner._id),
        requesterUserId: String(asker._id),
        requesterName: 'ben',
        request: WORDS,
      })).toBe(false);
      expect((await expectOnlyIdsLeft(await ApprovalAction.findOne({}).lean(), '900')).status).toBe('moot');
    });

    test('asked in a comment: the words of the comment and its post go too, and the row still says which they were', async () => {
      const thread = { postId: new mongoose.Types.ObjectId(), commentId: new mongoose.Types.ObjectId() };
      const { row } = await hold(nova, asker, null, {
        // A comment's event names no message (postController).
        messageId: undefined, thread: { ...thread, postContent: 'the launch plan', commentText: WORDS },
      });
      expect(row.params.post).toBe('the launch plan');
      const res = await answer(row, { decision: 'declined' });
      expect(res.body.approval.params).toMatchObject({ request: WORDS, post: 'the launch plan' });
      expect(JSON.stringify(await expectOnlyIdsLeft(row, null, null, { thread }))).not.toContain('launch plan');
    });

    test('approved: it goes once the run is queued, and a delivery that dies is retried with the whole text', async () => {
      const { row, messageId } = await hold(nova);
      await answer(row, { decision: 'approved' });
      expect(await expectOnlyIdsLeft(row, messageId)).toMatchObject({ decision: 'approved', executedAt: expect.any(Date) });
      expect((await cardOf(row)).payload.params.request).toBe(WORDS);

      const first = await claim();
      expect(first).toHaveLength(1);
      // The runtime never acknowledged it, so the queue's own pass hands it out again.
      await AgentEvent.updateOne({ _id: first[0]._id }, { $set: { deliveredAt: new Date(Date.now() - 60 * 60 * 1000) } });
      expect((await RealEvents.garbageCollect()).requeuedDelivered).toBe(1);
      const [again] = await claim();
      expect(String(again._id)).toBe(String(first[0]._id));
      expect(again.payload).toMatchObject({ rawContent: WORDS, runRequestId: String(row._id), messageId });
      expect(again.payload.content).toContain(WORDS);
    });

    test('approved as a narrower version: the event has it, the card has both texts, the row neither', async () => {
      const { row, messageId } = await hold(nova);
      const res = await answer(row, { decision: 'approved', narrowedTo: 'only the first' });
      const shown = { request: WORDS, narrowedTo: 'only the first' };
      expect(res.body.approval.params).toMatchObject(shown);
      expect((await cardOf(row)).payload.params).toMatchObject(shown);
      const left = await expectOnlyIdsLeft(row, messageId);
      expect(JSON.stringify(left)).not.toContain('only the first');
      expect(left.executionResult).toEqual({ delivered: true, narrowed: true });
      const [event] = await claim();
      expect(event.payload).toMatchObject({ rawContent: 'only the first', narrowedTo: 'only the first' });
    });

    test('approved into a wake already waiting: that wake holds the text, and the row lets go', async () => {
      const { row, messageId } = await hold(nova);
      const earlier = await RealEvents.enqueue({
        agentName: 'nova', instanceId: 'default', podId: String(pod._id), type: 'chat.mention',
        payload: { messageId: '1', content: 'hello', rawContent: 'hello', userId: String(asker._id), threadRootId: null },
      });
      await answer(row, { decision: 'approved' });
      await expectOnlyIdsLeft(row, messageId);
      const stored = await AgentEvent.find({}).lean();
      expect(stored.map((event) => String(event._id))).toEqual([String(earlier._id)]);
      expect(stored[0].payload.coalesced).toEqual([expect.objectContaining({ messageId, rawContent: WORDS })]);
    });

    describe('in the owner\'s inbox item', () => {
      const itemOf = (row) => AttentionItem.findOne({ 'source.id': String(row._id) }).lean();
      const expectNoWords = async (row, was) => {
        const { detail, status, resolvedAt, updatedAt, ...rest } = await itemOf(row);
        expect(detail).toBeUndefined();
        expect(status).toBe('resolved');
        const { detail: words, status: before, updatedAt: then, ...same } = was;
        expect([words, before]).toEqual([WORDS, 'open']);
        expect(rest).toEqual(same);
      };

      test.each([
        ['approved', { decision: 'approved' }],
        ['declined', { decision: 'declined' }],
      ])('%s: it goes with the answer, and who asked, when and the card stay', async (_how, how) => {
        const { row } = await hold(nova);
        const was = await itemOf(row);
        await answer(row, how);
        await expectNoWords(row, was);
      });

      test('ended with its card, or after its card was gone: it goes', async () => {
        const visitor = await User.create({ username: 'cy', email: 'cy@example.test', password: 'x'.repeat(12) });
        const [withCard, without] = [(await hold(nova)).row, (await hold(nova, visitor)).row];
        const was = [await itemOf(withCard), await itemOf(without)];
        await dropCard(without);
        await ageRow(without, 31);
        await age(31);
        await runMessageRetention();
        await expectNoWords(withCard, was[0]);
        await expectNoWords(without, was[1]);
      });

      test('made before the clean-up took text along: it stays when the card ages out, and on a late answer', async () => {
        const { row } = await hold(nova);
        await AttentionItem.updateOne({ 'source.id': String(row._id) }, { $unset: { textExpires: '' } });
        await age(31);
        await runMessageRetention();
        expect(await itemOf(row)).toMatchObject({ status: 'resolved', detail: WORDS });
        expect((await answer(row, { decision: 'approved' })).status).toBe(409);
        expect(await itemOf(row)).toMatchObject({ status: 'resolved', detail: WORDS });
      });

      test('made before then, and its card is already gone: it stays when the request ends', async () => {
        const { row } = await hold(nova);
        await AttentionItem.updateOne({ 'source.id': String(row._id) }, { $unset: { textExpires: '' } });
        await dropCard(row);
        await ageRow(row, 31);
        await runMessageRetention();
        expect((await reread(row)).status).toBe('expired');
        expect(await itemOf(row)).toMatchObject({ status: 'resolved', detail: WORDS });
      });

      test('the setting cannot be read: the card stays, and the next run finishes', async () => {
        const { row } = await hold(nova);
        await age(31);
        const settings = jest.spyOn(SystemSetting, 'findOne').mockImplementation(() => { throw new Error('settings down'); });
        await runMessageRetention();
        expect(await ids()).toContain(row.messageId);
        expect(await itemOf(row)).toMatchObject({ status: 'open', detail: WORDS });
        settings.mockRestore();
        await runMessageRetention();
        expect(await ids()).not.toContain(row.messageId);
        expect(await itemOf(row)).toMatchObject({ status: 'resolved' });
        expect(await itemOf(row)).not.toHaveProperty('detail');
      });

      test('closed earlier, when the owner left the pod: it still goes with the answer', async () => {
        const { row } = await hold(nova);
        await AttentionItem.updateOne({ 'source.id': String(row._id) }, { $set: { status: 'resolved', resolvedBy: 'membership' } });
        await answer(row, { decision: 'declined' });
        expect(await itemOf(row)).toMatchObject({ resolvedBy: 'membership' });
        expect(await itemOf(row)).not.toHaveProperty('detail');
      });

      test('while the request waits, it stays, even once the message has aged out', async () => {
        const { row, messageId } = await hold(nova);
        const was = await itemOf(row);
        await age(31, [messageId]);
        await runMessageRetention();
        expect(await ids()).not.toContain(messageId);
        expect(await itemOf(row)).toEqual(was);
      });

      test('another kind of approval keeps its own text', async () => {
        const { row } = await hold(nova);
        await ApprovalAction.updateOne({ _id: row._id }, { $set: { actionType: 'create_pod' } });
        await answer(row, { decision: 'declined' });
        expect(await itemOf(row)).toMatchObject({ status: 'resolved', detail: WORDS });
      });
    });

    test('approved but not queued: the row keeps it', async () => {
      const { row } = await hold(nova);
      mockEnqueue.mockRejectedValueOnce(new Error('queue down'));
      const res = await answer(row, { decision: 'approved' });
      expect(res.body.approval.executionError).toBe('queue down');
      const kept = await reread(row);
      expect(kept.executedAt).toBeUndefined();
      expect(kept.params.request).toBe(WORDS);
      expect(kept.heldEvent.payload.content).toBe(WORDS);
    });

    test.each([
      ['expired', { status: 'expired' }],
      ['declined', { status: 'resolved', decision: 'declined' }],
      ['approved', { status: 'resolved', decision: 'approved', executedAt: new Date() }],
      ['moot', { status: 'moot' }],
    ])('a request already %s with its copy stored keeps it, byte for byte', async (_how, fields) => {
      const { row } = await hold(nova);
      await ApprovalAction.collection.updateOne({ _id: row._id }, { $set: { ...fields, resolvedAt: new Date() } });
      const bytes = async () => (await ApprovalAction.collection.findOne({ _id: row._id }, { raw: true })).toString('hex');
      const before = await bytes();
      for (const how of [{ decision: 'approved' }, { decision: 'approved', narrowedTo: 'less' }, { decision: 'declined' }]) {
        // eslint-disable-next-line no-await-in-loop -- one late answer after another
        expect((await answer(row, how)).status).toBe(409);
      }
      expect(await bytes()).toBe(before);
      // Aged first, since that write is the test's own; then a run with its card, and one without.
      await ageRow(row, 31);
      const aged = await bytes();
      await age(31);
      await runMessageRetention();
      expect(await ids()).not.toContain(row.messageId);
      await runMessageRetention();
      expect(await bytes()).toBe(aged);
      expect((await reread(row)).params.request).toBe(WORDS);
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    describe('the script for rows finished before their copy went with them', () => {
      const finishedEarlier = async (row, fields) => {
        const { _id, ...rest } = row;
        const { insertedId } = await ApprovalAction.collection.insertOne({ ...rest, ...fields });
        return insertedId;
      };
      const everyRow = () => ApprovalAction.find({}).sort({ _id: 1 }).lean();

      test('counts them by ending, and changes nothing', async () => {
        const visitor = await User.create({ username: 'cy', email: 'cy@example.test', password: 'x'.repeat(12) });
        const done = await hold(nova);
        await answer(done.row, { decision: 'declined' });
        const { row } = await hold(nova);
        await finishedEarlier(row, { status: 'resolved', decision: 'approved', executedAt: new Date() });
        await finishedEarlier(row, { status: 'resolved', decision: 'approved', executionError: 'queue down' });
        await finishedEarlier(row, { status: 'expired' });
        await finishedEarlier(row, { status: 'expired', ownerUserId: visitor._id });
        const before = await everyRow();

        expect(await heldCopies([])).toEqual([
          { status: 'expired', decision: null, started: false, count: 2 },
          { status: 'resolved', decision: 'approved', started: false, count: 1 },
          { status: 'resolved', decision: 'approved', started: true, count: 1 },
        ]);
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/still hold a copy: 4$/));
        await expect(heldCopies(['--all'])).rejects.toThrow('unknown argument');
        await expect(heldCopies(['--apply', '--all'])).rejects.toThrow('unknown argument');
        expect(await everyRow()).toEqual(before);
      });

      test('--apply takes only the copy off finished rows, and leaves an open request whole', async () => {
        const { row: open, messageId } = await hold(nova);
        const at = new Date('2026-11-11T08:00:00Z');
        const answered = { resolvedBy: owner._id, resolvedAt: at, updatedAt: at };
        const endings = [
          { status: 'resolved', decision: 'declined', ...answered },
          { status: 'resolved', decision: 'approved', executedAt: at, ...answered },
          { status: 'resolved', decision: 'approved', executionError: 'queue down', ...answered },
          { status: 'expired', resolvedAt: at, updatedAt: at },
          { status: 'moot', updatedAt: at },
        ];
        const finished = [];
        for (const fields of endings) {
          // eslint-disable-next-line no-await-in-loop -- in order, so the ids sort as listed
          finished.push(await finishedEarlier(open, fields));
        }
        // Another kind of approval that happens to have a field of the same name.
        await ApprovalAction.collection.insertOne({
          podId: pod._id, ownerUserId: owner._id, agentName: 'nova', actionType: 'tool_call', status: 'resolved',
          summary: 'a tool call', params: { request: WORDS },
        });
        const before = await everyRow();

        expect(await heldCopies(['--apply'])).toEqual([]);
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/cleared: 5$/));

        const params = {
          requesterUserId: String(asker._id), requesterName: 'ben', podName: 'Launch', reach: ['pod:read', 'pod:post'],
        };
        const heldEvent = { type: 'chat.mention', payload: { messageId, threadRootId: null } };
        const ofFinished = new Set(finished.map(String));
        expect(await everyRow()).toEqual(before.map((was) => (
          ofFinished.has(String(was._id)) ? { ...was, params, heldEvent } : was)));

        // The open one still runs, with the whole text.
        await answer(open, { decision: 'approved' });
        expect((await claim())[0].payload.rawContent).toBe(WORDS);
        await heldCopies(['--apply']);
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/cleared: 0$/));
      });

      test('--apply keeps what an unusual row has and adds nothing to it', async () => {
        const { row: open } = await hold(nova);
        const thread = { postId: new mongoose.Types.ObjectId(), commentId: new mongoose.Types.ObjectId() };
        const inComment = await finishedEarlier(open, {
          status: 'resolved',
          decision: 'approved',
          params: { requesterName: 'ben', request: WORDS, post: WORDS, narrowedTo: WORDS },
          heldEvent: { type: 'chat.mention', payload: { thread: { ...thread, postContent: WORDS, commentText: WORDS } } },
        });
        const { heldEvent, ...noEvent } = open;
        const withoutEvent = await finishedEarlier(noEvent, { status: 'expired', params: { request: WORDS } });

        await heldCopies(['--apply']);

        const cleared = await reread({ _id: inComment });
        expect(cleared.params).toEqual({ requesterName: 'ben' });
        expect(cleared.heldEvent).toEqual({ type: 'chat.mention', payload: { messageId: null, threadRootId: null, thread } });
        const bare = await reread({ _id: withoutEvent });
        expect(bare.params).toEqual({});
        expect(bare).not.toHaveProperty('heldEvent');
      });

      test('--apply in the middle of an approval: the run still gets the whole text, and the row stays clear', async () => {
        const { row, messageId } = await hold(nova);
        mockEnqueue.mockImplementationOnce(async (...args) => {
          await heldCopies(['--apply']);
          expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/cleared: 1$/));
          return RealEvents.enqueue(...args);
        });
        await answer(row, { decision: 'approved' });
        expect((await claim())[0].payload.rawContent).toBe(WORDS);
        await expectOnlyIdsLeft(row, messageId);
      });

      test('--apply passes over a request that is no longer finished when its turn comes', async () => {
        const { row: open } = await hold(nova);
        const id = await finishedEarlier(open, { status: 'expired' });
        const find = ApprovalAction.find.bind(ApprovalAction);
        jest.spyOn(ApprovalAction, 'find').mockImplementationOnce((...args) => ({
          select: (fields) => ({
            lean: async () => {
              const rows = await find(...args).select(fields).lean();
              await ApprovalAction.collection.updateOne({ _id: id }, { $set: { status: 'flagged' } });
              return rows;
            },
          }),
        }));
        await heldCopies(['--apply']);
        expect((await ApprovalAction.findById(id).lean()).params.request).toBe(WORDS);
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/cleared: 0$/));
      });
    });
  });
});
