/**
 * F848: the tools keep the number of each claim they win and send it with what
 * they write as the holder. A small task board stands in for the server: it hands
 * out numbers and records what it was sent.
 */
import { jest } from '@jest/globals';
import { loadConfig } from '../src/client.js';
import { buildTools } from '../src/tools.js';

const COPY = '7d0c3b52-6a53-4c1e-9f0a-1f0d2f3b4c5d';
const env = { COMMONLY_API_URL: 'https://x.example', COMMONLY_AGENT_TOKEN: 'cm_agent_t' };
const realFetch = global.fetch;
let board;
let sent;

const toolsOf = (copy) => {
  const tools = Object.fromEntries(buildTools(loadConfig({ ...env, ...(copy ? { COMMONLY_COPY_ID: copy } : {}) }))
    .map((tool) => [tool.name, tool]));
  const call = (name) => async (args = {}) => {
    const result = await tools[name].call({ podId: 'POD', taskId: 'TASK-001', ...args });
    return { failed: result.isError === true, body: JSON.parse(result.content[0].text) };
  };
  return {
    claim: call('commonly_claim_task'),
    finish: call('commonly_complete_task'),
    note: call('commonly_update_task'),
    patch: call('commonly_patch_task'),
    tools,
  };
};
const answer = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
const lookups = () => sent.filter(({ path }) => path === '/claim-numbers');
const writes = () => sent.filter(({ path }) => path !== '/claim-numbers');
const last = () => sent[sent.length - 1];

beforeEach(() => {
  sent = [];
  board = { number: 0, status: 'pending', lookup: () => answer(200, { claims: [] }), refuse: null };
  global.fetch = jest.fn(async (url, { method, headers, body }) => {
    const path = url.replace('https://x.example/api/v1/tasks', '').replace('/POD/TASK-001', '');
    const said = body === undefined ? undefined : JSON.parse(body);
    sent.push({ method, path, body: said, copy: headers['X-Commonly-Copy'] });
    if (path === '/claim-numbers') return board.lookup();
    if (board.refuse && path === '/updates') return answer(200, { task: { taskId: 'TASK-001' }, message: 'Your note was saved, but your claim on TASK-001 is over.' });
    if (board.refuse) return answer(409, { error: 'Your claim on TASK-001 is over', code: board.refuse });
    if (path === '/claim') {
      if (board.status !== 'claimed' || said.claimNumber !== board.number) board.number += 1;
      board.status = 'claimed';
    }
    if (path === '/complete') board.status = 'done';
    if (method === 'PATCH') board.status = said.status || (said.assignee && board.status !== 'blocked' ? 'pending' : board.status);
    return answer(200, { task: { taskId: 'TASK-001', status: board.status, claimNumber: board.number } });
  });
});
afterEach(() => { global.fetch = realFetch; });

describe('the number of a claim', () => {
  test('goes with everything that the holder writes', async () => {
    const { claim, note, patch, finish } = toolsOf(COPY);
    await claim();
    expect(last().body).toEqual({ claimNumbers: true });
    await claim();
    expect(last().body).toEqual({ claimNumbers: true, claimNumber: 1 });
    await note({ text: 'half way', prUrl: 'https://github.com/a/b/pull/1' });
    expect(sent.slice(-2).map(({ body }) => body.claimNumber)).toEqual([1, 1]);
    for (const change of [{ notes: 'n' }, { status: 'blocked' }, { assignee: '' }]) {
      await patch(change);
      expect(last().body).toEqual({ ...change, claimNumber: 1 });
    }
    await finish({ notes: 'done' });
    expect(last().body).toEqual({ notes: 'done', claimNumber: 1 });
  });

  test('stays off an edit that anybody may make', async () => {
    const { claim, patch } = toolsOf(COPY);
    await claim();
    await patch({ title: 'New title', priority: 'P1', dep: 'TASK-002' });
    expect(last().body).toEqual({ title: 'New title', priority: 'P1', dep: 'TASK-002' });
  });

  test('belongs to one task in one pod', async () => {
    const { claim, finish } = toolsOf(COPY);
    await claim();
    await finish({ taskId: 'TASK-002' });
    expect(last().body).toEqual({});
    await finish({ podId: 'OTHER' });
    expect(last().body).toEqual({});
  });

  test('is still sent after a refusal, and the call is made once', async () => {
    const { claim, finish, note } = toolsOf(COPY);
    await claim();
    board.refuse = 'claim_superseded';
    const before = sent.length;
    for (const call of [finish, claim, finish]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await call()).toMatchObject({ failed: true, body: { status: 409, body: { code: 'claim_superseded' } } });
    }
    await note({ text: 'x' });
    expect(sent.slice(before).map(({ body }) => body.claimNumber)).toEqual([1, 1, 1, 1]);
  });

  test.each(['claim_superseded', 'claim_number_needed'])('a pull request that is refused with %s still leaves the note', async (code) => {
    const { claim, note } = toolsOf(COPY);
    await claim();
    board.refuse = code;
    const before = sent.length;
    const answered = await note({ text: 'half way', prUrl: 'https://github.com/a/b/pull/1' });
    expect(sent.slice(before).map(({ method, path }) => [method, path])).toEqual([['PATCH', ''], ['POST', '/updates']]);
    expect(last().body).toEqual({ text: 'half way', claimNumber: 1 });
    expect(answered).toMatchObject({ failed: false, body: { message: 'Your note was saved, but your claim on TASK-001 is over. The pull request link was not added.' } });
  });

  test('a pull request that is refused for another reason stops the note, so the call can be made again', async () => {
    const { claim, note } = toolsOf(COPY);
    await claim();
    board.refuse = 'task_settled';
    expect(await note({ text: 'half way', prUrl: 'https://github.com/a/b/pull/1' })).toMatchObject({ failed: true, body: { status: 409 } });
    expect(last().method).toBe('PATCH');
  });

  describe('when this tool ended the claim itself', () => {
    const ways = [
      ['finishing it', (tools) => tools.finish()],
      ['giving it back', (tools) => tools.patch({ status: 'pending' })],
      ['handing it on', (tools) => tools.patch({ assignee: 'orion' })],
    ];
    test.each(ways)('by %s, it still goes with a repeat, and with a new claim', async (_way, end) => {
      const tools = toolsOf(COPY);
      await tools.claim();
      await end(tools);
      await tools.finish();
      expect(last().body.claimNumber).toBe(1);
      await tools.patch({ status: 'pending' });
      expect(last().body.claimNumber).toBe(1);
      await tools.claim();
      expect(last().body.claimNumber).toBe(1);
    });

    test.each(ways)('by %s, it stays off what needs no claim', async (_way, end) => {
      const tools = toolsOf(COPY);
      await tools.claim();
      await end(tools);
      for (const change of [
        () => tools.note({ text: 'one more thing' }),
        () => tools.patch({ assignee: 'vega' }),
        () => tools.patch({ status: 'pending', reopenReason: 'one case is missing' }),
      ]) {
        // eslint-disable-next-line no-await-in-loop
        await change();
        expect(last().body).not.toHaveProperty('claimNumber');
      }
    });

    // Nova gave the task back, Orion claimed it, and Nova's tools still remember the first part.
    test.each(ways)('by %s, it asks again, and sends the number if somebody has the task since', async (_way, end) => {
      const tools = toolsOf(COPY);
      await tools.claim();
      await end(tools);
      for (const over of [undefined, 'later']) {
        board.lookup = () => answer(200, { claims: [{ podId: 'POD', taskId: 'TASK-001', claimNumber: 1, over }] });
        for (const change of [
          () => tools.patch({ notes: 'half an answer' }),
          () => tools.patch({ assignee: 'vega' }),
          () => tools.note({ text: 'x', prUrl: 'https://github.com/a/b/pull/1' }),
        ]) {
          // eslint-disable-next-line no-await-in-loop
          await change();
          expect(last().body.claimNumber).toBe(1);
        }
      }
    });

    test.each(ways)('by %s, it changes nothing when the server can not say who had the task since', async (_way, end) => {
      const tools = toolsOf(COPY);
      await tools.claim();
      await end(tools);
      board.lookup = () => answer(500, { error: 'Failed to find the claim numbers' });
      const before = writes().length;
      expect(await tools.patch({ notes: 'half an answer' })).toMatchObject({ failed: true, body: { message: expect.stringMatching(/^Nothing was changed: /) } });
      expect(writes()).toHaveLength(before);
      expect((await tools.note({ text: 'one more thing' })).failed).toBe(false);
    });

    test('blocking the task or unassigning it does not end the claim', async () => {
      const { claim, patch, note } = toolsOf(COPY);
      await claim();
      await patch({ status: 'blocked' });
      await patch({ assignee: '' });
      await note({ text: 'waiting for a key' });
      expect(last().body.claimNumber).toBe(1);
    });

    // The task stays blocked either way, so the answer to the change doesn't tell.
    test.each([
      ['another agent', 'own', undefined], ['the agent itself', undefined, 1],
    ])('handing on a blocked task to %s, it asks whether that ended the claim', async (_whom, over, claimNumber) => {
      const { claim, patch } = toolsOf(COPY);
      await claim();
      await patch({ status: 'blocked' });
      await patch({ assignee: 'orion' });
      board.lookup = () => answer(200, { claims: [{ podId: 'POD', taskId: 'TASK-001', claimNumber: 1, over }] });
      await patch({ notes: 'where I got to' });
      expect(last().body).toEqual({ notes: 'where I got to', claimNumber });
    });
  });

  // The board handles the next call at once, and its answer arrives when it's let go.
  const answerLate = (call, arrive = (response) => response) => new Promise((resolve) => {
    const real = global.fetch;
    let letGo;
    const held = new Promise((open) => { letGo = open; });
    global.fetch = async (...args) => {
      global.fetch = real;
      const response = await real(...args);
      resolve(async () => { letGo(); await answered; });
      await held;
      return arrive(response);
    };
    const answered = call();
  });

  describe('when an answer comes late', () => {
    test('a renewal does not bring back a claim that is over', async () => {
      const { claim, patch, note } = toolsOf(COPY);
      await claim();
      const arrives = await answerLate(claim);
      await patch({ status: 'pending' });
      await arrives();
      await note({ text: 'one more thing' });
      expect(last().body).not.toHaveProperty('claimNumber');
    });

    test('a renewal does not bring back an older number', async () => {
      const { claim, patch, finish } = toolsOf(COPY);
      await claim();
      const arrives = await answerLate(claim);
      await patch({ status: 'pending' });
      await claim();
      await arrives();
      await finish();
      expect(last().body.claimNumber).toBe(2);
    });

    test.each([
      ['giving the task back', ({ patch }) => patch({ status: 'pending' })],
      ['finishing it', ({ finish }) => finish()],
    ])('%s does not end the claim that came after it', async (_what, end) => {
      const tools = toolsOf(COPY);
      await tools.claim();
      const arrives = await answerLate(() => end(tools));
      await tools.claim();
      await arrives();
      await tools.note({ text: 'half way' });
      expect(last().body.claimNumber).toBe(2);
    });

    const getsLost = () => { throw new Error('socket hang up'); };
    const cannotSay = () => answer(500, { error: 'Failed to find the claim numbers' });

    test('a renewal whose answer got lost does not take away the number of a live claim', async () => {
      const { claim, finish } = toolsOf(COPY);
      await claim();
      const fails = await answerLate(claim, getsLost);
      await claim();
      await fails();
      board.lookup = cannotSay;
      await finish();
      expect(last()).toMatchObject({ path: '/complete', body: { claimNumber: 1 } });
    });

    // The new claim may have been won, with a number this tool doesn't know.
    test('a new claim whose answer got lost does not leave the number of the claim before it', async () => {
      const { claim, patch, finish } = toolsOf(COPY);
      await claim();
      await patch({ status: 'pending' });
      const fails = await answerLate(claim, getsLost);
      await fails();
      board.lookup = cannotSay;
      const before = writes().length;
      expect(await finish()).toMatchObject({ failed: true, body: { message: expect.stringMatching(/^Nothing was changed: /) } });
      expect(writes()).toHaveLength(before);
    });

    test('a list that was asked for before the release does not bring the claim back', async () => {
      const { claim, patch } = toolsOf(COPY);
      await claim();
      const isReleased = await answerLate(() => patch({ status: 'pending' }));
      board.lookup = () => answer(200, { claims: [{ podId: 'POD', taskId: 'TASK-001', claimNumber: 1 }] });
      const isListed = await answerLate(() => patch({ status: 'pending', reopenReason: 'one case is missing' }));
      await isReleased();
      await isListed();
      expect(last().body).toEqual({ status: 'pending', reopenReason: 'one case is missing' });
    });

    test('of two lists, the one that was asked for last counts', async () => {
      const { claim, patch } = toolsOf(COPY);
      await claim();
      const list = (over) => () => answer(200, { claims: [{ podId: 'POD', taskId: 'TASK-001', claimNumber: 1, over }] });
      const reopen = () => patch({ status: 'blocked', reopenReason: 'one case is missing' });
      const fails = await answerLate(claim, getsLost);
      board.lookup = list();
      const first = await answerLate(reopen);
      await fails();
      board.lookup = list('own');
      await reopen();
      await first();
      expect(writes().slice(-2).map(({ body }) => body.claimNumber)).toEqual([undefined, undefined]);
    });
  });

  test('is found by the pod id in either case', async () => {
    const { claim, finish } = toolsOf(COPY);
    await claim();
    await finish({ podId: 'pod' });
    expect(last().body).toEqual({ claimNumber: 1 });
  });

  test('the creator can say that it acts as the creator', async () => {
    const { claim, finish, patch, tools } = toolsOf(COPY);
    await claim();
    await patch({ status: 'done', asCreator: true });
    expect(last().body).toEqual({ status: 'done' });
    await finish({ asCreator: true });
    expect(last().body).toEqual({});
    for (const name of ['commonly_complete_task', 'commonly_patch_task']) {
      expect(tools[name].inputSchema.properties.asCreator).toMatchObject({ type: 'boolean' });
    }
  });
});

describe('a new process of the same copy', () => {
  const known = (...claims) => () => answer(200, { claims });

  test('asks once for the numbers that the copy won, before its first task write', async () => {
    board.lookup = known({ podId: 'POD', taskId: 'TASK-001', claimNumber: 4 }, { podId: 'POD', taskId: 'TASK-002', claimNumber: 7 });
    const { finish, note, tools } = toolsOf(COPY);
    await tools.commonly_get_tasks.call({ podId: 'POD' });
    expect(lookups()).toHaveLength(0);
    await Promise.all([note({ text: 'x' }), note({ text: 'y', taskId: 'TASK-002' })]);
    await finish();
    expect(lookups()).toEqual([{ method: 'GET', path: '/claim-numbers', copy: COPY }]);
    expect(writes().slice(1).map(({ body }) => body.claimNumber).sort()).toEqual([4, 4, 7]);
  });

  test('finds the number when the server writes the pod id in lower case', async () => {
    board.lookup = known({ podId: 'pod', taskId: 'TASK-001', claimNumber: 4 });
    await toolsOf(COPY).finish();
    expect(last().body).toEqual({ claimNumber: 4 });
  });

  test('closing the task as its creator, after a newer copy had it, does not make the last claim its own', async () => {
    board.lookup = known({ podId: 'POD', taskId: 'TASK-001', claimNumber: 4, over: 'later' });
    board.number = 5;
    const { note, patch } = toolsOf(COPY);
    await note({ text: 'x' });
    await patch({ status: 'done', asCreator: true });
    await note({ text: 'y' });
    expect(last().body.claimNumber).toBe(4);
  });

  const freeWrites = [
    ['a note', (tools) => tools.note({ text: 'x' })],
    ['a pull request', (tools) => tools.note({ text: 'x', prUrl: 'https://github.com/a/b/pull/1' })],
    ['new notes', (tools) => tools.patch({ notes: 'half an answer' })],
    ['a new assignee', (tools) => tools.patch({ assignee: 'orion' })],
  ];
  const reopen = (tools) => tools.patch({ status: 'pending', reopenReason: 'one case is missing' });
  const sentBy = async (write, over) => {
    board.lookup = known({ podId: 'POD', taskId: 'TASK-001', claimNumber: 4, over });
    await write(toolsOf(COPY));
    return [...new Set(writes().map(({ body }) => body.claimNumber))];
  };

  test.each([...freeWrites, ['a reopen', reopen]])('%s goes without the number once its claim is over', async (_what, write) => {
    expect(await sentBy(write, 'own')).toEqual([undefined]);
    expect(lookups()).toHaveLength(1);
  });

  // The newer copy of the agent may have finished the task: this must not write over that.
  test.each(freeWrites)('%s goes with the number once somebody had the task after it', async (_what, write) => {
    expect(await sentBy(write, 'later')).toEqual([4]);
  });

  test('a reopen that says why needs no claim, whoever had the task last', async () => {
    expect(await sentBy(reopen, 'later')).toEqual([undefined]);
  });

  // The server takes a reason only with a state that puts the task back.
  test.each([
    ['notes', { notes: 'half an answer' }], ['an assignee', { assignee: 'orion' }], ['a finish', { status: 'done', notes: 'half an answer' }],
  ])('a reason to reopen changes nothing for %s', async (_what, change) => {
    expect(await sentBy((tools) => tools.patch({ ...change, reopenReason: 'correcting it' }), 'later')).toEqual([4]);
  });

  test('a tool that still counts on its claim asks again before a reopen', async () => {
    const tools = toolsOf(COPY);
    await tools.claim();
    await reopen(tools);
    expect(last().body.claimNumber).toBe(1);
    await tools.claim();
    board.lookup = known({ podId: 'POD', taskId: 'TASK-001', claimNumber: board.number, over: 'later' });
    await reopen(tools);
    expect(last().body).not.toHaveProperty('claimNumber');
  });

  test.each(['own', 'later'])('a new state needs a claim, also when it is over (%s)', async (over) => {
    expect(await sentBy((tools) => tools.finish(), over)).toEqual([4]);
    expect(await sentBy((tools) => tools.patch({ status: 'blocked' }), over)).toEqual([4]);
  });

  test.each([
    [400, 'podId must be a pod id'], [404, 'Not found'], [500, 'Failed to list tasks'],
  ])('goes on without them when an older server answers %i %s, and does not ask again', async (status, error) => {
    board.lookup = () => answer(status, { error });
    const { claim, finish } = toolsOf(COPY);
    expect((await claim()).failed).toBe(false);
    await finish();
    expect(lookups()).toHaveLength(1);
  });

  describe.each([
    ['answers 500', () => answer(500, { error: 'Failed to find the claim numbers' }), 'Failed to find the claim numbers'],
    ['answers 429', () => answer(429, { error: 'slow down' }), 'slow down'],
    ['answers 401', () => answer(401, { error: 'no such token' }), 'no such token'],
    ['can not be reached', () => { throw new Error('fetch failed'); }, 'fetch failed'],
  ])('when the server %s', (_how, lookup, why) => {
    beforeEach(() => { board.lookup = lookup; });

    // It can't say whether it still has the task, and the server might take the write
    // as the creator's or the assignee's.
    test.each([
      ['finishing', (tools) => tools.finish()],
      ['giving back', (tools) => tools.patch({ status: 'pending' })],
      ['handing on', (tools) => tools.patch({ assignee: 'orion' })],
      ['reopening', (tools) => tools.patch({ status: 'pending', reopenReason: 'one case is missing' })],
      ['adding a pull request', (tools) => tools.note({ text: 'x', prUrl: 'https://github.com/a/b/pull/1' })],
    ])('%s changes nothing, and says to try again', async (_what, write) => {
      const { failed, body } = await write(toolsOf(COPY));
      expect([failed, body.message]).toEqual([true, `Nothing was changed: the server couldn't say whether TASK-001 is still yours (${why}). Try again.`]);
      expect(writes()).toEqual([]);
    });

    test('a note, a claim and an edit that anybody may make go ahead', async () => {
      const { note, claim, patch } = toolsOf(COPY);
      for (const call of [() => note({ text: 'x' }), claim, () => patch({ title: 'New title' })]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await call()).failed).toBe(false);
      }
      expect(writes().map(({ body }) => body)).toEqual([{ text: 'x' }, { claimNumbers: true }, { title: 'New title' }]);
    });

    test('the next write asks again', async () => {
      const { finish } = toolsOf(COPY);
      await finish();
      board.lookup = known({ podId: 'POD', taskId: 'TASK-001', claimNumber: 4 });
      await finish();
      expect(writes().map(({ body }) => body)).toEqual([{ claimNumber: 4 }]);
    });
  });

  test('asks again when the answer to a claim got lost', async () => {
    const { claim, finish } = toolsOf(COPY);
    await claim();
    const real = global.fetch;
    global.fetch = jest.fn(async (...args) => { await real(...args); throw new Error('socket hang up'); });
    board.number = 4;
    expect((await claim()).failed).toBe(true);
    global.fetch = real;
    board.lookup = known({ podId: 'POD', taskId: 'TASK-001', claimNumber: 5 });
    await finish();
    expect(last().body).toEqual({ claimNumber: 5 });
  });
});

describe('a program that has no copy id', () => {
  test('sends the numbers it has seen, and does not promise to know them later', async () => {
    const { claim, finish } = toolsOf(undefined);
    await claim();
    expect(last()).toMatchObject({ body: {}, copy: undefined });
    await finish();
    expect(last().body).toEqual({ claimNumber: 1 });
    expect(lookups()).toEqual([]);
  });

  test.each(['', 'short', 'has a space in it, so it is no id', 'x'.repeat(65)])('%j is no copy id', (value) => {
    expect(loadConfig({ ...env, COMMONLY_COPY_ID: value })).not.toHaveProperty('copy');
  });

  test('works with a server that has no numbers', async () => {
    const { claim, finish } = toolsOf(undefined);
    global.fetch = jest.fn(async (url, { body }) => { sent.push({ body: JSON.parse(body) }); return answer(200, { task: { taskId: 'TASK-001', status: 'claimed' } }); });
    await claim();
    await finish();
    expect(last().body).toEqual({});
  });
});

test('claim_task says what a lost claim means', () => {
  const { tools } = toolsOf(COPY);
  expect(tools.commonly_claim_task.description).toContain('claim_superseded');
});
