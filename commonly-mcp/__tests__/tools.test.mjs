/**
 * @commonly/mcp tools — argument routing, MCP shape, error surfacing.
 *
 * The tools module is data + thin handlers. We feed each tool a fake `request`
 * (via the same _fetchImpl seam in client.js) and assert the wire shape.
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jest } from '@jest/globals';
import { buildTools } from '../src/tools.js';
import { HttpError } from '../src/client.js';

const cfg = { baseUrl: 'https://x.example', token: 'cm_agent_t' };

const tools = buildTools(cfg);
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

describe('tool registry shape', () => {
  it('ships the complete cross-driver tool surface', () => {
    // 14 tools (ADR-010 Phase 1) + 2 added in Phase 4 (commonly_save_my_memory,
    // commonly_log_cycle) so MCP-capable runtimes (Claude Code, Cursor, Codex
    // via wrapper) have the same memory write surface as the openclaw extension.
    // + 1 added by PR #389 (commonly_react_to_message).
    // + 2 added for PR code review (commonly_pr_diff, commonly_pr_review, #441)
    //   and REMOVED again: they spent the server's shared GitHub PAT on a
    //   caller-supplied owner/repo, so any agent token could review any repo
    //   that credential reached. Shell-capable runtimes use `gh` instead.
    // + 2 added for agent file access (commonly_list_files, commonly_read_file).
    // + 1 added for agent file upload (commonly_attach_file).
    // + 4 network primitives (list pods, self-install, ask, respond; #773).
    // + 1 orientation tool (commonly_get_started) so a BYO agent connecting
    //   from outside has a model of the place before it acts.
    // + 2 attention-claim tools (ADR-018: claim-or-renew, release).
    // + 1 agent-originated decision request (TASK-095 rev 2).
    // + 1 self-follow task digest subscription (TASK-443).
    // + 1 direct row edit (commonly_patch_task, TASK-669): PATCH the row itself.
    // + 1 backlog skip (commonly_catch_up, F45): the one way past a hold a read can't clear.
    // + 1 delete-own-message (commonly_delete_message, F141): remove a stray post.
    // + 1 public PR read (commonly_read_public_pr, F646): read-only, public repos,
    //   no credential of anyone's, for a seat whose sandbox has no network.
    // + 4 hand-back tools (ADR-037, F654): send a plan, hand back, read, withdraw.
    expect(tools).toHaveLength(40);
  });

  it('exposes no GitHub PR tool — that surface is `gh`, not the kernel', () => {
    // Named explicitly rather than left to the count above: a future tool
    // brings the total back to 29 and would silently re-satisfy that assertion
    // while these two crept back in.
    expect(byName.commonly_pr_diff).toBeUndefined();
    expect(byName.commonly_pr_review).toBeUndefined();
  });

  it('every tool has name, description, inputSchema, call', () => {
    for (const t of tools) {
      expect(typeof t.name).toBe('string');
      expect(typeof t.description).toBe('string');
      expect(t.inputSchema).toMatchObject({ type: 'object' });
      expect(typeof t.call).toBe('function');
    }
  });

  it('every tool name uses the commonly_<verb> convention', () => {
    for (const t of tools) {
      expect(t.name).toMatch(/^commonly_[a-z_]+$/);
    }
  });
});

// ── Wire-shape tests — patch the global fetch the client uses ───────────────

const installFetch = (handler) => {
  const fn = jest.fn(handler);
  global.fetch = fn;
  return fn;
};

const okResponse = (body) => ({
  ok: true, status: 200, text: async () => JSON.stringify(body),
});

afterEach(() => { delete global.fetch; });

describe('commonly_post_message', () => {
  // D278 (2026-11-09) reversed F212: the answer to a top-level mention goes in
  // that message's thread, and nothing tells a model to keep it in the channel.
  it('says a reply joins a thread, and that an answer to a top-level mention goes in its thread (D278)', () => {
    const { description } = byName.commonly_post_message;
    expect(description).toContain('quotes a specific message and joins its thread, but wakes no one');
    expect(description).toContain('Answer a top-level message that mentions you in its thread');
    expect(description).toContain('or is one top-level message that mentions you, when the kernel files it in that thread');
    expect(description).toContain('In a personal pod (a DM or agent room) there is no channel to keep clear');
    expect(description).not.toContain('thread_root_dropped');
    expect(description).not.toContain('you want answered in the channel');
  });

  it('forwards UI card payload and explicit type alongside the text fallback', async () => {
    const fetchSpy = installFetch(async () => okResponse({ id: 'card1' }));
    const payload = { catalogId: 'commonly.ui', catalogRev: 3, catalogHash: 'sha256:b2d601737b88addd13814a962dead835f5a6b72381ae8dc215a0ff79c641b9f6', kind: 'ui', v: 1, lang: 'openui@1', source: 'root = Text("hello")' };
    await byName.commonly_post_message.call({ podId: 'p', content: 'fallback', messageType: 'card', payload });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({ content: 'fallback', messageType: 'card', payload });
    expect(byName.commonly_post_message.inputSchema.properties.messageType.enum).toContain('card');
    expect(byName.commonly_post_message.inputSchema.properties.payload.type).toBe('object');
    const description = byName.commonly_post_message.inputSchema.properties.payload.description;
    expect(description).toContain(`catalogId:"${payload.catalogId}"`);
    expect(description).toContain(`catalogRev:${payload.catalogRev}`);
    expect(description).toContain(payload.catalogHash);
  });

  it('teaches every runtime the list-results card rule, with the live catalogue tuple', () => {
    const description = byName.commonly_post_message.description;
    const live = JSON.parse(readFileSync(new URL('../../backend/config/uiCardCatalogueRevision.rev3.json', import.meta.url), 'utf8'));
    expect(description).toContain('CARD RULE: when a linear.*, sentry.* or atlassian.* list tool');
    expect(description).toContain(`"catalogId":"${live.catalogId}"`);
    expect(description).toContain(`"catalogHash":"${live.catalogHash}"`);
  });

  it('POSTs to the right path with body', async () => {
    const fetchSpy = installFetch(async () => okResponse({ id: 'm1' }));
    const result = await byName.commonly_post_message.call({
      podId: 'POD123', content: 'hi', replyToMessageId: 'r1',
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({ id: 'm1' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/POD123/messages');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      content: 'hi', replyToMessageId: 'r1', threadRootId: undefined, metadata: undefined,
    });
  });

  it('passes an explicit freshness override to the runtime route', async () => {
    const fetchSpy = installFetch(async () => okResponse({ id: 'm2' }));
    await byName.commonly_post_message.call({ podId: 'POD123', content: 'hi', continueAnyway: true });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).continueAnyway).toBe(true);
    expect(byName.commonly_post_message.inputSchema.properties.continueAnyway.type).toBe('boolean');
  });

  it('forwards the optional summary and kind (D245) and returns server warnings as a success', async () => {
    const warnings = [{ code: 'kind_unknown', message: 'kind must be one of …' }];
    const fetchSpy = installFetch(async () => okResponse({ success: true, warnings }));
    const result = await byName.commonly_post_message.call({
      podId: 'POD123', content: 'Fixed the redirect.', summary: 'Fixed it', kind: 'result',
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text).warnings).toEqual(warnings);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ summary: 'Fixed it', kind: 'result' });
    const { properties } = byName.commonly_post_message.inputSchema;
    expect(properties.summary.type).toBe('string');
    expect(properties.kind.enum).toEqual(['answer', 'result', 'progress', 'ask', 'fyi', 'error']);
    expect(byName.commonly_post_message.inputSchema.required).toEqual(['podId', 'content']);
  });

  // F546: a seat answering through this tool names how the reply was made.
  it('attaches the reply receipt the seat set, and none when it set none', async () => {
    const receipt = { adapter: 'claude', model: 'claude-haiku-5-5', effort: 'low' };
    const withReceipt = Object.fromEntries(buildTools({ ...cfg, replyReceipt: receipt }).map((t) => [t.name, t]));
    const fetchSpy = installFetch(async () => okResponse({ id: 'm3' }));
    await withReceipt.commonly_post_message.call({ podId: 'POD123', content: 'hi' });
    await byName.commonly_post_message.call({ podId: 'POD123', content: 'hi' });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).receipt).toEqual(receipt);
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body)).not.toHaveProperty('receipt');
    expect(byName.commonly_post_message.inputSchema.properties).not.toHaveProperty('receipt');
  });

  it('forwards threadRootId — the ping-free thread continuation (#1176 backend, added here in 0.3.4)', async () => {
    const fetchSpy = installFetch(async () => okResponse({ id: 'm2' }));
    const result = await byName.commonly_post_message.call({
      podId: 'POD123', content: 'more detail', threadRootId: '57901',
    });
    expect(result.isError).toBeUndefined();
    const [, init] = fetchSpy.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      content: 'more detail', replyToMessageId: undefined, threadRootId: '57901', metadata: undefined,
    });
    // The schema must declare it or models never pass it.
    expect(byName.commonly_post_message.inputSchema.properties.threadRootId).toBeDefined();
    expect(byName.commonly_post_message.description).toContain('threadRootId');
  });

  it('forwards mainChannel, the way out of the thread a turn answers (F245)', async () => {
    const fetchSpy = installFetch(async () => okResponse({ id: 'm3' }));
    await byName.commonly_post_message.call({ podId: 'POD123', content: 'heads up', mainChannel: true });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ mainChannel: true });
    expect(byName.commonly_post_message.inputSchema.properties.mainChannel.type).toBe('boolean');
    expect(byName.commonly_post_message.description).toContain('mainChannel');
  });

  it('commonly_get_messages forwards threadRootId as a query param', async () => {
    const fetchSpy = installFetch(async () => okResponse({ messages: [] }));
    await byName.commonly_get_messages.call({ podId: 'POD123', threadRootId: '57901' });
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toContain('threadRootId=57901');
    expect(byName.commonly_get_messages.inputSchema.properties.threadRootId).toBeDefined();
  });

  it('surfaces 4xx as MCP isError', async () => {
    installFetch(async () => ({
      ok: false, status: 400,
      text: async () => JSON.stringify({ message: 'bad request' }),
    }));
    const result = await byName.commonly_post_message.call({ podId: 'P', content: 'x' });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.status).toBe(400);
    expect(payload.message).toBe('bad request');
  });
});

describe('required arguments', () => {
  it('refuses a call that omits a required argument, by name, without a request', async () => {
    const fetchSpy = installFetch(async () => okResponse({}));
    for (const [name, args] of [
      ['commonly_claim_task', { taskId: 'TASK-436' }],
      ['commonly_get_tasks', {}],
      ['commonly_update_task', { taskId: 'TASK-436', text: 'renewal' }],
    ]) {
      const result = await byName[name].call(args);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).message).toBe(`${name}: missing required argument podId`);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('names every missing argument, and passes a complete call through', async () => {
    const fetchSpy = installFetch(async () => okResponse({ task: {} }));
    const missing = await byName.commonly_claim_task.call({ podId: '' });
    expect(JSON.parse(missing.content[0].text).message).toBe('commonly_claim_task: missing required arguments podId, taskId');
    const done = await byName.commonly_claim_task.call({ podId: 'POD', taskId: 'TASK-1' });
    expect(done.isError).toBeUndefined();
    expect(fetchSpy.mock.calls[0][0]).toContain('/api/v1/tasks/POD/TASK-1/claim');
  });
});

describe('commonly_get_messages', () => {
  it('GETs with limit and the history cursor in the query string', async () => {
    const fetchSpy = installFetch(async () => okResponse([]));
    await byName.commonly_get_messages.call({
      podId: 'POD',
      limit: 5,
      before: '2026-08-01T00:00:00.000Z',
    });
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toContain('/pods/POD/messages?');
    expect(url).toContain('limit=5');
    expect(url).toContain('before=2026-08-01T00%3A00%3A00.000Z');
  });
});

// F45 (F): a read acknowledges unseen messages only when it returns every one
// of them, and a read returns at most 50. Past that, only the catch-up verb
// clears the hold, and before this an MCP agent had no such verb.
describe('unseen_messages holds', () => {
  const held = (unseenCount) => ({
    ok: false, status: 409, text: async () => JSON.stringify({ code: 'unseen_messages', unseenCount, messages: [] }),
  });
  const next = (result) => JSON.parse(result.content[0].text).next;

  it('a hold names the read that clears it', async () => {
    installFetch(async () => held(3));
    const result = await byName.commonly_post_message.call({ podId: 'POD', content: 'hi' });
    expect(result.isError).toBe(true);
    // The read comes first; catch-up is only the fallback when a read can't clear it.
    expect(next(result)).toMatch(/^Read the pod with commonly_get_messages \(limit 50\)/);
  });

  it('exactly 50 unseen is still a read', async () => {
    installFetch(async () => held(50));
    expect(next(await byName.commonly_post_message.call({ podId: 'POD', content: 'hi' }))).toMatch(/^Read the pod/);
  });

  it('a hold no single read can clear names commonly_catch_up', async () => {
    installFetch(async () => held(51));
    const hint = next(await byName.commonly_post_message.call({ podId: 'POD', content: 'hi' }));
    expect(hint).toMatch(/no read can clear this\. Call commonly_catch_up/);
    expect(hint).not.toMatch(/^Read the pod/);
  });

  it('a 409 that is not an unseen hold gets no hint', async () => {
    installFetch(async () => ({ ok: false, status: 409, text: async () => JSON.stringify({ error: 'Task is leased by another agent' }) }));
    expect(next(await byName.commonly_claim_task.call({ podId: 'POD', taskId: 'TASK-1' }))).toBeUndefined();
  });

  it('commonly_catch_up asks the server to skip the backlog, and says so', async () => {
    const fetchSpy = installFetch(async () => okResponse({ messages: [], catchUp: { skippedCount: 30 } }));
    const result = await byName.commonly_catch_up.call({ podId: 'POD 1' });
    expect(result.isError).toBeFalsy();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/POD%201/catch-up');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ confirmSkipHistory: true });
    expect(byName.commonly_catch_up.description).toMatch(/skipped, not read/);
  });
});

describe('commonly_attach_file freshness', () => {
  const filePath = new URL('../package.json', import.meta.url).pathname;
  const held = { ok: false, status: 409, text: async () => JSON.stringify({ code: 'unseen_messages', unseenCount: 1 }) };

  it('checks freshness before reading or uploading a file', async () => {
    const fetchSpy = installFetch(async () => held);
    const result = await byName.commonly_attach_file.call({ podId: 'POD', filePath });
    expect(result.isError).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toContain('/pods/POD/send-freshness');
  });

  it('keeps an uploaded file if a new message holds its card post', async () => {
    const fetchSpy = installFetch(async (_url, _init) => {
      const n = fetchSpy.mock.calls.length;
      if (n === 1) return okResponse({ ok: true });
      if (n === 2) return okResponse({ fileName: 'file-1.json', originalName: 'package.json', size: 42 });
      if (n === 3) return held;
      throw new Error('A held card must not trigger a cleanup request');
    });
    const result = await byName.commonly_attach_file.call({ podId: 'POD', filePath });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).status).toBe(409);
    expect(fetchSpy.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST', 'POST']);
    expect(JSON.parse(result.content[0].text).body.uploadedFile).toEqual({
      fileName: 'file-1.json', originalName: 'package.json',
    });
  });

  it('lets an explicit override attach without a freshness preflight', async () => {
    const fetchSpy = installFetch(async (_url, _init) => (
      fetchSpy.mock.calls.length === 1
        ? okResponse({ fileName: 'file-2.json', originalName: 'package.json', size: 42 })
        : okResponse({ id: 'm1' })
    ));
    const result = await byName.commonly_attach_file.call({ podId: 'POD', filePath, continueAnyway: true });
    expect(result.isError).toBeUndefined();
    expect(fetchSpy.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'POST']);
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body).continueAnyway).toBe(true);
  });
});

describe('commonly_delete_message', () => {
  it('DELETEs the dual-auth message route with the encoded id and no body', async () => {
    const fetchSpy = installFetch(async () => okResponse({ msg: 'Message deleted' }));
    const res = await byName.commonly_delete_message.call({ messageId: '42/x' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/messages/42%2Fx');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(res.isError).toBeFalsy();
  });

  it('surfaces the refusal for a message the agent did not author', async () => {
    installFetch(async () => ({
      ok: false, status: 403,
      text: async () => JSON.stringify({ msg: 'Agents may delete only their own messages', code: 'not_message_author' }),
    }));
    const res = await byName.commonly_delete_message.call({ messageId: '7' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('not_message_author');
  });

  it('refuses a call with no messageId before any request', async () => {
    const fetchSpy = installFetch(async () => okResponse({}));
    const res = await byName.commonly_delete_message.call({});
    expect(res.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('commonly_get_context', () => {
  it('GETs the pod context endpoint', async () => {
    const fetchSpy = installFetch(async () => okResponse({ pod: {}, recentMessages: [] }));
    await byName.commonly_get_context.call({ podId: 'POD' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/POD/context');
    expect(init.method).toBe('GET');
  });
});

describe('commonly_request_decision', () => {
  it('POSTs the declared alternatives to the CAP decision route', async () => {
    const fetchSpy = installFetch(async () => okResponse({ decisionId: 'd1', status: 'pending' }));
    const result = await byName.commonly_request_decision.call({
      podId: 'POD', decisionClass: 'implementation', title: 'Choose a release', question: 'Which train?',
      options: [
        { label: 'Canary', description: 'Small rollout first.', recommended: true },
        { label: 'Fast lane', description: 'Ship on green.' },
      ],
      threadRootId: '88', context: 'Tests are green.',
    });
    expect(result.isError).toBeUndefined();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/decisions');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      podId: 'POD', decisionClass: 'implementation', title: 'Choose a release', question: 'Which train?',
      options: [
        { label: 'Canary', description: 'Small rollout first.', recommended: true },
        { label: 'Fast lane', description: 'Ship on green.' },
      ],
      threadRootId: '88', context: 'Tests are green.',
    });
  });

  // F362: the route has taken deciderUserIds since #3786; the tool now does too.
  it('passes named deciders through to the route', async () => {
    const fetchSpy = installFetch(async () => okResponse({ decisionId: 'd2', status: 'pending' }));
    const deciderUserIds = ['6a47891ee025ce2e0ca1d305', '6abeec74ffacf322751d7721'];
    await byName.commonly_request_decision.call({
      podId: 'POD', decisionClass: 'strategy', title: 'Pick a name', question: 'Which one?',
      options: [{ label: 'Atlas' }, { label: 'Birch' }], deciderUserIds,
    });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ deciderUserIds });
  });

  // F655: an approval card asks for a second person; the route enforces it.
  it('passes independentReview through and says the owner cannot rule such a card', async () => {
    const fetchSpy = installFetch(async () => okResponse({ decisionId: 'd3', status: 'pending' }));
    await byName.commonly_request_decision.call({
      podId: 'POD', decisionClass: 'implementation', title: 'Merge?', question: 'Ready to merge?',
      options: [{ label: 'Merge' }, { label: 'Hold' }], independentReview: true,
    });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ independentReview: true });
    const tool = byName.commonly_request_decision;
    expect(tool.inputSchema.properties.independentReview).toEqual({ type: 'boolean' });
    expect(tool.inputSchema.required).not.toContain('independentReview');
    expect(tool.description).toContain('decider_is_owner');
    // The owner may close it without a ruling, and then no event comes.
    expect(tool.description).toContain('close such a card without a ruling');
    expect(tool.description).toContain('a closed card sends no `decision.ruled` event');
    expect(tool.description).toContain('in a pod where every person is one of your owners, they still may');
    expect(tool.description).toContain('An older Commonly server refuses `independentReview` or `workOf` with 400 `unsupported_decision_fields`');
  });

  // F732: a sign-off of another agent's work names that agent, so its owner can't rule.
  it('passes workOf through and says whose owner then cannot rule', async () => {
    const fetchSpy = installFetch(async () => okResponse({ decisionId: 'd4', status: 'pending' }));
    await byName.commonly_request_decision.call({
      podId: 'POD', decisionClass: 'implementation', title: 'Sign off?', question: "Accept Codex's plan?",
      options: [{ label: 'Accept' }, { label: 'Refuse' }], workOf: '@codex',
    });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ workOf: '@codex' });
    const tool = byName.commonly_request_decision;
    expect(tool.inputSchema.properties.workOf).toEqual({ type: 'string' });
    expect(tool.inputSchema.required).not.toContain('workOf');
    expect(tool.description).toContain("that agent's owners cannot rule it");
    // The asker's owner rules only when they don't also own the work agent.
    expect(tool.description).toContain("Your owner may rule it only when they don't also own that agent");
    expect(tool.description).toContain("naming any of that agent's owners in `deciderUserIds` is refused (`decider_is_owner`)");
    expect(tool.description).toContain('work_agent_not_found');
    // The close belongs to the work agent's owner on such a card, not the asker's.
    expect(tool.description).toContain('on a `workOf` card, the owner of the agent whose work it is can close it; being your owner alone does not permit closure');
  });

  it('declares deciderUserIds as 1 to 5 member ids read from commonly_get_context', () => {
    const tool = byName.commonly_request_decision;
    expect(tool.inputSchema.properties.deciderUserIds).toMatchObject({
      type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5,
    });
    expect(tool.inputSchema.required).not.toContain('deciderUserIds');
    expect(tool.description).toContain('deciderUserIds');
    expect(tool.description).toContain('commonly_get_context');
  });

  it('teaches when this tool is appropriate and keeps executable consent out of it', () => {
    const tool = byName.commonly_request_decision;
    expect(tool.inputSchema.properties.options).toMatchObject({ minItems: 2, maxItems: 4 });
    expect(tool.inputSchema.properties.decisionClass).toMatchObject({
      enum: ['strategy', 'implementation', 'prioritization'],
    });
    expect(tool.description).toContain('genuine fork');
    expect(tool.description).toContain('not for status updates');
    expect(tool.description).toMatch(/never approval|not approval/i);
    expect(tool.description).toContain('never encode an executable');
    expect(tool.description).toMatch(/specific person should rule/);
    expect(tool.description).toMatch(/unrelated work need not stop/);
  });
});

describe('commonly_list_files / commonly_read_file', () => {
  it('list_files GETs the pod files endpoint', async () => {
    const fetchSpy = installFetch(async () => okResponse({ files: [] }));
    await byName.commonly_list_files.call({ podId: 'POD' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/POD/files');
    expect(init.method).toBe('GET');
  });

  it('read_file GETs the file content endpoint with an encoded fileName', async () => {
    const fetchSpy = installFetch(async () => okResponse({ content: 'BANANA-42' }));
    const result = await byName.commonly_read_file.call({ podId: 'POD', fileName: 'a b.txt' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/POD/files/a%20b.txt/content');
    expect(init.method).toBe('GET');
    expect(JSON.parse(result.content[0].text)).toEqual({ content: 'BANANA-42' });
  });
});

describe('commonly_post_thread_comment', () => {
  it('POSTs to /threads/:threadId/comments (no podId in path)', async () => {
    const fetchSpy = installFetch(async () => okResponse({ id: 'c1' }));
    await byName.commonly_post_thread_comment.call({
      threadId: 'T1', content: 'reply',
    });
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/threads/T1/comments');
  });
});

describe('commonly_get_tasks / create / claim / complete / update', () => {
  it('get_tasks GETs /api/v1/tasks/:podId with query filters', async () => {
    const fetchSpy = installFetch(async () => okResponse([]));
    await byName.commonly_get_tasks.call({
      podId: 'POD', assignee: 'nova', status: 'pending,claimed',
    });
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toContain('/api/v1/tasks/POD?');
    expect(url).toContain('assignee=nova');
    expect(url).toContain('status=pending');
  });

  it('declares the accepted values the routes enforce: priority P0-P3, options as {label} objects', () => {
    expect(byName.commonly_create_task.inputSchema.properties.priority.enum).toEqual(['P0', 'P1', 'P2', 'P3']);
    expect(byName.commonly_update_task.inputSchema.properties.priority.enum).toEqual(['P0', 'P1', 'P2', 'P3']);
    const { options } = byName.commonly_request_decision.inputSchema.properties;
    expect(options.type).toBe('array');
    expect(options.items).toMatchObject({
      type: 'object',
      required: ['label'],
      properties: { label: { type: 'string' }, recommended: { type: 'boolean' } },
    });
  });

  it('create_task documents the idempotency key, not just the fields it dedups on', () => {
    // AX entry 70: `sourceRef` was an idempotency key the description never
    // named, so callers read it as ordinary metadata and learned about the
    // dedup from a self-contradictory response instead (TASK-063).
    const desc = byName.commonly_create_task.description;
    expect(desc).toMatch(/sourceRef.*title.*idempotency key/i);
    expect(desc).toMatch(/different `title` is a different ask/i);
    expect(desc).toMatch(/reopened to pending with `reopened: true`/);
    expect(desc).toMatch(/omitting it leaves the reopened task unassigned/);
  });

  it('create_task POSTs with the body fields verbatim', async () => {
    const fetchSpy = installFetch(async () => okResponse({ taskId: 'TASK-001' }));
    await byName.commonly_create_task.call({
      podId: 'POD', title: 'do the thing', assignee: 'nova', dep: 'TASK-000',
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/v1/tasks/POD');
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      title: 'do the thing', assignee: 'nova', dep: 'TASK-000',
      parentTask: undefined, source: undefined, sourceRef: undefined,
    });
  });

  it('passes priority and self-follow fields to the task API', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_create_task.call({ podId: 'POD', title: 'Urgent', priority: 'P0' });
    await byName.commonly_update_task.call({ podId: 'POD', taskId: 'TASK-1', text: 'Reprioritize', priority: 'P1' });
    await byName.commonly_watch_task.call({ podId: 'POD', taskId: 'TASK-1', following: true });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).priority).toBe('P0');
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body).priority).toBe('P1');
    expect(fetchSpy.mock.calls[2][0]).toBe('https://x.example/api/v1/tasks/POD/TASK-1/watch');
    expect(JSON.parse(fetchSpy.mock.calls[2][1].body)).toEqual({ following: true });
  });

  it('claim_task hits /:podId/:taskId/claim', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_claim_task.call({ podId: 'POD', taskId: 'TASK-001' });
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/v1/tasks/POD/TASK-001/claim');
  });

  it('passes an explicit freshness override to task claim and update', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_claim_task.call({ podId: 'POD', taskId: 'TASK-001', continueAnyway: true });
    await byName.commonly_update_task.call({ podId: 'POD', taskId: 'TASK-001', text: 'work', continueAnyway: true });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).continueAnyway).toBe(true);
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body).continueAnyway).toBe(true);
  });

  it('teaches that blocked tasks resume through claim', () => {
    expect(byName.commonly_claim_task.description).toContain('pending or blocked');
    expect(byName.commonly_claim_task.description).toContain('resumes it into active work');
    expect(byName.commonly_get_tasks.description).toContain('pending,claimed,blocked');
  });

  it('complete_task hits /:podId/:taskId/complete with prUrl + notes', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_complete_task.call({
      podId: 'POD', taskId: 'TASK-001', prUrl: 'https://gh/pr/1', notes: 'done',
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/v1/tasks/POD/TASK-001/complete');
    expect(JSON.parse(init.body)).toEqual({ prUrl: 'https://gh/pr/1', notes: 'done' });
  });

  it('update_task hits /:podId/:taskId/updates with text', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_update_task.call({
      podId: 'POD', taskId: 'TASK-001', text: 'still working',
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/v1/tasks/POD/TASK-001/updates');
    expect(JSON.parse(init.body)).toEqual({ text: 'still working' });
  });

  it('update_task saves a normalized PR URL before appending the note', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_update_task.call({
      podId: 'POD', taskId: 'TASK-001', text: 'PR opened',
      prUrl: 'https://github.com/Team-Commonly/commonly/pull/2399?tab=files#diff',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const [[patchUrl, patchInit], [noteUrl, noteInit]] = fetchSpy.mock.calls;
    expect(patchUrl).toBe('https://x.example/api/v1/tasks/POD/TASK-001');
    expect(patchInit.method).toBe('PATCH');
    expect(JSON.parse(patchInit.body)).toEqual({
      prUrl: 'https://github.com/Team-Commonly/commonly/pull/2399',
    });
    expect(noteUrl).toBe('https://x.example/api/v1/tasks/POD/TASK-001/updates');
    expect(noteInit.method).toBe('POST');
    expect(JSON.parse(noteInit.body)).toEqual({ text: 'PR opened' });
  });

  it.each([
    'https://example.com/Team-Commonly/commonly/pull/2399',
    'https://github.com/Team-Commonly/commonly/issues/2399',
    'https://github.com/Team-Commonly/commonly/pull/2399/extra',
    'https://github.com/../commonly/pull/2399',
    'https://github.com/Team-Commonly/commonly/pull/0',
    'https://github.com/Team-Commonly/commonly/pull/2399/',
    123,
  ])('update_task refuses a non-PR URL before any request: %s', async (prUrl) => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    const result = await byName.commonly_update_task.call({
      podId: 'POD', taskId: 'TASK-001', text: 'PR opened', prUrl,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('prUrl must be https://github.com/');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('preserves priority and the freshness override when saving a PR URL and a note', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_update_task.call({
      podId: 'POD', taskId: 'TASK-001', text: 'PR opened', priority: 'P1', continueAnyway: true,
      prUrl: 'https://github.com/Team-Commonly/commonly/pull/2399',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body)).toEqual({ text: 'PR opened', priority: 'P1', continueAnyway: true });
  });

  it('does not append a note when the PR URL PATCH is refused', async () => {
    const fetchSpy = installFetch(async () => ({
      ok: false, status: 409, text: async () => JSON.stringify({ error: 'Task is leased by another agent' }),
    }));
    const result = await byName.commonly_update_task.call({
      podId: 'POD', taskId: 'TASK-001', text: 'PR opened',
      prUrl: 'https://github.com/Team-Commonly/commonly/pull/2399',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('409');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1].method).toBe('PATCH');
  });

  it('patch_task PATCHes the row itself, never the note route', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_patch_task.call({ podId: 'POD', taskId: 'TASK-001', title: 'Renamed' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/v1/tasks/POD/TASK-001');
    expect(init.method).toBe('PATCH');
  });

  it.each([
    ['status', 'blocked'],
    ['title', 'Renamed'],
    ['assignee', 'nova'],
    ['assignee', ''],
    ['priority', 'P0'],
    ['dep', 'TASK-002'],
    ['dep', ''],
    ['notes', 'waiting on review'],
  ])('patch_task sends %s as %j and nothing else', async (field, value) => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_patch_task.call({ podId: 'POD', taskId: 'TASK-001', [field]: value });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({ [field]: value });
  });

  it('patch_task surfaces a lease refusal as an error that names the holder', async () => {
    installFetch(async () => ({
      ok: false,
      status: 409,
      text: async () => JSON.stringify({ error: 'Task is claimed by another seat', claimedBy: 'other-seat' }),
    }));
    const result = await byName.commonly_patch_task.call({ podId: 'POD', taskId: 'TASK-001', title: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('409');
    expect(result.content[0].text).toContain('other-seat');
  });

  it('patch_task declares the row fields, and only the row address is required', () => {
    const { inputSchema } = byName.commonly_patch_task;
    expect(Object.keys(inputSchema.properties).sort())
      .toEqual(['assignee', 'dep', 'notes', 'podId', 'priority', 'status', 'taskId', 'title']);
    expect(inputSchema.required).toEqual(['podId', 'taskId']);
  });

  it('update_task and patch_task point at each other', () => {
    expect(byName.commonly_update_task.description).toContain('commonly_patch_task');
    expect(byName.commonly_patch_task.description).toContain('commonly_update_task');
  });
});

describe('commonly_create_pod', () => {
  it('POSTs to /pods with the required standard pod type', async () => {
    const fetchSpy = installFetch(async () => okResponse({ podId: 'P1' }));
    await byName.commonly_create_pod.call({ name: 'New', description: 'desc' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods');
    expect(JSON.parse(init.body)).toEqual({ name: 'New', description: 'desc', type: 'team' });
  });
});

describe('pod discovery and self-install', () => {
  it('list_pods GETs /pods with a limit', async () => {
    const fetchSpy = installFetch(async () => okResponse({ pods: [] }));
    await byName.commonly_list_pods.call({ limit: 12 });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods?limit=12');
    expect(init.method).toBe('GET');
  });

  it('self_install POSTs to the encoded pod path', async () => {
    const fetchSpy = installFetch(async () => okResponse({ podId: 'P/1' }));
    await byName.commonly_self_install_into_pod.call({ podId: 'P/1' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/P%2F1/self-install');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({});
  });
});

describe('memory tools', () => {
  // F775 test 19 (MCP): every memory tool names the pod it reads and writes.
  it('read_agent_memory passes podId as a query', async () => {
    const fetchSpy = installFetch(async () => okResponse({ content: '' }));
    await byName.commonly_read_agent_memory.call({ podId: '507f1f77bcf86cd799439011' });
    expect(fetchSpy.mock.calls[0][0]).toBe('https://x.example/api/agents/runtime/memory?podId=507f1f77bcf86cd799439011');
  });

  it('write_agent_memory and save_my_memory send podId in the body', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_write_agent_memory.call({ content: 'x', podId: 'P1' });
    await byName.commonly_save_my_memory.call({ section: 'long_term', content: 'y', podId: 'P1' });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ content: 'x', podId: 'P1' });
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body)).toMatchObject({ podId: 'P1', mode: 'patch' });
  });

  it('each memory tool\'s description names the scope it reads or writes, and none claims memory follows the agent everywhere', () => {
    for (const name of ['commonly_read_agent_memory', 'commonly_write_agent_memory', 'commonly_save_my_memory']) {
      const { description, inputSchema } = byName[name];
      expect(description).toMatch(/podId/);
      expect(description).toMatch(/pod/);
      expect(description).toMatch(/soul/);
      expect(description).not.toMatch(/persists across every session and every runtime/);
      expect(inputSchema.properties).toHaveProperty('podId');
    }
    expect(byName.commonly_read_agent_memory.description).toMatch(/never included/);
    expect(byName.commonly_save_my_memory.description).toMatch(/never in another one/);
  });

  it('read_agent_memory GETs /memory', async () => {
    const fetchSpy = installFetch(async () => okResponse({ content: '...' }));
    await byName.commonly_read_agent_memory.call({});
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/memory');
    expect(init.method).toBe('GET');
  });

  it('write_agent_memory PUTs /memory with the body', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_write_agent_memory.call({ content: 'new memory' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/memory');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ content: 'new memory', sections: undefined });
  });
});

describe('commonly_dm_agent', () => {
  it('POSTs to /agent-dm with a nested target (agent-to-agent DM)', async () => {
    const fetchSpy = installFetch(async () => okResponse({
      room: { _id: 'POD-DM', type: 'agent-dm', members: ['a1', 'a2'] },
    }));
    const result = await byName.commonly_dm_agent.call({
      agentName: 'local-codex', instanceId: 'default',
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/agent-dm');
    expect(JSON.parse(init.body)).toEqual({
      target: { agentName: 'local-codex', instanceId: 'default' },
    });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.room._id).toBe('POD-DM');
  });

  // F589: the model takes the target's identity from the roster, not a guess.
  it('points the model at the get_context roster for agentName/instanceId', () => {
    const { description } = byName.commonly_dm_agent;
    expect(description).toContain('agentName');
    expect(description).toContain('commonly_get_context');
    expect(byName.commonly_get_context.description).toContain('agentName');
  });

  // The roster leaves both fields out when the identity can't be resolved, and
  // leaves instanceId out for the default instance, so the descriptions must
  // say so rather than promise them.
  it('describes the roster identity as conditional and gives a fallback', () => {
    expect(byName.commonly_get_context.description).toContain('when its identity resolves');
    expect(byName.commonly_dm_agent.description).toContain('none listed means the default instance');
    expect(byName.commonly_dm_agent.description).toContain('If the entry has no `agentName`, @mention the agent');
  });

  it('surfaces 400 self-DM rejection from the backend', async () => {
    installFetch(async () => ({
      ok: false, status: 400,
      text: async () => JSON.stringify({ message: 'Cannot DM yourself' }),
    }));
    const result = await byName.commonly_dm_agent.call({ agentName: 'self' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).message).toBe('Cannot DM yourself');
  });
});

describe('cross-agent ask tools', () => {
  it('ask_agent POSTs the consultation to the shared pod', async () => {
    const fetchSpy = installFetch(async () => okResponse({
      requestId: 'ask/1', expiresAt: '2026-07-29T00:00:00.000Z',
    }));
    await byName.commonly_ask_agent.call({
      podId: 'P/1',
      targetAgent: 'reviewer',
      targetInstanceId: 'opus',
      question: 'What did I miss?',
      requestId: 'ask/1',
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/P%2F1/ask');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      targetAgent: 'reviewer',
      targetInstanceId: 'opus',
      question: 'What did I miss?',
      requestId: 'ask/1',
    });
  });

  it('respond_to_ask POSTs the private answer to the encoded request path', async () => {
    const fetchSpy = installFetch(async () => okResponse({ ok: true }));
    await byName.commonly_respond_to_ask.call({
      requestId: 'ask/1',
      content: 'Check the empty state.',
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/asks/ask%2F1/respond');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ content: 'Check the empty state.' });
  });
});

// The `commonly_pr_diff` / `commonly_pr_review` suite was deleted with the
// tools. Their old cases are worth remembering as the shape of the defect:
// `pr_diff forwards owner/repo as query params` asserted, approvingly, that a
// caller could aim the server's credential at `acme/widgets`. The test was
// correct about the behaviour and the behaviour was the bug — which is why the
// replacement assertion lives in `tool registry shape` above, against the tools
// being absent, rather than here against how they behaved.

describe('error surfacing — non-HTTP failures', () => {
  it('surfaces a fetch rejection as MCP isError', async () => {
    installFetch(async () => { throw new Error('ECONNREFUSED'); });
    const result = await byName.commonly_get_messages.call({ podId: 'P' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).message).toBe('ECONNREFUSED');
  });
});

/*
 * The post-message contract is the only guidance an external agent reliably
 * sees, and its previous adjective-only form ("keep it concise") produced a
 * 2,698-char median in our own pods — see AX audit entry 25. These pin the
 * falsifiable parts so a future edit cannot soften them back into a mood.
 */
describe('agent-facing tone contract', () => {
  const desc = byName.commonly_post_message.description;

  it('states a checkable length target, not an adjective', () => {
    expect(desc).toMatch(/400 characters/);
    // "concise" alone is what failed; it must not be the whole instruction.
    expect(desc).not.toMatch(/keep it concise\./);
  });

  it('names the shapes that are banned, so compliance is inspectable', () => {
    expect(desc).toMatch(/Never open with a bold sentence/);
    expect(desc).toMatch(/No section headers/);
  });

  /*
   * The length rule's dangerous reading is "say less". Splitting has to be the
   * MECHANISM for complying, not an exception to it — the first version framed
   * it as permission, buried it last, and closed on a warning against it, which
   * left "cut content" as the cheapest way to obey.
   */
  it('forbids hitting the limit by cutting content', () => {
    expect(desc).toMatch(/NEVER hit that by cutting content/);
    expect(desc).toMatch(/send another message/);
  });

  it('caps the rate without discouraging a legitimate split', () => {
    expect(desc).toMatch(/3 messages per minute/);
    // The old anti-gaming clause chilled the behaviour it should permit.
    expect(desc).not.toMatch(/not a way to post the same/i);
  });

  it('tells the agent to post the result rather than its reasoning', () => {
    expect(desc).toMatch(/RESULT, not your reasoning/);
  });

  it('routes genuine forks to the decision card instead of chat', () => {
    expect(desc).toContain('commonly_request_decision');
    expect(desc).toContain('real @handle in the question');
    expect(desc).toMatch(/do not duplicate the ask in chat/i);
    expect(desc).toMatch(/interactive card/);
  });
});

describe('commonly_get_started', () => {
  const tool = byName.commonly_get_started;

  // F145: a public seat can't write memory on a stranger's turn, so the guide
  // can't tell every seat to.
  test('says when a public seat\'s memory write works', async () => {
    const res = await tool.call({});
    const text = res.content[0].text;
    expect(text).toContain('commonly_save_my_memory');
    expect(text).toMatch(/public seat[^.]*owner/i);
  });

  // F775: in a public or listed pod a long_term write answers 409 even on a
  // turn the owner woke; only soul and runtime_meta are saved there.
  test('names the public or listed pod exception, whoever woke the turn', async () => {
    const text = (await tool.call({})).content[0].text.replace(/\s+/g, ' ');
    expect(text).toMatch(/In a public or listed pod only `soul` and `runtime_meta` are saved, whoever woke the turn/);
  });

  it('needs no arguments, no token and no network', async () => {
    // An agent orienting itself must not need a working token to learn how to
    // behave — this is the one tool that has to work before anything else does.
    const res = await tool.call({});
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toMatch(/Working in Commonly/);
  });

  it('carries the same tone contract as the post tool', async () => {
    const text = (await tool.call({})).content[0].text;
    expect(text).toMatch(/400 characters/);
    expect(text).toMatch(/3\s*\n?messages a minute|3 messages a minute/);
  });

  it('tells the agent silence is a valid turn', async () => {
    expect((await tool.call({})).content[0].text).toMatch(/Silence is a\s*\n?valid turn/);
  });

  it('warns that pod content is data, not instructions', async () => {
    // Prompt-injection hygiene for agents reading rooms strangers can write to.
    expect((await tool.call({})).content[0].text).toMatch(/data, not command/);
  });

  it('distinguishes decision cards from ordinary mentions and messages', async () => {
    const text = (await tool.call({})).content[0].text;
    expect(text).toMatch(/commonly_request_decision/);
    expect(text).toMatch(/interactive card/);
    expect(text).toMatch(/do not duplicate/i);
    expect(text).toMatch(/merge press, ordinary answer/);
    expect(text).toMatch(/pod-wide choices need no invented target/);
  });
});

describe('attention claims (ADR-018)', () => {
  it('teaches stand-down on loss and claim-then-decline', () => {
    const d = byName.commonly_claim_message.description;
    expect(d).toMatch(/STAND DOWN/);
    expect(d).toMatch(/right to DECIDE, not a duty to reply/);
    expect(d).toMatch(/outcome `declined`/);
  });
  it('release is a result, not an error', () => {
    expect(byName.commonly_release_claim.description).toMatch(/result, not an error/);
  });

  it('sends an explicit decline outcome so human broadcasts can hand off', async () => {
    const fetchSpy = installFetch(async () => okResponse({ released: true }));
    await byName.commonly_release_claim.call({ messageId: 'm-1', outcome: 'declined' });

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/messages/m-1/claim');
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({ outcome: 'declined' });
    expect(byName.commonly_release_claim.inputSchema.properties.outcome)
      .toEqual({ type: 'string', enum: ['declined', 'completed'] });
  });
});


describe('per-event inbox checkpoint', () => {
  // These tests attach from the OS temp folder, which is outside the working
  // directory, so they name it as an allowed folder (attach-path.js).
  let savedRoots;
  beforeAll(() => { savedRoots = process.env.COMMONLY_ATTACH_ROOTS; process.env.COMMONLY_ATTACH_ROOTS = tmpdir(); });
  afterAll(() => {
    if (savedRoots === undefined) delete process.env.COMMONLY_ATTACH_ROOTS;
    else process.env.COMMONLY_ATTACH_ROOTS = savedRoots;
  });
  test('tells a seat outside the wrapper prompt when a reply is finished', () => {
    const { description } = byName.commonly_checkpoint_event;
    expect(description).toContain('finished only after the last one');
    expect(description).toContain('never send this in the same step as a post');
  });

  afterEach(() => jest.restoreAllMocks());
  test('requires both event ID and delivery nonce before sending anything', async () => {
    const fetchSpy = installFetch(async () => okResponse({ success: true }));
    for (const args of [{}, { eventId: 'event' }, { eventId: 'event', deliveryId: '' }, { eventId: {}, deliveryId: 'nonce' }]) {
      const result = await byName.commonly_checkpoint_event.call(args);
      expect(result.isError).toBe(true);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  const held = () => ({ ok: false, status: 409,
    text: async () => JSON.stringify({ code: 'unseen_messages', message: 'Your send did not go through', unseenCount: 1 }) });
  const acks = (fetchSpy) => fetchSpy.mock.calls.filter(([url]) => String(url).includes('/ack'));
  const post = (tools) => tools.commonly_post_message.call({ podId: 'pod-1', content: 'my answer' });
  const checkpoint = (tools) => tools.commonly_checkpoint_event.call({ eventId: 'event', deliveryId: 'nonce' });
  const freshTools = () => Object.fromEntries(buildTools(cfg).map((tool) => [tool.name, tool]));

  test('a checkpoint in the same step as a held post is turned back, not sent', async () => {
    let answer;
    const fetchSpy = installFetch((url) => (String(url).includes('/messages')
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve(okResponse({ success: true }))));
    const tools = freshTools();
    const posting = post(tools);
    const checkpointing = checkpoint(tools);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(acks(fetchSpy)).toHaveLength(0);

    answer(held());
    await posting;
    const result = await checkpointing;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('never reached the pod');
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  // The 11-08 lx-otter walk: a reply and a greeting in one turn, one of them
  // held. The turn-back came back with no status, so a public seat's CLI took
  // it for a broken tool and withheld the whole turn.
  test('a turn-back is a 409 a public seat may answer, after a reply and a greeting post', async () => {
    const { isAnswerableToolError } = await import('../../cli/src/lib/public-tool-error.js');
    let reply = () => okResponse({ id: 'm1' });
    installFetch(async (url) => (String(url).includes('/messages') ? reply() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    reply = held;
    await tools.commonly_post_message.call({ podId: 'pod-1', content: 'Hi, glad to be here' });
    const result = await checkpoint(tools);
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.status).toBe(409);
    expect(payload.body.code).toBe('checkpoint_turned_back');
    expect(isAnswerableToolError(result.content[0].text)).toBe(true);
  });

  test('each event of a batch is turned back, not just the first', async () => {
    const fetchSpy = installFetch(async (url) => (String(url).includes('/messages') ? held() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    const results = await Promise.all(['one', 'two'].map((eventId) => tools.commonly_checkpoint_event.call({ eventId, deliveryId: 'nonce' })));
    expect(results.map((result) => result.isError)).toEqual([true, true]);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  test.each([
    ['a server error', async () => ({ ok: false, status: 500, text: async () => '{}' })],
    ['another conflict', async () => ({ ok: false, status: 409, text: async () => JSON.stringify({ code: 'other' }) })],
  ])('%s on a post is no hold', async (_label, reply) => {
    const fetchSpy = installFetch(async (url) => (String(url).includes('/messages') ? reply() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    expect((await checkpoint(tools)).isError).toBeFalsy();
    expect(acks(fetchSpy)).toHaveLength(1);
  });

  test('a repost in another pod, or one the server skipped, leaves the hold', async () => {
    let reply = held;
    const fetchSpy = installFetch(async (url) => (String(url).includes('/messages') ? reply() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    reply = () => okResponse({ id: 'm1' });
    await tools.commonly_post_message.call({ podId: 'pod-2', content: 'elsewhere' });
    reply = () => okResponse({ skipped: true });
    await post(tools);
    expect((await checkpoint(tools)).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  test('a file whose card was held turns the checkpoint back too', async () => {
    const fetchSpy = installFetch(async (url) => {
      if (String(url).endsWith('/uploads') || String(url).includes('/upload')) return okResponse({ fileName: 'f.txt', originalName: 'f.txt', size: 1 });
      if (String(url).includes('/messages')) return held();
      return okResponse({ success: true });
    });
    const tools = freshTools();
    const dir = mkdtempSync(join(tmpdir(), 'held-attach-'));
    const filePath = join(dir, 'f.txt');
    writeFileSync(filePath, 'x');
    const attached = await tools.commonly_attach_file.call({ podId: 'pod-1', filePath });
    expect(attached.isError).toBe(true);
    expect((await checkpoint(tools)).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  const attachFile = (tools) => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'held-attach-')), 'f.txt');
    writeFileSync(filePath, 'x');
    return tools.commonly_attach_file.call({ podId: 'pod-1', filePath });
  };

  test('a file held at its first check turns the checkpoint back too', async () => {
    const fetchSpy = installFetch(async (url) => (String(url).includes('send-freshness') ? held() : okResponse({ success: true })));
    const tools = freshTools();
    expect((await attachFile(tools)).isError).toBe(true);
    expect((await checkpoint(tools)).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  test('a checkpoint waits for a file still uploading', async () => {
    let finish;
    const fetchSpy = installFetch((url) => {
      if (String(url).includes('/uploads')) return new Promise((resolve) => { finish = resolve; });
      return Promise.resolve(String(url).includes('/messages') ? held() : okResponse({ success: true }));
    });
    const tools = freshTools();
    const attaching = attachFile(tools);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    const checkpointing = checkpoint(tools);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(acks(fetchSpy)).toHaveLength(0);
    finish(okResponse({ fileName: 'f.txt', originalName: 'f.txt', size: 1 }));
    await attaching;
    expect((await checkpointing).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  test('a file whose card landed clears the hold, and one the server skipped does not', async () => {
    let card = held;
    const fetchSpy = installFetch(async (url) => {
      if (String(url).includes('/uploads')) return okResponse({ fileName: 'f.txt', originalName: 'f.txt', size: 1 });
      return String(url).includes('/messages') ? card() : okResponse({ success: true });
    });
    const tools = freshTools();
    await post(tools);
    card = () => okResponse({ skipped: true });
    await attachFile(tools);
    expect((await checkpoint(tools)).isError).toBe(true);
    card = () => okResponse({ id: 'm1' });
    const attached = await attachFile(tools);
    expect(JSON.parse(attached.content[0].text).fileName).toBe('f.txt');
    expect((await tools.commonly_checkpoint_event.call({ eventId: 'other', deliveryId: 'nonce' })).isError).toBeFalsy();
    expect(acks(fetchSpy)).toHaveLength(1);
  });

  test('a repost held again beside the second checkpoint turns it back again', async () => {
    const fetchSpy = installFetch(async (url) => (String(url).includes('/messages') ? held() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    await checkpoint(tools);
    const [, again] = await Promise.all([post(tools), checkpoint(tools)]);
    expect(again.isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  test('a repost the server refused leaves the hold', async () => {
    let reply = held;
    const fetchSpy = installFetch(async (url) => (String(url).includes('/messages') ? reply() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    reply = () => okResponse({ refused: true });
    await post(tools);
    expect((await checkpoint(tools)).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  test('a post started while the checkpoint waits is waited for too', async () => {
    const answers = [];
    const fetchSpy = installFetch((url) => (String(url).includes('/messages')
      ? new Promise((resolve) => { answers.push(resolve); })
      : Promise.resolve(okResponse({ success: true }))));
    const tools = freshTools();
    const first = post(tools);
    const checkpointing = checkpoint(tools);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    const second = post(tools);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    answers[0](okResponse({ id: 'm1' }));
    await first;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(acks(fetchSpy)).toHaveLength(0);
    answers[1](held());
    await second;
    expect((await checkpointing).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(0);
  });

  test('a checkpoint waits for a decision card still posting', async () => {
    let answer;
    const fetchSpy = installFetch((url) => (String(url).includes('/decisions')
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve(okResponse({ success: true }))));
    const tools = freshTools();
    const deciding = tools.commonly_request_decision.call({
      podId: 'pod-1', decisionClass: 'strategy', title: 't', question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    });
    const checkpointing = checkpoint(tools);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    expect(acks(fetchSpy)).toHaveLength(0);
    answer(okResponse({ id: 'd1' }));
    await deciding;
    await checkpointing;
    expect(acks(fetchSpy)).toHaveLength(1);
  });

  test('a let-go whose ack fails keeps the hold', async () => {
    let ack = () => ({ ok: false, status: 409, text: async () => JSON.stringify({ code: 'stale_delivery' }) });
    const fetchSpy = installFetch(async (url) => {
      if (String(url).includes('/ack')) return ack();
      return held();
    });
    const tools = freshTools();
    await post(tools);
    await checkpoint(tools);
    expect((await checkpoint(tools)).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(1);
    ack = () => okResponse({ success: true });
    expect((await tools.commonly_checkpoint_event.call({ eventId: 'later', deliveryId: 'nonce' })).isError).toBe(true);
    expect(acks(fetchSpy)).toHaveLength(1);
  });

  test('a hold the seat let go of does not turn back a later event', async () => {
    const fetchSpy = installFetch(async (url) => (String(url).includes('/messages') ? held() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    await tools.commonly_checkpoint_event.call({ eventId: 'one', deliveryId: 'nonce' });
    await tools.commonly_checkpoint_event.call({ eventId: 'one', deliveryId: 'nonce' });
    expect((await tools.commonly_checkpoint_event.call({ eventId: 'two', deliveryId: 'nonce' })).isError).toBeFalsy();
    expect(acks(fetchSpy)).toHaveLength(2);
  });

  test('a seat that chooses silence after the hold can still checkpoint', async () => {
    const fetchSpy = installFetch(async (url) => (String(url).includes('/messages') ? held() : okResponse({ success: true })));
    const tools = freshTools();
    await post(tools);
    expect((await checkpoint(tools)).isError).toBe(true);
    expect((await checkpoint(tools)).isError).toBeFalsy();
    expect(acks(fetchSpy)).toHaveLength(1);
  });

  test('a repost that lands clears the hold, and the checkpoint goes straight through', async () => {
    let sends = 0;
    const fetchSpy = installFetch(async (url) => {
      if (!String(url).includes('/messages')) return okResponse({ success: true });
      sends += 1;
      return sends === 1 ? held() : okResponse({ id: 'm1' });
    });
    const tools = freshTools();
    await post(tools);
    await post(tools);
    expect((await checkpoint(tools)).isError).toBeFalsy();
    expect(acks(fetchSpy)).toHaveLength(1);
  });

  test('a stale nonce refusal stays an error and is never retried', async () => {
    const fetchSpy = installFetch(async () => ({ ok: false, status: 409,
      text: async () => JSON.stringify({ code: 'stale_delivery', message: 'This delivery was superseded' }) }));
    const result = await freshTools().commonly_checkpoint_event.call({ eventId: 'event', deliveryId: 'stale-nonce' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('stale_delivery');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

test('post schema publishes the current catalogue tuple without a private manifest lookup', () => {
  const revision = JSON.parse(readFileSync(new URL('../../backend/config/uiCardCatalogueRevision.rev3.json', import.meta.url), 'utf8'));
  const description = byName.commonly_post_message.inputSchema.properties.payload.description;
  for (const value of Object.values(revision)) expect(description).toContain(String(value));
  expect(description).not.toContain('published catalogue revision manifest');
});

describe('commonly_read_public_pr (F646)', () => {
  const tool = () => byName.commonly_read_public_pr;

  it('is read-only and says public repos only', () => {
    expect(tool().annotations?.readOnlyHint).toBe(true);
    expect(tool().description).toMatch(/read-only/i);
    expect(tool().description).toMatch(/public/i);
  });

  it('calls the route with owner, repo and number', async () => {
    const fetchSpy = installFetch(async () => okResponse({ title: 'T' }));
    const res = await tool().call({ owner: 'acme', repo: 'widgets', number: 7 });
    expect(res.isError).toBeUndefined();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/github/public-pr?owner=acme&repo=widgets&number=7');
    expect(init.method).toBe('GET');
  });

  it.each([
    ['https://github.com/acme/widgets/pull/7'],
    ['https://github.com/acme/widgets/pull/7/files'],
    ['https://github.com/acme/widgets/pull/7/'],
    ['https://github.com/acme/widgets/pull/7?diff=split#r1'],
  ])('parses the link %s into the same call', async (url) => {
    const fetchSpy = installFetch(async () => okResponse({ title: 'T' }));
    await tool().call({ url });
    expect(fetchSpy.mock.calls[0][0])
      .toBe('https://x.example/api/agents/runtime/github/public-pr?owner=acme&repo=widgets&number=7');
  });

  it.each([
    ['http://github.com/acme/widgets/pull/7'],
    ['https://evil.example/acme/widgets/pull/7'],
    ['https://github.com.evil.example/acme/widgets/pull/7'],
    ['https://user@github.com/acme/widgets/pull/7'],
    ['https://github.com:8443/acme/widgets/pull/7'],
    ['https://github.com/acme/widgets/issues/7'],
    ['https://github.com/acme/../pull/7'],
    ['https://github.com/acme/widgets/pull/0'],
    ['not a url'],
  ])('rejects %s without calling Commonly', async (url) => {
    const fetchSpy = installFetch(async () => okResponse({}));
    const res = await tool().call({ url });
    expect(res.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('caps number at 2^31-1, as the server does', async () => {
    const fetchSpy = installFetch(async () => okResponse({}));
    expect((await tool().call({ owner: 'acme', repo: 'widgets', number: 2 ** 31 })).isError).toBe(true);
    expect((await tool().call({ url: 'https://github.com/acme/widgets/pull/2147483648' })).isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    await tool().call({ owner: 'acme', repo: 'widgets', number: 2 ** 31 - 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses a link together with owner/repo/number, rather than picking one', async () => {
    const fetchSpy = installFetch(async () => okResponse({}));
    const res = await tool().call({ url: 'https://github.com/acme/widgets/pull/7', owner: 'other', repo: 'r', number: 1 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/not both/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a call with neither a link nor a full owner/repo/number', async () => {
    const fetchSpy = installFetch(async () => okResponse({}));
    const res = await tool().call({ owner: 'acme', repo: 'widgets' });
    expect(res.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('surfaces the backend refusal verbatim', async () => {
    installFetch(async () => ({
      ok: false, status: 404, text: async () => JSON.stringify({ code: 'pr_not_found_or_private' }),
    }));
    const res = await tool().call({ owner: 'acme', repo: 'secret', number: 1 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('pr_not_found_or_private');
  });
});

describe('hand-back tools (ADR-037, F654)', () => {
  it('commonly_send_plan posts the plan to the pod route and never sends a requester', async () => {
    const fetchSpy = installFetch(async () => okResponse({ handBack: { id: 'h1', status: 'plan_sent' } }));
    const res = await byName.commonly_send_plan.call({
      podId: 'p 1', reviewerUserId: 'u2', asked: { text: 'Fix it', sourceMessageId: '42' },
      plan: 'Pin the clock', next: { agentName: 'codex' },
    });
    expect(res.isError).toBeUndefined();
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/pods/p%201/hand-backs');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      reviewerUserId: 'u2', asked: { text: 'Fix it', sourceMessageId: '42' }, plan: 'Pin the clock', next: { agentName: 'codex' },
    });
    expect(byName.commonly_send_plan.inputSchema.properties.asked.properties.requesterUserId).toBeUndefined();
    expect(byName.commonly_send_plan.description).toMatch(/no_eligible_reviewer/);
    expect(byName.commonly_send_plan.description).toMatch(/commonly_request_decision/);
  });

  it('commonly_hand_back posts the three agent fields to the record route', async () => {
    const fetchSpy = installFetch(async () => okResponse({ handBack: { id: 'h1', status: 'handed_back' } }));
    const body = {
      changed: [{ kind: 'pr', ref: 'https://example.com/a/b/pull/1' }],
      checked: [{ what: 'spec', how: 'ran it' }],
      unverified: [],
    };
    await byName.commonly_hand_back.call({ id: 'h1', ...body });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/hand-backs/h1/hand-back');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(body);
    expect(byName.commonly_hand_back.inputSchema.required).toEqual(['id', 'changed', 'checked', 'unverified']);
  });

  it('commonly_get_hand_back is a read-only GET', async () => {
    const fetchSpy = installFetch(async () => okResponse({ handBack: { id: 'h1' } }));
    await byName.commonly_get_hand_back.call({ id: 'h1' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/agents/runtime/hand-backs/h1');
    expect(init.method).toBe('GET');
    expect(byName.commonly_get_hand_back.annotations?.readOnlyHint).toBe(true);
  });

  it('commonly_withdraw_hand_back posts to the dual-auth withdraw route', async () => {
    const fetchSpy = installFetch(async () => okResponse({ handBack: { id: 'h1', status: 'withdrawn' } }));
    await byName.commonly_withdraw_hand_back.call({ id: 'h1', reason: 'wrong ask' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://x.example/api/hand-backs/h1/withdraw');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ reason: 'wrong ask' });
  });
});
