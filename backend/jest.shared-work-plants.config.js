// F835: plants bugs in Commonly's code, in memory, and shows that the shared-work
// simulation notices each. Not part of the normal suites:
//   npx jest -c jest.shared-work-plants.config.js
const sim = require('./jest.shared-work-sim.config');

const [, options] = sim.transform['^.+\\.tsx?$'];

module.exports = {
  ...sim,
  testMatch: ['<rootDir>/__tests__/planted/*.js'],
  transform: {
    '/(tasksApi|taskClaimRenewalService|agentEventService|taskEventService|agentMentionService|mentionDampingService|parkedMentionService)\\.ts$':
      ['<rootDir>/__tests__/utils/sharedWorkPlants.js', options],
    ...sim.transform,
  },
};
