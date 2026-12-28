// F659 (CodeRabbit on #4491): two provisions for one hosted agent can reach
// its object out of order, for example the last owner's start and the new
// owner's start across a handover. The backend numbers each provision before
// it makes the key; the object refuses one older than the one it holds, so a
// stalled request can't put back a key the handover ended.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cap = vi.hoisted(() => ({
  listEvents: vi.fn(),
  ackEvent: vi.fn(),
  postMessage: vi.fn(),
}));
const turn = vi.hoisted(() => ({ runTurn: vi.fn() }));

vi.mock('../src/cap', () => ({
  ...cap,
  StaleDeliveryError: class StaleDeliveryError extends Error {},
}));
vi.mock('../src/turn', () => turn);

import { AgentRuntimeDO } from '../src/agent-do';

const fakeState = () => {
  const data = new Map<string, unknown>();
  const storage = {
    get: vi.fn(async (key: string) => data.get(key)),
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === 'string') data.set(key, value);
      else Object.entries(key).forEach(([entry, stored]) => data.set(entry, stored));
    }),
    delete: vi.fn(async (key: string | string[]) => (
      Array.isArray(key) ? key.filter((one) => data.delete(one)).length : data.delete(key))),
    deleteAll: vi.fn(async () => data.clear()),
    // As storage lists: in key order, at most `limit` keys.
    list: vi.fn(async ({ prefix = '', limit }: { prefix?: string; limit?: number } = {}) => new Map(
      [...data.entries()].filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit ?? Infinity),
    )),
    setAlarm: vi.fn(async () => undefined),
    deleteAlarm: vi.fn(async () => undefined),
  };
  return { data, state: { storage } as unknown as DurableObjectState };
};

const request = (path: string, body?: unknown) => new Request(`https://do.test${path}`, {
  method: 'POST',
  ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
});

const provision = (runtime: AgentRuntimeDO, token: string, provisionSeq?: number) => runtime.fetch(
  request('/provision', {
    agentName: 'helper', instanceId: 'default', runtimeToken: token, ...(provisionSeq === undefined ? {} : { provisionSeq }),
  }),
);

describe('provisions that reach the object out of order (F659)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a provision older than the one it holds, and keeps the newer key', async () => {
    const { data, state } = fakeState();
    const runtime = new AgentRuntimeDO(state, { COMMONLY_API_URL: 'https://api.test' } as never);
    expect((await provision(runtime, 'cm_agent_new', 8)).status).toBe(200);

    const stale = await provision(runtime, 'cm_agent_old', 7);

    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'provision_superseded' });
    expect(data.get('runtimeToken')).toBe('cm_agent_new');
    expect(data.get('provisionSeq')).toBe(8);
  });

  it('takes a provision with the same or a later number', async () => {
    const { data, state } = fakeState();
    const runtime = new AgentRuntimeDO(state, { COMMONLY_API_URL: 'https://api.test' } as never);
    await provision(runtime, 'cm_agent_a', 3);

    expect((await provision(runtime, 'cm_agent_b', 3)).status).toBe(200);
    expect(data.get('runtimeToken')).toBe('cm_agent_b');
    expect((await provision(runtime, 'cm_agent_c', 9)).status).toBe(200);
    expect(data.get('runtimeToken')).toBe('cm_agent_c');
    expect(data.get('provisionSeq')).toBe(9);
  });

  it('keeps the number across a deprovision, so a stalled provision can\'t come back after one', async () => {
    const { data, state } = fakeState();
    const runtime = new AgentRuntimeDO(state, { COMMONLY_API_URL: 'https://api.test' } as never);
    await provision(runtime, 'cm_agent_new', 8);
    // More keys than one delete takes, on both sides of the number in key order.
    for (let n = 0; n < 300; n += 1) data.set(`processed:${String(n).padStart(3, '0')}`, true);
    for (let n = 0; n < 3; n += 1) data.set(`zz-${n}`, true);

    await runtime.fetch(request('/deprovision'));

    expect([...data.keys()]).toEqual(['provisionSeq']);
    const storage = state.storage as unknown as Record<string, ReturnType<typeof vi.fn>>;
    for (const [keys] of storage.delete.mock.calls) expect((keys as string[]).length).toBeLessThanOrEqual(128);
    expect(storage.list).toHaveBeenCalledWith({ limit: 129 });
    expect((await provision(runtime, 'cm_agent_old', 7)).status).toBe(409);
    expect(data.get('runtimeToken')).toBeUndefined();
    expect((await provision(runtime, 'cm_agent_next', 9)).status).toBe(200);
    expect(data.get('runtimeToken')).toBe('cm_agent_next');
  });

  it('keeps the number through a deprovision the object resets partway through', async () => {
    const { data, state } = fakeState();
    const runtime = new AgentRuntimeDO(state, { COMMONLY_API_URL: 'https://api.test' } as never);
    await provision(runtime, 'cm_agent_new', 8);
    data.set('processed:evt-1', true);
    // The object resets after the deprovision's first write: nothing after it lands.
    const storage = state.storage as unknown as Record<string, ReturnType<typeof vi.fn>>;
    let resetting = true;
    let writes = 0;
    for (const write of ['put', 'delete', 'deleteAll', 'deleteAlarm']) {
      const real = storage[write].getMockImplementation()!;
      storage[write].mockImplementation(async (...args: unknown[]) => {
        writes += 1;
        if (resetting && writes > 1) throw new Error('object reset');
        return real(...args);
      });
    }

    await expect(runtime.fetch(request('/deprovision'))).rejects.toThrow('object reset');

    resetting = false;
    expect(data.get('provisionSeq')).toBe(8);
    // The key went first, so the half-reset object holds none and runs nothing.
    expect(data.get('runtimeToken')).toBeUndefined();
    expect(data.get('processed:evt-1')).toBe(true);
    expect((await provision(runtime, 'cm_agent_old', 7)).status).toBe(409);
  });

  it('a provision from a backend that sends no number is taken as before', async () => {
    const { data, state } = fakeState();
    const runtime = new AgentRuntimeDO(state, { COMMONLY_API_URL: 'https://api.test' } as never);
    await provision(runtime, 'cm_agent_a', 4);

    expect((await provision(runtime, 'cm_agent_b')).status).toBe(200);
    expect(data.get('runtimeToken')).toBe('cm_agent_b');
    // The number it held stays, so an older numbered one is still refused.
    expect(data.get('provisionSeq')).toBe(4);
    expect((await provision(runtime, 'cm_agent_c', 2)).status).toBe(409);
  });
});
