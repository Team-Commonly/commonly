/** F846: only services/taskWriteService writes a task, and lint is what keeps it so. */
const path = require('path');
const { ESLint } = require('eslint');

const eslint = new ESLint({ cwd: path.resolve(__dirname, '../../..') });
const rulesHit = async (source, filePath) => {
  const [result] = await eslint.lintText(source, { filePath });
  return result.messages.map((message) => message.ruleId);
};

it.each([
  'Task.create({ title });',
  'Task.updateOne(filter, update);',
  'Task.updateMany(filter, update);',
  'Task.findOneAndUpdate(filter, update);',
  'Task.findByIdAndUpdate(id, update);',
  'Task.bulkWrite(writes);',
  'Task.deleteOne(filter);',
  'Task.collection.updateOne(filter, update);',
  'const row = new Task({ title });',
  "import Row from '../models/Task';",
  "const Row = require('../models/Task');",
  "import { Task as Row } from '../models/Task';",
  "const { Task: Row } = require('../models/Task');",
])('refuses a task write outside the write service: %s', async (source) => {
  expect(await rulesHit(source, 'services/boundaryProbe.ts')).toContain('no-restricted-syntax');
  expect(await rulesHit(source, 'routes/boundaryProbe.ts')).toContain('no-restricted-syntax');
  expect(await rulesHit(source, 'services/taskWriteService.ts')).not.toContain('no-restricted-syntax');
  expect(await rulesHit(source, 'scripts/boundaryProbe.ts')).not.toContain('no-restricted-syntax');
});

it.each([
  'Task.find(filter);',
  'Task.findOne(filter);',
  'Task.exists(filter);',
  "import Task from '../models/Task';",
  "const { Task } = require('../models/Task');",
  "import { Task } from '../models/Task';",
  'for (const row of rows) use(row);',
])('leaves reads, and what the .ts files already do, alone: %s', async (source) => {
  expect(await rulesHit(source, 'services/boundaryProbe.ts')).not.toContain('no-restricted-syntax');
});
