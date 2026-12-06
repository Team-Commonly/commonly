// @ts-nocheck
/**
 * F655: Activity honours `viewerMayRule` on a decision row. An approval card
 * of the viewer's own agent reads as waiting on a teammate, with its choices
 * disabled; a row the server says the viewer may rule stays enabled; a ruling
 * refused with owner_cannot_rule turns the row into the waiting row.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axios from 'axios';
import i18n, { i18nReady } from '../../i18n';
import V2ActivityPage from '../components/V2ActivityPage';
import { setupFocusManagement } from '../../utils/focusUtils';

jest.mock('axios');
jest.mock('../components/V2Avatar', () => {
  const MockV2Avatar = ({ name }: { name: string }) => <span>{name} avatar</span>;
  MockV2Avatar.displayName = 'MockV2Avatar';
  return MockV2Avatar;
});

const mockGet = axios.get as jest.Mock;
const mockPost = axios.post as jest.Mock;

const row = (overrides = {}) => ({
  id: 'decision-7', kind: 'decision', sourceType: 'decision_request', title: 'Merge the migration?',
  detail: 'Is it ready?', podId: 'pod-1', podName: 'Launch pod', messageId: '700', threadRootId: '700',
  options: [{ label: 'Merge' }, { label: 'Hold' }], createdAt: new Date().toISOString(), ...overrides,
});

const serve = (item) => mockGet.mockImplementation((url: string) => {
  if (url === '/api/activity/decision-queue') {
    return Promise.resolve({ data: { items: [item], count: 1, countsByPod: { 'pod-1': 1 } } });
  }
  if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [] } });
  return Promise.resolve({ data: { pods: [{ id: 'pod-1', name: 'Launch pod' }], needsYou: [], agents: [], board: [] } });
});

const renderPage = () => render(
  <MemoryRouter initialEntries={['/v2/activity']}><V2ActivityPage /></MemoryRouter>,
);

describe('V2ActivityPage and the owner rule (F655)', () => {
  beforeAll(async () => { await i18nReady; setupFocusManagement(); });
  beforeEach(async () => {
    jest.clearAllMocks();
    sessionStorage.clear();
    await act(async () => { await i18n.changeLanguage('en'); });
  });

  test('a row the viewer may not rule shows the waiting line and disabled choices that point at it', async () => {
    serve(row({ viewerMayRule: false }));
    renderPage();
    const merge = await screen.findByRole('button', { name: 'Rule: Merge' });
    expect(merge).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rule: Hold' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Other…' })).not.toBeInTheDocument();
    expect(merge).toHaveAccessibleDescription(
      "This card approves your agent's work, so someone else in the pod rules it, not you. If nobody can, open it in the pod and close it there.",
    );
  });

  test('a row the server says the viewer may rule stays enabled', async () => {
    serve(row({ viewerMayRule: true }));
    renderPage();
    expect(await screen.findByRole('button', { name: 'Rule: Merge' })).toBeEnabled();
    expect(screen.queryByText(/so someone else in the pod rules it/)).not.toBeInTheDocument();
  });

  test('a ruling refused with owner_cannot_rule turns the row into the waiting row', async () => {
    serve(row());
    mockPost.mockRejectedValue({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Rule: Merge' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rule: Merge' })).toBeDisabled());
    expect(screen.getByText(/so someone else in the pod rules it/)).toBeInTheDocument();
    // The row has no close of its own, so it points at the pod.
    expect(screen.getByText(/open it in the pod and close it there/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  // A refusal holds until a read that began after it says the viewer may rule
  // (the teammate left); then the row is live again.
  test('a refused row is rulable again once a fresh read says the viewer may rule', async () => {
    serve(row());
    mockPost.mockRejectedValueOnce({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Rule: Merge' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rule: Merge' })).toBeDisabled());
    serve(row({ viewerMayRule: true }));
    await act(async () => { window.dispatchEvent(new Event('v2:attention-changed')); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rule: Merge' })).toBeEnabled());
    expect(screen.queryByText(/so someone else in the pod rules it/)).not.toBeInTheDocument();
  });

  // An Other draft open when the ruling is refused closes with the row, so it
  // can't be sent again; it comes back with its text once the row is live.
  test('an open Other editor closes when the row starts waiting, and keeps its draft', async () => {
    serve(row());
    mockPost.mockRejectedValueOnce({ response: { status: 403, data: { code: 'owner_cannot_rule' } } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Other…' }));
    const input = await screen.findByLabelText('Write your ruling…');
    fireEvent.change(input, { target: { value: 'Ship Friday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send ruling' }));
    await waitFor(() => expect(screen.queryByTestId('decision-other')).not.toBeInTheDocument());
    expect(mockPost).toHaveBeenCalledTimes(1);
    serve(row({ viewerMayRule: true }));
    await act(async () => { window.dispatchEvent(new Event('v2:attention-changed')); });
    await waitFor(() => expect(screen.getByTestId('decision-other')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Ship Friday')).toBeInTheDocument();
  });
});
