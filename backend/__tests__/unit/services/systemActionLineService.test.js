const mockQuery = jest.fn();
const mockEmit = jest.fn();
const mockTo = jest.fn(() => ({ emit: mockEmit }));

jest.mock('../../../config/db-pg', () => ({
  pool: { query: (...args) => mockQuery(...args) },
}));
jest.mock('../../../config/socket', () => ({
  getIO: () => ({ to: mockTo }),
}));
const mockMirror = jest.fn();
jest.mock('../../../services/pgMirrorWrite', () => ({ mirrorPodCreated: (...args) => mockMirror(...args) }));

const {
  emitConnectionEndedLine, emitNotConnectedLine, emitOfflineLine, emitPausedLine, emitRemovedLine, emitStoppedLine, emitSystemActionLine,
  hasOfflineLineSince, hasPausedLineSince, hasRemovedLineSince, hasStoppedLineSince,
  emitUnsandboxedPodLine, hasUnsandboxedLineSince, emitAgentsWaitingLine,
} = require('../../../services/systemActionLineService');

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockResolvedValue({ rows: [{ id: 42, created_at: '2026-10-23T20:00:00.000Z' }] });
});

it('persists one structured system row and broadcasts the same line without a wake or pod touch', async () => {
  await emitSystemActionLine({
    podId: 'pod-1', actorUserId: 'user-1', actorName: 'Forge',
    actorUsername: 'forge-agent', actorAvatarUrl: '/avatars/forge.png', actorIsBot: true,
    action: 'task-claimed', taskId: 'TASK-406',
  });

  expect(mockQuery).toHaveBeenCalledTimes(1);
  const [sql, params] = mockQuery.mock.calls[0];
  expect(sql).toContain("'system'");
  expect(sql).not.toMatch(/UPDATE pods|attention|AgentEvent/i);
  expect(params.slice(0, 3)).toEqual(['pod-1', 'user-1', 'Forge claimed TASK-406']);
  expect(JSON.parse(params[3])).toEqual({
    kind: 'system-action', action: 'task-claimed', actorName: 'Forge', taskId: 'TASK-406',
  });
  expect(mockTo).toHaveBeenCalledWith('pod_pod-1');
  expect(mockEmit).toHaveBeenCalledWith('newMessage', expect.objectContaining({
    id: '42', messageType: 'system', pod_id: 'pod-1',
    payload: expect.objectContaining({ action: 'task-claimed', taskId: 'TASK-406' }),
    user: expect.objectContaining({ username: 'forge-agent', profile_picture: '/avatars/forge.png', isBot: true }),
  }));
});

const noSuchPod = () => Object.assign(new Error('fk'), { code: '23503' });

it('says a connection ended without naming the person', async () => {
  const line = { podId: 'pod-1', userId: 'user-1', label: 'Slack', connectionId: 'conn-1' };
  await emitConnectionEndedLine(line);
  const [, params] = mockQuery.mock.calls[0];
  expect(params.slice(0, 3)).toEqual(['pod-1', 'user-1',
    'Slack is no longer connected to this pod, because the person who connected it deleted their account.']);
  expect(JSON.parse(params[3])).toEqual({ kind: 'system-action', action: 'connection-ended', actorName: 'Slack', connectionId: 'conn-1' });
  expect(mockEmit).toHaveBeenCalledWith('newMessage', expect.objectContaining({
    user: expect.objectContaining({ username: 'Deleted user' }),
  }));

  mockQuery.mockRejectedValueOnce(new Error('down'));
  await expect(emitConnectionEndedLine(line)).rejects.toThrow('down');
  expect(mockMirror).not.toHaveBeenCalled();
});

it('copies a pod Postgres does not have before saying a connection ended there', async () => {
  const line = { podId: 'pod-1', userId: 'user-1', label: 'Slack', connectionId: 'conn-1' };
  mockMirror.mockResolvedValueOnce(true);
  mockQuery.mockRejectedValueOnce(noSuchPod());
  await emitConnectionEndedLine(line);
  expect(mockMirror).toHaveBeenCalledWith('pod-1');
  expect(mockQuery).toHaveBeenCalledTimes(2);
  expect(mockEmit).toHaveBeenCalledTimes(1);
});

it('asks for another try when the pod can\'t be copied, and gives up on one that is gone', async () => {
  const line = { podId: 'pod-1', userId: 'user-1', label: 'Slack', connectionId: 'conn-1' };
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockQuery.mockRejectedValue(noSuchPod());
  mockMirror.mockResolvedValueOnce(false);
  await expect(emitConnectionEndedLine(line)).rejects.toThrow('could not be copied');
  mockMirror.mockResolvedValueOnce(true); // nothing to copy any more
  await expect(emitConnectionEndedLine(line)).resolves.toBeUndefined();
  expect(mockEmit).not.toHaveBeenCalled();
  console.warn.mockRestore();
});

it.each([
  ['ingest-token-ended', 'An incoming-message token on Slack stopped working'],
  ['chat-token-ended', 'Agents here can no longer read the Slack group'],
  ['feed-token-ended', 'The Slack feed stopped'],
  ['bot-id-ended', 'The Slack connector here needs a new bot ID'],
  ['app-install-ended', 'Slack can no longer use this pod'],
  ['invite-links-ended', 'Some invite links to this pod stopped working'],
  ['agent-webhook-ended', 'Slack no longer gets this pod\'s events at its webhook'],
  ['agent-keys-ended', 'A key or tool in Slack\'s settings stopped working'],
])('says %s once, in its own words', async (action, text) => {
  const line = { podId: 'pod-1', userId: 'user-1', label: 'Slack', connectionId: 'conn-1', action };
  await emitConnectionEndedLine(line);
  const [, params] = mockQuery.mock.calls[0];
  expect(params[2]).toContain(text);
  expect(JSON.parse(params[3]).action).toBe(action);
  expect(params[4]).toBe(`${action}:pod-1:user-1:conn-1`);
  // Its key is taken: an earlier try wrote the line.
  mockQuery.mockRejectedValueOnce(Object.assign(new Error('taken'), { code: '23505' }));
  await emitConnectionEndedLine(line);
  expect(mockEmit).toHaveBeenCalledTimes(1);
  expect(mockMirror).not.toHaveBeenCalled();
});

it('says a connection ended once for each connection, however often it is asked and by two workers at once', async () => {
  const { newDb } = require('pg-mem');
  const db = newDb();
  db.public.none('CREATE TABLE system_line_keys (key TEXT PRIMARY KEY, message_id INTEGER NOT NULL)');
  db.public.none(`CREATE TABLE messages (
    id SERIAL PRIMARY KEY, pod_id TEXT NOT NULL, user_id TEXT NOT NULL,
    content TEXT NOT NULL, message_type TEXT NOT NULL, payload JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  mockQuery.mockImplementation((sql, params) => pool.query(sql, params));
  try {
    const line = { podId: 'pod-1', userId: 'user-1', label: 'Slack', connectionId: 'conn-1' };
    for (const next of [line, line, { ...line, connectionId: 'conn-2' }, { ...line, podId: 'pod-2' }, { ...line, userId: 'user-2' }, line]) {
      await emitConnectionEndedLine(next);
    }
    // Not said before, so only the key keeps the two from both writing it.
    const fresh = { ...line, connectionId: 'conn-3' };
    await Promise.all([emitConnectionEndedLine(fresh), emitConnectionEndedLine(fresh)]);
    const { rows } = await pool.query('SELECT pod_id FROM messages ORDER BY id');
    expect(rows.map((row) => row.pod_id)).toEqual(['pod-1', 'pod-1', 'pod-2', 'pod-1', 'pod-1']);
  } finally {
    await pool.end();
  }
});

it('executes the INSERT and reads the table-generated identity, timestamp and JSON payload back', async () => {
  const { newDb } = require('pg-mem');
  const db = newDb();
  db.public.none(`CREATE TABLE messages (
    id SERIAL PRIMARY KEY, pod_id TEXT NOT NULL, user_id TEXT NOT NULL,
    content TEXT NOT NULL, message_type TEXT NOT NULL, payload JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  mockQuery.mockImplementation((sql, params) => pool.query(sql, params));
  try {
    await emitSystemActionLine({ podId: 'pod-1', actorUserId: 'user-1', actorName: 'Persisted Forge', action: 'task-claimed', taskId: 'TASK-406' });
    const { rows: [row] } = await pool.query('SELECT * FROM messages');
    expect(row.id).toBe(1);
    expect(row.created_at).toBeInstanceOf(Date);
    expect(row.message_type).toBe('system');
    expect(row.payload).toEqual({ kind: 'system-action', action: 'task-claimed', actorName: 'Persisted Forge', taskId: 'TASK-406' });
    expect(mockEmit).toHaveBeenCalledWith('newMessage', expect.objectContaining({ id: String(row.id), created_at: row.created_at, payload: row.payload }));
  } finally {
    mockQuery.mockReset();
    await pool.end();
  }
});

describe('the stopped line', () => {
  const line = {
    podId: 'pod-1',
    actorUserId: 'bot-1',
    actorUsername: 'nova',
    actorAvatarUrl: null,
    actorIsBot: true,
    agentLabel: 'Nova',
    agentKey: 'nova:default',
    messageId: '555',
    threadRootId: '77',
  };

  it('replies to the message, says the agent is stopped and promises no reply', async () => {
    await emitStoppedLine(line);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain("'system'");
    expect(params[2]).toBe("Nova is stopped, so it can't answer until its owner starts it.");
    expect(JSON.parse(params[3])).toMatchObject({
      kind: 'system-action', action: 'agent-stopped', agentKey: 'nova:default',
    });
    expect(params.slice(4)).toEqual([77, 555]);
  });

  it('looks for this agent in this pod, from the given time', async () => {
    const since = new Date('2026-11-06T19:00:00.000Z');
    mockQuery.mockResolvedValueOnce({ rows: [{}] });
    expect(await hasStoppedLineSince('pod-1', 'nova:default', since)).toBe(true);
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await hasStoppedLineSince('pod-1', 'nova:default', since)).toBe(false);
    expect(mockQuery.mock.calls[0][1]).toEqual(['pod-1', since, 'nova:default', 'agent-stopped']);
  });

  it('tells the room an MCP-only agent won\'t hear the mention and how it can, and marks the payload', async () => {
    await emitNotConnectedLine({ ...line, mcpOnly: true });
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe("Nova won't hear this mention. It only reads the pod when someone opens it in its app, "
      + 'or once its owner connects it with the computer setup command.');
    expect(JSON.parse(params[3])).toMatchObject({
      kind: 'system-action', action: 'agent-not-connected', agentKey: 'nova:default', mcpOnly: true,
    });

    mockQuery.mockClear();
    await emitNotConnectedLine(line);
    expect(mockQuery.mock.calls[0][1][2]).toBe("Nova isn't connected yet, so it won't see this until it runs. Its owner can connect it.");
    expect(JSON.parse(mockQuery.mock.calls[0][1][3]).mcpOnly).toBeUndefined();
  });

  // F844: a computer starts it by itself, so there is nothing for its owner to connect.
  it('tells the room a placed agent isn\'t connected yet without sending its owner to connect it', async () => {
    await emitNotConnectedLine({ ...line, placed: true });
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe("Nova isn't connected yet, so it won't answer here until it's running.");
    expect(JSON.parse(params[3])).toMatchObject({
      kind: 'system-action', action: 'agent-not-connected', agentKey: 'nova:default', placed: true,
    });
  });

  it('says an agent looks offline, promising nothing, and looks for its own action', async () => {
    await emitOfflineLine(line);
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe("Nova looks offline, so it may not answer for now.");
    expect(JSON.parse(params[3])).toMatchObject({
      kind: 'system-action', action: 'agent-offline', agentKey: 'nova:default',
    });
    expect(params.slice(4)).toEqual([77, 555]);

    const since = new Date('2026-11-06T00:00:00.000Z');
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await hasOfflineLineSince('pod-1', 'nova:default', since);
    expect(mockQuery.mock.calls[1][1]).toEqual(['pod-1', since, 'nova:default', 'agent-offline']);
  });

  it('says an agent last started unsandboxed may not answer, and looks for its own action', async () => {
    await emitUnsandboxedPodLine({
      ...line, refused: false, here: true, podNames: [], elsewhere: 0, leaveOnly: false,
    });
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe("Nova has been run without a sandbox. Run that way, it answers only while every pod it's in is private "
      + 'and invite-only, so it may not answer, here or elsewhere. Open right now: this pod. '
      + 'There, set “Who can join” to “Invite-only” or remove Nova.');
    expect(JSON.parse(params[3])).toEqual({
      kind: 'system-action',
      action: 'agent-unsandboxed-pod',
      actorName: 'Nova',
      agentKey: 'nova:default',
      refused: false,
      leaveOnly: false,
      here: true,
      elsewhere: 0,
      podNames: [],
    });
    expect(params.slice(4)).toEqual([77, 555]);

    const since = new Date('2026-11-06T00:00:00.000Z');
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await hasUnsandboxedLineSince('pod-1', 'nova:default', since);
    expect(mockQuery.mock.calls[1][1]).toEqual(['pod-1', since, 'nova:default', 'agent-unsandboxed-pod']);
  });

  it.each([
    [{ here: true, podNames: [], elsewhere: 1 }, "this pod and another pod it's in"],
    [{ here: false, podNames: ['Launch', 'Plans'], elsewhere: 3 }, "“Launch”, “Plans”, and other pods it's in"],
  ])('lists the open pods, and never says how many go unnamed: %j', async (pods, list) => {
    await emitUnsandboxedPodLine({ ...line, refused: true, leaveOnly: true, ...pods });
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe("Nova didn't answer. It has no sandbox on its owner's computer, so it answers only while every pod "
      + `it's in is private and invite-only. Open right now: ${list}. Remove Nova there so it can answer in its other pods again.`);
    expect(JSON.parse(params[3]).elsewhere).toBe(Math.min(pods.elsewhere, 2));
  });

  it('says a removed agent is gone, promising nothing, and looks for its own action', async () => {
    await emitRemovedLine(line);
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe("Nova was removed, so it can't answer here.");
    expect(JSON.parse(params[3])).toMatchObject({
      kind: 'system-action', action: 'agent-removed', agentKey: 'nova:default',
    });
    expect(params.slice(4)).toEqual([77, 555]);

    const since = new Date('2026-11-06T00:00:00.000Z');
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await hasRemovedLineSince('pod-1', 'nova:default', since);
    expect(mockQuery.mock.calls[1][1]).toEqual(['pod-1', since, 'nova:default', 'agent-removed']);
  });

  it.each([
    ['pair', 'Nova and Bolt kept going back and forth, so some messages between them are on hold. Write anything here to let them continue.'],
    ['pod', 'The agents here kept going back and forth, so their messages to each other are on hold. Write anything here to let them continue.'],
    ['private-chat', 'Nova and Bolt kept going back and forth here, so their messages are on hold. If one of them is yours, write to it in any pod to let them continue.'],
  ])('says whose messages are on hold, and that a person can let them go on (%s)', async (scope, text) => {
    await emitAgentsWaitingLine({ ...line, otherLabel: 'Bolt', scope });
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe(text);
    expect(JSON.parse(params[3])).toEqual({
      kind: 'system-action', action: 'agents-waiting', actorName: 'Nova', agentLabel: 'Bolt', scope,
    });
  });

  it("says a paused agent won't answer this message, and looks for its own action", async () => {
    await emitPausedLine(line);
    const [, params] = mockQuery.mock.calls[0];
    expect(params[2]).toBe("Nova is paused, so it won't answer this.");
    expect(JSON.parse(params[3])).toMatchObject({
      kind: 'system-action', action: 'agent-paused', agentKey: 'nova:default',
    });
    expect(params.slice(4)).toEqual([77, 555]);

    const since = new Date('2026-11-06T00:00:00.000Z');
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await hasPausedLineSince('pod-1', 'nova:default', since);
    expect(mockQuery.mock.calls[1][1]).toEqual(['pod-1', since, 'nova:default', 'agent-paused']);
  });
});
