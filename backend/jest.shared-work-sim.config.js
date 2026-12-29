// F835: the shared-work simulation on the code as it is. It takes minutes, and a
// broken rule is a result to read, so the normal suites leave it out:
//   npx jest -c jest.shared-work-sim.config.js
const base = require('./jest.config');

module.exports = {
  ...base,
  testPathIgnorePatterns: base.testPathIgnorePatterns
    .filter((one) => !['__tests__/planted/', '__tests__/service/sharedWork.simulation.test.js'].includes(one)),
  testMatch: ['<rootDir>/__tests__/service/sharedWork.simulation.test.js'],
};
