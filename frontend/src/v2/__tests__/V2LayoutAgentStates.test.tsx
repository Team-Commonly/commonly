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
jest.mock('../components/V2Thread', () => ({ onAgentStates }: { onAgentStates?: (podId: string, rows: unknown[]) => void }) => (
  <>
    <button type="button" onClick={() => onAgentStates?.('pod-a', [{ agentName: 'wren', work: { branch: 'main' } }])}>read pod A</button>
    <button type="button" onClick={() => onAgentStates?.('pod-b', [{ agentName: 'kai', work: { branch: 'dev' } }])}>read pod B</button>
  </>
));
jest.mock('../components/V2Inspector', () => ({ agentStates }: { agentStates?: unknown[] }) => (
  <aside data-testid="inspector">{agentStates ? JSON.stringify(agentStates) : 'none'}</aside>
));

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
});
