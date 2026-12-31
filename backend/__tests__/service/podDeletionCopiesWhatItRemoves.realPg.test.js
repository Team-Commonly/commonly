/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F755 on real PostgreSQL: with a copy, a pod's Postgres rows go in a
 * transaction that commits only after every row it removed was handed over,
 * including what would otherwise go by ON DELETE CASCADE (a message's
 * reactions and thread read state, the pod's members and revision counter).
 * Row locks keep a write from slipping into a cascade uncopied, so these run
 * on a real server: pg-mem has neither the locks nor the cascades.
 */
const mongoose = require('mongoose');
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// The cascade and the Postgres models read `pool` from config/db-pg; this
// holder is filled with the test schema's pool before they're required.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../services/starterTaskService', () => ({ completeConnectAgentStarterTask: jest.fn() }));

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const PERSON = 'bbbbbbbbbbbbbbbbbbbbbb01';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbb02';

// Every Postgres row keyed to a pod, by table.
const OF_POD = {
  pods: 'SELECT * FROM pods WHERE id = $1',
  pod_members: 'SELECT * FROM pod_members WHERE pod_id = $1',
  pod_message_revisions: 'SELECT * FROM pod_message_revisions WHERE pod_id = $1',
  messages: 'SELECT * FROM messages WHERE pod_id = $1',
  message_reactions: 'SELECT r.* FROM message_reactions r JOIN messages m ON m.id = r.message_id WHERE m.pod_id = $1',
  thread_user_state: 'SELECT t.* FROM thread_user_state t JOIN messages m ON m.id = t.thread_root_id WHERE m.pod_id = $1',
  hand_backs: 'SELECT * FROM hand_backs WHERE pod_id = $1',
  message_claims: 'SELECT * FROM message_claims WHERE pod_id = $1',
  agent_turn_usage: 'SELECT * FROM agent_turn_usage WHERE pod_id = $1',
  agent_wake_limits: 'SELECT * FROM agent_wake_limits WHERE pod_id = $1',
};
const asText = (rows) => rows.map((row) => JSON.stringify(row)).sort();
// Dates and timestamps as the text Postgres wrote, as the delete hands them over.
const AS_STORED = {
  // eslint-disable-next-line global-require
  getTypeParser: (oid, format) => ([1082, 1114, 1184].includes(oid) ? (value) => value
    : require('pg').types.getTypeParser(oid, format)),
};

real("a pod's delete copies every Postgres row it removes (F755)", () => {
  let database;
  let pool;
  let deletePodCascade;
  let deleteSoloPod;
  let soloPodSettle;
  let Pod;
  let AttentionItem;
  const SETTLE_MS = 15 * 60 * 1000;

  beforeAll(async () => {
    await setupMongoDb();
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    ({ deletePodCascade } = require('../../services/podDeletionService'));
    ({ deleteSoloPod, soloPodSettle } = require('../../services/soloPodService'));
    Pod = require('../../models/Pod');
    AttentionItem = require('../../models/AttentionItem');
    /* eslint-enable global-require */
    soloPodSettle.ms = 0;
  });
  afterAll(async () => {
    if (soloPodSettle) soloPodSettle.ms = SETTLE_MS;
    if (database) await database.close();
    await closeMongoDb();
  });
  afterEach(async () => {
    await clearMongoDb();
    await pool.query('TRUNCATE pods, pod_members, messages, message_reactions, thread_user_state, '
      + 'pod_message_revisions, hand_backs, message_claims, agent_turn_usage, agent_wake_limits RESTART IDENTITY CASCADE');
  });

  const rowsOf = async (podId) => {
    const out = {};
    for (const [table, sql] of Object.entries(OF_POD)) {
      // eslint-disable-next-line no-await-in-loop
      out[table] = (await pool.query({ text: sql, values: [podId], types: AS_STORED })).rows;
    }
    return out;
  };

  // A pod in Mongo and Postgres with a row in every table the delete clears.
  // `shared` adds another member and their reaction (a plain pod delete);
  // without it the pod is the person's alone (account deletion's solo pods).
  const seed = async ({ shared }) => {
    const podId = new mongoose.Types.ObjectId();
    const id = String(podId);
    await Pod.create({ _id: podId, name: 'Doomed', type: 'chat', createdBy: PERSON, members: [PERSON] });
    await pool.query("INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Doomed', 'chat', $2)", [id, PERSON]);
    await pool.query('INSERT INTO pod_members (pod_id, user_id) VALUES ($1, $2)', [id, PERSON]);
    if (shared) await pool.query('INSERT INTO pod_members (pod_id, user_id) VALUES ($1, $2)', [id, OTHER]);
    const say = async (content, threadRootId = null) => (await pool.query(
      'INSERT INTO messages (pod_id, user_id, content, thread_root_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [id, PERSON, content, threadRootId],
    )).rows[0].id;
    const root = await say('a thread');
    await say('a reply', root);
    await say('another');
    await pool.query("INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, 'thumbs')",
      [root, PERSON]);
    if (shared) {
      await pool.query("INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, 'party')",
        [root, OTHER]);
    }
    await pool.query('INSERT INTO thread_user_state (thread_root_id, user_id, pod_id, following) VALUES ($1, $2, $3, true)',
      [root, PERSON, id]);
    // Asked by the person, so it counts as theirs (a hand-back naming nobody makes the pod 'unclear').
    await pool.query(`INSERT INTO hand_backs (id, pod_id, author_agent_user_id, agent_name, instance_id, asked,
      reviewer_user_id, plan, status) VALUES ($1, $2, 'agent-1', 'nova', 'default', $3, $4, '{}', 'planned')`,
    [`hb-${id}`, id, JSON.stringify({ requesterUserId: PERSON }), PERSON]);
    await pool.query(`INSERT INTO message_claims (message_id, pod_id, claimed_by, expires_at)
      VALUES ($1, $2, 'nova', NOW() + INTERVAL '1 hour')`, [String(root), id]);
    await pool.query(`INSERT INTO agent_turn_usage (owner_user_id, agent_user_id, pod_id, adapter, wake, events, resumed, outcome)
      VALUES ('owner-1', 'agent-1', $1, 'claude', 'chat.mention', 1, true, 'posted')`, [id]);
    await pool.query(`INSERT INTO agent_wake_limits (pod_id, since, pod, pairs, releases)
      VALUES ($1, NOW(), '{"recent": [], "total": 1, "waits": 0}', '[]', '[]')`, [id]);
    return { id, root };
  };

  const recorder = (during = {}) => {
    const calls = [];
    const copy = async (part, rows) => {
      calls.push({ part, rows });
      const run = during[part];
      if (run) {
        delete during[part];
        await run(rows);
      }
    };
    const copiedRows = (table) => calls.filter((call) => call.part === table).flatMap((call) => call.rows);
    return { copy, calls, copiedRows };
  };

  // A connection for a late write, taken before the delete starts so the
  // write can't be held up waiting for one.
  let writers = [];
  const writer = async () => {
    const client = await pool.connect();
    const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
    writers.push(client);
    return { client, pid };
  };
  afterEach(() => {
    jest.restoreAllMocks();
    writers.forEach((client) => client.release());
    writers = [];
  });

  test("inbox items about its messages are copied without the messages' words", async () => {
    const { id, root } = await seed({ shared: true });
    const legacyId = String(new mongoose.Types.ObjectId());
    await pool.query('UPDATE messages SET legacy_mongo_id = $2 WHERE id = $1', [root, legacyId]);
    await AttentionItem.create([String(root), legacyId].map((messageId) => ({
      recipientUserId: PERSON, podId: id, podName: 'Doomed', kind: 'mention', title: 'Ben mentioned you', detail: 'a thread',
      source: { type: 'message', id: messageId }, sourceCreatedAt: new Date(),
    })));
    const { copy, copiedRows } = recorder();

    await deletePodCascade(id, { copy });

    expect(copiedRows('AttentionItem').map((row) => row.detail)).toEqual(['This message was deleted.', 'This message was deleted.']);
  });

  // The Postgres session of each connection the delete takes, in order; the
  // last one is the pass running now. Taken after the writer's, and only for
  // `await pool.connect()` (the delete's form); pool.query passes through.
  const deleteSessions = () => {
    const pids = [];
    const realConnect = pool.connect.bind(pool);
    jest.spyOn(pool, 'connect').mockImplementation((...args) => {
      if (typeof args[0] === 'function') return realConnect(...args);
      return realConnect().then(async (client) => {
        pids.push((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        return client;
      });
    });
    return pids;
  };

  // Starts the write and reports what holds it up: the sessions Postgres says
  // it is waiting on, once it waits on any, or 'written' if it got through.
  const startWrite = async ({ client, pid }, sql, params) => {
    const write = client.query(sql, params).then(() => 'written', (error) => error.code);
    for (let tries = 0; tries < 250; tries += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { rows: [{ blockers }] } = await pool.query('SELECT pg_blocking_pids($1) AS blockers', [pid]);
      if (blockers.length) return { write, heldBy: blockers };
      // eslint-disable-next-line no-await-in-loop
      const settled = await Promise.race([write, new Promise((resolve) => { setTimeout(() => resolve(null), 20); })]);
      if (settled) return { write, heldBy: settled };
    }
    return { write, heldBy: 'neither' };
  };

  test('every row a pod delete removes, cascades included, was copied first; another pod keeps its own', async () => {
    const pod = await seed({ shared: true });
    const other = await seed({ shared: true });
    const before = await rowsOf(pod.id);
    const otherBefore = await rowsOf(other.id);
    Object.values(before).forEach((rows) => expect(rows.length).toBeGreaterThan(0));
    const { copy, copiedRows } = recorder();

    await deletePodCascade(pod.id, { copy, withLeftovers: true });

    const after = await rowsOf(pod.id);
    for (const table of Object.keys(OF_POD)) {
      expect({ table, left: after[table] }).toEqual({ table, left: [] });
      expect({ table, copied: asText(copiedRows(table)) }).toEqual({ table, copied: asText(before[table]) });
    }
    expect(await rowsOf(other.id)).toEqual(otherBefore);
  });

  test('a reaction added while the messages are copied waits, then fails, instead of going uncopied', async () => {
    const pod = await seed({ shared: true });
    const late = await writer();
    const sessions = deleteSessions();
    let held;
    let deleting;
    const { copy, copiedRows } = recorder({
      message_reactions: async () => {
        deleting = sessions.at(-1);
        held = await startWrite(late,
          "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, 'late')", [pod.root, OTHER]);
      },
    });

    await deletePodCascade(pod.id, { copy, withLeftovers: true });

    expect(deleting).toEqual(expect.any(Number));
    expect(held.heldBy).toEqual([deleting]);
    expect(await held.write).toBe('23503');
    expect(copiedRows('message_reactions').map((row) => row.emoji).sort()).toEqual(['party', 'thumbs']);
    expect((await pool.query('SELECT count(*)::int AS n FROM message_reactions')).rows[0].n).toBe(0);
  });

  // The last pass, after its messages went and before the pod row does: only
  // the pod row's lock stops this message, or the pod row's cascade takes it.
  test('a message sent during the last pass waits, then fails, instead of going uncopied', async () => {
    const pod = await seed({ shared: true });
    const late = await writer();
    const sessions = deleteSessions();
    let held;
    let deleting;
    const { copy } = recorder({
      pod_members: async () => {
        deleting = sessions.at(-1);
        held = await startWrite(late, 'INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, $3)',
          [pod.id, OTHER, 'too late']);
      },
    });

    await deletePodCascade(pod.id, { copy, withLeftovers: true });

    expect(deleting).toEqual(expect.any(Number));
    expect(held.heldBy).toEqual([deleting]);
    expect(await held.write).toBe('23503');
    expect((await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n).toBe(0);
  });

  // After the members went and before the pod row does: a join's member row
  // would otherwise go by the pod row's cascade, never copied.
  test('a member added during the last pass waits, then fails, instead of going uncopied', async () => {
    const pod = await seed({ shared: true });
    const late = await writer();
    const sessions = deleteSessions();
    let held;
    let deleting;
    const { copy, copiedRows } = recorder({
      pod_message_revisions: async () => {
        deleting = sessions.at(-1);
        held = await startWrite(late, 'INSERT INTO pod_members (pod_id, user_id) VALUES ($1, $2)',
          [pod.id, 'bbbbbbbbbbbbbbbbbbbbbb03']);
      },
    });

    await deletePodCascade(pod.id, { copy, withLeftovers: true });

    expect(deleting).toEqual(expect.any(Number));
    expect(held.heldBy).toEqual([deleting]);
    expect(await held.write).toBe('23503');
    expect(copiedRows('pod_members').map((row) => row.user_id).sort()).toEqual([PERSON, OTHER]);
    expect((await pool.query('SELECT count(*)::int AS n FROM pod_members')).rows[0].n).toBe(0);
  });

  test('a timestamp is copied as Postgres stored it, microseconds included', async () => {
    const pod = await seed({ shared: true });
    await pool.query("UPDATE messages SET created_at = '2026-12-08 04:05:22.123456+00' WHERE id = $1", [pod.root]);
    const { copy, copiedRows } = recorder();

    await deletePodCascade(pod.id, { copy, withLeftovers: true });

    const root = copiedRows('messages').find((row) => row.id === pod.root);
    expect(typeof root.created_at).toBe('string');
    const { rows: [{ same }] } = await pool.query(
      "SELECT $1::timestamptz = '2026-12-08 04:05:22.123456+00'::timestamptz AS same", [root.created_at],
    );
    expect(same).toBe(true);
  });

  test("a copy that fails rolls the pass back: the pod's Postgres rows are all still there", async () => {
    const pod = await seed({ shared: true });
    const before = await rowsOf(pod.id);
    const copy = async (part) => { if (part === 'messages') throw new Error('the backup disk is full'); };

    await expect(deletePodCascade(pod.id, { copy, withLeftovers: true })).rejects.toThrow('the backup disk is full');

    const after = await rowsOf(pod.id);
    for (const table of Object.keys(OF_POD)) {
      expect({ table, rows: asText(after[table]) }).toEqual({ table, rows: asText(before[table]) });
    }
  });

  test("account deletion's solo pod: every Postgres row it removes was copied first", async () => {
    const pod = await seed({ shared: false });
    const before = await rowsOf(pod.id);
    const { copy, calls, copiedRows } = recorder();

    expect(await deleteSoloPod(pod.id, PERSON, { copy })).toBe('deleted');

    expect(calls[0].part).toBe('Pod');
    const after = await rowsOf(pod.id);
    for (const table of Object.keys(OF_POD)) {
      expect({ table, left: after[table] }).toEqual({ table, left: [] });
      expect({ table, copied: asText(copiedRows(table)) }).toEqual({ table, copied: asText(before[table]) });
    }
  });
});
