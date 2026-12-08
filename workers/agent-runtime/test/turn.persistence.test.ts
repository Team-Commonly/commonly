import { describe, it, expect } from 'vitest';
import { runTurn, TRANSCRIPT_BYTE_BUDGET, byteBound } from '../src/turn';

// A Map-backed DurableObjectStorage double: only get/put are exercised.
const fakeStorage = () => {
  const m = new Map<string, unknown>();
  return {
    get: async (k: string) => m.get(k),
    put: async (k: string, v: unknown) => { m.set(k, v); },
    raw: m,
  } as unknown as DurableObjectStorage & { raw: Map<string, unknown> };
};

// A fake loop runner shaped like runAgentLoop: returns ONLY this turn's
// messages (prompt + one assistant reply), exactly as pi 0.84.2 does.
const fakeLoop = (reply: string) => (async (prompts: unknown[]) => [
  ...prompts,
  { role: 'assistant', content: [{ type: 'text', text: reply }], timestamp: Date.now() },
]) as never;

describe('runTurn storage round-trip (the #1339 blocker)', () => {
  it('APPENDS each turn to the persisted transcript instead of overwriting it', async () => {
    const storage = fakeStorage();
    const deps = { storage, apiKey: 'k', podId: 'pod-a', systemPrompt: 's' };
    expect(await runTurn({ ...deps, loop: fakeLoop('one') }, 'first')).toBe('one');
    expect(await runTurn({ ...deps, loop: fakeLoop('two') }, 'second')).toBe('two');
    const transcript = storage.raw.get('transcript:pod-a') as { role: string }[];
    expect(transcript).toHaveLength(4);
    expect(transcript.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('throws on a missing API key so the event stays unacked and lastError records it', async () => {
    await expect(runTurn({ storage: fakeStorage(), apiKey: '', podId: 'pod-a', systemPrompt: 's', loop: fakeLoop('x') }, 'hi'))
      .rejects.toThrow(/ANTHROPIC_API_KEY unset/);
  });

  it('a failed turn persists NOTHING — redeliveries must not stack duplicate prompts', async () => {
    const storage = fakeStorage();
    const emptyLoop = (async () => [{ role: 'assistant', content: [] }]) as never;
    await expect(runTurn({ storage, apiKey: 'k', podId: 'pod-a', systemPrompt: 's', loop: emptyLoop }, 'hi')).rejects.toThrow();
    expect(storage.raw.get('transcript:pod-a')).toBeUndefined();
  });

  it('byteBound keeps the persisted transcript under the DO value ceiling', () => {
    const big = Array.from({ length: 60 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: 'x'.repeat(50_000) }],
    })) as never[];
    const out = byteBound(big, TRANSCRIPT_BYTE_BUDGET);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(TRANSCRIPT_BYTE_BUDGET);
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect((out[0] as { role: string }).role).toBe('user');
  });
});

// F775 test 18: the transcript belongs to the pod the turn answers in.
describe('runTurn keeps one transcript per pod', () => {
  // A loop that records what the model was given, so a leak shows up as context.
  const seeingLoop = (reply: string, seen: string[]) => (async (prompts: unknown[], context: { messages: unknown[] }) => {
    seen.push(JSON.stringify(context.messages));
    return [...prompts, { role: 'assistant', content: [{ type: 'text', text: reply }], timestamp: Date.now() }];
  }) as never;

  it('a turn in pod B is given none of pod A\'s conversation, and A\'s next turn still has it', async () => {
    const storage = fakeStorage();
    const seen: string[] = [];
    await runTurn({ storage, apiKey: 'k', podId: 'pod-a', systemPrompt: 's', loop: seeingLoop('ok', seen) }, 'A secret plan');
    await runTurn({ storage, apiKey: 'k', podId: 'pod-b', systemPrompt: 's', loop: seeingLoop('ok', seen) }, 'hello from B');
    await runTurn({ storage, apiKey: 'k', podId: 'pod-a', systemPrompt: 's', loop: seeingLoop('ok', seen) }, 'A again');
    expect(seen[1]).not.toMatch(/A secret plan/);
    expect(seen[2]).toMatch(/A secret plan/);
    expect(seen[2]).not.toMatch(/hello from B/);
    expect([...storage.raw.keys()].sort()).toEqual(['transcript:pod-a', 'transcript:pod-b']);
  });

  it('never reads the single transcript written before pods had their own', async () => {
    const storage = fakeStorage();
    storage.raw.set('transcript', [{ role: 'user', content: [{ type: 'text', text: 'OLD cross-pod history' }], timestamp: 1 }]);
    const seen: string[] = [];
    await runTurn({ storage, apiKey: 'k', podId: 'pod-a', systemPrompt: 's', loop: seeingLoop('ok', seen) }, 'hi');
    expect(seen[0]).not.toMatch(/OLD cross-pod history/);
    // Left as it was: nothing exports, reads or rewrites it.
    expect(storage.raw.get('transcript')).toHaveLength(1);
  });

  it('refuses a turn with no pod rather than share one transcript', async () => {
    await expect(runTurn({ storage: fakeStorage(), apiKey: 'k', podId: '', systemPrompt: 's', loop: fakeLoop('x') }, 'hi'))
      .rejects.toThrow(/no pod/);
  });
});
