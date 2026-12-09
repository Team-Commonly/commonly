import { beforeEach, describe, expect, it, vi } from 'vitest';

const cap = vi.hoisted(() => ({
  listEvents: vi.fn(),
  ackEvent: vi.fn(),
  postMessage: vi.fn(),
}));

vi.mock('../src/cap', () => ({
  ...cap,
  StaleDeliveryError: class StaleDeliveryError extends Error {},
}));

import { AgentRuntimeDO } from '../src/agent-do';

const cfg = { apiUrl: 'https://api.test', runtimeToken: 'cm_agent_x' };

const stateWith = (values: Record<string, unknown>) => {
  const data = new Map(Object.entries(values));
  const storage = {
    get: vi.fn(async (key: string) => data.get(key)),
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === 'string') data.set(key, value);
      else Object.entries(key).forEach(([entry, stored]) => data.set(entry, stored));
    }),
    delete: vi.fn(async (key: string) => data.delete(key)),
    setAlarm: vi.fn(async () => undefined),
  };
  return { storage, state: { storage } as unknown as DurableObjectState };
};

// The transcript is keyed by pod (turn.ts). A constant pod here would share
// one transcript across every pod the agent answers in, so alarm() must hand
// each event's own pod to the turn engine.
describe('AgentRuntimeDO pod forwarding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('forwards each event pod to the turn engine', async () => {
    const { state } = stateWith({ runtimeToken: cfg.runtimeToken, pollSeconds: 5 });
    cap.listEvents.mockResolvedValue([
      { _id: 'event-1', type: 'chat.mention', podId: 'pod-1', payload: { content: 'one' } },
      { _id: 'event-2', type: 'chat.mention', payload: { podId: 'pod-2', content: 'two' } },
    ]);
    cap.ackEvent.mockResolvedValue(undefined);
    cap.postMessage.mockResolvedValue(undefined);
    const runtime = new AgentRuntimeDO(state, { COMMONLY_API_URL: cfg.apiUrl } as never);
    const runTurn = vi
      .spyOn(runtime as unknown as { runTurn: (...args: unknown[]) => Promise<string> }, 'runTurn')
      .mockResolvedValue('NO_REPLY');

    await runtime.alarm();

    expect(runTurn.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ['pod-1', 'one'],
      ['pod-2', 'two'],
    ]);
  });
});
