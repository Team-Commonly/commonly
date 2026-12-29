// The tasks as a CI job gets them: one secret that holds every task and the
// seed the runs are shuffled with. It leaves out who is expected to win and
// why, and the notes on each part, because no run needs them.
import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { loadTask, runSheet } from './task.mjs';

// The most GitHub keeps in one secret.
const LIMIT_BYTES = 48 * 1024;

// counted lists the task ids in their published order. repeated is the pilot
// task that gets extra runs. gradings holds, by task, what the check of its
// tests found.
export function packTasks({ files, counted, repeated, gradings = {} }) {
  const tasks = Object.fromEntries(files.map((file) => { const { task } = loadTask(file); return [task.id, task]; }));
  const inBand = (band) => Object.values(tasks).filter((task) => task.band === band).map((task) => task.id).sort();
  const pilot = inBand('pilot');
  if (JSON.stringify([...counted].sort()) !== JSON.stringify(inBand('counted'))) throw new Error('the list of counted tasks and the task files marked counted are not the same');
  const spare = inBand('spare');
  if (!pilot.includes(repeated)) throw new Error(`${repeated} is not a pilot task`);
  const bundle = { seed: randomBytes(16).toString('hex'), counted, spare, pilot, repeated, tasks: Object.fromEntries(Object.entries(tasks).map(([id, task]) => [id, { ...runSheet(task), grading: gradings[id] ?? null }])) };
  const text = gzipSync(JSON.stringify(bundle), { level: 9 }).toString('base64');
  if (text.length > LIMIT_BYTES) throw new Error(`the packed tasks are ${text.length} bytes, and a secret holds ${LIMIT_BYTES}`);
  return text;
}

export const unpackTasks = (text) => JSON.parse(gunzipSync(Buffer.from(text, 'base64')).toString('utf8'));
