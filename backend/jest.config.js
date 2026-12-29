// isolatedModules turns each file into JavaScript on its own, without checking
// its types again in every worker. `npm run tsc:check` checks the same sources
// once, and every TypeScript test file opts out with @ts-nocheck.
const tsJestOptions = { allowJs: true, checkJs: false, isolatedModules: true };

module.exports = {
  testEnvironment: 'node',
  // Cap worker fan-out on LOCAL runs only. A shared dev host (24 GB,
  // running many agent processes) breached on 2026-10-28 when an uncapped
  // backend jest run spun up cores-1 workers and pushed the host into swap thrash.
  // CI keeps the jest default (cores-1) via the CI guard — do NOT replace this with
  // a static maxWorkers, that would also throttle the runners.
  // The key is SPREAD IN, not set to `undefined` on CI: jest validates the config
  // and rejects `maxWorkers: undefined` ("has to be of type string or number"), so
  // on CI the key must be absent entirely, not present-and-undefined.
  ...(process.env.CI ? {} : { maxWorkers: 2 }),
  // JEST_EXTERNAL_MONGO_URI points every suite at one server: suites that start their
  // own MongoMemoryServer get a database on it instead (externalMongoMemoryServer).
  ...(process.env.JEST_EXTERNAL_MONGO_URI ? {
    moduleNameMapper: { '^mongodb-memory-server$': '<rootDir>/__tests__/utils/externalMongoMemoryServer.js' },
  } : {}),
  testPathIgnorePatterns: [
    '/node_modules/',
    // The whole helper directory, not a file-by-file list. Enumerating each
    // helper meant the list went stale the moment anyone added one — adding
    // __tests__/utils/schemaTable.js broke CI with "your test suite must
    // contain at least one test", and a targeted local run never sees it
    // because the file is only collected by a full sweep.
    // collectCoverageFrom below already treats this directory as non-test
    // (!**/__tests__/utils/**); this makes the two agree.
    '__tests__/utils/',
    '__tests__/setup.js',
    // Benchmarks run on their own.
    '__tests__/bench/',
    // The shared-work simulation has its own settings and its own workflow.
    '__tests__/planted/',
    '__tests__/service/sharedWork.simulation.test.js',
    '__tests__/service/sharedWork.waking.test.js',
  ],
  // Pre-download/cache the mongod binary ONCE before any worker starts so
  // parallel workers never race the download lock (the CI flake root cause).
  globalSetup: '<rootDir>/__tests__/utils/globalSetup.js',
  transform: {
    // The MongoDB driver loads `os` with a dynamic import() that Jest's vm context
    // refuses, so every connection would send a handshake the server rejects.
    // The transformer rewrites that one line for Jest only; see its header.
    '/node_modules/mongodb/lib/runtime_adapters\\.js$': '<rootDir>/__tests__/utils/mongodbOsImportTransform.js',
    // The vendored record-v1 closure is ESM (byte-identical to
    // packages/seats/src); ts-jest down-levels it to CommonJS like tsc does.
    '/vendor/seats/.+\\.js$': ['ts-jest', { tsconfig: tsJestOptions }],
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: tsJestOptions }],
    '^.+\\.jsx?$': 'babel-jest',
  },
  // Jest's default, with one exception: the driver file the transform above rewrites.
  transformIgnorePatterns: [
    '/node_modules/(?!mongodb/lib/runtime_adapters\\.js$)',
    '\\.pnp\\.[^\\/]+$',
  ],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  collectCoverageFrom: [
    '**/*.{js,ts}',
    '!**/node_modules/**',
    '!**/coverage/**',
    '!**/jest.config.js',
    '!**/__tests__/utils/**',
    '!vendor/**',
    '!server.ts',
    '!server.js',
  ],
  verbose: true,
  // Increase timeouts for database setup
  testTimeout: 30000,
  setupFilesAfterEnv: ['<rootDir>/__tests__/setup.js'],
  // Handle module mocking better
  clearMocks: true,
  restoreMocks: true,
};
