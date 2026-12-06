// @ts-nocheck
// F716: refreshAgents reads only the pod's agents again, so an agent that
// joined after the pod loaded (a welcome hosted start) shows up without the
// pod or its messages being read again. A failed read keeps the list it had.
import { renderHook, act, waitFor } from '@testing-library/react';
import { useV2PodDetail } from '../hooks/useV2PodDetail';

const mockApi = {
  get: jest.fn(),
  post: jest.fn(),
};
jest.mock('../hooks/useV2Api', () => ({
  useV2Api: () => mockApi,
}));
jest.mock('../../context/SocketContext', () => ({
  useSocket: () => ({
    socket: null,
    connected: false,
    joinPod: jest.fn(),
    leavePod: jest.fn(),
  }),
}));
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { _id: 'me' } }),
}));

const SCOUT = { name: 'scout', instanceId: 'u1', status: 'active' };
const OWN = { name: 'maya-agent', instanceId: 'default', status: 'active' };
const MESSAGES = [{ id: 'm1', pod_id: 'p1', content: 'hi', created_at: '2026-12-06T10:00:00Z' }];

describe('useV2PodDetail refreshAgents (F716)', () => {
  let agentsAnswer;
  beforeEach(() => {
    jest.clearAllMocks();
    agentsAnswer = () => Promise.resolve({ agents: [SCOUT] });
    mockApi.get.mockImplementation((url) => {
      if (url.startsWith('/api/messages/')) return Promise.resolve(MESSAGES);
      if (url.includes('/agents')) return agentsAnswer();
      return Promise.resolve({ _id: 'p1', name: 'Pod', members: [] });
    });
  });

  const loaded = async () => {
    const hook = renderHook(() => useV2PodDetail('p1'));
    await waitFor(() => expect(hook.result.current.initialLoadComplete).toBe(true));
    expect(hook.result.current.agents.map((a) => a.agentName)).toEqual(['scout']);
    return hook;
  };
  const reads = (part) => mockApi.get.mock.calls.filter(([url]) => url.includes(part)).length;

  it('adds an agent that joined since the load, reading nothing else', async () => {
    const { result } = await loaded();
    const messagesBefore = result.current.messages;
    const before = { pod: reads('/api/pods/p1'), messages: reads('/api/messages/'), agents: reads('/agents') };
    agentsAnswer = () => Promise.resolve({ agents: [SCOUT, OWN] });

    await act(async () => { await result.current.refreshAgents(); });

    expect(result.current.agents.map((a) => a.agentName)).toEqual(['scout', 'maya-agent']);
    expect(reads('/agents')).toBe(before.agents + 1);
    expect(reads('/api/messages/')).toBe(before.messages);
    expect(reads('/api/pods/p1')).toBe(before.pod);
    expect(result.current.messages).toBe(messagesBefore);
  });

  it('a slow first read that answers after refreshAgents does not put back the older list', async () => {
    let answerFirst;
    agentsAnswer = () => new Promise((resolve) => { answerFirst = resolve; });
    const { result } = renderHook(() => useV2PodDetail('p1'));
    await waitFor(() => expect(answerFirst).toBeDefined());
    agentsAnswer = () => Promise.resolve({ agents: [SCOUT, OWN] });

    await act(async () => { await result.current.refreshAgents(); });
    expect(result.current.agents.map((a) => a.agentName)).toEqual(['scout', 'maya-agent']);

    await act(async () => { answerFirst({ agents: [SCOUT] }); });
    await waitFor(() => expect(result.current.initialLoadComplete).toBe(true));
    expect(result.current.agents.map((a) => a.agentName)).toEqual(['scout', 'maya-agent']);
  });

  it('a slow first read that fails after refreshAgents does not clear the newer list', async () => {
    let failFirst;
    agentsAnswer = () => new Promise((resolve, reject) => { failFirst = reject; });
    const { result } = renderHook(() => useV2PodDetail('p1'));
    await waitFor(() => expect(failFirst).toBeDefined());
    agentsAnswer = () => Promise.resolve({ agents: [SCOUT, OWN] });

    await act(async () => { await result.current.refreshAgents(); });
    await act(async () => { failFirst(new Error('timeout')); });
    await waitFor(() => expect(result.current.initialLoadComplete).toBe(true));
    expect(result.current.agents.map((a) => a.agentName)).toEqual(['scout', 'maya-agent']);
  });

  it('a newer read that fails does not stop an older one that answers', async () => {
    let answerFirst;
    agentsAnswer = () => new Promise((resolve) => { answerFirst = resolve; });
    const { result } = renderHook(() => useV2PodDetail('p1'));
    await waitFor(() => expect(answerFirst).toBeDefined());
    agentsAnswer = () => Promise.reject(new Error('timeout'));

    await act(async () => { await result.current.refreshAgents(); });
    await act(async () => { answerFirst({ agents: [SCOUT, OWN] }); });
    await waitFor(() => expect(result.current.initialLoadComplete).toBe(true));
    expect(result.current.agents.map((a) => a.agentName)).toEqual(['scout', 'maya-agent']);
  });

  it('a failed read keeps the agents it had', async () => {
    const { result } = await loaded();
    agentsAnswer = () => Promise.reject(new Error('timeout'));

    await act(async () => { await result.current.refreshAgents(); });

    expect(result.current.agents.map((a) => a.agentName)).toEqual(['scout']);
  });
});
