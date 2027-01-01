'use strict';
/*
 * Walks what happens when a person deletes their account, with two people, a
 * shared pod and published agents. Uses only the API, MongoDB and the email
 * sink. It prints results, never a key, a token or the text of an email.
 *
 * Run it inside the backend container, which has mongoose:
 *   docker compose exec -T -w /app -e WALK_SINK_TOKEN backend node - < walk.cjs
 *
 * Environment:
 *   WALK_API           API address (default http://localhost:5000)
 *   WALK_MONGO_URI     MongoDB (default: the container's own MONGO_URI)
 *   WALK_SINK_URL      email sink (default http://email-sink:8080)
 *   WALK_SINK_TOKEN    the sink's read token (required)
 *   WALK_INVITE_CODE   sign-up code, where the instance asks for one
 *   WALK_EMAIL_DOMAIN  domain for the throwaway accounts (default example.com)
 *   WALK_MODE          "short" (default) or "full"
 *   WALK_EXTRA         path of an extra step file, optional
 *
 * It exits 1 when a check fails. It deletes the accounts and rows it made.
 */
const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');

const mongoose = createRequire(path.join(process.cwd(), 'package.json'))('mongoose');

const env = process.env;
const API = (env.WALK_API || 'http://localhost:5000').replace(/\/$/, '');
const SINK = (env.WALK_SINK_URL || 'http://email-sink:8080').replace(/\/$/, '');
const DOMAIN = env.WALK_EMAIL_DOMAIN || 'example.com';
const FULL = env.WALK_MODE === 'full';
const RUN = randomBytes(4).toString('hex');
const planted = [];
const secret = (name) => { const v = `${name}-${randomBytes(12).toString('hex')}`; planted.push(v); return v; };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const oid = (id) => new mongoose.Types.ObjectId(String(id));

let failed = 0;
let passed = 0;
const redact = (text) => planted.reduce((t, v) => t.split(v).join('[key]'), String(text))
  .replace(/cm_[a-z]+_[A-Za-z0-9_-]+/g, '[token]').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]');
const check = (name, ok, detail = '') => {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? `  (${redact(detail).slice(0, 300)})` : ''}`);
};
const same = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const api = async (method, url, { token, body } = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(`${API}/api${url}`, {
      method,
      signal: AbortSignal.timeout(60_000),
      headers: {
        'User-Agent': 'commonly-walk/1.0',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (res.status !== 429 || attempt === 4) return { status: res.status, data };
    await sleep(20_000);
  }
};
/** A set-up step: anything but success stops the walk. */
const must = async (what, method, url, options) => {
  const res = await api(method, url, options);
  if (res.status >= 300) throw new Error(`set-up "${what}" answered ${res.status}: ${JSON.stringify(res.data)}`);
  return res.data;
};
const status = async (method, url, options) => (await api(method, url, options)).status;

/** An agent's socket on /agents, spoken directly: the image has no client library. */
const openSocket = (token) => new Promise((resolve) => {
  const ws = new WebSocket(`${API.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket`);
  const state = { joined: false, open: false, drops: 0, close: () => ws.close() };
  const settle = setTimeout(() => resolve(state), 15_000);
  const done = () => { clearTimeout(settle); resolve(state); };
  ws.onmessage = ({ data }) => {
    const packet = String(data);
    if (packet[0] === '0') ws.send(`40/agents,${JSON.stringify({ token })}`);
    else if (packet === '2') ws.send('3');
    else if (packet.startsWith('40/agents')) { state.joined = true; state.open = true; done(); }
    else if (packet.startsWith('44/agents')) done();
    else if (packet.startsWith('41/agents')) { if (state.open) state.drops += 1; state.open = false; }
  };
  ws.onclose = () => { if (state.open) state.drops += 1; state.open = false; done(); };
  ws.onerror = () => done();
});

const inbox = async (email) => {
  const res = await fetch(`${SINK}/inbox?to=${encodeURIComponent(email)}`, { headers: { Authorization: `Bearer ${env.WALK_SINK_TOKEN}` } });
  if (!res.ok) throw new Error(`the email sink answered ${res.status}`);
  return (await res.json()).messages;
};

const main = async () => {
  if (!env.WALK_SINK_TOKEN) throw new Error('WALK_SINK_TOKEN is not set');
  await mongoose.connect(env.WALK_MONGO_URI || env.MONGO_URI, { serverSelectionTimeoutMS: 15_000 });
  const { db } = mongoose.connection;
  const col = (name) => db.collection(name);
  const made = { users: [], pods: [], agents: [] };

  const signUp = async (name) => {
    const email = `walk-${name}-${RUN}@${DOMAIN}`;
    const password = `Walk-${randomBytes(12).toString('hex')}!`;
    planted.push(password);
    await must(`sign up ${name}`, 'POST', '/auth/register', {
      body: { email, password, ...(env.WALK_INVITE_CODE ? { invitationCode: env.WALK_INVITE_CODE } : {}) },
    });
    await col('users').updateOne({ email }, { $set: { verified: true } });
    const { token } = await must(`sign in ${name}`, 'POST', '/auth/login', { body: { email, password } });
    const row = await col('users').findOne({ email });
    const person = { email, password, token, id: String(row._id), username: row.username };
    made.users.push(person);
    return person;
  };
  const role = (person, value) => col('users').updateOne({ _id: oid(person.id) }, { $set: { role: value } });
  const pod = async (person, name) => {
    const data = await must(`make pod ${name}`, 'POST', '/pods', {
      token: person.token, body: { name: `${name} ${RUN}`, description: 'walk', type: 'chat', joinPolicy: 'invite-only' },
    });
    const id = String(data._id || data.pod?._id);
    made.pods.push(id);
    return id;
  };
  const invite = async (person, podId) => (await must('make an invite link', 'POST', `/pods/${podId}/invites`, { token: person.token, body: {} })).token;
  const preview = (token) => status('GET', `/invites/${token}/preview`);
  const agent = async (person, podId, base) => {
    const name = `walk-${base}-${RUN}`;
    await must(`publish ${base}`, 'POST', '/registry/publish', {
      token: person.token,
      body: { manifest: { name, displayName: base, version: '1.0.0', description: 'walk', runtime: { type: 'standalone', connection: 'rest' } } },
    });
    await must(`install ${base}`, 'POST', '/registry/install', {
      token: person.token,
      body: { agentName: name, podId, version: '1.0.0', instanceId: 'default', displayName: base, config: { runtime: { runtimeType: 'webhook', host: 'byo' } }, scopes: [] },
    });
    made.agents.push(name);
    return name;
  };
  const runtimeKey = async (person, podId, name) => {
    const { token } = await must('make an agent key', 'POST', `/registry/pods/${podId}/agents/${name}/runtime-tokens`, { token: person.token, body: { force: true } });
    if (!token) throw new Error('no agent key came back');
    return token;
  };
  const keyWorks = (token) => status('GET', '/agents/runtime/events', { token });
  const settings = (person, podId, name, config) => must('save agent settings', 'PATCH', `/registry/pods/${podId}/agents/${name}`, { token: person.token, body: { config } });
  // An admin may set an address or a tool only on an agent that is theirs. So the
  // agent is on record as this person's while they save, then its owner's again.
  const settingsWhileTheirs = async (person, podId, name, config) => {
    const bot = { isBot: true, 'botMetadata.agentName': name };
    const before = await col('users').findOne(bot);
    if (!before) throw new Error('the agent has no account');
    const owner = before.botMetadata.ownerUserId;
    const was = owner ? { $set: { 'botMetadata.ownerUserId': owner } } : { $unset: { 'botMetadata.ownerUserId': 1 } };
    await col('users').updateOne({ _id: before._id }, { $set: { 'botMetadata.ownerUserId': oid(person.id) } });
    try { await settings(person, podId, name, config); } finally { await col('users').updateOne({ _id: before._id }, was); }
  };
  const seat = (podId, name) => col('agentinstallations').findOne({ podId: oid(podId), agentName: name });
  const groupme = async (person, podId) => {
    const data = await must('connect GroupMe', 'POST', '/integrations', {
      token: person.token, body: { podId, type: 'groupme', config: { botId: secret('bot'), groupId: `group-${randomBytes(4).toString('hex')}` } },
    });
    return String(data.integration._id);
  };
  const connector = (id) => col('integrations').findOne({ _id: oid(id) });
  const ingest = (token) => status('POST', '/integrations/ingest', {
    token, body: { messages: [{ content: 'walk', authorName: 'walk', timestamp: new Date().toISOString() }] },
  });
  const endedLines = async (person, podId) => {
    const data = await must('read the pod', 'GET', `/messages/${podId}?limit=200`, { token: person.token });
    return (Array.isArray(data) ? data : data.messages).filter((m) => /deleted their account/.test(String(m.content)));
  };
  const countBy = (lines) => {
    const counts = {};
    lines.forEach((m) => { const key = m.payload?.action || 'no action'; counts[key] = (counts[key] || 0) + 1; });
    return Object.fromEntries(Object.entries(counts).sort());
  };
  const finished = async (id) => {
    for (let i = 0; i < 60; i += 1) {
      const [row, person] = await Promise.all([col('accountdeletions').findOne({ _id: oid(id) }), col('users').findOne({ _id: oid(id) })]);
      // A round has to have run: an account can be gone with nothing to announce before the first one.
      const swept = row?.lastSweptAt && row.lastSweptAt > row.createdAt;
      if (swept && !person && !(row.connectionsToAnnounce || []).length) return true;
      await sleep(5_000);
    }
    return false;
  };

  try {
    console.log(`Walk ${RUN}, ${FULL ? 'full' : 'short'}\n\nSetting up`);
    const A = await signUp('leaver');
    const B = await signUp('stayer');
    await role(A, 'admin');
    await role(B, 'admin');
    const walk = await pod(A, 'Walk');
    const second = await pod(A, 'Second');
    const links = { a1: await invite(A, walk), a2: await invite(A, walk), aSecond: await invite(A, second) };
    await must('join Walk', 'POST', `/invites/${links.a1}/redeem`, { token: B.token });
    await must('join Second', 'POST', `/invites/${links.aSecond}/redeem`, { token: B.token });
    links.b = await invite(B, walk);

    // Agents: bee is the stayer's, ada the leaver's.
    const bee = await agent(B, walk, 'bee');
    const ada = await agent(A, walk, 'ada');
    const beeKey = await runtimeKey(B, walk, bee);
    const adaKey = await runtimeKey(A, walk, ada);
    const beeUser = (await must('make a user token', 'POST', `/registry/pods/${walk}/agents/${bee}/user-token`, { token: B.token, body: {} })).token;
    const adaUser = (await must('make a user token', 'POST', `/registry/pods/${walk}/agents/${ada}/user-token`, { token: A.token, body: {} })).token;
    // An older agent of the leaver's, whose keys carry no record of who made them.
    const elder = await agent(A, walk, 'elder');
    const elderKey = await runtimeKey(A, walk, elder);
    const elderUser = (await must('make a user token', 'POST', `/registry/pods/${walk}/agents/${elder}/user-token`, { token: A.token, body: {} })).token;
    const ledger = await col('agentcredentials').deleteOne({ tokenHash: createHash('sha256').update(elderKey).digest('hex') });
    const maker = await col('users').updateOne({ isBot: true, 'botMetadata.agentName': elder }, { $unset: { apiTokenIssuedBy: 1 } });
    if (ledger.deletedCount !== 1 || maker.matchedCount !== 1) throw new Error('the older keys could not be set up');
    const asAgent = (token) => status('GET', '/auth/user', { token });

    // What the leaver put in the stayer's agent, and one tool with both people's keys.
    const theirs = secret('leaver-key');
    const mine = secret('stayer-key');
    const tool = (name, vars) => ({ name, transport: 'stdio', command: ['node', `${name}.js`], env: vars });
    const swapped = secret('leaver-swapped');
    await settingsWhileTheirs(A, walk, bee, {
      runtime: { webhookUrl: `https://${secret('hook')}.example.com/in`, webhookSecret: secret('hook-secret'), skillEnv: { notes: { apiKey: theirs } } },
      environment: { mcp: [tool('shared', { CRM_TOKEN: theirs }), tool('region', { CRM_TOKEN: theirs, REGION: 'a' }), tool('replaced', { API_KEY: swapped, MAX_TOKENS: '4096' })] },
    });
    await settings(B, walk, bee, {
      runtime: { skillEnv: { notes: { apiKey: theirs }, search: { apiKey: mine } } },
      environment: {
        mcp: [tool('shared', { CRM_TOKEN: theirs, B_TOKEN: mine }), tool('region', { CRM_TOKEN: theirs, REGION: 'b' }),
          tool('replaced', { API_KEY: mine, MAX_TOKENS: '4096' }), tool('own', { API_KEY: mine })],
      },
    });
    await settings(A, walk, ada, { runtime: { webhookUrl: `https://${secret('hook')}.example.com/ada` } });

    // Connectors: one of the leaver's, and four of the stayer's that hold something of the leaver's.
    const own = await groupme(A, walk);
    const kept = await groupme(B, walk);
    const withToken = await groupme(B, walk);
    const withBot = await groupme(B, walk);
    const withIngest = await groupme(B, walk);
    const withAll = await groupme(B, walk);
    const change = (id, config) => must('change a connector', 'PATCH', `/integrations/${id}`, { token: A.token, body: { config } });
    const mint = async (person, id) => (await must('make an ingest token', 'POST', `/integrations/${id}/ingest-tokens`, { token: person.token, body: { label: 'walk' } })).token;
    for (const id of [withToken, withAll]) await change(id, { accessToken: secret('group-token'), agentAccessEnabled: true });
    for (const id of [withBot, withAll]) await change(id, { botId: secret('leaver-bot') });
    const ingestA = await mint(A, withIngest);
    const ingestB = await mint(B, withIngest);
    const ingestAll = await mint(A, withAll);

    // Apps, each installed by the other person.
    const app = async (person, name) => (await must('register an app', 'POST', '/apps', {
      token: person.token, body: { name: `${name} ${RUN}`, webhookUrl: `https://${secret('app')}.example.com/${name}`, allowedEvents: ['app.installed', 'app.uninstalled'] },
    })).appId;
    const appA = await app(A, 'leaver-app');
    const appB = await app(B, 'stayer-app');
    await must('install an app', 'POST', `/apps/pods/${walk}/apps`, { token: A.token, body: { appId: appB } });
    await must('install an app', 'POST', `/apps/pods/${walk}/apps`, { token: B.token, body: { appId: appA } });
    const appRow = (appId) => col('app_installations').findOne({ appId: oid(appId), targetId: oid(walk) })
      .then(async (row) => row || col('app_installations').findOne({ appId: oid(appId) }));

    const extra = env.WALK_EXTRA ? require(env.WALK_EXTRA) : null;
    const tools = { api, status, must, col, oid, check, same, walk, second, A, B, ada, bee, seat, runtimeKey, keyWorks, sleep };
    if (extra) await extra.before(tools);

    console.log('\nBefore');
    same('all four invite links open', await Promise.all(Object.values(links).map(preview)), [200, 200, 200, 200]);
    same('both agents\' keys work', [await keyWorks(beeKey), await keyWorks(adaKey)], [200, 200]);
    same('both agents\' user tokens work', [await asAgent(beeUser), await asAgent(adaUser)], [200, 200]);
    same('the older agent\'s key and user token work', [await keyWorks(elderKey), await asAgent(elderUser)], [200, 200]);
    const sockets = { bee: await openSocket(beeKey), ada: await openSocket(adaKey) };
    same('both agents\' sockets are open', [sockets.bee.open, sockets.ada.open], [true, true]);
    same('all three incoming-message tokens work', [await ingest(ingestA), await ingest(ingestB), await ingest(ingestAll)], [200, 200, 200]);
    const beeBefore = await seat(walk, bee);
    const runtimeBefore = beeBefore.config.runtime || {};
    same('the stayer\'s agent holds every setting', [Boolean(runtimeBefore.webhookUrl), Object.keys(runtimeBefore.skillEnv || {}).sort(), (beeBefore.config.environment?.mcp || []).map((t) => t.name).sort()],
      [true, ['notes', 'search'], ['own', 'region', 'replaced', 'shared']]);
    same('the leaver\'s own connector is on', (await connector(own)).status, 'connected');
    const memoryBefore = await col('agentmemories').countDocuments({ agentName: bee });

    console.log('\nAn admin can\'t delete their own account, and nothing ends');
    const gone = { confirmation: 'DELETE', password: A.password };
    const refused = await api('DELETE', '/users/me', { token: A.token, body: gone });
    same('the request is refused', [refused.status, refused.data?.code], [409, 'ADMIN_HANDOFF_REQUIRED']);
    same('their links, keys and connector still work', [await preview(links.a2), await keyWorks(adaKey), (await connector(own)).status], [200, 200, 'connected']);

    console.log('\nThe leaver deletes their account');
    const startedAt = Date.now();
    await must('hand back the admin role', 'PATCH', `/admin/users/${A.id}/role`, { token: B.token, body: { role: 'user' } });
    same('the request is accepted', await status('DELETE', '/users/me', { token: A.token, body: gone }), 204);
    check('the clean-up finishes within five minutes', await finished(A.id));

    const after = async () => {
      const lines = { walk: await endedLines(B, walk), second: await endedLines(B, second) };
      const mails = (await inbox(B.email)).filter((m) => Date.parse(m.at) >= startedAt);
      return { lines, mails };
    };
    console.log('\nInvite links');
    same('the leaver\'s links no longer open', [await preview(links.a1), await preview(links.a2), await preview(links.aSecond)], [404, 404, 404]);
    same('the stayer\'s link does', await preview(links.b), 200);

    console.log('\nConnectors');
    same('the leaver\'s own connector is gone, with its secrets', [await connector(own), await col('connector_secrets').countDocuments({ integrationId: oid(own) })], [null, 0]);
    const rows = Object.fromEntries(await Promise.all(Object.entries({ kept, withToken, withBot, withIngest, withAll }).map(async ([k, id]) => [k, await connector(id)])));
    check('all five of the stayer\'s are still theirs', Object.values(rows).every((row) => row && String(row.createdBy) === B.id));
    same('one with nothing of the leaver\'s is as it was', [rows.kept.status, rows.kept.isActive !== false, Boolean(rows.kept.config.botId)], ['connected', true, true]);
    same('the access token is gone and agents can\'t read the group', [rows.withToken.config.accessTokenRef || null, Boolean(rows.withToken.config.agentAccessEnabled), await col('connector_secrets').countDocuments({ integrationId: oid(withToken) })], [null, false, 0]);
    same('the bot id is gone, the group stays', [rows.withBot.config.botId || null, rows.withBot.status, Boolean(rows.withBot.config.groupId)], [null, 'pending', true]);
    same('the leaver\'s incoming-message tokens are refused, the stayer\'s works', [await ingest(ingestA), await ingest(ingestAll), await ingest(ingestB)], [401, 401, 200]);

    console.log('\nThe stayer\'s agent');
    const beeAfter = await seat(walk, bee);
    const left = beeAfter.config;
    same('it is still installed and theirs', [beeAfter.status, String(beeAfter.installedBy)], ['active', B.id]);
    same('the leaver\'s webhook and its secret are gone', [left.runtime?.webhookUrl || null, left.runtime?.webhookSecret || null], [null, null]);
    same('only the stayer\'s skill key is left', Object.keys(left.runtime?.skillEnv || {}), ['search']);
    same('only the stayer\'s own tools are left', (left.environment?.mcp || []).map((t) => t.name).sort(), ['own', 'replaced']);
    check('no key of the leaver\'s is left in it', !JSON.stringify(left).includes(theirs));
    same('its key and user token still work', [await keyWorks(beeKey), await asAgent(beeUser)], [200, 200]);
    same('its socket never dropped', [sockets.bee.open, sockets.bee.drops], [true, 0]);
    same('its memory rows are as they were', await col('agentmemories').countDocuments({ agentName: bee }), memoryBefore);

    console.log('\nThe leaver\'s agent');
    const adaAfter = await seat(walk, ada);
    same('it is off, with no webhook', [adaAfter?.status !== 'active', adaAfter?.config?.runtime?.webhookUrl || null], [true, null]);
    same('its key and user token are refused', [await keyWorks(adaKey), await asAgent(adaUser)], [401, 401]);
    same('its socket is closed', sockets.ada.open, false);
    same('its key can\'t open another', (await openSocket(adaKey)).joined, false);
    const elderAfter = [await keyWorks(elderKey), await asAgent(elderUser)];
    check('the older agent\'s key and user token are refused', elderAfter.every((code) => code === 401 || code === 403), elderAfter.join());
    check('its account stays', Boolean(await col('users').findOne({ isBot: true, 'botMetadata.agentName': ada })));

    console.log('\nApps');
    same('the leaver\'s install of the stayer\'s app ended', (await appRow(appB)).status, 'revoked');
    same('the stayer\'s install of the leaver\'s app didn\'t', (await appRow(appA)).status, 'active');
    same('the leaver\'s app has no address left', (await col('apps').findOne({ _id: oid(appA) })).webhookUrl, '');
    check('the stayer\'s app keeps its own', Boolean((await col('apps').findOne({ _id: oid(appB) })).webhookUrl));

    const told = async (when) => {
      const { lines, mails } = await after();
      same(`Walk has each line once ${when}`, countBy(lines.walk), {
        'agent-keys-ended': 1, 'agent-webhook-ended': 1, 'app-install-ended': 1, 'bot-id-ended': 2, 'chat-token-ended': 2,
        'connection-ended': 1, 'ingest-token-ended': 2, 'invite-links-ended': 1,
      });
      same(`Second has only the invite line ${when}`, countBy(lines.second), { 'invite-links-ended': 1 });
      same(`the stayer has one email for each connector and one for the shared tool ${when}`, mails.map((m) => m.subject).sort(), [
        'Ingest tokens on your GroupMe connector stopped working',
        'Some of what your GroupMe connector used stopped working',
        'Something you had a key in was removed from bee',
        'Your GroupMe connector needs a new access token',
        'Your GroupMe connector needs a new bot ID',
      ]);
      const said = JSON.stringify([lines, mails.map(({ subject, text, html }) => [subject, text, html])]);
      check(`nothing said names the leaver or holds a key ${when}`, ![A.username, A.email, ...planted].some((word) => said.includes(word)));
    };
    console.log('\nWhat people are told');
    await told('at first');
    await sleep(130_000);
    await told('two minutes later');
    same('the stayer\'s socket is still open', [sockets.bee.open, sockets.bee.drops], [true, 0]);
    same('the stayer is still in Walk', (await col('pods').findOne({ _id: oid(walk) })).members.map(String).includes(B.id), true);
    if (extra) await extra.after(tools);
    sockets.bee.close();
    sockets.ada.close();

    if (FULL) {
      console.log('\nAn admin deletes somebody');
      const C = await signUp('removed');
      const shared = await pod(B, 'Third');
      await must('join Third', 'POST', `/invites/${await invite(B, shared)}/redeem`, { token: C.token });
      const cLink = await invite(C, shared);
      await role(C, 'admin');
      const cRow = await groupme(C, shared);
      const cBee = await agent(B, shared, 'cee');
      await settingsWhileTheirs(C, shared, cBee, { runtime: { webhookUrl: `https://${secret('hook')}.example.com/c` } });
      same('the request is accepted', (await status('DELETE', `/admin/users/${C.id}`, { token: B.token })) < 300, true);
      check('the clean-up finishes within five minutes', await finished(C.id));
      same('the link, connector and webhook are gone', [await preview(cLink), await connector(cRow), (await seat(shared, cBee)).config.runtime.webhookUrl || null], [404, null, null]);
      same('the pod has each line once', countBy(await endedLines(B, shared)), { 'agent-webhook-ended': 1, 'connection-ended': 1, 'invite-links-ended': 1 });

      console.log('\nA setting saved before anyone was recorded');
      const D = await signUp('early');
      const dPod = await pod(D, 'Early');
      await must('join Early', 'POST', `/invites/${await invite(D, dPod)}/redeem`, { token: B.token });
      const dee = await agent(D, dPod, 'dee');
      await role(D, 'admin');
      await settings(D, dPod, dee, { runtime: { webhookUrl: `https://${secret('hook')}.example.com/d` } });
      await role(D, 'user');
      await col('agentinstallations').updateOne({ podId: oid(dPod), agentName: dee }, { $unset: { 'config.suppliedBy': 1 } });
      same('the request is accepted', await status('DELETE', '/users/me', { token: D.token, body: { confirmation: 'DELETE', password: D.password } }), 204);
      check('the clean-up finishes within five minutes', await finished(D.id));
      same('it goes when only the leaver installed the agent', (await seat(dPod, dee))?.config?.runtime?.webhookUrl || null, null);

      console.log('\nA deletion that is refused');
      const E = await signUp('refused');
      const ePod = await pod(E, 'Refused');
      const eLink = await invite(E, ePod);
      same('a wrong password and a wrong word are refused', [
        (await status('DELETE', '/users/me', { token: E.token, body: { confirmation: 'DELETE', password: 'wrong' } })) >= 400,
        await status('DELETE', '/users/me', { token: E.token, body: { confirmation: 'delete', password: E.password } }),
      ], [true, 400]);
      await sleep(70_000);
      same('nothing of theirs ended', [await preview(eLink), await status('GET', '/auth/user', { token: E.token }), await col('accountdeletions').countDocuments({ _id: oid(E.id) })], [200, 200, 0]);
    }
  } finally {
    console.log('\nClearing up');
    // Pods first, by the person who stays; then the accounts still there.
    for (const person of [...made.users].reverse()) {
      try {
        if (!await col('users').findOne({ _id: oid(person.id) })) continue;
        for (const podId of made.pods) await api('DELETE', `/pods/${podId}`, { token: person.token });
        await role(person, 'user');
        const answer = await status('DELETE', '/users/me', { token: person.token, body: { confirmation: 'DELETE', password: person.password } });
        if (answer !== 204) console.log(`an account was left behind (${answer}): ${person.email}`);
      } catch (error) { console.log(`clearing up: ${redact(error.message)}`); }
    }
    for (const name of made.agents) {
      await col('agentinstallations').deleteMany({ agentName: name });
      await col('agentregistries').deleteMany({ agentName: name });
    }
    const podsLeft = await col('pods').countDocuments({ _id: { $in: made.pods.map(oid) } });
    console.log(`pods left: ${podsLeft}`);
    await mongoose.disconnect();
  }
};

main().catch((error) => { failed += 1; console.log(`STOPPED  ${redact(error.stack || error.message)}`); })
  .finally(() => { console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); });
