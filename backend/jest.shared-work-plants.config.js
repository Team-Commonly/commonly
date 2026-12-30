// F835: plants bugs in Commonly's code, in memory, and shows that the shared-work
// simulation notices each. Not part of the normal suites:
//   npx jest -c jest.shared-work-plants.config.js
const sim = require('./jest.shared-work-sim.config');
const { files } = require('./__tests__/utils/sharedWorkPlants');

const [, options] = sim.transform['^.+\\.tsx?$'];
const literally = (file) => file.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

module.exports = {
  ...sim,
  testMatch: ['<rootDir>/__tests__/planted/*.js'],
  transform: {
    [`/(${files.map(literally).join('|')})$`]:
      ['<rootDir>/__tests__/utils/sharedWorkPlants.js', options],
    ...sim.transform,
  },
};
