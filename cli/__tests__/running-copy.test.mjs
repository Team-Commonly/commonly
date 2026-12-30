/** F848: the id a wrapper makes up for itself, and who it's handed to. */
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { commonlyMcpServer } from '../src/lib/default-environment.js';
import {
  COPY_ID_ENV, RUNNING_COPY, copyFromEnv, withRunningCopy,
} from '../src/lib/running-copy.js';

const MODULE = fileURLToPath(new URL('../src/lib/running-copy.js', import.meta.url));
const other = { name: 'notes', command: ['npx', '-y', 'some-notes-mcp'], env: { A: 'b' } };

test('each run of the program makes up an id of its own, also inside another copy', () => {
  const run = () => spawnSync(process.execPath, [
    '--input-type=module', '-e', `import { RUNNING_COPY } from ${JSON.stringify(MODULE)}; console.log(RUNNING_COPY);`,
  ], { encoding: 'utf8', env: { ...process.env, [COPY_ID_ENV]: RUNNING_COPY } }).stdout.trim();
  const ids = [RUNNING_COPY, run(), run()];
  expect(new Set(ids).size).toBe(3);
  for (const id of ids) expect(copyFromEnv({ [COPY_ID_ENV]: id })).toBe(id);
});

test('only the Commonly server is told, and the declaration stays as it was', () => {
  const declared = { mcp: [commonlyMcpServer(), other] };
  const before = structuredClone(declared);
  const { mcp } = withRunningCopy(declared);
  expect(mcp[0].env).toEqual({ ...before.mcp[0].env, [COPY_ID_ENV]: RUNNING_COPY });
  expect(mcp[1]).toBe(other);
  expect(declared).toEqual(before);
});

test.each([undefined, '', 'short', 'has a space in it, so it is no id'])('%j is no id', (value) => {
  expect(copyFromEnv({ [COPY_ID_ENV]: value })).toBeNull();
});
