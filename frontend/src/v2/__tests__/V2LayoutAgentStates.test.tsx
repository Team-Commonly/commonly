/* eslint-disable react/display-name */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import V2Layout from '../components/V2Layout';

jest.mock('../hooks/useV2Pods', () => ({
  useV2Pods: () => ({
    pods: [{ _id: 'pod-a', name: 'Pod A', createdBy: { _id: 'human-1' }, createdAt: '2026-12-01T00:00:00.000Z' }],
    loading: false,
    error: null,
    refresh: jest.fn(),
    createPod: jest.fn(),
    deletePod: jest.fn(),
    patchLastMessage: jest.fn(),
  }),
}));
jest.mock('../hooks/useV2PodDetail', () => ({
  useV2PodDetail: () => ({
    pod: { _id: 'pod-a', name: 'Pod A', type: 'team' }, members: [], messages: [], agents: [], loading: false, error: null,
  }),
}));
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { _id: 'human-1', username: 'new-human' } }),
}));
jest.mock('../components/V2NavRail', () => () => null);
jest.mock('../components/V2PodsSidebar', () => () => null);
jest.mock('../components/V2InviteModal', () => () => null);
jest.mock('../components/V2FirstRunHero', () => () => null);
// The thread stands in for its own agent-states read: each button hands up one.
jest.mock('../components/V2Thread', () => ({ onAgentStates, onToggleInspector }: {
  onAgentStates?: (podId: string, rows: unknown[]) => void; onToggleInspector?: () => void;
}) => (
  <>
    <button type="button" onClick={() => onToggleInspector?.()}>toggle inspector</button>
    <button type="button" onClick={() => onAgentStates?.('pod-a', [{ agentName: 'wren', work: { branch: 'main' } }])}>read pod A</button>
    <button type="button" onClick={() => onAgentStates?.('pod-b', [{ agentName: 'kai', work: { branch: 'dev' } }])}>read pod B</button>
  </>
));
// Each inspector mount records the first-seen map it was handed.
const mockFirstSeenMaps: unknown[] = [];
jest.mock('../components/V2Inspector', () => {
  const { useEffect } = jest.requireActual('react');
  return ({ agentStates, workFirstSeen }: { agentStates?: unknown[]; workFirstSeen?: unknown }) => {
    useEffect(() => { mockFirstSeenMaps.push(workFirstSeen); }, []);
    return <aside data-testid="inspector">{agentStates ? JSON.stringify(agentStates) : 'none'}</aside>;
  };
});

// ADR-038 (F657): the inspector shows where agents are working from the
// thread's agent-states read, and never one pod's rows under another.
describe('V2Layout hands the thread\'s agent states to the inspector', () => {
  beforeEach(() => { localStorage.setItem('v2.inspectorCollapsed', '0'); });
  afterEach(() => { localStorage.clear(); });

  it('passes the selected pod\'s rows, and drops a read from another pod', () => {
    render(
      <MemoryRouter initialEntries={['/v2/pods/pod-a']}>
        <Routes><Route path="/v2/pods/:podId" element={<V2Layout selectionMode="param" />} /></Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('inspector')).toHaveTextContent('none');

    fireEvent.click(screen.getByRole('button', { name: 'read pod A' }));
    expect(screen.getByTestId('inspector')).toHaveTextContent('"agentName":"wren"');

    fireEvent.click(screen.getByRole('button', { name: 'read pod B' }));
    expect(screen.getByTestId('inspector')).toHaveTextContent('none');
  });

  // The inspector unmounts while it's hidden. When each work report first
  // showed stays here, so reopening never starts a report's 20 minutes over.
  it('hands the inspector the same first-seen times after it is hidden and opened again', () => {
    mockFirstSeenMaps.length = 0;
    render(
      <MemoryRouter initialEntries={['/v2/pods/pod-a']}>
        <Routes><Route path="/v2/pods/:podId" element={<V2Layout selectionMode="param" />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'toggle inspector' }));
    expect(screen.queryByTestId('inspector')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'toggle inspector' }));
    expect(screen.getByTestId('inspector')).toBeInTheDocument();

    expect(mockFirstSeenMaps).toHaveLength(2);
    expect(mockFirstSeenMaps[0]).toEqual({ current: expect.any(Map) });
    expect(mockFirstSeenMaps[1]).toBe(mockFirstSeenMaps[0]);
  });
});
