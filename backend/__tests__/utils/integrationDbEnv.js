// The databases an integration run (INTEGRATION_TEST) reaches when MONGO_URI
// or PG_* is unset: the Docker Compose dev stack (./dev.sh up). Global setup
// applies these before it migrates Postgres, and every suite's setup.js applies
// them again, so the migration pass and the suites reach the same database.
// An explicit value always wins.
const applyIntegrationDbDefaults = (env = process.env) => {
  /* eslint-disable no-param-reassign */
  env.MONGO_URI = env.MONGO_URI || 'mongodb://localhost:27017/commonly-test';
  env.PG_HOST = env.PG_HOST || 'localhost';
  env.PG_PORT = env.PG_PORT || '5432';
  env.PG_DATABASE = env.PG_DATABASE || 'commonly-test';
  env.PG_USER = env.PG_USER || 'postgres';
  env.PG_PASSWORD = env.PG_PASSWORD || 'postgres';
  env.PG_SSL_ENABLED = 'false';
  /* eslint-enable no-param-reassign */
  return env;
};

module.exports = { applyIntegrationDbDefaults };
