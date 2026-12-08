/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F740, the F730 prod walk's sequence on the real mention path: one BYO
 * "Claude Code" alone in a pod, then a second one installed beside it. The
 * label resolver shows the second as "Claude Code (Default)", but both installs
 * are labelled "Claude Code". On prod a hand-typed @claude-code then woke the
 * second (the later install took the shared slug), @claude-code-default woke
 * neither, and the first message's chip re-pointed to the second agent.
 *
 * Real Mongo for identities, installs and events; the message store is the
 * tier's (pg-mem at Tier 0, migrated real Postgres at Tier 1).
 */
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const REAL_PG = process.env.INTEGRATION_TEST === 'true';

const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../config/socket', () => ({ getIO: () => null }));

const createPgMemPool = async () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const pool = new (newDb().adapters.createPg().Pool)();
  await pool.query(`CREATE TABLE users (
    _id VARCHAR(255) PRIMARY KEY, username VARCHAR(255), profile_picture TEXT, is_bot BOOLEAN
  )`);
  await pool.query(`CREATE TABLE pods (
    id VARCHAR(255) PRIMARY KEY, name VARCHAR(100), type VARCHAR(50), created_by VARCHAR(255),
    updated_at TIMESTAMP WITH TIME ZONE
  )`);
  await pool.query(`CREATE TABLE messages (
    id SERIAL PRIMARY KEY,
    legacy_mongo_id VARCHAR(255),
    pod_id VARCHAR(255) NOT NULL,
    user_id VARCHAR(255) NOT NULL,
    content TEXT,
    message_type VARCHAR(50) DEFAULT 'text',
    author_kind VARCHAR(20),
    payload JSONB,
    summary TEXT,
    kind VARCHAR(20),
    receipt JSONB,
    mention_targets JSONB,
    reply_to_message_id INTEGER,
    thread_root_id INTEGER,
    top_level_answer BOOLEAN,
    owner_user_id VARCHAR(24), on_behalf_of_user_id VARCHAR(24),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`);
  return { pool, close: async () => undefined };
};

const createTierPg = async () => {
  if (!REAL_PG) return createPgMemPool();
  /* eslint-disable global-require */
  const { createRealPgSchema } = require('../utils/realPgSchema');
  const { runPgMigrations } = require('../../config/run-pg-migrations');
  /* eslint-enable global-require */
  const database = await createRealPgSchema();
  try {
    await runPgMigrations(database.pool);
  } catch (error) {
    await database.close();
    throw error;
  }
  return database;
};

jest.setTimeout(60000);

describe('a hand-typed slug reaches the agent shown with that name, and a chip keeps its agent (F740)', () => {
  const pgHost = process.env.PG_HOST;
  let database;
  let pool;
  let PGMessage;
  let AgentMentionService;
  let AgentEvent;
  let AgentIdentityService;
  let AgentInstallation;
  let Pod;
  let User;
  let human;
  let pod;

  beforeAll(async () => {
    if (!REAL_PG) process.env.PG_HOST = 'pg-mem';
    await setupMongoDb();
    database = await createTierPg();
    pool = database.pool;
    mockDbPg.pool = pool;
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    PGMessage = require('../../models/pg/Message');
    AgentMentionService = require('../../services/agentMentionService');
    AgentEvent = require('../../models/AgentEvent');
    AgentIdentityService = require('../../services/agentIdentityService');
    ({ AgentInstallation } = require('../../models/AgentRegistry'));
    Pod = require('../../models/Pod');
    User = require('../../models/User');
    /* eslint-enable global-require */
  });
  afterAll(async () => {
    if (pgHost === undefined) delete process.env.PG_HOST; else process.env.PG_HOST = pgHost;
    jest.restoreAllMocks();
    if (database) await database.close();
    await closeMongoDb();
  });
  beforeEach(async () => {
    jest.spyOn(AgentIdentityService, 'syncUserToPostgreSQL').mockResolvedValue(undefined);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await clearMongoDb();
    if (REAL_PG) {
      await pool.query('TRUNCATE TABLE messages, pod_members, pods, users RESTART IDENTITY CASCADE');
    } else {
      await pool.query('DELETE FROM messages');
      await pool.query('DELETE FROM users');
      await pool.query('DELETE FROM pods');
    }
    human = await User.create({ username: 'asker', email: 'asker@example.test', password: 'x'.repeat(12) });
    await pool.query('INSERT INTO users (_id, username, is_bot) VALUES ($1, $2, false)', [String(human._id), 'asker']);
    pod = await Pod.create({ name: 'walk', type: 'team', createdBy: human._id, members: [human._id] });
    await pool.query(
      'INSERT INTO pods (id, name, type, created_by) VALUES ($1, $2, $3, $4)',
      [String(pod._id), 'walk', 'team', String(human._id)],
    );
  });

  // As install.ts does: the identity (told the pod), the join, then the install
  // row, whose label is the one the owner typed.
  const install = async (agentName) => {
    const user = await AgentIdentityService.getOrCreateAgentUser(agentName, {
      instanceId: 'default', displayName: 'Claude Code', podId: pod._id,
    });
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: user._id } });
    await AgentInstallation.create({
      agentName, instanceId: 'default', podId: pod._id, displayName: 'Claude Code',
      version: '1.0.0', status: 'active', installedBy: human._id,
    });
    return user;
  };

  const say = async (content) => {
    const row = await PGMessage.create(String(pod._id), String(human._id), content, 'text');
    await AgentMentionService.enqueueMentions({
      podId: pod._id,
      message: { ...row, _id: row.id, content: row.content },
      userId: human._id,
      username: human.username,
    });
    return row;
  };
  // The messages an agent's mention events carry, read on the rows: the
  // service's list hands events out, and a mention that arrives while one is
  // pending joins it (payload.coalesced) rather than queueing its own.
  const reached = async (agentName) => {
    const events = await AgentEvent.find({
      agentName, instanceId: 'default', podId: pod._id, type: 'chat.mention',
    }).lean();
    return events.flatMap((event) => [
      event.payload?.messageId,
      ...(event.payload?.coalesced || []).map((entry) => entry.messageId),
    ]).map(String).sort();
  };
  // The record is written after enqueueMentions returns (not awaited, so it
  // never holds a wake): read until it lands, or until it plainly won't.
  const targetsOf = async (row) => {
    let stored = null;
    for (let attempt = 0; attempt < 40 && stored === null; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      stored = (await PGMessage.findById(String(row.id))).mention_targets;
      // eslint-disable-next-line no-await-in-loop
      if (stored === null) await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
    return stored;
  };

  test('the walk: the first keeps @claude-code, the suffixed name reaches the second, chip 1 stays', async () => {
    const a = await install('f740-cc-a');
    expect(a.botMetadata.displayName).toBe('Claude Code');
    const first = await say('@claude-code are you there?');
    expect(await reached('f740-cc-a')).toEqual([String(first.id)]);
    expect(await targetsOf(first)).toEqual([{
      handle: 'claude-code', agentName: 'f740-cc-a', instanceId: 'default', label: 'Claude Code',
    }]);

    const b = await install('f740-cc-b');
    expect(b.botMetadata.displayName).toBe('Claude Code (Default)');

    // On prod this woke the second agent.
    const second = await say('@claude-code again');
    expect(await reached('f740-cc-a')).toEqual([String(first.id), String(second.id)].sort());
    expect(await reached('f740-cc-b')).toEqual([]);
    expect((await targetsOf(second))[0].agentName).toBe('f740-cc-a');

    // On prod this woke neither.
    const third = await say('@claude-code-default hello');
    expect(await reached('f740-cc-b')).toEqual([String(third.id)]);
    expect(await reached('f740-cc-a')).toEqual([String(first.id), String(second.id)].sort());
    expect(await targetsOf(third)).toEqual([{
      handle: 'claude-code-default', agentName: 'f740-cc-b', instanceId: 'default', label: 'Claude Code (Default)',
    }]);

    // The first message still names the agent it reached.
    expect((await targetsOf(first))[0].agentName).toBe('f740-cc-a');
  });

  // CodeRabbit on bbb31c2f: the record kept the stored displayName. A codex
  // seat on instance nova stores the runtime's "Codex" and is shown as "nova"
  // (resolveAgentDisplayLabel, as the agent list and roster show it). Once the
  // agent leaves, a pinned chip falls back to the recorded label, so a raw one
  // turned @nova into "Codex" for good.
  test('the recorded label is the one the agent is shown with, not its stored displayName', async () => {
    const user = await AgentIdentityService.getOrCreateAgentUser('codex', { instanceId: 'nova', podId: pod._id });
    await User.updateOne({ _id: user._id }, { $set: { 'botMetadata.displayName': 'Codex' } });
    const stored = await User.findById(user._id).lean();
    expect(stored.botMetadata.displayName).toBe('Codex');
    expect(AgentIdentityService.resolveAgentDisplayLabel(stored)).toBe('nova');
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: user._id } });
    const live = await AgentInstallation.create({
      agentName: 'codex', instanceId: 'nova', podId: pod._id, displayName: 'Codex',
      version: '1.0.0', status: 'active', installedBy: human._id,
    });
    const row = await say('@nova can you look?');
    expect(await targetsOf(row)).toEqual([{
      handle: 'nova', agentName: 'codex', instanceId: 'nova', label: 'nova',
    }]);

    // After it leaves, the record still carries the label it was shown with.
    await AgentInstallation.updateOne({ _id: live._id }, { $set: { status: 'uninstalled' } });
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: user._id } });
    expect((await PGMessage.findById(String(row.id))).mention_targets[0].label).toBe('nova');
  });

  test('a message that names only a person records no targets', async () => {
    await install('f740-cc-a');
    const row = await say('@asker can you check this?');
    expect(await targetsOf(row)).toBeNull();
  });

  // The agent path keeps a handle a person also answers to (humanMentionHandles):
  // that held for install slugs, and now holds for the slug of the label an
  // agent is shown with. The record makes the chip agree with the route.
  test('a person named like an agent\'s shown label: the agent gets the mention, and the record says so', async () => {
    await install('f740-cc-a');
    await install('f740-cc-b');
    const namesake = await User.create({
      username: 'claude-code-default', email: 'namesake@example.test', password: 'x'.repeat(12),
    });
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: namesake._id } });
    const row = await say('@claude-code-default can you look?');
    expect(await reached('f740-cc-b')).toEqual([String(row.id)]);
    expect(await targetsOf(row)).toEqual([{
      handle: 'claude-code-default', agentName: 'f740-cc-b', instanceId: 'default', label: 'Claude Code (Default)',
    }]);
  });

  // The record is never awaited, so a write that hangs can't hold a wake: the
  // mention is queued and enqueueMentions returns while the write is pending.
  test('a target write that never settles does not hold the wake', async () => {
    await install('f740-cc-a');
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const write = jest.spyOn(PGMessage, 'setMentionTargets').mockImplementation(() => held.then(() => true));
    try {
      const outcome = await Promise.race([
        say('@claude-code are you there?').then((row) => ({ row })),
        new Promise((resolve) => { setTimeout(() => resolve('held'), 2000); }),
      ]);
      expect(outcome).not.toBe('held');
      expect(await reached('f740-cc-a')).toEqual([String(outcome.row.id)]);
      // The write was asked for, and is still pending.
      for (let attempt = 0; attempt < 40 && !write.mock.calls.length; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 25); });
      }
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      release();
      write.mockRestore();
    }
  });

  // A failed identity read leaves the install labels, which both say "Claude
  // Code". The shared slug still reaches one install, by the label resolver's
  // order (the one it let keep the bare name), never both: a second wake would
  // be a turn nobody asked for, on its owner's account. Nothing is recorded:
  // the pick was made without the labels, and the record is written once.
  test('identity labels unread: a shared install label reaches one agent, and nothing is recorded', async () => {
    await install('f740-cc-a');
    await install('f740-cc-b');
    const write = jest.spyOn(PGMessage, 'setMentionTargets');
    const realFind = User.find.bind(User);
    const find = jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      if (filter?.isBot === true && filter?.username?.$in) {
        return { select: () => ({ lean: () => Promise.reject(new Error('identity read failed')) }) };
      }
      return realFind(filter, ...rest);
    });
    try {
      const row = await say('@claude-code are you there?');
      // Tried twice, then the install labels alone.
      const failedRead = (attempt) => `[mention-map] identity label read failed (attempt ${attempt} of 2):`;
      expect(console.warn).toHaveBeenCalledWith(failedRead(1), 'identity read failed');
      expect(console.warn).toHaveBeenCalledWith(failedRead(2), 'identity read failed');
      expect(await reached('f740-cc-a')).toEqual([String(row.id)]);
      expect(await reached('f740-cc-b')).toEqual([]);
      expect(await targetsOf(row)).toBeNull();
      expect(write).not.toHaveBeenCalled();
      // CONTROL: once the labels read, the next message is recorded.
      find.mockRestore();
      const next = await say('@claude-code again');
      expect(await targetsOf(next)).toEqual([{
        handle: 'claude-code', agentName: 'f740-cc-a', instanceId: 'default', label: 'Claude Code',
      }]);
    } finally {
      find.mockRestore();
      write.mockRestore();
    }
  });

  // CodeRabbit on 62bd31bc: when both reads fail, @claude-code-default (routed
  // only by the second agent's identity label) reaches no agent. That is the
  // routing before identity labels existed; nothing retries it, so the miss is
  // reported: tagged in skipped and named in a warn line with the message id.
  test('both identity reads failing: a handle only an identity label routes is reported, not dropped', async () => {
    await install('f740-cc-a');
    await install('f740-cc-b');
    const realFind = User.find.bind(User);
    const find = jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      if (filter?.isBot === true && filter?.username?.$in) {
        return { select: () => ({ lean: () => Promise.reject(new Error('identity read failed')) }) };
      }
      return realFind(filter, ...rest);
    });
    try {
      const row = await PGMessage.create(String(pod._id), String(human._id), '@claude-code-default hello', 'text');
      const result = await AgentMentionService.enqueueMentions({
        podId: pod._id,
        message: { ...row, _id: row.id, content: row.content },
        userId: human._id,
        username: human.username,
      });
      expect(result.skipped).toContain('claude-code-default:labels-unread');
      // F757: the sender is told it reached nobody.
      expect(result.undelivered).toEqual(['claude-code-default']);
      expect(console.warn).toHaveBeenCalledWith(
        `[mention-map] identity labels unread: @claude-code-default reached no agent (message ${row.id});`
        + ' one that names an agent by its shown label is not retried',
      );
      expect(await reached('f740-cc-a')).toEqual([]);
      expect(await reached('f740-cc-b')).toEqual([]);
      // CONTROL: with the labels read, the same handle reaches its agent and
      // nothing is reported.
      find.mockRestore();
      console.warn.mockClear();
      const next = await say('@claude-code-default again');
      expect(await reached('f740-cc-b')).toEqual([String(next.id)]);
      expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('identity labels unread'));
    } finally {
      find.mockRestore();
    }
  });

  // F757: with both reads failed, a person's handle is tagged too, yet it still
  // reaches the person, so only the agent's handle is reported to the sender.
  // If the person read fails as well, nobody is reported: a notice on a
  // handle that did reach its person would be wrong.
  test('both identity reads failing: the sender hears about the agent handle, never a person\'s', async () => {
    await install('f740-cc-a');
    await install('f740-cc-b');
    const teammate = await User.create({ username: 'rhea', email: 'rhea@example.test', password: 'x'.repeat(12) });
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: teammate._id } });
    const realFind = User.find.bind(User);
    let personReadFails = false;
    const find = jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      if (filter?.isBot === true && filter?.username?.$in) {
        return { select: () => ({ lean: () => Promise.reject(new Error('identity read failed')) }) };
      }
      if (personReadFails && filter?.isBot === false && Array.isArray(filter?.$or)) {
        return { select: () => ({ lean: () => Promise.reject(new Error('person read failed')) }) };
      }
      return realFind(filter, ...rest);
    });
    const send = async (content) => {
      const row = await PGMessage.create(String(pod._id), String(human._id), content, 'text');
      return AgentMentionService.enqueueMentions({
        podId: pod._id,
        message: { ...row, _id: row.id, content: row.content },
        userId: human._id,
        username: human.username,
      });
    };
    try {
      const result = await send('@rhea @claude-code-default can one of you look?');
      expect(result.skipped)
        .toEqual(expect.arrayContaining(['rhea:labels-unread', 'claude-code-default:labels-unread']));
      expect(result.undelivered).toEqual(['claude-code-default']);

      personReadFails = true;
      const blind = await send('@rhea @claude-code-default once more');
      expect(blind.skipped).toContain('claude-code-default:labels-unread');
      expect(blind.undelivered).toBeUndefined();
      expect(console.warn).toHaveBeenCalledWith('[mention-map] person handle read failed:', 'person read failed');
    } finally {
      find.mockRestore();
    }
  });

  const failIdentityReads = () => {
    const realFind = User.find.bind(User);
    return jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      if (filter?.isBot === true && filter?.username?.$in) {
        return { select: () => ({ lean: () => Promise.reject(new Error('identity read failed')) }) };
      }
      return realFind(filter, ...rest);
    });
  };
  const sendWithLabelsUnread = async (content, extra = {}) => {
    const row = await PGMessage.create(String(pod._id), String(human._id), content, 'text');
    const result = await AgentMentionService.enqueueMentions({
      podId: pod._id,
      message: { ...row, _id: row.id, content: row.content },
      userId: human._id,
      username: human.username,
      ...extra,
    });
    return { row, result };
  };

  // CodeRabbit on b3ea90b9: a person's reply to an agent's message reaches that
  // agent by the reply edge, even with its label handle unresolved. Any agent's
  // turn might be the one the handle named, so nothing is reported, and a
  // resend can't become that agent's second turn.
  test('both identity reads failing: a reply to the agent reports nothing, since the agent took a turn', async () => {
    await install('f740-cc-a');
    const second = await install('f740-cc-b');
    const theirs = await PGMessage.create(String(pod._id), String(second._id), 'done, have a look', 'text');
    const find = failIdentityReads();
    try {
      const { row, result } = await sendWithLabelsUnread('@claude-code-default thanks, one more?', {
        replyToMessageId: theirs.id,
      });
      expect(result.skipped).toContain('claude-code-default:labels-unread');
      expect(result.implicit).toEqual(['f740-cc-b']);
      expect(result.undelivered).toBeUndefined();
      expect(await reached('f740-cc-b')).toEqual([String(row.id)]);

      // CONTROL: the same message with no reply edge reaches nobody, and is reported.
      const { result: alone } = await sendWithLabelsUnread('@claude-code-default one more?');
      expect(alone.implicit).toEqual([]);
      expect(alone.undelivered).toEqual(['claude-code-default']);
    } finally {
      find.mockRestore();
    }
  });

  // CodeRabbit on b3ea90b9: a person outside the pod doesn't get the message
  // either, so that handle is reported too; a member's isn't. The delivery
  // service keeps the not-in-pod notice for such a handle when it has one.
  test('both identity reads failing: a person outside the pod is reported, a member is not', async () => {
    await install('f740-cc-a');
    const member = await User.create({ username: 'rhea', email: 'rhea@example.test', password: 'x'.repeat(12) });
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: member._id } });
    await User.create({ username: 'nova', email: 'nova@example.test', password: 'x'.repeat(12) });
    const find = failIdentityReads();
    try {
      const { result } = await sendWithLabelsUnread('@rhea @nova are you around?');
      expect(result.skipped).toEqual(expect.arrayContaining(['rhea:labels-unread', 'nova:labels-unread']));
      expect(result.undelivered).toEqual(['nova']);
    } finally {
      find.mockRestore();
    }
  });

  // CodeRabbit on 13e87d24: an agent that wakes on every message takes a turn
  // on this one, and might be the agent the handle named. So nothing is
  // reported, as with a reply edge. Digest-only, it takes no turn, and the
  // handle is reported.
  test('both identity reads failing: an agent woken by the message means nothing is reported', async () => {
    await install('f740-cc-a');
    await install('f740-cc-b');
    const ambient = await AgentIdentityService.getOrCreateAgentUser('f757-ambient', {
      instanceId: 'default', displayName: 'Ambient', podId: pod._id,
    });
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: ambient._id } });
    await AgentInstallation.create({
      agentName: 'f757-ambient', instanceId: 'default', podId: pod._id, displayName: 'Ambient',
      version: '1.0.0', status: 'active', installedBy: human._id, config: { wakeOnMessage: { enabled: true } },
    });
    const ambientEvents = (row, deliveryMode) => AgentEvent.countDocuments({
      agentName: 'f757-ambient', podId: pod._id, type: 'message.posted', deliveryMode,
      'payload.messageId': String(row.id),
    });
    const find = failIdentityReads();
    try {
      const { row, result } = await sendWithLabelsUnread('@claude-code-default can you look?');
      expect(result.skipped).toContain('claude-code-default:labels-unread');
      expect(result.enqueued).toEqual([]);
      expect(result.implicit).toEqual([]);
      expect(result.woken).toEqual(['f757-ambient']);
      expect(await ambientEvents(row, 'wake')).toBe(1);
      expect(result.undelivered).toBeUndefined();

      // CONTROL: digest-only, the same agent gets the message without a turn,
      // so the handle reached nobody and is reported.
      await AgentInstallation.updateOne(
        { agentName: 'f757-ambient', podId: pod._id }, { $set: { 'config.wakeOnMessage.enabled': false } },
      );
      const { row: quiet, result: digest } = await sendWithLabelsUnread('@claude-code-default once more?');
      expect(digest.woken).toEqual([]);
      expect(await ambientEvents(quiet, 'digest')).toBe(1);
      expect(digest.undelivered).toEqual(['claude-code-default']);
    } finally {
      find.mockRestore();
    }
  });

  // CodeRabbit on 13e87d24: with the pod's members unread, a handle that names
  // a member can't be told from one that reached nobody, so nothing is
  // reported. The person read itself still works here.
  test('both identity reads failing and the pod\'s members unread: nothing is reported', async () => {
    await install('f740-cc-a');
    await install('f740-cc-b');
    const realFindById = Pod.findById.bind(Pod);
    const podRead = jest.spyOn(Pod, 'findById').mockImplementation((id, ...rest) => {
      const query = realFindById(id, ...rest);
      const realSelect = query.select.bind(query);
      query.select = (fields) => (fields === 'type members'
        ? { lean: () => Promise.reject(new Error('pod read failed')) }
        : realSelect(fields));
      return query;
    });
    const find = failIdentityReads();
    try {
      const { result } = await sendWithLabelsUnread('@claude-code-default hello?');
      expect(result.skipped).toContain('claude-code-default:labels-unread');
      expect(result.enqueued).toEqual([]);
      expect(result.undelivered).toBeUndefined();
      expect(console.warn).toHaveBeenCalledWith('[mention-context] pod lookup failed:', 'pod read failed');
      expect(console.warn).not.toHaveBeenCalledWith('[mention-map] person handle read failed:', expect.anything());

      // CONTROL: with the members read, the same message is reported.
      podRead.mockRestore();
      const { result: read } = await sendWithLabelsUnread('@claude-code-default hello again?');
      expect(read.undelivered).toEqual(['claude-code-default']);
    } finally {
      podRead.mockRestore();
      find.mockRestore();
    }
  });

  // CodeRabbit on 00ecabd5: @claude-code-default is routed only by the second
  // agent's identity label. With the labels unread it had no map entry, fell
  // to the person path and woke nobody. One failed read is now tried again.
  test('one failed identity read is tried again, so a handle only an identity label routes still lands', async () => {
    await install('f740-cc-a');
    await install('f740-cc-b');
    const realFind = User.find.bind(User);
    let failures = 0;
    const find = jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      if (filter?.isBot === true && filter?.username?.$in && failures === 0) {
        failures += 1;
        return { select: () => ({ lean: () => Promise.reject(new Error('identity read blipped')) }) };
      }
      return realFind(filter, ...rest);
    });
    try {
      const row = await say('@claude-code-default hello');
      expect(failures).toBe(1);
      expect(console.warn).toHaveBeenCalledWith(
        '[mention-map] identity label read failed (attempt 1 of 2):', 'identity read blipped',
      );
      expect(await reached('f740-cc-b')).toEqual([String(row.id)]);
      expect(await reached('f740-cc-a')).toEqual([]);
      expect(await targetsOf(row)).toEqual([{
        handle: 'claude-code-default', agentName: 'f740-cc-b', instanceId: 'default', label: 'Claude Code (Default)',
      }]);
    } finally {
      find.mockRestore();
    }
  });
});
