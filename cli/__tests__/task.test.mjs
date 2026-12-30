/**
 * `commonly task` against a fake API. The routes are the ones the commonly_* task
 * tools call, and every fake body is the shape backend/routes/tasksApi.ts sends,
 * error text included, so a failure here means the CLI and the server disagree.
 */
import { Command } from 'commander';
import {
  registerTask,
  runTaskClaim,
  runTaskClose,
  runTaskCreate,
  runTaskList,
  runTaskUpdate,
} from '../src/commands/task.js';
import { TaskRefusal, checkTaskId, checkUpdateStatus, resolveTaskToken } from '../src/lib/task.js';

const POD = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const ENV = { COMMONLY_AGENT_TOKEN: 'cm_agent_test', COMMONLY_API_URL: 'https://api.example.test' };

// `handler(method, path, body)` answers each request with { status, json }. Every request is recorded.
const fakeApi = (handler = () => ({ json: {} })) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { pathname, search } = new URL(url);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({
      method: init.method, path: pathname, search, body, auth: init.headers.Authorization, copy: init.headers['X-Commonly-Copy'],
    });
    const { status = 200, json = {} } = handler(init.method, pathname, body) || {};
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
  };
  return { fetchImpl, calls };
};

const sink = () => {
  const lines = [];
  const errors = [];
  return { lines, errors, log: (line) => lines.push(line), error: (line) => errors.push(line) };
};

const depsFor = (fetchImpl, out) => ({ env: ENV, fetchImpl, log: out.log, error: out.error });

const row = (over = {}) => ({
  taskId: 'TASK-669', title: 'gap fix', status: 'pending', priority: 'P1', assignee: 'wren', claimedByMe: false, ...over,
});

describe('task ids and status words', () => {
  test.each(['TASK-669', 'task-669', '669'])('%s names TASK-669', (input) => {
    expect(checkTaskId(input)).toBe('TASK-669');
  });

  test.each([
    ['1', 'TASK-001'],
    ['001', 'TASK-001'],
    ['task-7', 'TASK-007'],
    ['706', 'TASK-706'],
  ])('%s names %s, padded as the server stores it', (input, expected) => {
    expect(checkTaskId(input)).toBe(expected);
  });

  test('anything else is refused before a request', () => {
    expect(() => checkTaskId('TASK-')).toThrow(TaskRefusal);
    expect(() => checkTaskId('wren/669')).toThrow(TaskRefusal);
  });

  test('update takes only pending or blocked; claim and close have their own verbs', () => {
    expect(checkUpdateStatus('Blocked')).toBe('blocked');
    expect(checkUpdateStatus('pending')).toBe('pending');
    expect(() => checkUpdateStatus('claimed')).toThrow(/commonly task claim/);
    expect(() => checkUpdateStatus('done')).toThrow(/commonly task close/);
  });
});

describe('identity', () => {
  test('the token comes from the agent env var, and the saved login is never read', () => {
    expect(resolveTaskToken({}, ENV)).toBe('cm_agent_test');
    expect(() => resolveTaskToken({}, { COMMONLY_TOKEN: 'operator-login' })).toThrow(/no token/);
  });
});

describe('list', () => {
  test('reads the board with the status filter and prints one line per row', async () => {
    const api = fakeApi(() => ({
      json: { tasks: [row(), row({ taskId: 'TASK-670', status: 'claimed', claimedByMe: true })] },
    }));
    const out = sink();
    const code = await runTaskList({ pod: POD, status: 'pending,claimed' }, depsFor(api.fetchImpl, out));

    expect(code).toBe(0);
    expect(api.calls[0]).toMatchObject({ method: 'GET', path: `/api/v1/tasks/${POD}`, auth: 'Bearer cm_agent_test' });
    expect(api.calls[0].search).toBe('?status=pending%2Cclaimed');
    expect(out.lines).toHaveLength(2);
    expect(out.lines[0]).toBe('TASK-669  pending  P1  wren  gap fix');
  });

  test('--mine keeps only the rows this identity holds', async () => {
    const api = fakeApi(() => ({
      json: { tasks: [row(), row({ taskId: 'TASK-670', status: 'claimed', claimedByMe: true })] },
    }));
    const out = sink();
    await runTaskList({ pod: POD, mine: true }, depsFor(api.fetchImpl, out));

    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toMatch(/^TASK-670  claimed/);
  });

  test('--json prints the rows as JSON for agents', async () => {
    const api = fakeApi(() => ({ json: { tasks: [row()] } }));
    const out = sink();
    await runTaskList({ pod: POD, json: true }, depsFor(api.fetchImpl, out));

    expect(JSON.parse(out.lines[0])).toEqual([row()]);
  });
});

describe('create', () => {
  test('creates the row, then sets its notes in a second request', async () => {
    const api = fakeApi((method) => (method === 'POST'
      ? { status: 201, json: { task: row({ taskId: 'TASK-690' }) } }
      : { json: { task: row({ taskId: 'TASK-690', notes: 'Repro in staging' }) } }));
    const out = sink();
    const code = await runTaskCreate(
      { pod: POD, title: 'Fix the board', priority: 'p1', notes: 'Repro in staging' },
      depsFor(api.fetchImpl, out),
    );

    expect(code).toBe(0);
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', `/api/v1/tasks/${POD}`],
      ['PATCH', `/api/v1/tasks/${POD}/TASK-690`],
    ]);
    expect(api.calls[0].body).toEqual({ title: 'Fix the board', priority: 'P1' });
    expect(api.calls[1].body).toEqual({ notes: 'Repro in staging' });
  });

  test('without --notes it is one request', async () => {
    const api = fakeApi(() => ({ status: 201, json: { task: row({ taskId: 'TASK-691' }) } }));
    const out = sink();
    await runTaskCreate({ pod: POD, title: 'Plain row' }, depsFor(api.fetchImpl, out));

    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].body).toEqual({ title: 'Plain row' });
  });

  test('a failed notes write says the row exists, so nobody retries the create into a twin', async () => {
    const api = fakeApi((method) => (method === 'POST'
      ? { status: 201, json: { task: row({ taskId: 'TASK-692' }) } }
      : { status: 500, json: { error: 'database unavailable' } }));
    const out = sink();
    const code = await runTaskCreate({ pod: POD, title: 'x', notes: 'n' }, depsFor(api.fetchImpl, out));

    expect(code).toBe(1);
    expect(out.errors).toEqual([
      'Created TASK-692, but --notes did not save. Failed (HTTP 500): database unavailable',
    ]);
  });
});

describe('claim', () => {
  test('takes the lease with a POST to /claim', async () => {
    const api = fakeApi(() => ({ json: { task: row({ status: 'claimed', claimedByMe: true }) } }));
    const out = sink();
    const code = await runTaskClaim('669', { pod: POD }, depsFor(api.fetchImpl, out));

    expect(code).toBe(0);
    expect(api.calls[0]).toMatchObject({ method: 'POST', path: `/api/v1/tasks/${POD}/TASK-669/claim`, body: {} });
  });

  test('--continue-anyway is sent as the body flag the route reads', async () => {
    const api = fakeApi(() => ({ json: { task: row({ status: 'claimed' }) } }));
    await runTaskClaim('TASK-669', { pod: POD, continueAnyway: true }, depsFor(api.fetchImpl, sink()));

    expect(api.calls[0].body).toEqual({ continueAnyway: true });
  });

  test('--ignore-dependency is sent as the body flag the route reads (F822)', async () => {
    const api = fakeApi(() => ({ json: { task: row({ status: 'claimed' }) } }));
    await runTaskClaim('TASK-669', { pod: POD, ignoreDependency: true }, depsFor(api.fetchImpl, sink()));

    expect(api.calls[0].body).toEqual({ ignoreDependency: true });
  });

  test('a live lease held by someone else is one plain line naming the holder and the time', async () => {
    // The claim route's compare-and-set loss answers with this text (tasksApi.ts, "Task already claimed").
    const api = fakeApi(() => ({
      status: 409,
      json: {
        error: 'Task already claimed',
        claimedBy: 'alpha',
        status: 'claimed',
        claimExpiresAt: '2026-10-31T22:04:00.000Z',
      },
    }));
    const out = sink();
    const code = await runTaskClaim('669', { pod: POD }, depsFor(api.fetchImpl, out));

    expect(code).toBe(1);
    expect(out.errors).toEqual([
      'Failed (HTTP 409): Task already claimed (held by alpha, lease until 22:04Z)',
    ]);
  });

  test('an unseen-messages hold is named by its count, with the way out', async () => {
    // The hold carries code 'unseen_messages' (agentSendFreshness.ts), which is the branch the CLI takes.
    const api = fakeApi(() => ({
      status: 409,
      json: { code: 'unseen_messages', unseenCount: 3, message: 'There are 3 unseen messages.', messages: [] },
    }));
    const out = sink();
    const code = await runTaskClaim('669', { pod: POD }, depsFor(api.fetchImpl, out));

    expect(code).toBe(1);
    expect(out.errors).toEqual([
      'Failed (HTTP 409): 3 unseen messages in this pod. Read them and retry, or pass --continue-anyway to go ahead.',
    ]);
  });
});

describe('update', () => {
  test('a status change is a PATCH of that field only', async () => {
    const api = fakeApi(() => ({ json: { task: row({ status: 'blocked' }) } }));
    const out = sink();
    const code = await runTaskUpdate('669', { pod: POD, status: 'blocked' }, depsFor(api.fetchImpl, out));

    expect(code).toBe(0);
    expect(api.calls[0]).toMatchObject({ method: 'PATCH', path: `/api/v1/tasks/${POD}/TASK-669`, body: { status: 'blocked' } });
  });

  test('--reopen goes out with the status, and is refused without one', async () => {
    const api = fakeApi(() => ({ json: { task: row({ status: 'pending' }) } }));
    await runTaskUpdate('669', { pod: POD, status: 'pending', reopen: 'the tests never ran' }, depsFor(api.fetchImpl, sink()));
    expect(api.calls[0].body).toEqual({ status: 'pending', reopenReason: 'the tests never ran' });

    const out = sink();
    expect(await runTaskUpdate('669', { pod: POD, title: 'x', reopen: 'why' }, depsFor(api.fetchImpl, out))).toBe(1);
    expect(api.calls).toHaveLength(1);
    expect(out.errors[0]).toMatch(/^refusing: --reopen goes with --status/);
  });

  // F838: the task went to someone else, so asking again can't help.
  test('the answer that a peer settled the row is one line, after one request', async () => {
    const error = "You don't hold TASK-669. bee marked it done. Stop work on it, and don't send this again.";
    const api = fakeApi(() => ({ status: 409, json: { error, code: 'task_settled', status: 'done' } }));
    const out = sink();
    expect(await runTaskUpdate('669', { pod: POD, status: 'pending' }, depsFor(api.fetchImpl, out))).toBe(1);
    expect(api.calls).toHaveLength(1);
    expect(out.errors).toEqual([`Failed (HTTP 409): ${error}`]);
  });

  test('an empty --assignee is sent as an empty string, which the server stores as unassigned', async () => {
    const api = fakeApi(() => ({ json: { task: row({ assignee: null }) } }));
    await runTaskUpdate('669', { pod: POD, assignee: '' }, depsFor(api.fetchImpl, sink()));

    expect(api.calls[0].body).toEqual({ assignee: '' });
  });

  test('--note is a POST to the updates route', async () => {
    const api = fakeApi(() => ({ status: 201, json: { task: row() } }));
    await runTaskUpdate('669', { pod: POD, note: 'PR is up' }, depsFor(api.fetchImpl, sink()));

    expect(api.calls[0]).toMatchObject({ method: 'POST', path: `/api/v1/tasks/${POD}/TASK-669/updates`, body: { text: 'PR is up' } });
  });

  test('--note shows what the server says about the claim, and still succeeds', async () => {
    const message = "Your note was saved, but you don't hold TASK-669.";
    const api = fakeApi(() => ({ json: { message, task: row(), leaseRenewed: false } }));
    const out = sink();
    const code = await runTaskUpdate('669', { pod: POD, note: 'on it', json: true }, depsFor(api.fetchImpl, out));

    expect(code).toBe(0);
    expect(out.errors).toEqual([message]);
    expect(JSON.parse(out.lines[0]).taskId).toBe('TASK-669');
  });

  test('claiming through update is refused before any request', async () => {
    const api = fakeApi();
    const out = sink();
    const code = await runTaskUpdate('669', { pod: POD, status: 'claimed' }, depsFor(api.fetchImpl, out));

    expect(code).toBe(1);
    expect(api.calls).toEqual([]);
    expect(out.errors[0]).toMatch(/^refusing: --status claimed is refused/);
  });

  test('nothing to change is refused before any request', async () => {
    const api = fakeApi();
    const out = sink();
    const code = await runTaskUpdate('669', { pod: POD }, depsFor(api.fetchImpl, out));

    expect(code).toBe(1);
    expect(api.calls).toEqual([]);
    expect(out.errors[0]).toMatch(/^refusing: nothing to change/);
  });

  test('a failed note after a field change says the field did save', async () => {
    const api = fakeApi((method) => (method === 'PATCH'
      ? { json: { task: row({ title: 'Renamed' }) } }
      : { status: 500, json: { error: 'database unavailable' } }));
    const out = sink();
    const code = await runTaskUpdate(
      '669',
      { pod: POD, title: 'Renamed', note: 'context' },
      depsFor(api.fetchImpl, out),
    );

    expect(code).toBe(1);
    expect(out.errors).toEqual([
      'Updated TASK-669, but --note did not post. Failed (HTTP 500): database unavailable',
    ]);
  });
});

describe('close', () => {
  test('completes the row with the PR when one is given', async () => {
    const api = fakeApi(() => ({ json: { task: row({ status: 'done' }) } }));
    const out = sink();
    const pr = 'https://github.com/Team-Commonly/commonly/pull/3089';
    const code = await runTaskClose('669', { pod: POD, pr }, depsFor(api.fetchImpl, out));

    expect(code).toBe(0);
    expect(api.calls[0]).toMatchObject({ method: 'POST', path: `/api/v1/tasks/${POD}/TASK-669/complete`, body: { prUrl: pr } });
    expect(out.lines[0]).toBe('TASK-669  done  P1  wren  gap fix');
  });

  test('sends the result as the notes that /complete saves beside the request', async () => {
    const api = fakeApi(() => ({ json: { task: row({ status: 'done' }) } }));
    expect(await runTaskClose('669', { pod: POD, result: 'Fixed, with a test' }, depsFor(api.fetchImpl, sink()))).toBe(0);
    expect(api.calls[0].body).toEqual({ notes: 'Fixed, with a test' });

    const out = sink();
    expect(await runTaskClose('669', { pod: POD, result: ' ' }, depsFor(api.fetchImpl, out))).toBe(1);
    expect(out.errors[0]).toContain('--result');
    expect(api.calls).toHaveLength(1);
  });

  test('a seat that is neither creator nor holder gets the 409 as one plain line', async () => {
    // Complete answers with the lease helper's refusal (tasksApi.ts, leaseRefusalForWrite).
    const api = fakeApi(() => ({
      status: 409,
      json: {
        error: 'Task is claimed by another seat',
        status: 'claimed',
        claimedBy: 'alpha',
        claimExpiresAt: '2026-10-31T22:04:00.000Z',
      },
    }));
    const out = sink();
    const code = await runTaskClose('669', { pod: POD }, depsFor(api.fetchImpl, out));

    expect(code).toBe(1);
    expect(out.errors).toEqual([
      'Failed (HTTP 409): Task is claimed by another seat (held by alpha, lease until 22:04Z)',
    ]);
  });

  test('a non-member gets one plain 403 line', async () => {
    // requirePodMember's write gate answers a non-member with this text (podMembershipService.ts).
    const api = fakeApi(() => ({ status: 403, json: { error: 'Write access denied' } }));
    const out = sink();
    const code = await runTaskClose('669', { pod: POD }, depsFor(api.fetchImpl, out));

    expect(code).toBe(1);
    expect(out.errors).toEqual(['Failed (HTTP 403): Write access denied']);
    expect(out.errors[0]).not.toContain('\n');
  });
});

// F848: a claim has a number, and each change that the holder makes carries it.
describe('claim numbers', () => {
  const COPY = '3f0c8a52-7d53-4d0c-8f1a-2e1d3f4b5c6d';
  const NUMBERS = '/api/v1/tasks/claim-numbers';
  const PATH = `/api/v1/tasks/${POD}/TASK-669`;
  const URL_ = 'https://github.com/o/r/pull/1';

  // `claims` is what the server says this copy won, or the status it answers with.
  const run = async (command, opts, { claims = [], copy = COPY, answer = {} } = {}) => {
    const api = fakeApi((method, path) => {
      if (path !== NUMBERS) return { json: { task: row(answer) } };
      return Array.isArray(claims) ? { json: { claims } } : { status: claims.status, json: { error: claims.error } };
    });
    const out = sink();
    const env = copy ? { ...ENV, COMMONLY_COPY_ID: copy } : ENV;
    const code = await command('669', { pod: POD, ...opts }, { ...depsFor(api.fetchImpl, out), env });
    return { code, out, calls: api.calls, writes: api.calls.filter((call) => call.path !== NUMBERS) };
  };
  const held = [{ podId: 'b'.repeat(24), taskId: 'TASK-669', claimNumber: 9 }, { podId: POD, taskId: 'TASK-669', claimNumber: 4 }];
  const over = [{ podId: POD, taskId: 'TASK-669', claimNumber: 4, over: 'own' }];

  test('a claim says which copy it is and that this copy sends its number', async () => {
    const { calls, writes } = await run(runTaskClaim, {});
    expect(calls.map((call) => [call.method, call.path, call.copy])).toEqual([['GET', NUMBERS, COPY], ['POST', `${PATH}/claim`, COPY]]);
    expect(writes[0].body).toEqual({ claimNumbers: true });
  });

  test('a claim made again sends the number this copy already has', async () => {
    const { writes } = await run(runTaskClaim, {}, { claims: held });
    expect(writes[0].body).toEqual({ claimNumbers: true, claimNumber: 4 });
  });

  test('the pod id may be in upper case', async () => {
    const { writes } = await run(runTaskClose, { pod: POD.toUpperCase() }, { claims: held });
    expect(writes[0].body).toEqual({ claimNumber: 4 });
  });

  test('outside a wrapper nothing is asked and nothing is promised', async () => {
    for (const command of [runTaskClaim, runTaskClose]) {
      const { calls } = await run(command, {}, { copy: null });
      expect(calls).toHaveLength(1);
      expect(calls[0].copy).toBeUndefined();
      expect(calls[0].body).toEqual({});
    }
  });

  test('--claim-number is sent as it was given, without asking', async () => {
    for (const copy of [null, COPY]) {
      const { calls } = await run(runTaskClose, { claimNumber: '7' }, { copy, claims: held });
      expect(calls).toHaveLength(1);
      expect(calls[0].body).toEqual({ claimNumber: 7 });
    }
  });

  test.each(['0', '-1', '1.5', 'four', ''])('--claim-number %j is refused before any request', async (claimNumber) => {
    const { code, calls, out } = await run(runTaskClose, { claimNumber });
    expect(code).not.toBe(0);
    expect(calls).toHaveLength(0);
    expect(out.errors.join(' ')).toMatch(/--claim-number must be the number/);
  });

  test.each([
    ['close', runTaskClose, { pr: URL_ }, { prUrl: URL_, claimNumber: 4 }],
    ['a status change', runTaskUpdate, { status: 'blocked' }, { status: 'blocked', claimNumber: 4 }],
    ['handing the row on', runTaskUpdate, { assignee: 'nova' }, { assignee: 'nova', claimNumber: 4 }],
    ['a note', runTaskUpdate, { note: 'half done' }, { text: 'half done', claimNumber: 4 }],
  ])('%s carries the number this copy holds', async (_, command, opts, body) => {
    const { code, writes } = await run(command, opts, { claims: held });
    expect(code).toBe(0);
    expect(writes.map((call) => call.body)).toEqual([body]);
  });

  test('a change that anybody may make asks for no number', async () => {
    const { calls } = await run(runTaskUpdate, { title: 'Clearer title' }, { claims: held });
    expect(calls.map((call) => call.body)).toEqual([{ title: 'Clearer title' }]);
  });

  test('after the claim is over, only the changes that need one still carry the number', async () => {
    const sent = async (command, opts) => (await run(command, opts, { claims: over })).writes.map((call) => call.body);
    expect(await sent(runTaskUpdate, { note: 'one more thing' })).toEqual([{ text: 'one more thing' }]);
    expect(await sent(runTaskUpdate, { assignee: 'nova' })).toEqual([{ assignee: 'nova' }]);
    expect(await sent(runTaskUpdate, { status: 'pending', reopen: 'the fix broke' })).toEqual([{ status: 'pending', reopenReason: 'the fix broke' }]);
    expect(await sent(runTaskUpdate, { status: 'blocked' })).toEqual([{ status: 'blocked', claimNumber: 4 }]);
    expect(await sent(runTaskClose, {})).toEqual([{ claimNumber: 4 }]);
  });

  // The newer copy of the agent may have finished the row: this must not write over that.
  test('after somebody else had the row, only a reopen that says why goes without the number', async () => {
    const claims = [{ ...over[0], over: 'later' }];
    const sent = async (opts) => (await run(runTaskUpdate, opts, { claims })).writes.map((call) => call.body);
    expect(await sent({ note: 'one more thing' })).toEqual([{ text: 'one more thing', claimNumber: 4 }]);
    expect(await sent({ assignee: 'nova' })).toEqual([{ assignee: 'nova', claimNumber: 4 }]);
    expect(await sent({ status: 'blocked' })).toEqual([{ status: 'blocked', claimNumber: 4 }]);
    expect(await sent({ status: 'pending', reopen: 'the fix broke' })).toEqual([{ status: 'pending', reopenReason: 'the fix broke' }]);
  });

  test('a note after the row was given back goes without the number', async () => {
    const back = await run(runTaskUpdate, { status: 'pending', note: 'waiting for the key' }, { claims: held });
    expect(back.writes.map((call) => call.body)).toEqual([{ status: 'pending', claimNumber: 4 }, { text: 'waiting for the key' }]);
    const handed = await run(runTaskUpdate, { assignee: 'nova', note: 'yours now' }, { claims: held, answer: { status: 'pending' } });
    expect(handed.writes.map((call) => call.body)).toEqual([{ assignee: 'nova', claimNumber: 4 }, { text: 'yours now' }]);
  });

  test('--as-creator is a choice of its own: no number, and none is looked up', async () => {
    const closed = await run(runTaskClose, { asCreator: true }, { claims: held });
    expect(closed.calls.map((call) => call.body)).toEqual([{}]);
    const blocked = await run(runTaskUpdate, { status: 'blocked', asCreator: true }, { claims: held });
    expect(blocked.calls.map((call) => call.body)).toEqual([{ status: 'blocked' }]);
  });

  test('a refused number is never dropped for a second try', async () => {
    const text = 'TASK-669 has a newer claim. Stop working on it.';
    const api = fakeApi((method, path) => (path === NUMBERS ? { json: { claims: held } } : { status: 409, json: { error: text, code: 'claim_superseded' } }));
    const out = sink();
    const code = await runTaskClose('669', { pod: POD }, { ...depsFor(api.fetchImpl, out), env: { ...ENV, COMMONLY_COPY_ID: COPY } });
    expect(code).not.toBe(0);
    expect(api.calls.filter((call) => call.path !== NUMBERS)).toHaveLength(1);
    expect(out.errors.join(' ')).toContain(text);
  });

  test.each([
    [400, 'podId must be a pod id'], [404, 'Not found'], [500, 'Failed to list tasks'],
  ])('an older server, which answers the lookup with %i %s, still gets the change', async (status, error) => {
    const { code, writes } = await run(runTaskClose, {}, { claims: { status, error } });
    expect(code).toBe(0);
    expect(writes.map((call) => call.body)).toEqual([{}]);
  });

  // Without the number the server might take the change as the creator's or the assignee's.
  describe.each([[401, 'no such token'], [429, 'slow down'], [500, 'Failed to find the claim numbers']])('a lookup that failed with %i', (status, error) => {
    const claims = { status, error };

    test.each([
      ['close', runTaskClose, {}],
      ['a status change', runTaskUpdate, { status: 'blocked' }],
      ['handing the row on', runTaskUpdate, { assignee: 'nova', note: 'yours now' }],
    ])('stops %s, and says to try again', async (_, command, opts) => {
      const { code, writes, out } = await run(command, opts, { claims });
      expect(code).not.toBe(0);
      expect(writes).toEqual([]);
      expect(out.errors.join(' ')).toContain(`Nothing was changed: the server couldn't say whether TASK-669 is still yours (${error}). Try again.`);
    });

    test('lets a claim and a note through', async () => {
      const claimed = await run(runTaskClaim, {}, { claims });
      expect([claimed.code, claimed.writes[0].body]).toEqual([0, { claimNumbers: true }]);
      const noted = await run(runTaskUpdate, { note: 'half done' }, { claims });
      expect([noted.code, noted.writes[0].body]).toEqual([0, { text: 'half done' }]);
    });
  });

  test('a lookup that never got an answer stops the change', async () => {
    const urls = [];
    const fetchImpl = async (url) => { urls.push(new URL(url).pathname); throw new Error('socket hang up'); };
    const out = sink();
    const code = await runTaskClose('669', { pod: POD }, { ...depsFor(fetchImpl, out), env: { ...ENV, COMMONLY_COPY_ID: COPY } });
    expect(code).not.toBe(0);
    expect(new Set(urls)).toEqual(new Set([NUMBERS]));
  });

  test('a change that is refused because the claim is over still leaves the note', async () => {
    const text = 'Your claim on TASK-669 is over.';
    const api = fakeApi((method, path) => {
      if (path === NUMBERS) return { json: { claims: held } };
      return method === 'PATCH' ? { status: 409, json: { error: text, code: 'claim_superseded' } } : { json: { task: row(), message: `Your note was saved, but your claim on TASK-669 is over.` } };
    });
    const out = sink();
    const code = await runTaskUpdate('669', { pod: POD, status: 'blocked', note: 'half done' }, { ...depsFor(api.fetchImpl, out), env: { ...ENV, COMMONLY_COPY_ID: COPY } });
    expect(code).not.toBe(0);
    expect(api.calls.slice(1).map((call) => [call.method, call.body])).toEqual([
      ['PATCH', { status: 'blocked', claimNumber: 4 }], ['POST', { text: 'half done', claimNumber: 4 }],
    ]);
    expect(out.errors.join(' ')).toContain('Your note was saved, but');
    expect(out.errors.join(' ')).toContain(`Failed (HTTP 409): ${text}`);
  });
});

describe('registration', () => {
  test('wires the five subcommands, each with a required --pod', () => {
    const program = new Command();
    program.exitOverride();
    registerTask(program);
    const task = program.commands.find((c) => c.name() === 'task');

    expect(task.commands.map((c) => c.name())).toEqual(['list', 'create', 'claim', 'update', 'close']);
    for (const sub of task.commands) {
      expect(sub.options.some((o) => o.long === '--pod' && o.mandatory)).toBe(true);
    }
  });

  test('claim takes --ignore-dependency (F822)', () => {
    const program = new Command();
    registerTask(program);
    const claim = program.commands.find((c) => c.name() === 'task').commands.find((c) => c.name() === 'claim');
    claim.parseOptions(['--ignore-dependency']);
    expect(claim.opts().ignoreDependency).toBe(true);
  });

  test.each(['claim', 'update', 'close'])('%s takes --claim-number (F848)', (name) => {
    const program = new Command();
    registerTask(program);
    const sub = program.commands.find((c) => c.name() === 'task').commands.find((c) => c.name() === name);
    sub.parseOptions(['--claim-number', '4', ...(name === 'claim' ? [] : ['--as-creator'])]);
    expect(sub.opts().claimNumber).toBe('4');
    expect(sub.opts().asCreator).toBe(name === 'claim' ? undefined : true);
  });
});
