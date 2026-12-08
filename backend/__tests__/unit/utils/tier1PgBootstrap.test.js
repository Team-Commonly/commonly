/**
 * Tier 1's Postgres migration pass runs in global setup, before any suite's
 * setup.js applies its connection defaults. A run that sets only some of the
 * PG_* values (or only INTEGRATION_TEST) must still migrate, and reach the
 * database the suites will, rather than skip or connect with pg's own
 * defaults. So global setup applies the same defaults first.
 */
const mockPool = jest.fn();
jest.mock('pg', () => ({
  Pool: jest.fn((config) => {
    mockPool(config);
    return { query: jest.fn().mockResolvedValue({ rows: [] }), end: jest.fn().mockResolvedValue(undefined) };
  }),
}));
const mockMigrate = jest.fn().mockResolvedValue([]);
jest.mock('../../../config/run-pg-migrations', () => ({ runPgMigrations: (...args) => mockMigrate(...args) }));
jest.mock('ts-node', () => ({ register: jest.fn() }));

const { migrateTier1Postgres } = require('../../utils/globalSetup');
const { applyIntegrationDbDefaults } = require('../../utils/integrationDbEnv');

const DEFAULTS = {
  host: 'localhost', port: 5432, database: 'commonly-test', user: 'postgres', password: 'postgres', ssl: false,
};

beforeEach(() => {
  mockPool.mockClear();
  mockMigrate.mockClear();
});

describe('tier 1 migrates with the suites\' connection defaults', () => {
  test('only PG_HOST set: the rest come from the defaults, not pg\'s', async () => {
    const env = { INTEGRATION_TEST: 'true', PG_HOST: 'db.internal' };
    await migrateTier1Postgres(env);
    expect(mockPool).toHaveBeenCalledWith({ ...DEFAULTS, host: 'db.internal' });
    expect(mockMigrate).toHaveBeenCalledTimes(1);
    // The workers inherit what global setup set, so the suites reach the same database.
    expect(env).toMatchObject({ PG_DATABASE: 'commonly-test', PG_USER: 'postgres', PG_PASSWORD: 'postgres' });
  });

  test('no PG_* at all still migrates, against the host every suite will use', async () => {
    await migrateTier1Postgres({ INTEGRATION_TEST: 'true' });
    expect(mockPool).toHaveBeenCalledWith(DEFAULTS);
    expect(mockMigrate).toHaveBeenCalledTimes(1);
  });

  test('explicit values win over every default', async () => {
    const env = {
      INTEGRATION_TEST: 'true',
      PG_HOST: '127.0.0.1',
      PG_PORT: '55432',
      PG_DATABASE: 'other-db',
      PG_USER: 'tester',
      PG_PASSWORD: 'not-the-default',
    };
    await migrateTier1Postgres(env);
    expect(mockPool).toHaveBeenCalledWith({
      host: '127.0.0.1', port: 55432, database: 'other-db', user: 'tester', password: 'not-the-default', ssl: false,
    });
  });

  test('the shared defaults keep an explicit Mongo URI and fill a missing one', () => {
    expect(applyIntegrationDbDefaults({ MONGO_URI: 'mongodb://127.0.0.1:57017/x' }).MONGO_URI)
      .toBe('mongodb://127.0.0.1:57017/x');
    expect(applyIntegrationDbDefaults({}).MONGO_URI).toBe('mongodb://localhost:27017/commonly-test');
  });
});
