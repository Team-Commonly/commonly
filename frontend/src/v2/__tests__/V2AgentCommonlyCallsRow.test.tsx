// @ts-nocheck
// The agent settings "Calls to Commonly" row (TASK-513 slice 3): the owner's
// view of the commonly_* calls the server recorded for their agent. The row is
// drawn only when the server answers with something this viewer may see.
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import axios from '../../utils/axiosConfig';
import V2AgentCommonlyCallsRow from '../agents/V2AgentCommonlyCallsRow';
import i18n, { i18nReady } from '../../i18n';

jest.mock('../../utils/axiosConfig', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));

const URL = '/api/registry/agents/scout/instances/scout-1/commonly-calls';
const call = (over = {}) => ({
  podId: 'pod-1', podName: 'Launch', taskId: null, seq: 1, at: new Date(Date.now() - 5 * 60_000).toISOString(), tool: 'commonly_get_messages', status: 'completed', ...over,
});

// StrictMode mounts, unmounts and mounts again, as the app's dev build does.
const renderRow = () => render(<React.StrictMode><div className="list"><V2AgentCommonlyCallsRow agentName="scout" instanceId="scout-1" /></div></React.StrictMode>);
const settle = () => act(async () => { await Promise.resolve(); });

describe('V2AgentCommonlyCallsRow', () => {
  beforeAll(async () => {
    await i18nReady;
    await i18n.changeLanguage('en');
  });
  beforeEach(() => axios.get.mockReset());
  afterEach(() => cleanup());

  test('the owner sees the count and, opened, each call with its pod, task and outcome', async () => {
    axios.get.mockResolvedValue({ data: { enabled: true, calls: [
      call({ seq: 4, tool: 'commonly_claim_task', taskId: 'TASK-7', status: 'failed' }),
      call({ seq: 3 }),
    ] } });
    renderRow();
    expect(await screen.findByText('2 recent · 1 failed')).toBeInTheDocument();
    expect(axios.get).toHaveBeenCalledWith(URL);
    expect(screen.queryByRole('region')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Calls to Commonly' }));
    const rows = screen.getAllByTestId('agent-commonly-call');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('commonly_claim_task');
    expect(rows[0]).toHaveTextContent('Launch · TASK-7 ·');
    expect(rows[0]).toHaveTextContent('Failed');
    expect(rows[1]).toHaveTextContent('commonly_get_messages');
    expect(rows[1]).not.toHaveTextContent('Failed');
    expect(screen.getByText(/never what it sent/)).toBeInTheDocument();
  });

  test('with the record on but no calls yet, the row says so', async () => {
    axios.get.mockResolvedValue({ data: { enabled: true, calls: [] } });
    renderRow();
    expect(await screen.findByText('None yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Calls to Commonly' }));
    expect(screen.getByText(/hasn't called a Commonly tool/)).toBeInTheDocument();
  });

  test('the row is not drawn when the record is off for every pod this viewer can read', async () => {
    axios.get.mockResolvedValue({ data: { enabled: false, calls: [] } });
    const { container } = renderRow();
    await settle();
    expect(container.querySelector('.lrow')).toBeNull();
  });

  test.each([401, 403, 404])('the row is not drawn when the server answers %s', async (status) => {
    axios.get.mockRejectedValue({ response: { status } });
    const { container } = renderRow();
    await settle();
    expect(container.querySelector('.lrow')).toBeNull();
  });

  test('an outage opens the row on its message, and retry loads again', async () => {
    axios.get.mockRejectedValueOnce({ response: { status: 503 } });
    renderRow();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this agent's calls");
    expect(screen.getByText("Couldn't load")).toBeInTheDocument();
    expect(screen.queryAllByTestId('agent-commonly-call')).toHaveLength(0);

    axios.get.mockResolvedValueOnce({ data: { enabled: true, calls: [call()] } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('1 recent')).toBeInTheDocument();
    expect(screen.getAllByTestId('agent-commonly-call')).toHaveLength(1);
  });
});
