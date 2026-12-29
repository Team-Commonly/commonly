// What the test does, and what is owed for it. Every step is a normal API call.
//
// setup    brings the case to the moment before the action (both servers up)
// request  the one call that a kill may cut
// after    reads through the API what was saved, and lists what is owed for it
//
// The rule names are the report's: see README.md.
import { randomBytes } from 'node:crypto';
import { call, must } from './api.mjs';
import { aboutMessage, aboutTask, judgeWhole } from './judge.mjs';

const word = () => randomBytes(4).toString('hex');
const tasks = (podId) => `/api/v1/tasks/${podId}`;

async function readTask(base, w, find) {
  const list = await must(base, 'GET', tasks(w.podId), { ...w.a });
  return (list.tasks || list).find(find) || null;
}
async function createTask(base, w, who, body) {
  const made = await must(base, 'POST', tasks(w.podId), { ...who, body: { title: `kill test ${word()}`, ...body } });
  return made.task;
}
const claim = (base, w, who, task) => must(base, 'POST', `${tasks(w.podId)}/${task.taskId}/claim`, { ...who, body: { continueAnyway: true } });
const edit = (w, who, task, body) => ({ who, method: 'PATCH', path: `${tasks(w.podId)}/${task.taskId}`, body: { continueAnyway: true, ...body } });
const noted = (task, text) => (task.updates || []).some((u) => String(u.text).toLowerCase().includes(text));

const wake = (rule, thing, to, matches) => ({ type: 'wake', rule, thing, to, matches });
const state = (rule, thing, result) => ({ type: 'state', rule, thing, ...result });
const whole = (checks) => state('saved whole', 'the change', judgeWhole(checks));

const taskActions = [
  {
    name: 'create a task for another owner\'s agent',
    variants: ['new agents', 'agents that finished a turn'],
    async setup() { return { title: `kill test ${word()}` }; },
    request: (w, c) => ({ who: w.a1, method: 'POST', path: tasks(w.podId), body: { title: c.title, assignee: w.b1.name } }),
    async after(base, w, c) {
      const task = await readTask(base, w, (t) => t.title === c.title);
      if (!task) return null;
      return [
        whole({ assignee: task.assignee === w.b1.name, 'who created it': noted(task, 'created by') }),
        wake('saved change and its wake', 'the assigned agent', w.b1, aboutTask([task.taskId])),
      ];
    },
  },
];

export const actions = [...taskActions];
export { aboutMessage, call };
