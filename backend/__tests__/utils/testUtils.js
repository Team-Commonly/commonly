const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { newDb } = require('pg-mem');
const jwt = require('jsonwebtoken');
const { MONGO_BINARY_VERSION, MONGOMS_DOWNLOAD_DIR } = require('./mongoBinaryConfig');
const { markMongoMemoryServerSuiteManaged } = require('./mongoCleanup');

const useRealServices = () => process.env.INTEGRATION_TEST === 'true';

// MongoDB setup — Tier 1 (real services) or Tier 0 (in-memory)
let mongoServer;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Registration queues its workspace onboarding off the response path (TASK-149):
// the pod row is there at the 201 (the landing guard depends on it), while the
// PG mirror, the starter checklist and the Guide's install land just after it.
// Tests asserting those later effects poll instead of racing the queue — an
// effect that is genuinely asynchronous has to be asserted as one, and a bare
// sleep long enough to be safe is the flake it pretends to prevent.
//
// The predicate must return a truthy value when satisfied; the failure mode is
// an explicit timeout rather than an assertion pointing at the wrong line.
const waitFor = async (predicate, { timeout = 5000, interval = 10 } = {}) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    if (await predicate()) return true;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor: condition not met within ${timeout}ms`);
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(interval);
  }
};

// Defense-in-depth: globalSetup pre-caches the binary once, but retry the
// create() anyway to absorb any residual lock/CDN hiccup in parallel workers.
const createMongoServer = async () => {
  const maxAttempts = 3;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await MongoMemoryServer.create({
        binary: {
          version: MONGO_BINARY_VERSION,
          downloadDir: MONGOMS_DOWNLOAD_DIR,
          skipMD5: true,
        },
        instance: {
          dbName: 'jest-test-db',
        },
      });
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(attempt * 1000);
      }
    }
  }
  throw lastError;
};

const setupMongoDb = async () => {
  try {
    if (useRealServices()) {
      const uri = process.env.MONGO_URI;
      if (!uri) throw new Error('INTEGRATION_TEST=true but MONGO_URI is not set');
      await mongoose.connect(uri);
      // Real Mongo is shared across test files in a single Jest --runInBand run;
      // drop the DB per-suite so each file starts with a clean slate and is
      // isolated from data seeded by prior files. Connecting starts each loaded
      // model's index build, so wait for those, or the drop can take a unique
      // index with it and the file runs without it, then build them again. A
      // schema's own conflict stays as quiet as it is in autoIndex;
      // modelIndexNames.test.js is what catches one.
      const models = Object.values(mongoose.models);
      await Promise.allSettled(models.map((model) => model.init()));
      await mongoose.connection.dropDatabase();
      await Promise.allSettled(models.map((model) => model.createIndexes()));
      console.log('[tier1] Connected to real MongoDB and dropped DB:', uri);
      return;
    }

    // JEST_EXTERNAL_MONGO_URI runs the unit tier against another server. Each
    // suite gets its own database and drops it on close. The name is new on
    // purpose: the compose files already set TEST_MONGO_URI,
    // and `./dev.sh test` must stay in-memory.
    if (process.env.JEST_EXTERNAL_MONGO_URI) {
      /* eslint-disable global-require */
      const { withDatabase } = require('./externalMongoMemoryServer');
      const db = `t${require('crypto').randomBytes(6).toString('hex')}`;
      /* eslint-enable global-require */
      await mongoose.connect(withDatabase(process.env.JEST_EXTERNAL_MONGO_URI, db));
      return;
    }
    mongoServer = await createMongoServer();

    await mongoose.connect(mongoServer.getUri());
    markMongoMemoryServerSuiteManaged(mongoServer);
    console.log('Connected to in-memory MongoDB');
  } catch (error) {
    console.error('Error setting up MongoDB:', error);
    throw error;
  }
};

const closeMongoDb = async () => {
  try {
    if (process.env.JEST_EXTERNAL_MONGO_URI && !useRealServices() && mongoose.connection.db) {
      await mongoose.connection.dropDatabase().catch(() => {});
    }
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop({ doCleanup: true, force: true });
      mongoServer = undefined;
    }
    console.log(useRealServices() || process.env.JEST_EXTERNAL_MONGO_URI
      ? 'External MongoDB disconnected' : 'In-memory MongoDB stopped');
  } catch (error) {
    console.error('Error stopping MongoDB:', error);
    throw error;
  }
};

const clearMongoDb = async () => {
  try {
    const { collections } = mongoose.connection;
    const collectionNames = Object.keys(collections);

    await Promise.all(
      collectionNames.map(async (key) => {
        const collection = collections[key];
        await collection.deleteMany({});
      }),
    );
  } catch (error) {
    console.error('Error clearing MongoDB data:', error);
    throw error;
  }
};

// PostgreSQL setup — Tier 1 (real services via schema.sql) or Tier 0 (pg-mem)
let pgDb;
let pgPool;

const setupPgDb = async () => {
  try {
    if (useRealServices()) {
      // eslint-disable-next-line global-require
      const { Pool } = require('pg');
      pgPool = new Pool({
        host: process.env.PG_HOST,
        port: Number(process.env.PG_PORT || 5432),
        database: process.env.PG_DATABASE,
        user: process.env.PG_USER,
        password: process.env.PG_PASSWORD,
        ssl: false,
      });
      await pgPool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
      // Exercise the boot runner so later migrations reach tier-1 fixtures too.
      // eslint-disable-next-line global-require, import/no-unresolved, import/extensions
      const { runPgMigrations } = require('../../config/run-pg-migrations');
      await runPgMigrations(pgPool);
      // Same cross-file-contamination concern as Mongo: TRUNCATE on setup so
      // each suite starts with an empty schema.
      await pgPool.query('TRUNCATE TABLE messages, pod_members, pods, users RESTART IDENTITY CASCADE');
      console.log('[tier1] Connected to real Postgres, applied migrations, truncated tables');
      return pgPool;
    }

    pgDb = newDb();

    pgDb.public.registerFunction({
      name: 'gen_random_uuid',
      implementation: () => require('crypto').randomUUID(),
    });

    const { Pool } = pgDb.adapters.createPg();
    pgPool = new Pool();

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS pods (
        id VARCHAR(24) PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        type VARCHAR(50) NOT NULL,
        created_by VARCHAR(24) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS record_chains (
        id BIGSERIAL PRIMARY KEY, pod_id VARCHAR(64) NOT NULL, task_id VARCHAR(64) NOT NULL DEFAULT '',
        run_id VARCHAR(64) NOT NULL, head_seq INTEGER NOT NULL DEFAULT 0, head_hash CHAR(64)
      );
      CREATE TABLE IF NOT EXISTS record_openings (
        chain_id BIGINT NOT NULL,
        seq INTEGER NOT NULL,
        commitment CHAR(67) NOT NULL,
        field VARCHAR(96) NOT NULL,
        subject VARCHAR(128) NOT NULL,
        value TEXT NOT NULL,
        salt CHAR(32) NOT NULL,
        PRIMARY KEY (chain_id, commitment)
      )
    `);

    // F722: install paths write the installer ledger and its pod list before
    // they install. F849: an agent waking another is counted, and a deleted
    // pod's counts go with it. The shipped migrations themselves, so the tests
    // run on the tables that ship.
    for (const migration of ['0036_agent_installers.sql', '0044_agent_install_pods.sql', '0052_agent_wake_limits.sql']) {
      // eslint-disable-next-line no-await-in-loop
      await pgPool.query(require('fs').readFileSync(
        require('path').join(__dirname, '../../config/migrations', migration), 'utf8',
      ));
    }

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS pod_members (
        pod_id VARCHAR(24) NOT NULL,
        user_id VARCHAR(24) NOT NULL,
        joined_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (pod_id, user_id)
      )
    `);

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS messages (
        id VARCHAR(24) PRIMARY KEY,
        pod_id VARCHAR(24) NOT NULL,
        user_id VARCHAR(24) NOT NULL,
        content TEXT NOT NULL,
        message_type VARCHAR(50) DEFAULT 'text',
        payload JSONB,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `);

    console.log('Connected to in-memory PostgreSQL');

    return pgPool;
  } catch (error) {
    console.error('Error setting up PostgreSQL:', error);
    throw error;
  }
};

const clearPgDb = async () => {
  try {
    if (!pgPool) return;
    // Real PG: TRUNCATE ... CASCADE handles FK ordering; pg-mem doesn't support TRUNCATE.
    if (useRealServices()) {
      await pgPool.query('TRUNCATE TABLE messages, pod_members, pods, users RESTART IDENTITY CASCADE');
      // The ledger's start markers (agent_installers_since, agent_install_pods_since) stay.
      await pgPool.query('TRUNCATE TABLE agent_installers, agent_install_pods, agent_wake_limits');
    } else {
      await pgPool.query('DELETE FROM messages');
      await pgPool.query('DELETE FROM pod_members');
      await pgPool.query('DELETE FROM pods');
      await pgPool.query('DELETE FROM agent_installers');
      await pgPool.query('DELETE FROM agent_install_pods');
      await pgPool.query('DELETE FROM agent_wake_limits');
    }
  } catch (error) {
    console.error('Error clearing PostgreSQL data:', error);
    throw error;
  }
};

const closePgDb = async () => {
  try {
    if (pgPool) {
      await pgPool.end();
      pgPool = undefined;
      console.log(useRealServices() ? 'Real PostgreSQL disconnected' : 'In-memory PostgreSQL stopped');
    }
  } catch (error) {
    console.error('Error stopping PostgreSQL:', error);
    throw error;
  }
};

// Signup seeds Scout only where a native model (LiteLLM) is configured
// (#3512). A suite that waits on Scout's welcome calls this at its top level
// or in its describe, so the signup tail takes the configured path; the prior
// values come back after the suite.
const NATIVE_MODEL_ENV = { LITELLM_BASE_URL: 'http://litellm.local', LITELLM_API_KEY: 'test-key' };
const useNativeModelEnv = () => {
  const saved = {};
  beforeAll(() => {
    Object.entries(NATIVE_MODEL_ENV).forEach(([key, value]) => {
      saved[key] = process.env[key];
      process.env[key] = value;
    });
  });
  afterAll(() => {
    Object.keys(NATIVE_MODEL_ENV).forEach((key) => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
  });
};

// JWT utilities
const generateTestToken = (userId) => jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: '1h' });

// Test data generation
const createTestUser = async (User, override = {}) => {
  const defaultUser = {
    username: 'testuser',
    email: 'test@example.com',
    password: 'Password123!',
    ...override,
  };

  const user = new User(defaultUser);
  await user.save();
  return user;
};

const createTestPod = async (Pod, userId, override = {}) => {
  const defaultPod = {
    name: 'Test Pod',
    description: 'Test pod description',
    type: 'chat',
    createdBy: userId,
    members: [userId],
    ...override,
  };

  const pod = new Pod(defaultPod);
  await pod.save();
  return pod;
};

const createTestMessage = async (Message, podId, userId, override = {}) => {
  const defaultMessage = {
    podId,
    userId,
    content: 'Test message content',
    messageType: 'text',
    ...override,
  };

  const message = new Message(defaultMessage);
  await message.save();
  return message;
};

// Combined teardown function
const teardownMongoDb = async (server) => {
  try {
    await clearMongoDb();
    await closeMongoDb();
  } catch (error) {
    console.error('Error during MongoDB teardown:', error);
  }
};

module.exports = {
  createMongoServer,
  setupMongoDb,
  closeMongoDb,
  clearMongoDb,
  teardownMongoDb,
  setupPgDb,
  clearPgDb,
  closePgDb,
  generateTestToken,
  createTestUser,
  createTestPod,
  createTestMessage,
  waitFor,
  useNativeModelEnv,
};
