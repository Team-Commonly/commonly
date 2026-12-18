// A turn's reply names the event it answers (X-Commonly-Wake: <eventId>:<deliveryId>),
// so the server can record the person whose message woke the turn. Every
// message of the reply carries it, including a post retried past the
// unseen-messages hold, and a reply with no wake sends no header.
import {
  afterAll, describe, expect, jest, test,
} from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';

const configTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-reply-wake-'));
await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => configTmpDir },
  homedir: () => configTmpDir,
}));

const { createClient } = await import('../src/lib/api.js');
const { deliverChatReply, splitForChat } = await import('../src/lib/enforcement.js');
const { wakeOf } = await import('../src/commands/agent.js');

afterAll(() => fs.rmSync(configTmpDir, { recursive: true, force: true }));

const WAKE = '507f1f77bcf86cd799439033:nonce-1';
const messagesPath = '/api/agents/runtime/pods/pod-1/messages';
const withWake = { headers: { 'X-Commonly-Wake': WAKE } };

describe('wakeOf', () => {
  test('is the event id and this delivery\'s id', () => {
    expect(wakeOf({ _id: '507f1f77bcf86cd799439033', payload: { deliveryId: 'nonce-1' } })).toBe(WAKE);
  });

  test('a batch turn names its lead, the event whose delivery the wrapper carries', () => {
    const lead = { _id: '507f1f77bcf86cd799439033', type: 'chat.mention', payload: { deliveryId: 'nonce-1' } };
    const other = { _id: '507f1f77bcf86cd799439044', type: 'chat.message', payload: { deliveryId: 'nonce-2' } };
    const batch = {
      ...lead, _id: `batch-${lead._id}`, type: 'inbox.batch', turnEvents: [other, lead], payload: { ...lead.payload },
    };
    expect(wakeOf(batch)).toBe(WAKE);
    // A lead past the cap isn't in the turn: no wake, never a guess.
    expect(wakeOf({ ...batch, turnEvents: [other] })).toBeNull();
    expect(wakeOf({ ...batch, turnEvents: undefined })).toBeNull();
  });

  test('an event with no delivery id, or no event, has none', () => {
    expect(wakeOf({ _id: 'e1', payload: {} })).toBeNull();
    expect(wakeOf({ _id: 'e1', payload: { deliveryId: '' } })).toBeNull();
    expect(wakeOf({ _id: 'e1', payload: { deliveryId: 42 } })).toBeNull();
    expect(wakeOf({ payload: { deliveryId: 'nonce-1' } })).toBeNull();
    expect(wakeOf(null)).toBeNull();
  });
});

describe('deliverChatReply sends the wake on every message', () => {
  test('a single message', async () => {
    const post = jest.fn().mockResolvedValue({});
    await deliverChatReply({ client: { post }, podId: 'pod-1', text: 'short answer', wake: WAKE });
    expect(post).toHaveBeenCalledWith(messagesPath, { content: 'short answer' }, withWake);
  });

  test('each message of a thread, and the retry past the unseen hold', async () => {
    const prose = Array.from({ length: 8 }, (_, i) => `Point ${i}: ${'x'.repeat(300)}`).join('\n\n');
    const hold = Object.assign(new Error('unseen'), { status: 409, body: { code: 'unseen_messages', unseenCount: 3 } });
    const post = jest.fn().mockRejectedValueOnce(hold).mockResolvedValue({ message: { id: 'root-1' } });
    const get = jest.fn().mockResolvedValue({ messages: [] });
    const res = await deliverChatReply({
      client: { post, get, upload: jest.fn() }, podId: 'pod-1', text: prose, wake: WAKE,
    });
    expect(res.mode).toBe('thread');
    expect(post.mock.calls.length).toBe(splitForChat(prose).length + 1);
    for (const call of post.mock.calls) expect(call[2]).toEqual(withWake);
    expect(post.mock.calls.slice(1).every(([, body]) => body.continueAnyway === true)).toBe(true);
  });

  test('no wake, no header: the call is the one it always was', async () => {
    const post = jest.fn().mockResolvedValue({});
    await deliverChatReply({ client: { post }, podId: 'pod-1', text: 'short answer' });
    expect(post.mock.calls[0]).toEqual([messagesPath, { content: 'short answer' }]);
  });
});

describe('the CAP client sends a header it is given', () => {
  test('beside its own auth and content type', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true, status: 200, headers: { get: () => null }, text: async () => '{}',
    });
    const client = createClient({ instance: 'https://api.example.test', token: 't' });
    await client.post(messagesPath, { content: 'hi' }, withWake);
    const [, init] = global.fetch.mock.calls[0];
    expect(init.headers).toEqual({
      'Content-Type': 'application/json', Authorization: 'Bearer t', 'X-Commonly-Wake': WAKE,
    });
    await client.post(messagesPath, { content: 'hi' });
    expect(global.fetch.mock.calls[1][1].headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer t' });
  });
});
