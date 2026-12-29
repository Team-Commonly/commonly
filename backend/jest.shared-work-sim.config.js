// F835: the shared-work simulation on the code as it is. It takes minutes, and a
// broken rule is a result to read, so the normal suites leave it out:
//   npx jest -c jest.shared-work-sim.config.js              both tests
//   npx jest -c jest.shared-work-sim.config.js simulation   the random runs
//   npx jest -c jest.shared-work-sim.config.js waking       the scenes of rule 13
const base = require('./jest.config');

const tests = ['simulation', 'waking'].map((name) => `__tests__/service/sharedWork.${name}.test.js`);

module.exports = {
  ...base,
  testPathIgnorePatterns: base.testPathIgnorePatterns.filter((one) => !['__tests__/planted/', ...tests].includes(one)),
  testMatch: tests.map((one) => `<rootDir>/${one}`),
};
