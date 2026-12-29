// A small stand-in for the backend: just the routes the cases use, in memory.
// It keeps every rule, except the ones named in `breaks`. With `killable`, one in
// `landEvery` asked kills lands: before the request's own write nothing happens and nobody answers.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const id = () => randomBytes(12).toString('hex');

export async function standIn({ breaks = [], comesBackMs = 150, killable = false, landEvery = 2, load = 4 } = {}) {
  const broken = new Set(breaks);
  // `failPolls` can be set at any time.
  const stack = { failPolls: false };
  const users = new Map(); const byToken = new Map(); const pods = new Map(); const events = [];
  // What each marked request did: its lines, and the wakes it saved.
  const marked = new Map();
  let current = null;
  const send = (agent, payload) => {
    const event = { _id: id(), to: agent, type: 'message.posted', payload, status: 'pending' };
    if (!agent) return;
    current?.wakes.push(agent);
    if (current && broken.has('setup wake')) return;
    events.push(event);
  };
  const reopen = () => events.forEach((e) => {
    if (e.status === 'delivered' && Date.now() - e.at > comesBackMs && !broken.has('comes back')) e.status = 'pending';
  });
  const routes = [
    ['POST', '/api/auth/register', (c) => { users.set(c.body.email, { id: id(), name: c.body.username }); return {}; }],
    ['POST', '/api/auth/login', (c) => {
      const user = users.get(c.body.email);
      const token = `x.${Buffer.from(JSON.stringify({ id: user.id })).toString('base64url')}.x`;
      byToken.set(token, { ...user, person: true });
      return { token };
    }],
    ['POST', '/api/pods', () => { const _id = id(); pods.set(_id, { tasks: [], messages: [], activity: [] }); return { _id }; }],
    ['POST', '/api/pods/:pod/invites', () => ({ token: 'invite' })],
    ['POST', '/api/invites/:token/redeem', () => ({})],
    ['POST', '/api/registry/install', () => ({})],
    ['POST', '/api/registry/pods/:pod/agents/:name/runtime-tokens', (c) => {
      const token = `cm_agent_${id()}`;
      byToken.set(token, { id: id(), name: c.name });
      return { token };
    }],
    ['GET', '/api/agents/runtime/events', (c) => {
      if (stack.failPolls) return [503, {}];
      reopen();
      const mine = events.filter((e) => e.to === c.who.name && e.status === 'pending');
      mine.forEach((e) => { e.status = 'delivered'; e.at = Date.now(); e.payload = { ...e.payload, deliveryId: id() }; });
      return { events: mine.map((e) => ({ ...e })) };
    }],
    ['POST', '/api/agents/runtime/events/renew', (c) => ({
      renewed: c.body.events.filter((x) => events.some((e) => e._id === x.eventId && e.status === 'delivered')).map((x) => x.eventId),
    })],
    ['POST', '/api/agents/runtime/events/:event/ack', (c) => {
      const event = events.find((e) => e._id === c.event);
      if (event.status !== 'closed' && event.payload.deliveryId !== c.body.deliveryId && !broken.has('latest only')) return [409, { code: 'stale_delivery' }];
      if (broken.has('closing')) return [500, {}];
      event.status = 'closed';
      if (broken.has('stuck') && c.marked) { event.status = 'stuck'; event.payload.deliveryId = null; }
      return { success: true };
    }],
    ['GET', '/api/v1/tasks/:pod', (c) => ({ tasks: pods.get(c.pod).tasks })],
    ['POST', '/api/v1/tasks/:pod', (c) => {
      const pod = pods.get(c.pod);
      const task = {
        taskId: `TASK-${pod.tasks.length + 1}`, title: c.body.title, assignee: c.body.assignee, dep: c.body.dep,
        status: 'pending', createdBy: c.who, updates: [{ text: `Created by ${c.who.name}` }],
      };
      pod.tasks.push(task);
      if (!broken.has('task wake')) send(task.assignee, { taskId: task.taskId });
      return { task };
    }],
    ['POST', '/api/v1/tasks/:pod/:task/claim', (c) => {
      const pod = pods.get(c.pod); const task = pod.tasks.find((t) => t.taskId === c.task);
      Object.assign(task, { status: 'claimed', claimedBy: c.who.id, claimExpiresAt: 'later', leaseState: 'held' });
      task.updates.push({ text: `Claimed by ${c.who.name}` });
      if (!broken.has('chat line')) pod.messages.push({ id: id(), messageType: 'system', content: `claimed ${task.taskId}` });
      return { task };
    }],
    ['POST', '/api/v1/tasks/:pod/:task/complete', (c) => change(c, { status: 'done', notes: broken.has('result') ? null : c.body.notes, completedAt: 'now' }, `Completed by ${c.who.name}`)],
    ['PATCH', '/api/v1/tasks/:pod/:task', (c) => change(c, { status: c.body.status, notes: c.body.notes, assignee: c.body.assignee },
      `updated: ${c.body.status ? `status → ${c.body.status}` : `reassigned to ${c.body.assignee}`}`)],
    ['GET', '/api/messages/:pod', (c) => pods.get(c.pod).messages],
    ['POST', '/api/messages/:pod', say], ['POST', '/api/agents/runtime/pods/:pod/messages', say],
    ['GET', '/api/activity/feed', () => ({ activities: [...pods.values()].flatMap((p) => p.activity) })],
    ['GET', '/api/activity/decision-queue', () => ({ items: [] })],
  ];
  function change(c, fields, text) {
    const pod = pods.get(c.pod); const task = pod.tasks.find((t) => t.taskId === c.task);
    const had = task.assignee;
    Object.entries(fields).forEach(([k, v]) => { if (v !== undefined) task[k] = v; });
    task.leaseState = 'unleased';
    task.updates.push({ text });
    const to = new Set([had, task.assignee]);
    if (task.status === 'done') pod.tasks.filter((t) => t.dep === task.taskId).forEach((t) => to.add(t.assignee));
    if (c.body.status || task.status === 'done') {
      if (!broken.has('creator told')) {
        if (task.createdBy.person) pod.activity.push({ id: id(), content: `${task.title} is ${task.status}` }); else to.add(task.createdBy.name);
      }
    }
    to.delete(c.who.name);
    if (!broken.has('task wake')) to.forEach((name) => { send(name, { taskId: task.taskId }); if (broken.has('told once')) send(name, { taskId: task.taskId }); });
    return { task };
  }
  function say(c) {
    const pod = pods.get(c.pod);
    const replied = pod.messages.find((m) => m.id === c.body.replyToMessageId);
    const message = { id: id(), messageType: 'text', content: c.body.content, author: c.who.name, replyTo: replied ? { id: replied.id } : null };
    pod.messages.push(message);
    const names = new Set([...c.body.content.matchAll(/@(\S+)/g)].map((m) => m[1]));
    if (replied) names.add(replied.author);
    if (!broken.has('message wake')) names.forEach((name) => send(name, { messageId: message.id }));
    return message;
  }
  const match = (pattern, path) => {
    const [want, have] = [pattern.split('/'), path.split('/')];
    if (want.length !== have.length) return null;
    const found = {};
    return want.every((part, i) => (part.startsWith(':') ? (found[part.slice(1)] = have[i]) : part === have[i])) ? found : null;
  };
  // Three writes per request. The own write is the last one for polls and closes, else the second.
  const writesOf = (method, pattern) => {
    if (pattern.startsWith('/api/agents/runtime/events')) return ['mongo:users:update:1', 'mongo:agentcredentials:update:1', 'mongo:agentevents:update:1'];
    const own = pattern.includes('messages') ? 'pg:messages:insert:1' : `mongo:tasks:${pattern === '/api/v1/tasks/:pod' ? 'insert' : 'update'}:1`;
    return ['mongo:users:update:1', own, 'mongo:agentevents:insert:1'];
  };
  let asked = 0;
  const cutOf = (at, method, pattern) => {
    const keys = writesOf(method, pattern);
    const done = keys.map((key) => ({ t: 'done', ok: true, key, changed: 1 }));
    if (!at) return { lines: killable ? done : [] };
    asked += 1;
    if (!killable || asked % landEvery !== 1 % landEvery) return { lines: [] };
    const n = at === 'before' ? 0 : at.startsWith('after:') ? keys.indexOf(at.slice(6)) + 1 : Number(/^done:(\d)/.exec(at)[1]);
    const own = keys.findIndex((key) => !/users|agentcredentials/.test(key)) + 1;
    return { lines: [...done.slice(0, n), { t: 'kill', at, done: n, load }], nothing: n < own };
  };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const path = req.url.split('?')[0];
    let answer = [404, { error: `no route ${req.method} ${path}` }];
    for (const [method, pattern, run] of routes) {
      const found = method === req.method && match(pattern, path);
      if (!found) continue;
      const id = req.headers['x-kill-id'];
      if (id && !marked.has(id)) marked.set(id, { wakes: [], lines: [] });
      current = id ? marked.get(id) : null;
      if (current) {
        const cut = cutOf(req.headers['x-kill-at'], method, pattern);
        current.lines = cut.lines;
        if (cut.nothing) { req.socket.destroy(); return; }
      }
      const result = run({ ...found, marked: Boolean(id), body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}, who: byToken.get((req.headers.authorization || '').slice(7)) });
      current = null;
      answer = Array.isArray(result) && typeof result[0] === 'number' ? result : [200, result];
      break;
    }
    res.writeHead(answer[0], { 'content-type': 'application/json' }).end(JSON.stringify(answer[1]));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const one = (name) => ({ name, base: `http://127.0.0.1:${server.address().port}`, alive: true, serving: true, startMs: [], child: { exited: new Promise(() => {}) }, ...kills });
  const kills = {
    quiet: async (id) => (killable ? marked.get(id)?.lines || [] : []),
    linesOf: (id) => marked.get(id)?.lines || [],
    wakesSaved: async (id) => marked.get(id)?.wakes || [],
    died: async () => true,
  };
  const [jobs, web] = [one('jobs'), one('web')];
  Object.assign(stack, { jobs, web, servers: [jobs, web], stop: () => { server.closeAllConnections(); server.close(); } });
  return stack;
}
