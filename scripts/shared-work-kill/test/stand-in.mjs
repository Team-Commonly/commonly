// A small stand-in for the backend: just the routes the cases use, in memory.
// It keeps every rule, except the ones named in `breaks`. With `killable`, one in
// `landEvery` asked kills lands: before the request's own write nothing happens and nobody answers.
// What is owed is still saved after a kill, as a repair outside the request at the next request,
// unless `breaks` has 'repair'. With 'gives up' only for 24 hours; `pass` lets hours go by.
// `does` names other correct ways to behave, `closesAgain` what a repeated close answers.
// The fifth wake from one agent to another is held for `holdMs`, if all before it were closed;
// not with 'never holds'. With 'holds', every message of an agent wakes only after that time.
// With 'line first', nothing can hold a write back: it goes out before the kill.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const id = () => randomBytes(12).toString('hex');

export async function standIn({ breaks = [], comesBackMs = 150, holdMs = 1500, killable = false, landEvery = 2, load = 4, does = [], closesAgain = 200 } = {}) {
  const broken = new Set(breaks);
  const how = new Set(does);
  // `failPolls` can be set at any time.
  const stack = { failPolls: false };
  const users = new Map(); const byToken = new Map(); const pods = new Map(); const events = [];
  // What each marked request did: its lines, and the wakes it saved.
  const marked = new Map();
  let current = null;
  // The write log of both servers.
  const written = [];
  const send = (agent, payload, held = false) => {
    const event = { _id: id(), to: agent, type: 'message.posted', payload, status: held ? 'held' : 'pending', heldAt: Date.now() };
    if (!agent) return;
    current?.owed.push({ key: 'mongo:agentevents:insert', agent, held, undo: () => events.splice(events.indexOf(event), 1), redo: () => events.push(event) });
    current?.wakes.push(agent);
    if (current && broken.has('setup wake')) return;
    events.push(event);
  };
  const woken = new Map();
  const tooOften = (who, agent) => {
    if (who.person || how.has('never holds')) return false;
    // A wake that joins one still open wakes nobody by itself.
    if (events.some((e) => e.to === agent && e.status !== 'closed')) return false;
    const pair = `${who.name} ${agent}`;
    woken.set(pair, (woken.get(pair) || 0) + 1);
    return woken.get(pair) > 4;
  };
  const tell = (agent, { taskId, title }, what, held = false) => {
    send(agent, how.has('combines') ? { content: `Several changes, one of them to "${title}"` } : { taskId, content: `${taskId} ${what}` }, held);
    if (how.has('lists later')) send(agent, { content: `Your open work: ${taskId}, TASK-99` });
  };
  const note = (who, text) => ({ text: how.has('other words') ? 'changed' : text, author: who.name, createdAt: new Date().toISOString() });
  const reopen = () => events.forEach((e) => {
    if (e.status === 'held' && Date.now() - e.heldAt > holdMs && !broken.has('held wake')) e.status = 'pending';
    if (e.status === 'delivered' && Date.now() - e.at > comesBackMs && !broken.has('comes back')) e.status = broken.has('handed over again') ? 'stuck' : 'pending';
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
      if (event.status === 'closed' && closesAgain !== 200) return [closesAgain, {}];
      if (how.has('ignores old') && event.payload.deliveryId !== c.body.deliveryId) return { success: true };
      if (event.status !== 'closed' && event.payload.deliveryId !== c.body.deliveryId && !broken.has('latest only')) return [409, { code: 'stale_delivery' }];
      if (broken.has('closing')) return [500, {}];
      event.status = 'closed';
      return { success: true };
    }],
    ['GET', '/api/v1/tasks/:pod', (c) => ({ tasks: pods.get(c.pod).tasks })],
    ['POST', '/api/v1/tasks/:pod', (c) => {
      const pod = pods.get(c.pod);
      const task = {
        taskId: `TASK-${pod.tasks.length + 1}`, title: c.body.title, assignee: c.body.assignee, dep: c.body.dep,
        status: 'pending', createdBy: c.who, updates: [note(c.who, `Created by ${c.who.name}`)],
      };
      pod.tasks.push(task);
      if (!broken.has('task wake')) tell(task.assignee, task, 'is yours', tooOften(c.who, task.assignee));
      return { task };
    }],
    ['POST', '/api/v1/tasks/:pod/:task/claim', (c) => {
      const pod = pods.get(c.pod); const task = pod.tasks.find((t) => t.taskId === c.task);
      Object.assign(task, { status: 'claimed', claimedBy: c.who.id, claimExpiresAt: 'later', leaseState: 'held' });
      task.updates.push(note(c.who, `Claimed by ${c.who.name}`));
      const lines = how.has('other words') ? [`${task.title} is taken`, `${task.title} has a holder`] : [`claimed ${task.taskId}`];
      if (broken.has('line once')) lines.push(lines[0]);
      if (!broken.has('chat line')) lines.forEach((content) => {
        const line = { id: id(), messageType: 'system', content };
        pod.messages.push(line);
        current?.owed.push({ key: 'pg:messages:insert', undo: () => pod.messages.splice(pod.messages.indexOf(line), 1), redo: () => pod.messages.push(line) });
      });
      // Quiet lines for the others, as the real server saves them.
      if (how.has('tells of claims')) for (const who of [task.createdBy.name, 'somebody']) send(who, { taskId: task.taskId, boardDigest: true });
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
    task.updates.push(note(c.who, text));
    const to = new Set([had, task.assignee]);
    if (task.status === 'done') pod.tasks.filter((t) => t.dep === task.taskId).forEach((t) => to.add(t.assignee));
    if (c.body.status || task.status === 'done') {
      if (!broken.has('creator told')) {
        if (task.createdBy.person) pod.activity.push({ id: id(), content: `${task.title} is ${task.status}` }); else to.add(task.createdBy.name);
      }
    }
    to.delete(c.who.name);
    if (!broken.has('task wake')) to.forEach((name) => { tell(name, task, `is ${task.status}`); if (broken.has('told once')) tell(name, task, `is ${task.status}`); });
    return { task };
  }
  function say(c) {
    const pod = pods.get(c.pod);
    const replied = pod.messages.find((m) => m.id === c.body.replyToMessageId);
    const message = { id: id(), messageType: 'text', content: c.body.content, author: c.who.name, replyTo: replied ? { id: replied.id } : null };
    pod.messages.push(message);
    const names = new Set([...c.body.content.matchAll(/@(\S+)/g)].map((m) => m[1]));
    if (replied) names.add(replied.author);
    if (!broken.has('message wake')) names.forEach((name) => send(
      name, how.has('combines') ? { messageId: 'another', coalesced: [{ messageId: message.id }] } : { messageId: message.id, content: message.content }, (how.has('holds') && !c.who.person) || tooOften(c.who, name),
    ));
    return message;
  }
  const match = (pattern, path) => {
    const [want, have] = [pattern.split('/'), path.split('/')];
    if (want.length !== have.length) return null;
    const found = {};
    return want.every((part, i) => (part.startsWith(':') ? (found[part.slice(1)] = have[i]) : part === have[i])) ? found : null;
  };
  // A request's writes: the sign-in's, its own, and what it owes. For polls and closes the own one is the last.
  const firstWrites = (method, pattern) => {
    if (pattern.startsWith('/api/agents/runtime/events')) return ['mongo:users:update:1', 'mongo:agentcredentials:update:1', 'mongo:agentevents:update:1'];
    return ['mongo:users:update:1', pattern.includes('messages') ? 'pg:messages:insert:1' : `mongo:tasks:${pattern === '/api/v1/tasks/:pod' ? 'insert' : 'update'}:1`];
  };
  let asked = 0;
  const lands = () => { asked += 1; return killable && asked % landEvery === 1 % landEvery; };
  const reach = (at, keys) => (at === 'before' ? 0 : at.startsWith('after:') ? keys.indexOf(at.slice(6)) + 1 : Math.min(keys.length, Number(/^done:(\d)/.exec(at)[1])));
  /** Logs the writes of one request up to its kill, and those of the repair after it. */
  const logWrites = (one, first, asked, req) => {
    const counts = {};
    const [at, before] = (asked || '').split(' before:');
    // The write that is held back comes after all the others.
    const late = how.has('line first') ? [] : one.owed.filter(({ key }) => before === `${key}:1`).slice(0, 1);
    one.owed = [...one.owed.filter((thing) => !late.includes(thing)), ...late];
    const lines = [...first.map((key) => ({ key })), ...one.owed.map(({ key, agent, held }) => { counts[key] = (counts[key] || 0) + 1; return { key: `${key}:${counts[key]}`, agent, held }; })]
      .map((line) => ({ t: 'done', ok: true, changed: 1, ...line, req, ms: Date.now() }));
    if (!at) { one.lines = lines; written.push(...lines); return; }
    const n = reach(at, lines.map((line) => line.key));
    const cut = { t: 'kill', at, done: n, load, req, ms: Date.now() + 1 };
    one.lines = [...lines.slice(0, n), cut];
    written.push(...one.lines);
    for (const thing of one.owed.slice(Math.max(0, n - first.length))) { thing.undo(); owing.push({ ...thing, at: cut.ms, killedAt: cut.ms }); }
  };
  const owing = [];
  const repair = () => {
    for (const { key, agent, held, redo, at, killedAt } of owing.splice(0)) {
      if (broken.has('repair') || (broken.has('gives up') && Date.now() - at > 24 * 3600_000)) continue;
      redo();
      written.push({ t: 'done', ok: true, changed: 1, key: `${key}:1`, agent, held, req: null, ms: Math.max(Date.now(), killedAt + 1) });
    }
  };
  stack.pass = (hours) => {
    owing.forEach((thing) => { thing.at -= hours * 3600_000; });
    // As if the ageing itself lost the last thing.
    if (broken.has('ageing')) { events.pop(); owing.pop(); }
    // It throws away every wake that is a day old.
    if (broken.has('drops old wakes')) events.splice(0);
  };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const path = req.url.split('?')[0];
    repair();
    let answer = [404, { error: `no route ${req.method} ${path}` }];
    for (const [method, pattern, run] of routes) {
      const found = method === req.method && match(pattern, path);
      if (!found) continue;
      const id = req.headers['x-kill-id'];
      if (id && !marked.has(id)) marked.set(id, { wakes: [], lines: [], owed: [] });
      current = id ? marked.get(id) : null;
      if (current) current.owed = [];
      const first = firstWrites(method, pattern);
      const at = req.headers['x-kill-at'];
      const landed = at && lands();
      const own = first.findIndex((key) => !/users|agentcredentials/.test(key)) + 1;
      // A key that isn't one of the first is a later write.
      const early = landed && (at.startsWith('after:') && !first.includes(at.slice(6).split(' ')[0]) ? false : reach(at, first) < own);
      // A close in two writes: a kill after the first one loses the event.
      if (early && broken.has('close in two') && found.event && at.includes('agentcredentials')) events.find((e) => e._id === found.event).status = 'closed';
      if (early) { logWrites(current, first, at, id); req.socket.destroy(); return; }
      const result = run({ ...found, marked: Boolean(id), body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}, who: byToken.get((req.headers.authorization || '').slice(7)) });
      if (current && killable && (landed || !at)) logWrites(current, first, at, id);
      // Without kills, only the servers' own log shows what was saved.
      else if (current && !killable) written.push(...current.owed.map(({ key, agent, held }) => ({ t: 'done', ok: true, changed: 1, key: `${key}:1`, agent, held, req: id, ms: Date.now() })));
      current = null;
      answer = Array.isArray(result) && typeof result[0] === 'number' ? result : [200, result];
      break;
    }
    res.writeHead(answer[0], { 'content-type': 'application/json' }).end(JSON.stringify(answer[1]));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const one = (name) => ({ name, base: `http://127.0.0.1:${server.address().port}`, alive: true, serving: true, startMs: [], async stop() { this.alive = false; }, async start() { this.alive = true; }, child: { exited: new Promise(() => {}) }, ...kills });
  const kills = {
    quiet: async (id) => (killable ? marked.get(id)?.lines || [] : []),
    log: () => written,
    linesOf: (id) => marked.get(id)?.lines || [],
    wakesSaved: async (id) => marked.get(id)?.wakes || [],
    died: async () => true,
  };
  const [jobs, web] = [one('jobs'), one('web')];
  Object.assign(stack, { jobs, web, servers: [jobs, web], stop: () => { server.closeAllConnections(); server.close(); } });
  return stack;
}
