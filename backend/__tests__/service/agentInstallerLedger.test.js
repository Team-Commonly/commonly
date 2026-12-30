/**
 * F722: the installer ledger. Every install path records who installed an
 * agent identity, before its install write, and nothing ever deletes the row:
 * not an uninstall, not a pod delete. A ledger write that fails fails the
 * install, so no install lands that the ledger missed. Account deletion reads
 * it to tell whether the leaving person was an agent's only installer.
 */
process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb,
} = require('../utils/testUtils');

let mockPg;
let mockFailLedger = false;
jest.mock('../../config/db-pg', () => ({
  pool: {
    query: (sql, params) => (mockFailLedger && /INSERT INTO agent_installers/.test(sql)
      ? Promise.reject(new Error('postgres is down'))
      : mockPg.query(sql, params)),
  },
}));
const mockCaller = { value: null };
jest.mock('../../middleware/auth', () => jest.fn((req, _res, next) => {
  const user = mockCaller.value;
  // The shape auth.ts sets: req.user carries `id`, never `_id`.
  req.user = { id: String(user._id), username: user.username, email: user.email, role: 'admin' };
  req.userId = String(user._id);
  next();
}));
jest.mock('../../middleware/adminAuth', () => jest.fn((_req, _res, next) => next()));
jest.mock('../../services/nativeOutsiderGrantPolicy', () => ({
  podHasOutsiderWritableGrant: jest.fn().mockResolvedValue(false),
}));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { deletePodCascade } = require('../../services/podDeletionService');
const { installersOf, POD_LIST_ROLLOUT_MARGIN_MS } = require('../../repositories/agentInstallerRepository');
const registryRoutes = require('../../routes/registry');
const { seedNativeAgents } = require('../../scripts/seed-native-agents');

describe('the installer ledger (F722)', () => {
  let seq = 0;
  let app;

  beforeAll(async () => {
    await setupMongoDb();
    mockPg = await setupPgDb();
    if (process.env.INTEGRATION_TEST !== 'true') {
      await mockPg.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0029_hand_backs.sql'), 'utf8'));
      await mockPg.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0041_hand_back_work_snapshot.sql'), 'utf8'));
    }
    app = express();
    app.use(express.json());
    app.use('/api/registry', registryRoutes);
  });
  afterEach(async () => {
    mockFailLedger = false;
    jest.clearAllMocks();
    await clearMongoDb();
    await clearPgDb();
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
  const pod = async (creator) => {
    seq += 1;
    return Pod.create({ name: `Pod ${seq}`, type: 'chat', createdBy: creator._id, members: [creator._id] });
  };
  const installers = async (agentName, instanceId = 'default') => (
    (await installersOf([agentName], instanceId)).installers.sort()
  );
  const podsOf = async (agentName, instanceId = 'default') => (
    (await installersOf([agentName], instanceId)).pods.sort()
  );
  const install = (where, by, extra = {}) => AgentInstallation.install('scout', where._id, {
    version: '1.0.0', installedBy: by._id, ...extra,
  });

  describe('every install path records its installer', () => {
    test('install() on a new row, with its pod', async () => {
      const ada = await person();
      const where = await pod(ada);
      await install(where, ada);
      expect(await installers('scout')).toEqual([String(ada._id)]);
      expect(await podsOf('scout')).toEqual([String(where._id)]);
    });

    test('the pod stays on the list after the pod and its install row are gone', async () => {
      const ada = await person();
      const first = await pod(ada);
      const second = await pod(ada);
      await install(first, ada);
      await install(second, ada);
      await AgentInstallation.deleteMany({ podId: first._id });
      await Pod.deleteOne({ _id: first._id });
      expect(await podsOf('scout')).toEqual([String(first._id), String(second._id)].sort());
    });

    test('install() bringing a row back on purpose, which also restamps installedBy', async () => {
      const ada = await person();
      const bob = await person();
      const where = await pod(ada);
      await install(where, ada);
      await AgentInstallation.uninstall('scout', where._id, 'default');

      await install(where, bob, { stampInstaller: true });

      expect(String((await AgentInstallation.findOne({ podId: where._id }).lean()).installedBy)).toBe(String(bob._id));
      expect(await installers('scout')).toEqual([String(ada._id), String(bob._id)].sort());
    });

    test('install() bringing a row back on someone\'s behalf records them, though installedBy stays', async () => {
      const ada = await person();
      const guest = await person();
      const where = await pod(ada);
      await install(where, ada);
      await AgentInstallation.uninstall('scout', where._id, 'default');

      await install(where, guest);

      expect(String((await AgentInstallation.findOne({ podId: where._id }).lean()).installedBy)).toBe(String(ada._id));
      expect(await installers('scout')).toEqual([String(ada._id), String(guest._id)].sort());
    });

    // The ledger is written before the install, so a refused install still
    // counts its caller. It only ever over-counts, which keeps memory.
    test('an install refused as already installed still records its caller', async () => {
      const ada = await person();
      const bob = await person();
      const where = await pod(ada);
      await install(where, ada);
      await expect(install(where, bob)).rejects.toThrow('Agent already installed');
      expect(await installers('scout')).toEqual([String(ada._id), String(bob._id)].sort());
    });

    test('upsert() on a new row and when it brings one back', async () => {
      const ada = await person();
      const bob = await person();
      const where = await pod(ada);
      await AgentInstallation.upsert('scout', where._id, { version: '1.0.0', installedBy: ada._id });
      await AgentInstallation.uninstall('scout', where._id, 'default');

      await AgentInstallation.upsert('scout', where._id, { version: '1.0.0', installedBy: bob._id });

      expect(await installers('scout')).toEqual([String(ada._id), String(bob._id)].sort());
      expect(await podsOf('scout')).toEqual([String(where._id)]);
    });

    test('the Claude Code session attach, on a new row and when it brings one back', async () => {
      const ada = await person({ role: 'admin' });
      const bob = await person({ role: 'admin' });
      const where = await pod(ada);
      const attach = (who) => {
        mockCaller.value = who;
        return request(app).post('/api/registry/admin/agents/claude-code/session-token')
          .send({ podId: String(where._id), instanceId: 'happy' });
      };

      expect((await attach(ada)).status).toBe(200);
      await AgentInstallation.updateOne(
        { podId: where._id, agentName: 'claude-code' }, { $set: { status: 'uninstalled' } },
      );
      expect((await attach(bob)).status).toBe(200);

      // The row it brings back is bob's, so he can attach again. Only the ledger still has ada.
      expect(String((await AgentInstallation.findOne({ podId: where._id }).lean()).installedBy)).toBe(String(bob._id));
      expect((await attach(bob)).status).toBe(200);
      expect(await installers('claude-code', 'happy')).toEqual([String(ada._id), String(bob._id)].sort());
      expect(await podsOf('claude-code', 'happy')).toEqual([String(where._id)]);
    });

    test('the native-agent seed, for every agent it installs', async () => {
      const ada = await person();
      // The seed installs into the team demo pod.
      const demo = await Pod.create({
        _id: '69dade8019b75dc81f51f318', name: 'Demo', type: 'chat', createdBy: ada._id, members: [ada._id],
      });
      jest.spyOn(console, 'log').mockImplementation(() => {});

      await seedNativeAgents();

      const rows = await AgentInstallation.find({ podId: demo._id }).lean();
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        // eslint-disable-next-line no-await-in-loop
        expect(await installers(row.agentName)).toEqual([String(row.installedBy)]);
        // eslint-disable-next-line no-await-in-loop
        expect(await podsOf(row.agentName)).toEqual([String(demo._id)]);
      }
    });

    test('names are stored lowercased, and the default instance under its name', async () => {
      const ada = await person();
      await AgentInstallation.install('Scout', (await pod(ada))._id, { version: '1.0.0', installedBy: ada._id });
      const { rows } = await mockPg.query('SELECT agent_name, instance_id FROM agent_installers');
      expect(rows).toEqual([{ agent_name: 'scout', instance_id: 'default' }]);
    });

    test('an instance is one identity whatever its casing', async () => {
      const ada = await person();
      await AgentInstallation.install('scout', (await pod(ada))._id, {
        version: '1.0.0', installedBy: ada._id, instanceId: 'Happy',
      });
      expect(await installers('scout', 'happy')).toEqual([String(ada._id)]);
      expect(await installers('scout', 'HAPPY')).toEqual([String(ada._id)]);
    });
  });

  test('a Claude Code attach whose ledger write fails adds no member and writes no install row', async () => {
    const ada = await person({ role: 'admin' });
    const where = await pod(ada);
    mockCaller.value = ada;
    mockFailLedger = true;
    const res = await request(app).post('/api/registry/admin/agents/claude-code/session-token')
      .send({ podId: String(where._id), instanceId: 'happy' });
    expect(res.status).toBe(500);
    expect((await Pod.findById(where._id).lean()).members.map(String)).toEqual([String(ada._id)]);
    expect(await AgentInstallation.countDocuments({ podId: where._id })).toBe(0);
  });

  test('a ledger write that fails fails the install, and no install row is written', async () => {
    const ada = await person();
    const where = await pod(ada);
    mockFailLedger = true;

    await expect(install(where, ada)).rejects.toThrow('postgres is down');
    await expect(AgentInstallation.upsert('scout', where._id, { version: '1.0.0', installedBy: ada._id }))
      .rejects.toThrow('postgres is down');

    expect(await AgentInstallation.countDocuments({ podId: where._id })).toBe(0);
  });

  test('the row outlives the uninstall, the install row and the pod', async () => {
    const ada = await person();
    const where = await pod(ada);
    await install(where, ada);
    await AgentInstallation.uninstall('scout', where._id, 'default');

    await deletePodCascade(String(where._id));

    expect(await AgentInstallation.countDocuments({ podId: where._id })).toBe(0);
    expect(await installers('scout')).toEqual([String(ada._id)]);
  });

  test('the ledger knows when it started, and its pod list counts from a rollout margin after its marker', async () => {
    const at = async (table) => new Date((await mockPg.query(`SELECT started_at FROM ${table}`)).rows[0].started_at);
    const installersSince = await at('agent_installers_since');
    const podsSince = await at('agent_install_pods_since');
    expect(POD_LIST_ROLLOUT_MARGIN_MS).toBe(24 * 60 * 60 * 1000);

    const { since } = await installersOf(['scout'], 'default');

    expect(since).toBeInstanceOf(Date);
    expect(since.getTime())
      .toBe(Math.max(installersSince.getTime(), podsSince.getTime() + POD_LIST_ROLLOUT_MARGIN_MS));
  });

  // F722: the pod list is how a deleted pod still counts against clearing an
  // agent's memory, so every production call names the pod it installs in.
  test('every production ledger call names its pod', () => {
    const root = path.join(__dirname, '../..');
    const missing = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', '__tests__', 'dist', 'coverage', '.cache'].includes(entry.name)) walk(full);
        return;
      }
      if (!/\.(ts|js)$/.test(entry.name) || entry.name.endsWith('.d.ts')) return;
      const text = fs.readFileSync(full, 'utf8');
      const calls = /await recordInstaller\(([^;]*?)\);/g;
      let match = calls.exec(text);
      while (match) {
        if (match[1].split(',').length < 4) missing.push(`${path.relative(root, full)}: ${match[0]}`);
        match = calls.exec(text);
      }
    });
    ['routes', 'services', 'controllers', 'models', 'scripts', 'utils', 'middleware', 'repositories']
      .forEach((dir) => { if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir)); });
    expect(missing).toEqual([]);
  });

  // A new way to create or bring back an install row has to write the ledger
  // too. Every write in production code that could (a create, an upsert, a
  // $set of status 'active') must have a recordInstaller call just before it.
  // install() and upsert() record at their top, so their callers are covered.
  test('no production code creates or brings back an install row outside the paths that record it', () => {
    const root = path.join(__dirname, '../..');
    const files = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', '__tests__', 'dist', 'coverage', '.cache'].includes(entry.name)) walk(full);
      } else if (/\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        files.push(full);
      }
    });
    ['routes', 'services', 'controllers', 'models', 'scripts', 'utils', 'middleware', 'repositories']
      .forEach((dir) => { if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir)); });

    const callAt = (text, start) => {
      let depth = 0;
      for (let i = text.indexOf('(', start); i < text.length; i += 1) {
        if (text[i] === '(') depth += 1;
        if (text[i] === ')') { depth -= 1; if (depth === 0) return text.slice(start, i + 1); }
      }
      return text.slice(start);
    };
    const found = [];
    files.forEach((file) => {
      const text = fs.readFileSync(file, 'utf8');
      const rel = path.relative(root, file);
      if (/AgentInstallation\.(create|insertMany|bulkWrite|replaceOne)\(|new AgentInstallation\(/.test(text)) {
        found.push(`${rel}: create`);
      }
      if (/AgentInstallation\.collection\.(insert|update|findOneAndUpdate|bulkWrite|replaceOne)/.test(text)) {
        found.push(`${rel}: raw collection write`);
      }
      const writes = /AgentInstallation\.(findOneAndUpdate|updateOne|updateMany)\(/g;
      let match = writes.exec(text);
      while (match) {
        const call = callAt(text, match.index);
        const recorded = /recordInstaller\(/.test(text.slice(Math.max(0, match.index - 400), match.index));
        if (recorded) { match = writes.exec(text); continue; } // eslint-disable-line no-continue
        if (/upsert:\s*true/.test(call)) found.push(`${rel}: upsert`);
        // A status set inside the $set itself (not the filter), quoted either
        // way or as shorthand.
        const setPart = call.slice(call.indexOf('$set'));
        if (/\$set:\s*\{[^{}]*\bstatus\b/.test(call) && !/status:\s*['"](?!active)/.test(setPart)) {
          found.push(`${rel}: reactivate`);
        }
        match = writes.exec(text);
      }
    });

    expect(found.sort()).toEqual([
      // The Claude Code session attach records its installer before the pod
      // gains a member, further up than this scan looks; the attach tests
      // above check the ledger names the admin attaching.
      'routes/registry/admin.ts: reactivate',
      // The same attach undone when its key is refused: only ever sets
      // 'stale', 'paused' or 'uninstalled'.
      'routes/registry/admin.ts: reactivate',
      'routes/registry/admin.ts: upsert',
      // pauseAgain: puts a row this request resumed back to the status it had
      // (its filter requires 'active'), so it never brings a row back.
      'routes/registry/agent-config.ts: reactivate',
      // Wakes rows an older server marked stale, with the installer they
      // already had. (reviveDmRows in the model does the same for DM rows
      // retired with their agent, through the model it's handed.)
      'services/quietInstallationService.ts: reactivate',
      // Pauses and resumes an identity's existing rows; their installers were
      // recorded when the rows were made. Once for its DM rows, once for its
      // older rows beside the one a pod write moved.
      'services/runtimeIdentityOwnership.ts: reactivate',
      'services/runtimeIdentityOwnership.ts: reactivate',
    ]);
  });
});
