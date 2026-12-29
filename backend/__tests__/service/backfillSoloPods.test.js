/**
 * F719: the backfill for accounts deleted before F718. A dry run counts the
 * pods those people left with nothing from anyone else and freezes that set;
 * an apply deletes the set, each pod checked again, and writes every row the
 * delete removes to the pod's file in an owner-only backup directory before
 * the row goes (F755's copy). Every step needs PostgreSQL. The dry run also reports, for the
 * agents those people installed, what F722's memory rule would say
 * (agentMemoryRetention).
 */
process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';
// An apply refuses without the episode store's mode (storeModeRefusal).
process.env.STORE_MODE_ONBOARDING_SILENCE_EPISODE = process.env.STORE_MODE_ONBOARDING_SILENCE_EPISODE || 'mongo';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb,
} = require('../utils/testUtils');

let mockPg;
// The delete's Postgres pass (F755) runs in a transaction on a client of its
// own. On pg-mem it gets two allowances, and the real-Postgres run neither:
// pg-mem can't take a query's `types` (dates read as stored text), so it
// parses them its own way; and it silently matches nothing on `= ANY($1::int[])`
// with an array (the harness's message ids are text, too), so the pass's id
// lists are spelled out as an IN list.
// pg-mem has no advisory locks or clock_timestamp(): the wrapper keeps the
// locks itself, one holder per key, as Postgres does per session.
const mockAdvisoryLocks = new Map();
jest.mock('../../config/db-pg', () => ({
  pool: {
    query: (...args) => mockPg.query(...args),
    connect: async () => {
      const client = await mockPg.connect();
      if (process.env.INTEGRATION_TEST === 'true') return client;
      const session = {};
      return {
        query: (config, ...rest) => {
          if (typeof config === 'string' && /pg_try_advisory_lock|pg_advisory_unlock/.test(config)) {
            const key = rest[0].join(',');
            if (config.includes('pg_try_advisory_lock')) {
              const free = !mockAdvisoryLocks.has(key) || mockAdvisoryLocks.get(key) === session;
              if (free) mockAdvisoryLocks.set(key, session);
              return Promise.resolve({ rows: [{ acquired: free }] });
            }
            const held = mockAdvisoryLocks.get(key) === session;
            if (held) mockAdvisoryLocks.delete(key);
            return Promise.resolve({ rows: [{ pg_advisory_unlock: held }] });
          }
          if (config === 'SELECT clock_timestamp() AS at') return Promise.resolve({ rows: [{ at: new Date() }] });
          if (typeof config === 'string') return client.query(config, ...rest);
          const anyList = /= ANY\(\$1::int\[\]\)/;
          const [list] = config.values || [];
          if (!anyList.test(config.text) || config.values.length !== 1 || !Array.isArray(list)) {
            return client.query({ text: config.text, values: config.values }, ...rest);
          }
          const inList = list.length ? `IN (${list.map((_, index) => `$${index + 1}`).join(', ')})` : 'IN (NULL)';
          return client.query({ text: config.text.replace(anyList, inList), values: list.map(String) }, ...rest);
        },
        release: (...args) => client.release(...args),
      };
    },
  },
}));
const dbPg = require('../../config/db-pg');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const Integration = require('../../models/Integration');
const Announcement = require('../../models/Announcement');
const PodAsset = require('../../models/PodAsset');
const File = require('../../models/File');
const AgentMemory = require('../../models/AgentMemory');
const AccountDeletion = require('../../models/AccountDeletion');
const { AgentInstallation } = require('../../models/AgentRegistry');
const {
  planBackfill, summarize, applyRefusal, runBackfill, podBackup, readBackup,
} = require('../../scripts/backfill-solo-pods');
const { memoryVerdict } = require('../../services/agentMemoryRetention');
const { soloPodSettle } = require('../../services/soloPodService');
const { recordInstaller } = require('../../repositories/agentInstallerRepository');
const AgentMessageService = require('../../services/agentMessageService');
const AgentThreadService = require('../../services/agentThreadService');
const AgentIdentityService = require('../../services/agentIdentityService');
const Post = require('../../models/Post');

describe('backfill of the pods earlier deletions left (F719)', () => {
  let seq = 0;
  let dir;

  beforeAll(async () => {
    await setupMongoDb();
    mockPg = await setupPgDb();
    await mockPg.query('CREATE TABLE IF NOT EXISTS agent_turn_usage (pod_id TEXT NOT NULL, owner_user_id TEXT)');
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_claims (message_id TEXT PRIMARY KEY,
      pod_id TEXT NOT NULL, claimed_by TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`);
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_reactions (id SERIAL PRIMARY KEY,
      message_id TEXT NOT NULL, user_id VARCHAR(24) NOT NULL, emoji VARCHAR(32) NOT NULL)`);
    if (process.env.INTEGRATION_TEST !== 'true') {
      await mockPg.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0029_hand_backs.sql'), 'utf8'));
      await mockPg.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0041_hand_back_work_snapshot.sql'), 'utf8'));
      // The two tables a pod's delete empties by FK cascade (0001). pg-mem has
      // no cascade, so only a real Postgres run sees them go.
      await mockPg.query(`CREATE TABLE IF NOT EXISTS thread_user_state (id SERIAL PRIMARY KEY,
        thread_root_id VARCHAR(24) NOT NULL, user_id VARCHAR(255) NOT NULL, pod_id VARCHAR(255) NOT NULL,
        following BOOLEAN, collapsed BOOLEAN NOT NULL DEFAULT TRUE)`);
      await mockPg.query(`CREATE TABLE IF NOT EXISTS pod_message_revisions (pod_id VARCHAR(24) PRIMARY KEY,
        revision BIGINT NOT NULL DEFAULT 0)`);
    }
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-backfill-'));
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
    await clearMongoDb();
    await clearPgDb();
    await mockPg.query('DELETE FROM message_claims');
    await mockPg.query('DELETE FROM message_reactions');
    await mockPg.query('DELETE FROM hand_backs');
    await mockPg.query('DELETE FROM thread_user_state');
    await mockPg.query('DELETE FROM pod_message_revisions');
  });
  afterAll(async () => {
    await closeMongoDb();
    await closePgDb();
  });

  const person = (fields = {}) => {
    seq += 1;
    return User.create({
      username: `person-${seq}`, email: `person-${seq}@example.test`, password: 'x-password-123', ...fields,
    });
  };
  const agent = () => person({ isBot: true });
  const pod = async (creator, members, type = 'chat') => {
    seq += 1;
    const created = await Pod.create({
      name: `Pod ${seq}`, type, createdBy: creator._id, members: members.map((member) => member._id),
    });
    await mockPg.query('INSERT INTO pods (id,name,type,created_by) VALUES ($1,$2,$3,$4)',
      [String(created._id), created.name, type, String(creator._id)]);
    for (const member of members) {
      // eslint-disable-next-line no-await-in-loop
      await mockPg.query('INSERT INTO pod_members (pod_id,user_id) VALUES ($1,$2)',
        [String(created._id), String(member._id)]);
    }
    return created;
  };
  const say = (where, who, content = 'hello') => {
    seq += 1;
    return mockPg.query('INSERT INTO messages (id,pod_id,user_id,content,message_type) VALUES ($1,$2,$3,$4,$5)',
      [String(seq), String(where._id), String(who._id), content, 'text']);
  };
  /** An account deleted the way it was before F718: receipt kept, user gone, shared memberships pulled. */
  const deletedEarlier = async (user) => {
    await AccountDeletion.create({ _id: user._id });
    await Pod.updateMany({ members: user._id, type: { $nin: ['agent-room', 'agent-dm'] } },
      { $pull: { members: user._id } });
    await mockPg.query(`DELETE FROM pod_members WHERE user_id = $1
      AND pod_id NOT IN (SELECT id FROM pods WHERE type IN ('agent-room', 'agent-dm'))`, [String(user._id)]);
    await User.deleteOne({ _id: user._id });
  };
  const exists = async (where) => Boolean(await Pod.exists({ _id: where._id }));
  const pgCount = async (sql, where) => (await mockPg.query(sql, [String(where._id)])).rows.length;
  const ID = /[0-9a-f]{24}/i;
  const DAY = 24 * 60 * 60 * 1000;

  describe('the dry run', () => {
    test('counts solo, shared and unclear pods, with why, and freezes only the solo ones', async () => {
      const ada = await person();
      const bob = await person();
      const scout = await agent();
      const workspace = await pod(ada, [ada, scout]);
      await say(workspace, ada);
      await say(workspace, scout);
      const sharedPod = await pod(ada, [ada, bob]);
      await say(sharedPod, bob);
      const unclearPod = await pod(ada, [ada]);
      await Task.collection.insertOne({ podId: unclearPod._id, title: 'old', source: 'human', createdByUserId: null });
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.deletions).toBe(1);
      expect(plan.pods).toEqual({
        solo: 1, shared: 1, unclear: 1, sharedBecause: { members: 1 }, unclearBecause: { tasks: 1 },
        soloWithChangedAgentAssets: 0,
      });
      expect(plan.planned).toEqual([{ podId: String(workspace._id), personId: String(ada._id) }]);
    });

    // Edits from before PodAsset.writers name nobody, so the count of solo pods
    // holding a changed agent-made asset goes to the maintainers before any delete.
    test('counts the solo pods holding an agent-made asset changed after it was made', async () => {
      const ada = await person();
      const scout = await agent();
      const edited = await pod(ada, [ada, scout]);
      const editedAtOnce = await pod(ada, [ada, scout]);
      const untouched = await pod(ada, [ada, scout]);
      const theirs = await pod(ada, [ada]);
      const made = new Date(Date.now() - DAY);
      const asset = (where, createdBy, createdByType, updatedAt) => PodAsset.collection.insertOne({
        podId: where._id, type: 'memory', title: 'MEMORY.md', content: 'notes', createdBy, createdByType,
        createdAt: made, updatedAt,
      });
      await asset(edited, scout._id, 'agent', new Date());
      // Saved again half a second after it was made: still a change.
      await asset(editedAtOnce, scout._id, 'agent', new Date(made.getTime() + 500));
      await asset(untouched, scout._id, 'agent', made);
      await asset(theirs, ada._id, 'user', new Date());
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.pods.solo).toBe(4);
      expect(plan.pods.soloWithChangedAgentAssets).toBe(2);
      expect(summarize(plan)).toContain('holding an agent-made asset changed after it was made: 2');
    });

    test('a person who wrote and left still makes the pod shared', async () => {
      const ada = await person();
      const bob = await person();
      const left = await pod(ada, [ada]);
      await say(left, bob);
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.pods.shared).toBe(1);
      expect(plan.pods.sharedBecause).toEqual({ messages: 1 });
      expect(plan.planned).toEqual([]);
    });

    test('leaves out deletions since F718 and deletions still running', async () => {
      const ada = await person();
      const cy = await person();
      const dee = await person();
      await pod(ada, [ada]);
      await pod(cy, [cy]);
      await pod(dee, [dee]);
      await deletedEarlier(ada);
      // Since F718: the receipt opts in, so the deletion pass handles its pods.
      await deletedEarlier(cy);
      await AccountDeletion.updateOne({ _id: cy._id }, { $set: { soloPodsDue: true } });
      // A receipt whose account still exists is a deletion still running.
      await AccountDeletion.create({ _id: dee._id });

      const plan = await planBackfill();

      expect(plan.deletions).toBe(1);
      expect(plan.stillRunning).toBe(1);
      expect(plan.planned.map((planned) => planned.personId)).toEqual([String(ada._id)]);
    });

    test('a DM the deleted person kept with an agent is solo; one with another person is not', async () => {
      const ada = await person();
      const bob = await person();
      const scout = await agent();
      const room = await pod(ada, [ada, scout], 'agent-dm');
      const dm = await pod(ada, [ada, bob], 'agent-dm');
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.planned).toEqual([{ podId: String(room._id), personId: String(ada._id) }]);
      expect(plan.pods.shared).toBe(1);
      expect(await exists(dm)).toBe(true);
    });

    test('the report carries counts only, and --out freezes the plan for its owner alone, never over a file',
      async () => {
      const ada = await person();
      await pod(ada, [ada]);
      await deletedEarlier(ada);
      const out = path.join(dir, 'plan.json');
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await runBackfill({ apply: false, outPath: out });

      const printed = log.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(printed).toContain('pods solo (to delete): 1');
      expect(printed.split('\n').filter((line) => !line.includes(out)).join('\n')).not.toMatch(ID);
      // eslint-disable-next-line no-bitwise
      expect(fs.statSync(out).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(out, 'utf8')).planned).toHaveLength(1);
      await expect(runBackfill({ apply: false, outPath: out })).rejects.toThrow(/EEXIST/);
    });

    test('summarize names no pod, person or agent', async () => {
      const ada = await person();
      await pod(ada, [ada]);
      await deletedEarlier(ada);
      expect(summarize(await planBackfill())).not.toMatch(ID);
    });
  });

  describe('the agent line (F722 rule, counted only)', () => {
    const memory = (name, entries = {}) => AgentMemory.create({
      agentName: name, instanceId: 'default', content: '', sections: entries,
    });
    const install = (name, where, by, status = 'active') => AgentInstallation.collection.insertOne({
      agentName: name, podId: where._id, instanceId: 'default', installedBy: by._id, status,
      version: '1.0.0', createdAt: new Date(), updatedAt: new Date(),
    });
    const bot = (name) => person({ isBot: true, botMetadata: { agentName: name, instanceId: 'default' } });
    const backdate = async () => {
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() + DAY)]);
    };
    // The pod list counts from a day after its marker (the rollout margin), so
    // its marker goes back two days: agents made in a test then postdate it,
    // and the installer list's marker alone decides "before the ledger".
    beforeEach(async () => {
      await mockPg.query('UPDATE agent_install_pods_since SET started_at = $1', [new Date(Date.now() - 2 * DAY)]);
    });
    // Both markers go back to now, so no later group inherits this one's dates.
    afterEach(async () => {
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date()]);
      await mockPg.query('UPDATE agent_install_pods_since SET started_at = $1', [new Date()]);
    });

    test('an agent the person alone installed, in pods they alone used, born after the ledger: memory goes',
      async () => {
      const ada = await person();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() - DAY)]);
      await bot('scout');
      const workspace = await pod(ada, [ada]);
      await recordInstaller('scout', 'default', ada._id, workspace._id);
      await install('scout', workspace, ada);
      await memory('scout', { cycles: { entries: [{ ts: new Date(), podId: String(workspace._id), content: 'x' }] } });
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.agents).toEqual(expect.objectContaining({ goes: 1, stays: 0, unclear: 0 }));
    });

    test('an agent from before the ledger is unclear, and counted as held back only by that', async () => {
      const ada = await person();
      await bot('scout');
      const workspace = await pod(ada, [ada]);
      await install('scout', workspace, ada);
      await memory('scout');
      await backdate();
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.agents).toEqual(expect.objectContaining({
        goes: 0, unclear: 1, unclearBecause: { 'before the ledger': 1 }, onlyBeforeTheLedger: 1,
      }));
    });

    test('an install row naming someone else keeps the memory, ledger or not', async () => {
      const ada = await person();
      const bob = await person();
      await bot('scout');
      const mine = await pod(ada, [ada]);
      const theirs = await pod(bob, [bob]);
      await install('scout', mine, ada);
      await install('scout', theirs, bob, 'uninstalled');
      await memory('scout');
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.agents.stays).toBe(1);
      expect(plan.agents.staysBecause).toEqual(expect.objectContaining({ 'another installer': 1, 'a shared pod': 1 }));
    });

    test('a pod its memory names that is gone, or shared, keeps the memory', async () => {
      const ada = await person();
      const bob = await person();
      await bot('scout');
      const workspace = await pod(ada, [ada]);
      const shared = await pod(bob, [bob, ada]);
      await recordInstaller('scout', 'default', ada._id, workspace._id);
      await install('scout', workspace, ada);
      await memory('scout', {
        system_exchanges: {
          entries: [
            { ts: new Date(), kind: 'task-completed', surfacePodId: '0123456789abcdef01234567', takeaway: 'x' },
            { ts: new Date(), kind: 'task-completed', surfacePodId: String(shared._id), takeaway: 'y' },
          ],
        },
      });

      const identity = { agentName: 'scout', instanceId: 'default' };
      const found = await memoryVerdict(identity, String(ada._id), async (podId) => {
        if (podId === String(workspace._id)) return 'solo';
        if (podId === String(shared._id)) return 'shared';
        return 'gone';
      });

      expect(found.verdict).toBe('stays');
      expect(found.blockers).toEqual(['a pod that is gone', 'a shared pod']);
    });

    test('a pod only a cycle entry names counts: gone makes it unclear, shared keeps it', async () => {
      // The install row names only the solo workspace, so the cycle entry is
      // the one reference to each other pod.
      const ada = await person();
      const bob = await person();
      await bot('scout');
      const workspace = await pod(ada, [ada]);
      const shared = await pod(bob, [bob, ada]);
      await recordInstaller('scout', 'default', ada._id, workspace._id);
      await install('scout', workspace, ada);
      const identity = { agentName: 'scout', instanceId: 'default' };
      const check = async (podId) => {
        if (podId === String(workspace._id)) return 'solo';
        if (podId === String(shared._id)) return 'shared';
        return 'gone';
      };
      const cycle = (podId) => ({ cycles: { entries: [{ ts: new Date(), podId, content: 'x' }] } });

      const gone = await memory('scout', cycle('0123456789abcdef01234567'));
      expect(await memoryVerdict(identity, String(ada._id), check))
        .toEqual({ verdict: 'unclear', blockers: ['a pod that is gone'] });

      await AgentMemory.deleteOne({ _id: gone._id });
      await memory('scout', cycle(String(shared._id)));
      expect(await memoryVerdict(identity, String(ada._id), check))
        .toEqual({ verdict: 'stays', blockers: ['a shared pod'] });
    });

    test('every envelope under the identity\'s names is read: a shared pod only the alias\'s names keeps it',
      async () => {
      const ada = await person();
      const bob = await person();
      await bot('commonly-bot');
      const workspace = await pod(ada, [ada]);
      const shared = await pod(bob, [bob, ada]);
      await recordInstaller('commonly-bot', 'default', ada._id, workspace._id);
      await install('commonly-bot', workspace, ada);
      // Two envelopes, one under each name. Only the alias's names the shared pod.
      await memory('commonly-bot', { cycles: { entries: [{ ts: new Date(), podId: String(workspace._id), content: 'x' }] } });
      await memory('commonly-summarizer', {
        cycles: { entries: [{ ts: new Date(), podId: String(shared._id), content: 'y' }] },
      });

      const found = await memoryVerdict({ agentName: 'commonly-bot', instanceId: 'default' }, String(ada._id),
        async (podId) => (podId === String(shared._id) ? 'shared' : 'solo'));

      expect(found).toEqual({ verdict: 'stays', blockers: ['a shared pod'] });
    });

    test('an alias and its canonical name are one agent in the count', async () => {
      const ada = await person();
      await bot('commonly-bot');
      const workspace = await pod(ada, [ada]);
      await install('commonly-bot', workspace, ada);
      await install('commonly-summarizer', workspace, ada, 'uninstalled');
      await memory('commonly-bot');
      await memory('commonly-summarizer');
      await deletedEarlier(ada);

      const plan = await planBackfill();

      expect(plan.agents.goes + plan.agents.stays + plan.agents.unclear).toBe(1);
    });

    test('a default bot with no instance on it still dates the identity', async () => {
      const ada = await person();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() - DAY)]);
      // Born before the ledger, and stored with no instanceId at all.
      seq += 1;
      await User.collection.insertOne({
        username: `scout-bot-${seq}`, isBot: true, botMetadata: { agentName: 'scout' },
        createdAt: new Date(Date.now() - 2 * DAY),
      });
      await memory('scout');
      await recordInstaller('scout', 'default', ada._id);

      const identity = { agentName: 'scout', instanceId: 'default' };
      const found = await memoryVerdict(identity, String(ada._id), async () => 'solo');

      expect(found).toEqual({ verdict: 'unclear', blockers: ['before the ledger'] });
    });

    test('a ledger naming nobody, or someone else, keeps the memory', async () => {
      const ada = await person();
      const bob = await person();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() - DAY)]);
      await bot('scout');
      await memory('scout');
      const check = async () => 'solo';

      const unrecorded = await memoryVerdict({ agentName: 'scout', instanceId: 'default' }, String(ada._id), check);
      await recordInstaller('scout', 'default', bob._id);
      const other = await memoryVerdict({ agentName: 'scout', instanceId: 'default' }, String(ada._id), check);

      expect(unrecorded).toEqual({ verdict: 'unclear', blockers: ['no installer recorded'] });
      expect(other).toEqual({ verdict: 'stays', blockers: ['another installer'] });
    });

    test('the default instance, however it is spelled, takes in the rows stored with no instance id', async () => {
      const ada = await person();
      const bob = await person();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() - DAY)]);
      await bot('scout');
      await memory('scout');
      await recordInstaller('scout', 'default', ada._id);
      // An install from before instance ids were stored, by someone else.
      const theirs = await pod(bob, [bob]);
      await AgentInstallation.collection.insertOne({
        agentName: 'scout', podId: theirs._id, installedBy: bob._id, version: '1.0.0', status: 'active',
        createdAt: new Date(),
      });

      const found = await memoryVerdict({ agentName: 'scout', instanceId: 'Default' }, String(ada._id), async () => 'solo');

      expect(found).toEqual({ verdict: 'stays', blockers: ['another installer'] });
    });
  });

  describe('the apply', () => {
    const SETTLE = soloPodSettle.ms;
    // F718's delete checks a pod twice, a wait apart; every case here but the
    // ones that say so runs with no wait, so one --apply checks and deletes.
    beforeEach(() => { soloPodSettle.ms = 0; });
    afterEach(() => { soloPodSettle.ms = SETTLE; });
    const backupDirIn = () => {
      const backupDir = path.join(dir, 'backups');
      fs.mkdirSync(backupDir, { mode: 0o700 });
      return backupDir;
    };
    const copiesIn = (backupDir) => fs.readdirSync(backupDir).map((name) => ({
      name,
      // eslint-disable-next-line no-bitwise
      mode: fs.statSync(path.join(backupDir, name)).mode & 0o777,
      text: fs.readFileSync(path.join(backupDir, name), 'utf8'),
      body: readBackup(path.join(backupDir, name)),
    }));
    const frozen = async () => {
      const plan = await planBackfill();
      const planPath = path.join(dir, 'plan.json');
      fs.writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
      return { plan, planPath, backupDir: backupDirIn() };
    };
    /** Moves a pod's close back in time, as time passing would: the app's mark and the database's stamp alike. */
    const closedAgo = (where, ms) => Pod.updateOne({ _id: where._id }, {
      $set: { 'soloCheck.at': new Date(Date.now() - ms), 'soloCheck.closing': new Date(Date.now() - ms) },
    }, { timestamps: false });
    const ready = async () => {
      const ada = await person();
      const scout = await agent();
      const workspace = await pod(ada, [ada, scout]);
      await say(workspace, ada);
      await deletedEarlier(ada);
      return { ...(await frozen()), workspace, ada, scout };
    };

    test('refuses without a backup directory readable by its owner alone', async () => {
      const { plan, backupDir } = await ready();
      expect(applyRefusal(plan, undefined)).toMatch(/no backup directory/);
      expect(applyRefusal(plan, path.join(dir, 'missing'))).toMatch(/no backup directory/);
      const file = path.join(dir, 'a-file');
      fs.writeFileSync(file, '', { mode: 0o600 });
      expect(applyRefusal(plan, file)).toMatch(/not a directory/);
      expect(applyRefusal({ kind: 'other' }, backupDir)).toMatch(/not a dry run plan/);
      fs.chmodSync(backupDir, 0o755);
      expect(applyRefusal(plan, backupDir)).toMatch(/open to others/);
      fs.chmodSync(backupDir, 0o700);
      // The write check's own answer, not a mode: root (as in the dev
      // container) passes a check on a read-only directory.
      const access = jest.spyOn(fs, 'accessSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      });
      expect(applyRefusal(plan, backupDir)).toMatch(/not writable/);
      expect(access).toHaveBeenCalledWith(backupDir, fs.constants.W_OK | fs.constants.X_OK);
      access.mockRestore();
      expect(applyRefusal(plan, backupDir)).toBeNull();
    });

    test('an apply that is refused deletes nothing', async () => {
      const { planPath, workspace } = await ready();
      await expect(runBackfill({ apply: true, planPath, backupDir: path.join(dir, 'none') }))
        .rejects.toThrow(/refusing to apply/);
      await expect(runBackfill({ apply: true })).rejects.toThrow(/--plan/);
      expect(await exists(workspace)).toBe(true);
    });

    test("an apply needs the episode store's mode, set to one it can delete in, before any pod", async () => {
      const { storeModeRefusal } = require('../../scripts/backfill-solo-pods');
      expect(storeModeRefusal({})).toMatch(/STORE_MODE_ONBOARDING_SILENCE_EPISODE must be set/);
      expect(storeModeRefusal({ STORE_MODE_ONBOARDING_SILENCE_EPISODE: '' })).toMatch(/must be set/);
      expect(storeModeRefusal({ STORE_MODE_ONBOARDING_SILENCE_EPISODE: 'pg' })).toMatch(/pg is refused/);
      expect(storeModeRefusal({ STORE_MODE_ONBOARDING_SILENCE_EPISODE: 'dual-ish' })).toMatch(/must be set/);
      ['mongo', 'dual', 'pg-read'].forEach((mode) => {
        expect(storeModeRefusal({ STORE_MODE_ONBOARDING_SILENCE_EPISODE: mode })).toBeNull();
      });
      // The variable the store itself reads for the model.
      const { storeMode } = require('../../repositories/dualStore');
      const before = process.env.STORE_MODE_ONBOARDING_SILENCE_EPISODE;
      try {
        process.env.STORE_MODE_ONBOARDING_SILENCE_EPISODE = 'pg-read';
        expect(storeMode('OnboardingSilenceEpisode')).toBe('pg-read');
        const { planPath, backupDir, workspace } = await ready();
        delete process.env.STORE_MODE_ONBOARDING_SILENCE_EPISODE;
        const refused = await runBackfill({ apply: true, planPath, backupDir }).catch((error) => error);
        expect(refused.message).toMatch(/^refusing to apply: STORE_MODE_ONBOARDING_SILENCE_EPISODE must be set/);
        expect(await exists(workspace)).toBe(true);
        expect(fs.readdirSync(backupDir)).toEqual([]);
      } finally {
        process.env.STORE_MODE_ONBOARDING_SILENCE_EPISODE = before;
      }
    });

    test('a pool too small to hold the lock and a delete at once is refused before any pod', async () => {
      const { APPLY_CONNECTIONS } = require('../../scripts/backfill-solo-pods');
      const { planPath, backupDir, workspace } = await ready();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        // The size a pg pool reports (pool.options.max, from PG_POOL_MAX).
        dbPg.pool.options = { max: APPLY_CONNECTIONS - 1 };
        const refused = await runBackfill({ apply: true, planPath, backupDir }).catch((error) => error);
        expect(refused.message).toContain(`refusing to apply: the Postgres pool allows ${APPLY_CONNECTIONS - 1} `);
        expect(refused.message).toContain(`Set PG_POOL_MAX to ${APPLY_CONNECTIONS} or more`);
        expect(await exists(workspace)).toBe(true);
        expect(fs.readdirSync(backupDir)).toEqual([]);
        dbPg.pool.options = { max: APPLY_CONNECTIONS };
        expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ deleted: 1 });
      } finally {
        delete dbPg.pool.options;
      }
    });

    test('no step runs without PostgreSQL: no plan, no copy, no delete', async () => {
      const { planPath, backupDir, workspace } = await ready();
      const pool = dbPg.pool;
      dbPg.pool = null;
      try {
        const out = path.join(dir, 'plan-without-pg.json');
        await expect(runBackfill({ apply: false, outPath: out })).rejects.toThrow(/PostgreSQL is required/);
        expect(fs.existsSync(out)).toBe(false);
        await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/PostgreSQL is required/);
      } finally {
        dbPg.pool = pool;
      }
      expect(await exists(workspace)).toBe(true);
      expect(fs.readdirSync(backupDir)).toEqual([]);
    });

    test('a second --apply while one runs is refused before it copies or deletes anything', async () => {
      const { planPath, backupDir, workspace } = await ready();
      const { APPLY_LOCK_KEYS } = require('../../scripts/backfill-solo-pods');
      // Another apply holds the lock, from its own session.
      const other = await dbPg.pool.connect();
      try {
        const held = await other.query('SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired', APPLY_LOCK_KEYS);
        expect(held.rows[0].acquired).toBe(true);
        await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/another --apply is running/);
        expect(await exists(workspace)).toBe(true);
        expect(fs.readdirSync(backupDir)).toEqual([]);
      } finally {
        await other.query('SELECT pg_advisory_unlock($1::integer, $2::integer)', APPLY_LOCK_KEYS);
        other.release();
      }
      // Once it has ended, this apply runs, and lets go of the lock after,
      // even when a pod fails: the next one can take it.
      jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ deleted: 1 });
      const after = await dbPg.pool.connect();
      try {
        const free = await after.query('SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired', APPLY_LOCK_KEYS);
        expect(free.rows[0].acquired).toBe(true);
        await after.query('SELECT pg_advisory_unlock($1::integer, $2::integer)', APPLY_LOCK_KEYS);
      } finally {
        after.release();
      }
    });

    test('each backup names when its run took the lock, on the database\'s clock, and a later run\'s is later', async () => {
      const { planPath, backupDir, workspace } = await ready();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      await runBackfill({ apply: true, planPath, backupDir });
      expect(await exists(workspace)).toBe(false);
      const [first] = copiesIn(backupDir);
      expect(Number.isNaN(Date.parse(first.body.header.runStartedAt))).toBe(false);
      // A second deleted person's pod, in a plan of its own, applied after.
      const bo = await person();
      const second = await pod(bo, [bo, await agent()]);
      await say(second, bo);
      await deletedEarlier(bo);
      const planPath2 = path.join(dir, 'plan-2.json');
      fs.writeFileSync(planPath2, JSON.stringify(await planBackfill()), { mode: 0o600 });
      await runBackfill({ apply: true, planPath: planPath2, backupDir });
      expect(await exists(second)).toBe(false);
      const later = copiesIn(backupDir).find(({ body }) => body.header.podId === String(second._id));
      expect(Date.parse(later.body.header.runStartedAt)).toBeGreaterThan(Date.parse(first.body.header.runStartedAt));
      expect(Date.parse(later.body.header.runStartedAt)).toBeGreaterThan(Date.parse(first.body.header.takenAt));
    });

    /** A file an earlier run left, its first line naming when that run took the lock (or not, for an older script's). */
    const earlierRunFile = (backupDir, workspace, ada, runStartedAt, name = `${workspace._id}-1-0badc0de.jsonl`) => {
      const header = {
        kind: 'solo-pod-backfill-backup', podId: String(workspace._id), personId: String(ada._id),
        planCreatedAt: '2026-12-01T00:00:00.000Z', takenAt: '2026-12-01T00:00:01.000Z',
        ...(runStartedAt === undefined ? {} : { runStartedAt }),
      };
      fs.writeFileSync(path.join(backupDir, name), `${JSON.stringify(header)}\n${JSON.stringify({ part: 'Pod', rows: [] })}\n`,
        { mode: 0o600 });
    };

    test('a run whose database clock reads earlier than a time an earlier run recorded refuses before it copies or deletes anything', async () => {
      const { planPath, backupDir, workspace, ada } = await ready();
      const { APPLY_LOCK_KEYS } = require('../../scripts/backfill-solo-pods');
      // An earlier run took the lock an hour after this database's clock reads now.
      const ahead = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      earlierRunFile(backupDir, workspace, ada, ahead);
      const refused = await runBackfill({ apply: true, planPath, backupDir }).catch((error) => error);
      expect(refused.message).toMatch(/^refusing to apply: the database clock reads /);
      expect(refused.message).toContain(`, not later than ${ahead}, when the run that wrote `);
      expect(await exists(workspace)).toBe(true);
      expect(fs.readdirSync(backupDir)).toHaveLength(1);
      // It let go of the lock.
      const after = await dbPg.pool.connect();
      try {
        const free = await after.query('SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired', APPLY_LOCK_KEYS);
        expect(free.rows[0].acquired).toBe(true);
        await after.query('SELECT pg_advisory_unlock($1::integer, $2::integer)', APPLY_LOCK_KEYS);
      } finally {
        after.release();
      }
      // Once the clock is past it (here: the earlier run's time is an hour
      // back), the same command runs.
      fs.rmSync(path.join(backupDir, fs.readdirSync(backupDir)[0]));
      earlierRunFile(backupDir, workspace, ada, new Date(Date.now() - 60 * 60 * 1000).toISOString());
      jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ deleted: 1 });
      expect(await exists(workspace)).toBe(false);
    });

    test('a file that names no run time, an older script\'s or one whose first line is torn, doesn\'t stop a run', async () => {
      const { planPath, backupDir, workspace, ada } = await ready();
      earlierRunFile(backupDir, workspace, ada, undefined, `${workspace._id}-1-0000aaaa.jsonl`);
      fs.writeFileSync(path.join(backupDir, `${workspace._id}-2-0000bbbb.jsonl`), '{"kind":"solo-pod-backfill-backup","runSt',
        { mode: 0o600 });
      fs.writeFileSync(path.join(backupDir, 'notes.txt'), JSON.stringify({ runStartedAt: '2999-01-01T00:00:00.000Z' }),
        { mode: 0o600 });
      jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ deleted: 1 });
      expect(await exists(workspace)).toBe(false);
    });

    test.each([
      ['opened', 'openSync'],
      ['read', 'readSync'],
    ])('a backup file whose first line can\'t be %s stops the apply before it copies or deletes anything', async (
      _what, call,
    ) => {
      const { planPath, backupDir, workspace, ada } = await ready();
      const name = `${workspace._id}-1-0000eeee.jsonl`;
      earlierRunFile(backupDir, workspace, ada, new Date(Date.now() - 60 * 60 * 1000).toISOString(), name);
      const realOpen = fs.openSync;
      const realRead = fs.readSync;
      let plantedFd = null;
      const eio = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      jest.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
        if (call === 'openSync' && String(file).endsWith(name)) throw eio();
        const fd = realOpen(file, ...rest);
        if (String(file).endsWith(name)) plantedFd = fd;
        return fd;
      });
      jest.spyOn(fs, 'readSync').mockImplementation((fd, ...rest) => {
        if (fd === plantedFd) throw eio();
        return realRead(fd, ...rest);
      });
      const refused = await runBackfill({ apply: true, planPath, backupDir }).catch((error) => error);
      expect(refused.message).toContain(`refusing to apply: the first line of ${name} can't be read (EIO`);
      jest.restoreAllMocks();
      expect(await exists(workspace)).toBe(true);
      expect(fs.readdirSync(backupDir)).toEqual([name]);
    });

    test.each([
      ['a whole first line that isn\'t a header', 'not a header\n{"part":"Pod","rows":[]}\n',
        /the first line of .* can't be read/],
      ['a run time that isn\'t one', `${JSON.stringify({
        kind: 'solo-pod-backfill-backup', podId: 'x', personId: 'y', runStartedAt: 'yesterday', takenAt: 'x',
      })}\n`, /names a run time that isn't one/],
      ['a first line longer than any header', `${'x'.repeat(70 * 1024)}\n`, /longer than any header/],
      // Only a header with no run time at all is an older script's.
      ['a run time of null', `${JSON.stringify({
        kind: 'solo-pod-backfill-backup', podId: 'x', personId: 'y', runStartedAt: null, takenAt: 'x',
      })}\n`, /names a run time that isn't one/],
    ])('%s stops the apply before it copies or deletes anything', async (_what, text, refusal) => {
      const { planPath, backupDir, workspace } = await ready();
      fs.writeFileSync(path.join(backupDir, `${workspace._id}-1-0000ffff.jsonl`), text, { mode: 0o600 });
      await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(refusal);
      expect(await exists(workspace)).toBe(true);
      expect(fs.readdirSync(backupDir)).toHaveLength(1);
    });

    test('a read that returns less than asked is read on, not taken for the end of the file', async () => {
      const { planPath, backupDir, workspace, ada } = await ready();
      const name = `${workspace._id}-1-0000abab.jsonl`;
      // An earlier run took the lock an hour after this database's clock reads now.
      const ahead = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      earlierRunFile(backupDir, workspace, ada, ahead, name);
      const realOpen = fs.openSync;
      const realRead = fs.readSync;
      let plantedFd = null;
      jest.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
        const fd = realOpen(file, ...rest);
        if (String(file).endsWith(name)) plantedFd = fd;
        return fd;
      });
      // As a network filesystem may: every read of that file returns at most
      // 10 bytes, short of its first newline.
      let reads = 0;
      jest.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length, position) => {
        if (fd !== plantedFd) return realRead(fd, buffer, offset, length, position);
        reads += 1;
        return realRead(fd, buffer, offset, Math.min(length, 10), position);
      });
      const refused = await runBackfill({ apply: true, planPath, backupDir }).catch((error) => error);
      jest.restoreAllMocks();
      expect(reads).toBeGreaterThan(1);
      expect(refused.message).toMatch(/^refusing to apply: the database clock reads /);
      expect(refused.message).toContain(`, not later than ${ahead}, when the run that wrote ${name} `);
      expect(await exists(workspace)).toBe(true);
      expect(fs.readdirSync(backupDir)).toEqual([name]);
    });

    test('a backup directory that can\'t be listed stops the apply before it copies or deletes anything', async () => {
      const { planPath, backupDir, workspace } = await ready();
      const realList = fs.readdirSync;
      jest.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) => {
        if (String(dir) === backupDir) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return realList(dir, ...rest);
      });
      await expect(runBackfill({ apply: true, planPath, backupDir }))
        .rejects.toThrow(/refusing to apply: the backup directory can't be listed \(EIO/);
      jest.restoreAllMocks();
      expect(await exists(workspace)).toBe(true);
      expect(fs.readdirSync(backupDir)).toEqual([]);
    });

    test('the run\'s time has to be later than every recorded one, not equal to it', async () => {
      const { backupDir, workspace, ada } = await ready();
      const { clockRefusal } = require('../../scripts/backfill-solo-pods');
      const at = '2026-12-08T09:00:00.000Z';
      earlierRunFile(backupDir, workspace, ada, '2026-12-08T08:00:00.000Z', `${workspace._id}-1-0000cccc.jsonl`);
      earlierRunFile(backupDir, workspace, ada, at, `${workspace._id}-2-0000dddd.jsonl`);
      expect(clockRefusal(backupDir, at)).toMatch(/not later than 2026-12-08T09:00:00\.000Z/);
      // It names the file that holds the time, for an operator to look at.
      expect(clockRefusal(backupDir, at))
        .toContain(`the run that wrote ${workspace._id}-2-0000dddd.jsonl took the lock`);
      expect(clockRefusal(backupDir, '2026-12-08T08:30:00.000Z')).toMatch(/not later than 2026-12-08T09:00:00\.000Z/);
      expect(clockRefusal(backupDir, '2026-12-08T09:00:00.001Z')).toBeNull();
    });

    test('an apply or a backup without its run\'s time refuses before anything is written', async () => {
      const { plan, backupDir, workspace, ada } = await ready();
      const { applyPlan } = require('../../scripts/backfill-solo-pods');
      await expect(applyPlan(plan, backupDir)).rejects.toThrow(/the time its run took the apply lock/);
      expect(() => podBackup({ podId: String(workspace._id), personId: String(ada._id) }, backupDir, plan.createdAt))
        .toThrow(/the time its run took the apply lock/);
      expect(await exists(workspace)).toBe(true);
      expect(fs.readdirSync(backupDir)).toEqual([]);
    });

    test('deletes each planned pod from both stores, copying its rows first, without any credential', async () => {
      const { planPath, backupDir, workspace, ada } = await ready();
      await Announcement.collection.insertOne({ podId: workspace._id, createdBy: ada._id, title: 'Mine' });
      // A line the connector took in with live relay off: it's in no pod
      // message, only in the buffer, beside the connector's credentials.
      const bufferedAt = new Date('2026-11-01T10:00:00Z');
      await Integration.collection.insertOne({
        podId: workspace._id, type: 'discord',
        config: {
          botToken: 'live-secret-bot-token',
          webhookSecret: 'live-config-webhook-secret',
          messageBuffer: [{
            messageId: 'd-1', authorId: 'u-1', authorName: 'Lee', content: 'only in the buffer',
            timestamp: bufferedAt,
            // Signed links, as Discord's CDN hands them out (and GroupMe's
            // shape); a signature fetches the file until it lapses.
            attachments: [
              'https://cdn.example.com/attachments/1/2/a.png?ex=6790a1&is=678f50&hm=live-signed-link#frag',
              { type: 'link', url: 'https://user:live-link-password@img.example.com/b.png?token=live-link-token' },
              'not a link',
            ],
            reactions: [],
            relayToken: 'live-line-token',
          }],
        },
        ingestTokens: [{ tokenHash: 'live-ingest-hash' }],
      });
      await AgentInstallation.collection.insertOne({
        agentName: 'scout', podId: workspace._id, instanceId: 'default', installedBy: ada._id, status: 'paused',
        version: '1.0.0',
        config: { webhookSecret: 'live-webhook-secret' },
        runtimeTokens: [{ tokenHash: 'live-rt-hash' }],
      });
      // An upload, which the delete removes with the pod (F726): its record is
      // in the copy, the bytes an older one kept in its record included.
      await File.collection.insertOne({
        fileName: `backfill-${workspace._id}.txt`, originalName: 'notes.txt', contentType: 'text/plain',
        size: 5, data: Buffer.from('notes'), uploadedBy: ada._id, podId: workspace._id, createdAt: new Date(),
      });
      // Rows the delete removes by FK cascade: a thread's per-person state
      // goes with its root message, and the pod's message counter with the pod.
      const [{ id: rootId }] = (await mockPg.query('SELECT id FROM messages WHERE pod_id = $1', [String(workspace._id)])).rows;
      await mockPg.query(`INSERT INTO thread_user_state (thread_root_id, user_id, pod_id, following, collapsed)
        VALUES ($1, $2, $3, true, false)`, [rootId, String(ada._id), String(workspace._id)]);
      await mockPg.query(`INSERT INTO pod_message_revisions (pod_id, revision) VALUES ($1, 7)
        ON CONFLICT (pod_id) DO UPDATE SET revision = 7`, [String(workspace._id)]);
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const report = await runBackfill({ apply: true, planPath, backupDir });

      expect(report).toEqual({
        planned: 1, deleted: 1, kept: 0, waiting: 0, alreadyGone: 0, failed: 0, backups: 1,
      });
      expect(await exists(workspace)).toBe(false);
      if (process.env.INTEGRATION_TEST === 'true') {
        expect(await pgCount('SELECT 1 FROM thread_user_state WHERE pod_id = $1', workspace)).toBe(0);
        expect(await pgCount('SELECT 1 FROM pod_message_revisions WHERE pod_id = $1', workspace)).toBe(0);
      }
      expect(await pgCount('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toBe(0);
      expect(await pgCount('SELECT 1 FROM pods WHERE id = $1', workspace)).toBe(0);
      const [copy, ...more] = copiesIn(backupDir);
      expect(more).toEqual([]);
      expect(copy.mode).toBe(0o600);
      const { body } = copy;
      expect(body.header).toMatchObject({ kind: 'solo-pod-backfill-backup', podId: String(workspace._id) });
      expect(body.incomplete).toBe(false);
      expect(body.rows.Pod).toHaveLength(1);
      expect(body.rows.messages.map((row) => row.content)).toEqual(['hello']);
      expect(body.rows.pods).toHaveLength(1);
      expect(body.rows.thread_user_state.map((row) => [String(row.thread_root_id), row.user_id, row.following, row.collapsed]))
        .toEqual([[String(rootId), String(ada._id), true, false]]);
      expect(body.rows.pod_message_revisions.map((row) => [row.pod_id, Number(row.revision)]))
        .toEqual([[String(workspace._id), 7]]);
      expect(body.rows.Integration).toHaveLength(1);
      // The buffered line comes through with its message fields, and nothing
      // else of the config does. Its attachments keep where each file is and
      // no grant to fetch it.
      expect(body.rows.Integration[0].config).toEqual({
        messageBuffer: [{
          messageId: 'd-1', authorId: 'u-1', authorName: 'Lee', content: 'only in the buffer',
          timestamp: bufferedAt,
          attachments: [
            'https://cdn.example.com/attachments/1/2/a.png',
            { type: 'link', url: 'https://img.example.com/b.png' },
            null,
          ],
          reactions: [],
        }],
      });
      expect(body.rows.Integration[0].ingestTokens).toBeUndefined();
      expect(body.rows.Announcement).toHaveLength(1);
      // Copied as the delete left it: it marks a pod's installs uninstalled first.
      expect(body.rows.AgentInstallation.map((row) => row.status)).toEqual(['uninstalled']);
      expect(body.rows.File.map((row) => row.originalName)).toEqual(['notes.txt']);
      // Extended JSON keeps the types: the bytes come back as bytes, the ids as ids.
      expect(Buffer.from(body.rows.File[0].data.buffer).toString()).toBe('notes');
      expect(String(body.rows.Pod[0]._id)).toBe(String(workspace._id));
      expect(body.rows.Pod[0]._id).toBeInstanceOf(require('mongoose').Types.ObjectId);
      expect(await File.countDocuments({ podId: workspace._id })).toBe(0);
      ['live-secret-bot-token', 'live-config-webhook-secret', 'live-line-token', 'live-ingest-hash',
        'live-webhook-secret', 'live-rt-hash', 'live-signed-link', 'live-link-password', 'live-link-token']
        .forEach((secret) => expect(copy.text).not.toContain(secret));
    });

    test('a row an agent writes after the pod closed is in the copy, because the copy is taken at the delete', async () => {
      // The plan, and the first --apply's close, come before this write: one
      // already under way when the pod closed, which the wait lets land. An
      // agent's post doesn't make the pod shared.
      soloPodSettle.ms = SETTLE;
      const { planPath, backupDir, workspace, scout } = await ready();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toMatchObject({ waiting: 1, deleted: 0, backups: 0 });
      expect(fs.readdirSync(backupDir)).toEqual([]);
      await say(workspace, scout, 'written during the wait');
      await closedAgo(workspace, SETTLE + 1000);

      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toMatchObject({ deleted: 1, backups: 1 });

      expect(await exists(workspace)).toBe(false);
      const [copy] = copiesIn(backupDir);
      expect(copy.body.rows.messages.map((row) => row.content).sort())
        .toEqual(['hello', 'written during the wait']);
    });

    // CodeRabbit on #4480: a row written while the copy runs must not go
    // uncopied. Since F755 a row goes only once the copy has it, and the close
    // refuses every write into the pod, an agent's included, until the delete
    // is done, so the pod holds still while it goes.
    test('an agent post during the delete, after the pod record was copied, is refused, and the copy holds every row that went', async () => {
      // The deleted person's agent is still a member and still running.
      const ada = await person();
      const lateAgent = await AgentIdentityService.getOrCreateAgentUser('late-agent', { instanceId: 'default' });
      const workspace = await pod(ada, [ada, lateAgent]);
      await say(workspace, ada);
      const thread = await Post.create({ userId: ada._id, content: 'a post', podId: workspace._id });
      await deletedEarlier(ada);
      const { planPath, backupDir } = await frozen();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const realDeleteOne = Pod.deleteOne.bind(Pod);
      let late = null;
      jest.spyOn(Pod, 'deleteOne').mockImplementation(async (filter, ...rest) => {
        // The pod record is in the backup file; its delete is next.
        if (!late && String(filter?._id) === String(workspace._id)) {
          const attempt = (write) => write().then(() => 'written', (error) => error);
          late = { copied: copiesIn(backupDir).map((copy) => Object.keys(copy.body.rows)) };
          late.message = await attempt(() => AgentMessageService.postMessage({
            agentName: 'late-agent', podId: String(workspace._id), content: 'after the copy',
          }));
          late.comment = await attempt(() => AgentThreadService.postComment({
            agentName: 'late-agent', threadId: String(thread._id), content: 'a comment after the copy',
          }));
        }
        return realDeleteOne(filter, ...rest);
      });

      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ deleted: 1, backups: 1 });

      expect(late.copied).toEqual([['Pod']]);
      expect(late.message).toMatchObject({ code: 'pod_closing', status: 409 });
      expect(late.comment).toMatchObject({ code: 'pod_closing', status: 409 });
      const copy = copiesIn(backupDir)[0].body;
      expect(copy.rows.messages.map((row) => row.content)).toEqual(['hello']);
      expect(copy.rows.Post.map((row) => row.comments.length)).toEqual([0]);
      expect((await mockPg.query('SELECT 1 FROM messages WHERE content = $1', ['after the copy'])).rows).toHaveLength(0);
      expect(await Post.countDocuments({ _id: thread._id })).toBe(0);
    });

    test('a pod whose copy can\'t be written isn\'t deleted, and the next run copies and deletes it', async () => {
      const { planPath, backupDir, workspace } = await ready();
      const realOpen = fs.openSync;
      jest.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
        if (String(file).startsWith(backupDir)) throw new Error('disk full');
        return realOpen(file, ...rest);
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/1 pod\(s\) failed/);

      expect(log.mock.calls.flat().join('\n')).toContain(`${workspace._id} failed: disk full`);
      expect(await exists(workspace)).toBe(true);
      expect(await pgCount('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toBe(1);
      jest.restoreAllMocks();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toMatchObject({ deleted: 1, failed: 0, backups: 1 });
      expect(await exists(workspace)).toBe(false);
      expect(copiesIn(backupDir)).toHaveLength(1);
    });

    // A disk filling part-way through a write returns a short count, not an
    // error. Only the backup's own writes are cut short here.
    const shortBackupWrites = (backupDir, afterShort) => {
      const realWrite = fs.writeSync;
      const backupFds = new Set();
      const realOpen = fs.openSync;
      jest.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
        const fd = realOpen(file, ...rest);
        if (String(file).startsWith(`${backupDir}/`)) backupFds.add(fd);
        return fd;
      });
      let cut = false;
      jest.spyOn(fs, 'writeSync').mockImplementation((fd, buffer, offset, length, ...rest) => {
        if (!backupFds.has(fd)) return realWrite(fd, buffer, offset, length, ...rest);
        if (!cut) {
          cut = true;
          const start = offset || 0;
          const all = length === undefined ? buffer.length - start : length;
          return realWrite(fd, buffer, start, Math.floor(all / 2));
        }
        return afterShort(() => realWrite(fd, buffer, offset, length, ...rest));
      });
    };

    test('a backup names its file only from a pod id', async () => {
      const backupDir = backupDirIn();
      expect(() => podBackup({ podId: '../../escape', personId: '65a1b2c3d4e5f60718293a4b' }, backupDir, 'x'))
        .toThrow(/not a pod id/);
      expect(fs.readdirSync(path.dirname(backupDir)).filter((name) => name.includes('escape'))).toEqual([]);
    });

    // The pod record's batch is written, then a later batch's write fails
    // half-way: half its line reaches the disk before the error. The record is
    // gone by then; the failed batch's rows must stay, and the file must hold
    // whole lines only.
    const failingBatch = (part) => {
      const realWrite = fs.writeSync;
      jest.spyOn(fs, 'writeSync').mockImplementation((fd, buffer, offset = 0, length, ...rest) => {
        if (Buffer.isBuffer(buffer) && buffer.includes(`"part":"${part}"`)) {
          const all = length === undefined ? buffer.length - offset : length;
          realWrite(fd, buffer, offset, Math.floor(all / 2));
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return realWrite(fd, buffer, offset, length, ...rest);
      });
    };

    test('a later batch the disk can\'t take is cut from the file and its rows stay; the next run copies and deletes them', async () => {
      const { planPath, backupDir, workspace, ada } = await ready();
      const thread = await Post.create({ userId: ada._id, content: 'a post', podId: workspace._id });
      failingBatch('Post');
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/1 pod\(s\) failed/);

      expect(log.mock.calls.flat().join('\n')).toContain(`${workspace._id} failed:`);
      expect(await exists(workspace)).toBe(false);
      expect(await Post.countDocuments({ _id: thread._id })).toBe(1);
      const [first, ...none] = copiesIn(backupDir);
      expect(none).toEqual([]);
      expect(first.body.incomplete).toBe(false);
      expect(first.body.rows.Pod).toHaveLength(1);
      expect(first.body.rows.messages.map((row) => row.content)).toEqual(['hello']);
      expect(first.body.rows.Post).toBeUndefined();
      jest.restoreAllMocks();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      // The record is gone, so the pod counts as gone; what it left is copied, then swept.
      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toMatchObject({ alreadyGone: 1, failed: 0, backups: 1 });

      expect(await Post.countDocuments({ _id: thread._id })).toBe(0);
      const second = copiesIn(backupDir).find((copy) => copy.name !== first.name);
      expect(second.body.rows.Post.map((row) => row.content)).toEqual(['a post']);
      expect(second.body.rows.messages).toBeUndefined();
    });

    test('a failed batch that can\'t be cut either stops the file there: the parts after it keep their rows, and the file still reads', async () => {
      const { planPath, backupDir, workspace, ada } = await ready();
      const thread = await Post.create({ userId: ada._id, content: 'a post', podId: workspace._id });
      // A leftover part, which the delete reaches after the posts.
      await Announcement.collection.insertOne({ podId: workspace._id, createdBy: ada._id, title: 'Mine' });
      failingBatch('Post');
      jest.spyOn(fs, 'ftruncateSync').mockImplementation(() => {
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/1 pod\(s\) failed/);

      expect(log.mock.calls.flat().join('\n')).toContain('a failed batch was not cut from its backup file: EIO');
      expect(await Post.countDocuments({ _id: thread._id })).toBe(1);
      expect(await Announcement.countDocuments({ podId: workspace._id })).toBe(1);
      const [first] = copiesIn(backupDir);
      expect(first.body.incomplete).toBe(true);
      expect(first.body.rows.Pod).toHaveLength(1);
      expect(first.body.rows.Post).toBeUndefined();
      expect(first.body.rows.Announcement).toBeUndefined();
      jest.restoreAllMocks();
      jest.spyOn(console, 'log').mockImplementation(() => {});

      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toMatchObject({ alreadyGone: 1, failed: 0, backups: 1 });

      const second = copiesIn(backupDir).find((copy) => copy.name !== first.name);
      expect(second.body.rows.Post.map((row) => row.content)).toEqual(['a post']);
      expect(second.body.rows.Announcement.map((row) => row.title)).toEqual(['Mine']);
      expect(await Announcement.countDocuments({ podId: workspace._id })).toBe(0);
    });

    test('a first batch whose write and close both fail leaves no file, and the write\'s error is the one reported', async () => {
      const { planPath, backupDir, workspace } = await ready();
      const realOpen = fs.openSync;
      const realClose = fs.closeSync;
      const backupFds = new Set();
      jest.spyOn(fs, 'openSync').mockImplementation((file, ...rest) => {
        const fd = realOpen(file, ...rest);
        if (String(file).startsWith(`${backupDir}/`)) backupFds.add(fd);
        return fd;
      });
      jest.spyOn(fs, 'writeSync').mockImplementation((fd) => {
        if (backupFds.has(fd)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        throw new Error('no other write expected');
      });
      jest.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        realClose(fd);
        if (backupFds.has(fd)) throw Object.assign(new Error('EIO: close failed'), { code: 'EIO' });
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/1 pod\(s\) failed/);

      expect(log.mock.calls.flat().join('\n')).toContain(`${workspace._id} failed: ENOSPC`);
      expect(fs.readdirSync(backupDir)).toEqual([]);
      expect(await exists(workspace)).toBe(true);
    });

    // pg-mem doesn't roll a transaction back, so only real Postgres shows this.
    (process.env.INTEGRATION_TEST === 'true' ? test : test.skip)(
      'a Postgres batch the disk can\'t take rolls its pass back, so the messages stay and the next run copies them',
      async () => {
        const { planPath, backupDir, workspace } = await ready();
        failingBatch('messages');
        jest.spyOn(console, 'log').mockImplementation(() => {});

        await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/1 pod\(s\) failed/);

        expect(await exists(workspace)).toBe(false);
        expect(await pgCount('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toBe(1);
        const [first] = copiesIn(backupDir);
        expect(first.body.incomplete).toBe(false);
        expect(first.body.rows.messages).toBeUndefined();
        jest.restoreAllMocks();
        jest.spyOn(console, 'log').mockImplementation(() => {});

        expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ alreadyGone: 1, failed: 0 });

        expect(await pgCount('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toBe(0);
        const second = copiesIn(backupDir).find((copy) => copy.name !== first.name);
        expect(second.body.rows.messages.map((row) => row.content)).toEqual(['hello']);
      },
    );

    test('a reader flags a last line that never got its newline, and keeps the lines before it', () => {
      const file = path.join(dir, 'torn.jsonl');
      fs.writeFileSync(file, `${JSON.stringify({ kind: 'solo-pod-backfill-backup', podId: 'p' })}\n`
        + `${JSON.stringify({ part: 'messages', rows: [{ content: 'kept' }] })}\n`
        + '{"part":"messages","rows":[{"cont');
      expect(readBackup(file)).toEqual({
        header: { kind: 'solo-pod-backfill-backup', podId: 'p' },
        rows: { messages: [{ content: 'kept' }] },
        incomplete: true,
      });
      fs.writeFileSync(file, `${JSON.stringify({ kind: 'something-else' })}\n`);
      expect(() => readBackup(file)).toThrow(/not a solo-pod backup file/);
    });

    test('a short write is finished before the delete: the copy on disk is whole', async () => {
      const { planPath, backupDir, workspace } = await ready();
      shortBackupWrites(backupDir, (write) => write());
      jest.spyOn(console, 'log').mockImplementation(() => {});

      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toMatchObject({ deleted: 1, failed: 0, backups: 1 });

      expect(await exists(workspace)).toBe(false);
      const [copy] = copiesIn(backupDir);
      expect(copy.body.rows.messages.map((row) => row.content)).toEqual(['hello']);
    });

    test('a short write the disk can\'t finish leaves the pod and no partial copy, and the next run copies and deletes it', async () => {
      const { planPath, backupDir, workspace } = await ready();
      shortBackupWrites(backupDir, () => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/1 pod\(s\) failed/);

      expect(log.mock.calls.flat().join('\n')).toContain(`${workspace._id} failed: ENOSPC`);
      expect(await exists(workspace)).toBe(true);
      expect(await pgCount('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toBe(1);
      expect(copiesIn(backupDir)).toHaveLength(0);
      jest.restoreAllMocks();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toMatchObject({ deleted: 1, failed: 0, backups: 1 });
      expect(await exists(workspace)).toBe(false);
      expect(copiesIn(backupDir)[0].body.rows.messages).toHaveLength(1);
    });

    test('a pod someone else wrote in since the dry run is kept; one already gone is counted as gone', async () => {
      const ada = await person();
      const bob = await person();
      const first = await pod(ada, [ada]);
      const second = await pod(ada, [ada]);
      await say(second, ada, 'left behind');
      await deletedEarlier(ada);
      const { planPath, backupDir } = await frozen();
      await say(first, bob);
      await Pod.deleteOne({ _id: second._id });
      jest.spyOn(console, 'log').mockImplementation(() => {});

      const report = await runBackfill({ apply: true, planPath, backupDir });

      expect(report).toEqual({
        planned: 2, deleted: 0, kept: 1, waiting: 0, alreadyGone: 1, failed: 0, backups: 1,
      });
      expect(await exists(first)).toBe(true);
      // The gone pod's leftovers are copied before they're swept; the kept pod isn't copied.
      const [copy, ...more] = copiesIn(backupDir);
      expect(more).toEqual([]);
      const { body } = copy;
      expect(body.header.podId).toBe(String(second._id));
      expect(body.rows.Pod).toBeUndefined();
      expect(body.rows.messages.map((row) => row.content)).toEqual(['left behind']);
      expect(await pgCount('SELECT 1 FROM messages WHERE pod_id = $1', second)).toBe(0);
    });

    test('a pod whose delete fails is reported, the rest still go, and the run fails for a retry', async () => {
      const ada = await person();
      const first = await pod(ada, [ada]);
      const second = await pod(ada, [ada]);
      await deletedEarlier(ada);
      const { planPath, backupDir } = await frozen();
      const realDeleteOne = Pod.deleteOne.bind(Pod);
      let failedOnce = false;
      jest.spyOn(Pod, 'deleteOne').mockImplementation((filter, ...rest) => {
        if (!failedOnce && String(filter?._id) === String(first._id)) {
          failedOnce = true;
          throw new Error('mongo is down');
        }
        return realDeleteOne(filter, ...rest);
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runBackfill({ apply: true, planPath, backupDir })).rejects.toThrow(/1 pod\(s\) failed/);

      expect(log.mock.calls.flat().join('\n')).toContain(`${first._id} failed`);
      expect(await exists(second)).toBe(false);
      jest.restoreAllMocks();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      // The retry copies the first pod again (a new file), and the second has nothing left to copy.
      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toEqual({ planned: 2, deleted: 1, kept: 0, waiting: 0, alreadyGone: 1, failed: 0, backups: 1 });
      expect(copiesIn(backupDir).map((copy) => copy.body.header.podId).sort())
        .toEqual([String(first._id), String(first._id), String(second._id)].sort());
    });

    test('with the real wait, the first --apply marks the pods and a run after the wait deletes them', async () => {
      soloPodSettle.ms = SETTLE;
      const { planPath, backupDir, workspace } = await ready();
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toEqual({ planned: 1, deleted: 0, kept: 0, waiting: 1, alreadyGone: 0, failed: 0, backups: 0 });
      expect(await exists(workspace)).toBe(true);
      expect(log.mock.calls.flat().join('\n'))
        .toMatch(/1 pod\(s\) waiting: run the same --apply again after \d{4}-.* and before \d{4}-/);
      await closedAgo(workspace, SETTLE + 1000);

      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toEqual({ planned: 1, deleted: 1, kept: 0, waiting: 0, alreadyGone: 0, failed: 0, backups: 1 });
      expect(await exists(workspace)).toBe(false);
    });

    test('the time to run again comes from the earliest close still waiting, not the end of the pass', async () => {
      soloPodSettle.ms = SETTLE;
      const { planPath, backupDir, workspace } = await ready();
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      await runBackfill({ apply: true, planPath, backupDir });
      // A close made 8 minutes ago, as by the start of a long pass: still in
      // its wait, and reused by this run.
      const closedAt = new Date(Date.now() - 8 * 60 * 1000);
      await Pod.updateOne({ _id: workspace._id }, { $set: { 'soloCheck.at': closedAt, 'soloCheck.closing': closedAt } },
        { timestamps: false });
      log.mockClear();

      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ waiting: 1 });

      const line = log.mock.calls.flat().join('\n').match(/again after (\S+) and before (\S+)/);
      expect(line).not.toBeNull();
      expect(new Date(line[1]).getTime()).toBe(closedAt.getTime() + SETTLE);
      expect(new Date(line[2]).getTime()).toBe(closedAt.getTime() + 25 * 60 * 1000);
      // That close is still the pod's: run in the window, the next pass reuses it.
      expect((await Pod.findById(workspace._id).lean()).soloCheck.at.getTime()).toBe(closedAt.getTime());
    });

    /** Two solo pods of one earlier deletion, both closed and waiting after a first --apply. */
    const twoWaiting = async () => {
      soloPodSettle.ms = SETTLE;
      const ada = await person();
      const first = await pod(ada, [ada]);
      const second = await pod(ada, [ada]);
      await deletedEarlier(ada);
      const { planPath, backupDir } = await frozen();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ waiting: 2 });
      return { planPath, backupDir, first, second };
    };
    const MINUTE = 60 * 1000;
    const windowNamed = (log) => {
      const line = log.mock.calls.flat().join('\n').match(/again after (\S+) and before (\S+)/);
      return line && { from: new Date(line[1]).getTime(), until: new Date(line[2]).getTime() };
    };
    /**
     * The window read sees the pass as having taken `ms`: each close it reads
     * is moved back that far first, as the pass's own time would have moved it.
     * Only the window read asks for pods by a list of ids.
     */
    const passTook = (ms) => {
      const realFind = Pod.find.bind(Pod);
      jest.spyOn(Pod, 'find').mockImplementation((filter, ...rest) => {
        if (!filter?._id?.$in) return realFind(filter, ...rest);
        return {
          select: (fields) => ({
            lean: async () => {
              const pods = await realFind({ _id: filter._id }).select('soloCheck').lean();
              await Promise.all(pods.map((one) => Pod.updateOne({ _id: one._id }, {
                $set: {
                  'soloCheck.at': new Date(one.soloCheck.at.getTime() - ms),
                  'soloCheck.closing': new Date(one.soloCheck.closing.getTime() - ms),
                },
              }, { timestamps: false })));
              return realFind(filter, ...rest).select(fields).lean();
            },
          }),
        };
      });
    };

    test('with two pods waiting, the time named is the earlier close\'s window', async () => {
      const { planPath, backupDir, first, second } = await twoWaiting();
      await closedAgo(first, 8 * MINUTE);
      await closedAgo(second, 3 * MINUTE);
      const { at, closing } = (await Pod.findById(first._id).lean()).soloCheck;
      const firstFrom = Math.max(at.getTime(), closing.getTime());
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      // The same spy as the first --apply's: only this run's lines count.
      log.mockClear();

      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ waiting: 2 });

      expect(windowNamed(log)).toEqual({ from: firstFrom + SETTLE, until: firstFrom + 25 * MINUTE });
    });

    test('a close whose window ended before the pass did is passed over for the next one still open', async () => {
      const { planPath, backupDir, first, second } = await twoWaiting();
      await closedAgo(first, 8 * MINUTE);
      // The database stamped the second close two minutes after the app marked it.
      const made = (await Pod.findById(second._id).lean()).soloCheck;
      await Pod.updateOne({ _id: second._id }, { $set: { 'soloCheck.closing': new Date(made.at.getTime() + 2 * MINUTE) } },
        { timestamps: false });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      // The same spy as the first --apply's: only this run's lines count.
      log.mockClear();
      // By the end of a 20-minute pass the first close is 28 minutes old, past
      // its window; the second, 20 minutes old, is inside its own.
      passTook(20 * MINUTE);

      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ waiting: 2 });

      // Both ends of the window count from the later stamp, the database's.
      const { at, closing } = (await Pod.findById(second._id).lean()).soloCheck;
      expect(closing.getTime() - at.getTime()).toBe(2 * MINUTE);
      const named = windowNamed(log);
      expect(named).toEqual({ from: closing.getTime() + SETTLE, until: closing.getTime() + 25 * MINUTE });
      expect(named.until).toBeGreaterThan(Date.now());
    });

    test('a close the pod outgrew during the pass (an install after it waited) is left out of the time named', async () => {
      const { planPath, backupDir, first, second } = await twoWaiting();
      await closedAgo(first, 3 * MINUTE);
      await closedAgo(second, 8 * MINUTE);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      // The same spy as the first --apply's: only this run's lines count.
      log.mockClear();
      // An agent is installed in the second pod after its check this pass
      // answered waiting, before the window read: the version moves and the
      // close stays. The next pass closes that pod again and waits again.
      const realFind = Pod.find.bind(Pod);
      jest.spyOn(Pod, 'find').mockImplementation((filter, ...rest) => {
        if (!filter?._id?.$in) return realFind(filter, ...rest);
        return {
          select: (fields) => ({
            lean: async () => {
              await Pod.updateOne({ _id: second._id }, { $inc: { __v: 1 } }, { timestamps: false });
              return realFind(filter, ...rest).select(fields).lean();
            },
          }),
        };
      });

      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ waiting: 2 });

      // The second's close, the earlier, would name a time that can't delete it.
      const { at, closing } = (await Pod.findById(first._id).lean()).soloCheck;
      const firstFrom = Math.max(at.getTime(), closing.getTime());
      expect(windowNamed(log)).toEqual({ from: firstFrom + SETTLE, until: firstFrom + 25 * MINUTE });
    });

    test('when every close ran out before the pass ended, it says the next --apply closes them again', async () => {
      const { planPath, backupDir, first, second } = await twoWaiting();
      await closedAgo(first, 8 * MINUTE);
      await closedAgo(second, 6 * MINUTE);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      // The same spy as the first --apply's: only this run's lines count.
      log.mockClear();
      passTook(30 * MINUTE);

      expect(await runBackfill({ apply: true, planPath, backupDir })).toMatchObject({ waiting: 2 });

      const printed = log.mock.calls.flat().join('\n');
      expect(printed).toMatch(/2 pod\(s\) waiting, and every one's close ran out before this run ended or changed since: the next --apply closes them again/);
      expect(windowNamed(log)).toBeNull();
    });

    test('a failed read of when the waiting pods closed loses only the hint, not the run\'s report', async () => {
      soloPodSettle.ms = SETTLE;
      const { planPath, backupDir } = await ready();
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const realFind = Pod.find.bind(Pod);
      // Only the window read asks for pods by a list of ids.
      jest.spyOn(Pod, 'find').mockImplementation((filter, ...rest) => {
        if (filter?._id?.$in) throw new Error('the read timed out');
        return realFind(filter, ...rest);
      });

      expect(await runBackfill({ apply: true, planPath, backupDir }))
        .toEqual({ planned: 1, deleted: 0, kept: 0, waiting: 1, alreadyGone: 0, failed: 0, backups: 0 });
      const printed = log.mock.calls.flat().join('\n');
      expect(printed).toMatch(/couldn't read when the waiting pods closed: the read timed out/);
      expect(printed).toContain('[backfill-solo-pods] {"planned":1,"deleted":0,"kept":0,"waiting":1');
      // No close time read, so no window is named.
      expect(printed).toMatch(/1 pod\(s\) waiting: run the same --apply again once their wait has passed/);
      expect(printed).not.toMatch(/again after \S+ and before/);
    });
  });
});
