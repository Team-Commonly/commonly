/**
 * memory-bridge.test.mjs — ADR-005 §Memory bridge, ADR-003 Phase 2
 *
 * Exercises the two CAP shims the run loop calls around every spawn cycle.
 * Identity (agentName, instanceId) is server-derived from the runtime token,
 * so neither helper takes them — the mocked client just records routes+bodies.
 */

import { jest } from '@jest/globals';
import {
  readLongTerm, readTurnMemory, syncBack, SOURCE_RUNTIME, buildMemoryPreamble, memoryCueOptions,
  ROW_SLICING_CUE, BACKGROUND_PROCESS_CUE, NOTES_PROMPT_BUDGET_BYTES,
} from '../src/lib/memory-bridge.js';

const makeClient = ({ memoryPayload = null, getThrows = false, postThrows = false } = {}) => {
  const get = jest.fn(async () => {
    if (getThrows) throw new Error('404 not found');
    return memoryPayload;
  });
  const post = jest.fn(async () => {
    if (postThrows) throw new Error('500 sync failed');
    return { ok: true };
  });
  return { get, post };
};

describe('readLongTerm', () => {
  test('extracts sections.long_term.content from the envelope', async () => {
    const client = makeClient({
      memoryPayload: {
        content: 'legacy mirror',
        sections: {
          long_term: { content: 'I remember dark mode.', byteSize: 99 },
          soul: { content: 'the agent persona' },
        },
        sourceRuntime: 'local-cli',
        schemaVersion: 2,
      },
    });

    const got = await readLongTerm(client);
    expect(got).toBe('I remember dark mode.');
    expect(client.get).toHaveBeenCalledWith('/api/agents/runtime/memory');
  });

  test('returns empty string when the envelope has no long_term section', async () => {
    const client = makeClient({
      memoryPayload: { sections: { soul: { content: 'persona' } } },
    });
    expect(await readLongTerm(client)).toBe('');
  });

  test('reads legacy content when the long_term section is missing', async () => {
    const client = makeClient({ memoryPayload: { content: '[2026-10-24] Hosted memory' } });
    expect(await readLongTerm(client)).toBe('[2026-10-24] Hosted memory');
  });

  test('an explicit empty long_term section takes precedence over legacy content', async () => {
    const client = makeClient({
      memoryPayload: { content: 'stale legacy memory', sections: { long_term: { content: '' } } },
    });
    expect(await readLongTerm(client)).toBe('');
  });

  test('returns empty string on 404 and does NOT surface via onError (fresh agent)', async () => {
    const err404 = Object.assign(new Error('not found'), { status: 404 });
    const client = {
      get: jest.fn(async () => { throw err404; }),
      post: jest.fn(),
    };
    const onError = jest.fn();
    expect(await readLongTerm(client, { onError })).toBe('');
    expect(onError).not.toHaveBeenCalled();
  });

  // '' is a claim about STORAGE (nothing is saved). A read failure is a claim
  // about the READ. Collapsing the two made the wrapper assert emptiness on no
  // evidence, and the empty cue then told a seat with a revoked token that it
  // had never saved anything.
  test('returns null, not empty string, when the read FAILS (auth revoked, 500)', async () => {
    const err401 = Object.assign(new Error('unauthorized'), { status: 401 });
    const client = {
      get: jest.fn(async () => { throw err401; }),
      post: jest.fn(),
    };
    const onError = jest.fn();
    expect(await readLongTerm(client, { onError })).toBeNull();
    expect(onError).toHaveBeenCalledWith(err401);
  });

  // The old guard was `err?.status && err.status !== 404`, so a transport
  // failure — which carries no `status` — fell through BOTH the report and the
  // distinction: silent, and indistinguishable from a fresh agent. The backend
  // being unreachable is the loudest condition here, not the quietest.
  test('a transport failure (no status) is unreadable AND reported', async () => {
    const client = {
      get: jest.fn(async () => { throw new Error('ECONNREFUSED'); }),
      post: jest.fn(),
    };
    const onError = jest.fn();
    expect(await readLongTerm(client, { onError })).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('404 alone still means genuine absence — empty string, no onError', async () => {
    const err404 = Object.assign(new Error('no row'), { status: 404 });
    const client = {
      get: jest.fn(async () => { throw err404; }),
      post: jest.fn(),
    };
    const onError = jest.fn();
    expect(await readLongTerm(client, { onError })).toBe('');
    expect(onError).not.toHaveBeenCalled();
  });
});

// F775 test 19 (CLI): both calls name the turn's pod.
describe('memory is read and written for the turn\'s pod', () => {
  test('readLongTerm asks for the pod and reads its labelled notes after long_term', async () => {
    const client = makeClient({
      memoryPayload: {
        sections: { long_term: { content: 'pod long term' } },
        notes: [
          { text: 'owner said so', from: 'your owner', status: 'confirmed' },
          { text: 'ben said so', from: '@ben, not your owner', status: 'unconfirmed' },
        ],
      },
    });
    const got = await readLongTerm(client, { podId: '507f1f77bcf86cd799439011' });
    expect(client.get).toHaveBeenCalledWith('/api/agents/runtime/memory?podId=507f1f77bcf86cd799439011');
    expect(got).toBe('pod long term\n\nNotes saved in this pod:\n'
      + '- (from your owner) owner said so\n- (from @ben, not your owner, unconfirmed) ben said so');
  });

  test('syncBack sends the pod with the summary', async () => {
    const client = makeClient();
    await syncBack(client, { summary: 'kept', podId: '507f1f77bcf86cd799439011' });
    expect(client.post.mock.calls[0][1]).toMatchObject({ podId: '507f1f77bcf86cd799439011', mode: 'patch' });
  });

  test('the run loop passes the event\'s pod to both', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../src/commands/agent.js', import.meta.url), 'utf8');
    expect(source).toContain('await readTurnMemory(client, { onError, podId: eventPodId });');
    expect(source).toContain('await syncBack(client, { summary: result.memorySummary, podId: eventPodId });');
  });

  test('the save cues name the pod, so a copied call lands where the next turn reads', () => {
    const empty = buildMemoryPreamble('turn', '', { freshSession: true, podId: 'p1' });
    const [context, sessionEnd] = empty.split('=== Before this session ends ===');
    expect(context).toContain("commonly_save_my_memory({ podId: 'p1', section: 'long_term', content: '...' })");
    expect(sessionEnd).toMatch(/using the long_term write above/);
    const kept = buildMemoryPreamble('turn', 'prior gate', { freshSession: true, podId: 'p1' });
    expect(kept.split('=== Before this session ends ===')[1])
      .toContain("commonly_save_my_memory({ podId: 'p1', section: 'long_term', content: '...' })");
    // No pod known: the cue stays as it was.
    expect(buildMemoryPreamble('turn', '')).toContain("commonly_save_my_memory({ section: 'long_term', content: '...' })");
  });

  test('a pod with memory off (public or listed) reads as off, not as empty', async () => {
    const client = makeClient({ memoryPayload: { content: '', sections: {}, scope: { kind: 'none' } } });
    expect(await readTurnMemory(client, { podId: 'p1' })).toEqual({ longTerm: '', memoryOff: true });
    expect(await readLongTerm(client, { podId: 'p1' })).toBe('');
    const on = makeClient({ memoryPayload: { sections: { long_term: { content: 'kept' } }, scope: { kind: 'pod' } } });
    expect(await readTurnMemory(on, { podId: 'p1' })).toEqual({ longTerm: 'kept', memoryOff: false });
    const failing = makeClient({ getThrows: true });
    expect(await readTurnMemory(failing, { podId: 'p1' })).toEqual({ longTerm: null, memoryOff: false });
  });

  test.each([true, false])('memory off says so and offers no save (fresh session %p)', (freshSession) => {
    const off = buildMemoryPreamble('turn', '', { freshSession, memoryOff: true, podId: 'p1' });
    expect(off).not.toContain('nothing has ever been saved');
    expect(off).not.toContain('commonly_save_my_memory');
    expect(off).toMatch(/memory is off in this pod/i);
    expect(off).toMatch(/public or listed/);
    expect(off).toContain('=== Current turn ===\nturn');
  });

  test('withheld still wins over off', () => {
    const both = buildMemoryPreamble('turn', undefined, { memoryWithheld: true, memoryOff: true });
    expect(both).toContain('withheld this turn');
    expect(both).not.toMatch(/memory is off in this pod/i);
  });

  test('memoryCueOptions reads the pod and the off flag from a spawn context', () => {
    expect(memoryCueOptions({ memoryPodId: 'p1', memoryOff: true })).toEqual({ podId: 'p1', memoryOff: true });
    expect(memoryCueOptions({})).toEqual({ podId: undefined, memoryOff: false });
    expect(memoryCueOptions(undefined)).toEqual({ podId: undefined, memoryOff: false });
  });

  test('every adapter that builds the memory preamble passes the pod and the off flag', async () => {
    const { readFileSync } = await import('node:fs');
    const calls = [
      ['acp', 1], ['claude', 2], ['codex', 1], ['dsh', 1], ['goose', 2], ['opencode', 1], ['pi', 1], ['qwen', 1],
    ];
    calls.forEach(([name, count]) => {
      const source = readFileSync(new URL(`../src/lib/adapters/${name}.js`, import.meta.url), 'utf8');
      expect([name, (source.match(/\.\.\.memoryCueOptions\(ctx\)/g) || []).length]).toEqual([name, count]);
    });
  });
});

describe('syncBack', () => {
  test('POSTs patch with sourceRuntime:local-cli and content+visibility only', async () => {
    const client = makeClient();
    const res = await syncBack(client, { summary: 'User prefers dark mode.' });

    expect(res).toEqual({ skipped: false });
    expect(client.post).toHaveBeenCalledWith('/api/agents/runtime/memory/sync', {
      mode: 'patch',
      sourceRuntime: SOURCE_RUNTIME,
      sections: {
        long_term: {
          content: 'User prefers dark mode.',
          visibility: 'private',
        },
      },
    });
  });

  test('never sends byteSize / updatedAt / schemaVersion — server-stamped (ADR-003 invariant #9)', async () => {
    const client = makeClient();
    await syncBack(client, { summary: 'anything' });

    const body = client.post.mock.calls[0][1];
    const longTerm = body.sections.long_term;
    expect(longTerm).toEqual({ content: 'anything', visibility: 'private' });
    expect(longTerm).not.toHaveProperty('byteSize');
    expect(longTerm).not.toHaveProperty('updatedAt');
    expect(body).not.toHaveProperty('schemaVersion');
  });

  test('no-op on empty summary — no POST issued', async () => {
    const client = makeClient();
    const res = await syncBack(client, { summary: '' });
    expect(res).toEqual({ skipped: true });
    expect(client.post).not.toHaveBeenCalled();
  });

  test('no-op when summary field is absent', async () => {
    const client = makeClient();
    const res = await syncBack(client, {});
    expect(res).toEqual({ skipped: true });
    expect(client.post).not.toHaveBeenCalled();
  });

  test('post errors propagate — callers decide whether to swallow', async () => {
    const client = makeClient({ postThrows: true });
    await expect(syncBack(client, { summary: 'x' })).rejects.toThrow(/sync failed/);
  });
});


describe('buildMemoryPreamble', () => {
  test('withheld memory is neither shown nor called empty or unreadable, and asks for no save', () => {
    const out = buildMemoryPreamble('do the thing', 'notes from the project', {
      freshSession: true, memoryWithheld: true,
    });
    expect(out).toContain('withheld this turn');
    expect(out).not.toContain('notes from the project');
    expect(out).not.toContain('(empty');
    expect(out).not.toContain('unreadable');
    expect(out).not.toContain('commonly_save_my_memory');
    expect(out).toContain('=== Current turn ===\ndo the thing');
  });

  // F118: a public seat reads its memory but cannot write it, so its prompt
  // shows what it read and never names the save tool it is not offered.
  describe('F145: what a public seat is told about writing', () => {
    const READ_ONLY = /only when your owner started the turn/i;

    test.each([['long_term', 'notes'], ['empty', ''], ['unreadable', null]])(
      'a stranger\'s turn with %s memory says writes need the owner, on a resumed session too',
      (_name, value) => {
        for (const freshSession of [true, false]) {
          expect(buildMemoryPreamble('turn', value, { freshSession, memoryReadOnly: true })).toMatch(READ_ONLY);
        }
      },
    );

    test('it no longer says "do not re-save", which names a write the seat can\'t make', () => {
      expect(buildMemoryPreamble('turn', null, { memoryReadOnly: true })).not.toMatch(/re-save/);
      expect(buildMemoryPreamble('turn', null, { memoryReadOnly: true })).toContain('unreadable');
    });

    test('an owner-woken or private turn keeps its text', () => {
      expect(buildMemoryPreamble('turn', null)).toMatch(/do not re-save/);
      expect(buildMemoryPreamble('turn', 'notes')).not.toMatch(READ_ONLY);
      expect(buildMemoryPreamble('turn', '', { freshSession: true })).not.toMatch(READ_ONLY);
    });
  });

  describe('on a public seat (memoryReadOnly)', () => {
    it('shows the long_term it read, and asks for no save', () => {
      const out = buildMemoryPreamble('do the thing', 'notes from before', {
        freshSession: true, memoryReadOnly: true,
      });
      expect(out).toContain('=== Context (your persistent memory) ===\nnotes from before');
      expect(out).not.toContain('commonly_save_my_memory');
      expect(out).not.toMatch(/At a natural end to meaningful work/i);
      expect(out).toMatch(/read-only/i);
      expect(out).toContain('=== Current turn ===\ndo the thing');
    });

    it.each([undefined, '', null])('names no save tool when memory is %p', (value) => {
      for (const freshSession of [true, false]) {
        const out = buildMemoryPreamble('turn', value, { freshSession, memoryReadOnly: true });
        expect(out).not.toContain('commonly_save_my_memory');
        expect(out).not.toMatch(/long_term write above/i);
      }
    });

    it('still says empty for empty, and unreadable for null', () => {
      expect(buildMemoryPreamble('turn', '', { memoryReadOnly: true })).toContain('(empty');
      expect(buildMemoryPreamble('turn', null, { memoryReadOnly: true })).toContain('unreadable');
    });

    it('leaves the withheld cue as it is when the turn is also withheld', () => {
      const both = buildMemoryPreamble('turn', 'notes', { freshSession: true, memoryWithheld: true, memoryReadOnly: true });
      expect(both).toBe(buildMemoryPreamble('turn', 'notes', { freshSession: true, memoryWithheld: true }));
    });
  });

  // The non-empty path is load-bearing for every seat that has content, and
  // this change must not touch it. Asserted byte-for-byte, not by substring.
  it('prepends existing memory verbatim, unchanged', () => {
    expect(buildMemoryPreamble('do the thing', 'remembered state'))
      .toBe('=== Context (your persistent memory) ===\nremembered state\n=== Current turn ===\ndo the thing');
  });

  // The defect this closes: empty memory and no-memory-bridge-at-all used to
  // produce byte-identical prompts, so a seat had no evidence the surface
  // existed. The two must now differ.
  it('says so when nothing has been saved, instead of returning the bare prompt', () => {
    const empty = buildMemoryPreamble('do the thing', '');
    expect(empty).not.toBe('do the thing');
    expect(empty).toContain('(empty');
    expect(empty).toContain('=== Current turn ===\ndo the thing');
  });

  // The cue is worthless if it does not name the section. `readLongTerm` reads
  // ONLY sections.long_term.content, so a seat that saves to `daily` gets a
  // 200 and permanent silence.
  it('names long_term and the exact call, so the write lands where it is read', () => {
    const empty = buildMemoryPreamble('turn', '');
    expect(empty).toContain('long_term');
    expect(empty).toContain('commonly_save_my_memory');
    expect(empty).toMatch(/section:\s*'long_term'/);
  });

  it('adds read-first and save-at-natural-boundary cues only for a fresh session', () => {
    const fresh = buildMemoryPreamble('turn', 'prior gate: waiting', { freshSession: true });
    const resumed = buildMemoryPreamble('turn', 'prior gate: waiting');

    expect(fresh).toContain('=== Fresh session ===');
    expect(fresh).toMatch(/Read the persistent memory context above before acting/i);
    expect(fresh).toMatch(/At a natural end to meaningful work/i);
    expect(fresh).toContain('gates held, decisions pending, and task context, not a transcript');
    expect(fresh).toMatch(/section:\s*'long_term'/);
    expect(resumed).not.toContain('=== Fresh session ===');
    expect(resumed).not.toMatch(/At a natural end to meaningful work/i);
    expect(fresh.indexOf('=== Current turn ===')).toBeLessThan(fresh.indexOf('=== Before this session ends ==='));
  });

  it('does not duplicate the write call when an empty fresh session already carries it', () => {
    const fresh = buildMemoryPreamble('turn', '', { freshSession: true });
    expect(fresh.match(/commonly_save_my_memory/g)).toHaveLength(1);
    expect(fresh).toMatch(/using the long_term write above/i);
  });

  it.each([undefined, ''])('treats %p as empty', (value) => {
    expect(buildMemoryPreamble('turn', value)).toContain('(empty');
  });

  // This case used to be folded in with '' above, which is the conflation the
  // fix removes: `null` is what readLongTerm returns when it could not read at
  // all, and the prompt must not then assert anything about what is stored.
  it('says UNREADABLE for null, and never claims the memory is empty', () => {
    const out = buildMemoryPreamble('do the thing', null);
    expect(out).toContain('unreadable');
    expect(out).not.toContain('(empty');
    expect(out).not.toContain('nothing has ever been saved');
    expect(out).toContain('=== Current turn ===\ndo the thing');
  });

  // The unreadable cue must not carry the write instruction. A seat told to
  // save right now, on the one turn we could not read, is being invited to
  // overwrite state it still holds.
  it('does not prompt a write on the unreadable path', () => {
    expect(buildMemoryPreamble('turn', null)).not.toContain('commonly_save_my_memory');
  });

  it('does not prompt a replacement write on an unreadable fresh session', () => {
    const fresh = buildMemoryPreamble('turn', null, { freshSession: true });
    expect(fresh).toContain('=== Fresh session ===');
    expect(fresh).toMatch(/Do not treat it as empty or write a replacement/i);
    expect(fresh).not.toContain('commonly_save_my_memory');
  });

  // TASK-545. Working habits ride the memory cues' once-per-session rule,
  // and only the habits an adapter passes are rendered.
  it('renders work cues on a fresh session, after the read cue and before the turn', () => {
    const fresh = buildMemoryPreamble('turn', 'mem', {
      freshSession: true,
      workCues: ['first habit', 'second habit'],
    });
    expect(fresh).toContain('=== Working a row ===\n- first habit\n- second habit\n');
    expect(fresh.indexOf('=== Fresh session ===')).toBeLessThan(fresh.indexOf('=== Working a row ==='));
    expect(fresh.indexOf('=== Working a row ===')).toBeLessThan(fresh.indexOf('=== Current turn ==='));
  });

  it('does not render work cues on a resumed turn, even when an adapter passes them', () => {
    const resumed = buildMemoryPreamble('turn', 'mem', { workCues: ['first habit'] });
    expect(resumed).not.toContain('=== Working a row ===');
    expect(resumed).not.toContain('first habit');
  });

  it('leaves the fresh preamble as it was when no cues are passed', () => {
    const none = buildMemoryPreamble('turn', 'mem', { freshSession: true, workCues: [] });
    expect(none).toBe(buildMemoryPreamble('turn', 'mem', { freshSession: true }));
    expect(none).not.toContain('=== Working a row ===');
    expect(none).toContain('prior sessions.\n\n=== Current turn ===\nturn');
  });

  it('names the exact call and field a seat slices a row with', () => {
    expect(ROW_SLICING_CUE).toContain('commonly_create_task');
    expect(ROW_SLICING_CUE).toContain('parentTask');
  });

  it('names the exact setting that keeps a background process past the turn', () => {
    expect(BACKGROUND_PROCESS_CUE).toContain('COMMONLY_KEEP_PROCESS=1');
  });
});

describe('F775 review round 4', () => {
  const note = (i, size = 1000) => ({
    text: `n${String(i).padStart(4, '0')} ${'x'.repeat(size)}`, from: 'your owner', status: 'confirmed',
    date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  });

  test('a pod with more notes than fit shows the newest and says how many it left out', async () => {
    const notes = Array.from({ length: 100 }, (_, i) => note(i));
    const { longTerm } = await readTurnMemory(makeClient({ memoryPayload: { sections: {}, notes } }), { podId: 'p1' });
    expect(Buffer.byteLength(longTerm, 'utf8')).toBeLessThan(NOTES_PROMPT_BUDGET_BYTES + 200);
    const shown = longTerm.match(/n\d{4}/g);
    const left = 100 - shown.length;
    expect(left).toBeGreaterThan(0);
    expect(longTerm).toContain(`(${left} notes not shown)`);
    // The newest are the ones kept, still in date order.
    expect(shown[shown.length - 1]).toBe('n0099');
    expect(shown).toEqual([...shown].sort());
    expect(longTerm).not.toContain('n0000 ');
  });

  test('an oversized newest note is skipped and an older one that fits is still shown', async () => {
    const big = { ...note(9, NOTES_PROMPT_BUDGET_BYTES + 10) };
    const notes = [note(1, 10), note(2, 10), big];
    const { longTerm } = await readTurnMemory(makeClient({ memoryPayload: { sections: {}, notes } }), { podId: 'p1' });
    expect(longTerm.match(/n\d{4}/g)).toEqual(['n0001', 'n0002']);
    expect(longTerm).toContain('(1 note not shown)');
  });

  test('a pod whose notes fit shows them all with no omission line', async () => {
    const notes = Array.from({ length: 5 }, (_, i) => note(i, 10));
    const { longTerm } = await readTurnMemory(makeClient({ memoryPayload: { sections: {}, notes } }), { podId: 'p1' });
    expect(longTerm.match(/n\d{4}/g)).toEqual(['n0000', 'n0001', 'n0002', 'n0003', 'n0004']);
    expect(longTerm).not.toMatch(/not shown/);
  });

  describe('a fresh Hermes turn\'s memory cue', () => {
    const hermesPrompt = async (ctx) => {
      const { default: hermes } = await import('../src/lib/adapters/hermes.js');
      const { mkdtemp, readFile, rm } = await import('fs/promises');
      const { tmpdir } = await import('os');
      const { join } = await import('path');
      const { EventEmitter } = await import('events');
      const { PassThrough } = await import('stream');
      const recording = await readFile(new URL('./fixtures/hermes-0.22.5/first-turn.jsonl', import.meta.url), 'utf8');
      const home = await mkdtemp(join(tmpdir(), 'commonly-hermes-cue-'));
      let written = '';
      try {
        await hermes.spawn('Reply PONG', {
          environment: { model: 'test-model' }, cwd: home, agentName: 'cue-test', env: { OPENROUTER_API_KEY: 'fixture-only' },
          _hermesHome: home,
          _spawnSyncImpl: jest.fn(() => ({ status: 0, stdout: 'Hermes Agent v0.22.5 (local build)\n' })),
          _spawnImpl: () => {
            const child = new EventEmitter();
            child.stdin = new PassThrough();
            child.stdin.on('data', (chunk) => { written += chunk.toString('utf8'); });
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.kill = jest.fn();
            queueMicrotask(() => {
              child.stdout.end(recording);
              child.stderr.end();
              setTimeout(() => child.emit('close', 0), 0);
            });
            return child;
          },
          memoryLongTerm: '',
          ...ctx,
        });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
      return written;
    };

    test('names the turn\'s pod in its save call', async () => {
      const prompt = await hermesPrompt({ memoryPodId: '507f1f77bcf86cd799439011' });
      expect(prompt).toContain('commonly_save_my_memory');
      expect(prompt).toContain('507f1f77bcf86cd799439011');
    });

    test('says memory is off in a public pod, and offers no save', async () => {
      const prompt = await hermesPrompt({ memoryPodId: '507f1f77bcf86cd799439011', memoryOff: true });
      expect(prompt).toMatch(/memory is off in this pod/i);
      expect(prompt).not.toContain('nothing has ever been saved');
    });
  });
});
