import React from 'react';
import {
  act, fireEvent, render, screen, waitFor, within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentWorkSharing from '../agents/V2AgentWorkSharing';
import i18n, { i18nReady } from '../../i18n';

jest.mock('../../utils/axiosConfig', () => ({
  __esModule: true,
  default: { get: jest.fn(), put: jest.fn() },
}));

const client = (jest.requireMock('../../utils/axiosConfig') as {
  default: { get: jest.Mock; put: jest.Mock };
}).default;

const POD = { podId: 'pod-1', podName: 'Launch', memberCount: 4, eligible: true, mode: 'off' };
const PUBLIC_POD = { podId: 'pod-2', podName: 'Lobby', memberCount: 30, eligible: false, mode: 'off' };

const renderSharing = (agentName = 'codex', instanceId = 'laptop') => render(
  <MemoryRouter><V2AgentWorkSharing agentName={agentName} instanceId={instanceId} /></MemoryRouter>,
);
const choice = (row: HTMLElement, label: string) => within(row).getByLabelText(label) as HTMLInputElement;
const rowFor = async (podName: string) => (await screen.findByText(podName)).closest('[data-pod]') as HTMLElement;
const refusal = (status: number, code?: string) => Object.assign(new Error('refused'), {
  response: { status, data: code ? { code } : {} },
});

// ADR-038 §4 (F657): the owner chooses, per pod, whether its members see
// where this agent is working. Turning it on or widening it confirms with the
// pod's name, its member count and both warnings; narrowing never asks.
describe('where the agent is working, shared per pod', () => {
  beforeAll(async () => {
    await i18nReady;
    await i18n.changeLanguage('en');
  });

  beforeEach(() => {
    jest.clearAllMocks();
    client.get.mockResolvedValue({ data: { pods: [POD, PUBLIC_POD] } });
    client.put.mockImplementation(async (_url: string, body: { mode: string }) => ({
      data: { ...POD, mode: body.mode },
    }));
  });

  it('lists each pod with its member count and current choice, read for this instance', async () => {
    renderSharing();
    const row = await rowFor('Launch');
    expect(client.get).toHaveBeenCalledWith('/api/registry/agents/codex/work-sharing?instanceId=laptop');
    expect(within(row).getByText('4 members')).toBeInTheDocument();
    expect(choice(row, 'Off')).toBeChecked();
  });

  it('turning it on asks first, naming the pod, its members and both warnings, then saves', async () => {
    renderSharing();
    const row = await rowFor('Launch');
    expect(within(row).getByRole('radiogroup', { name: "What Launch sees of this agent's work" })).toBeInTheDocument();
    fireEvent.click(choice(row, 'Branch only'));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('The 4 members of Launch will see the repo and branch this agent is working on.');
    expect(dialog).toHaveTextContent("That covers all of the agent's work, not only its work for this pod.");
    expect(client.put).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));

    await waitFor(() => expect(client.put).toHaveBeenCalledWith(
      '/api/registry/agents/codex/work-sharing/pods/pod-1', { mode: 'branch', instanceId: 'laptop' },
    ));
    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
  });

  it('a cancelled choice saves nothing and leaves it off', async () => {
    renderSharing();
    const row = await rowFor('Launch');
    fireEvent.click(choice(row, 'Branch and files'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('The 4 members of Launch will see the repo, branch and changed file names');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(client.put).not.toHaveBeenCalled();
    expect(choice(row, 'Off')).toBeChecked();
  });

  it('widening from branch to files asks again; narrowing or turning it off never asks', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'branch' }] } });
    renderSharing();
    const row = await rowFor('Launch');

    fireEvent.click(choice(row, 'Branch and files'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(choice(row, 'Branch and files')).toBeChecked());

    fireEvent.click(choice(row, 'Branch only'));
    await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(
      '/api/registry/agents/codex/work-sharing/pods/pod-1', { mode: 'branch', instanceId: 'laptop' },
    ));
    fireEvent.click(choice(row, 'Off'));
    await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(
      '/api/registry/agents/codex/work-sharing/pods/pod-1', { mode: 'off', instanceId: 'laptop' },
    ));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(client.put).toHaveBeenCalledTimes(3);
  });

  it('a pod that is not private and invite-only can only be off, and says why', async () => {
    renderSharing();
    const row = await rowFor('Lobby');
    expect(choice(row, 'Branch only')).toBeDisabled();
    expect(choice(row, 'Branch and files')).toBeDisabled();
    expect(choice(row, 'Off')).not.toBeDisabled();
    expect(within(row).getByText("Only a private, invite-only pod can see an agent's work.")).toBeInTheDocument();
  });

  it('a pod that went public after the owner said yes can still be turned off', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...PUBLIC_POD, mode: 'files' }] } });
    client.put.mockResolvedValue({ data: { ...PUBLIC_POD, mode: 'off' } });
    renderSharing();
    const row = await rowFor('Lobby');
    expect(choice(row, 'Branch and files')).toBeChecked();
    fireEvent.click(choice(row, 'Off'));
    await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
  });

  it('a save the server refuses keeps the stored choice and says why', async () => {
    client.put.mockRejectedValue(refusal(409, 'work_sharing_pod_not_private'));
    renderSharing();
    const row = await rowFor('Launch');
    fireEvent.click(choice(row, 'Branch only'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));

    expect(await screen.findByRole('alert')).toHaveTextContent("Launch isn't private and invite-only anymore, so it can't see an agent's work.");
    expect(choice(row, 'Off')).toBeChecked();
    // Only Off is left, so a retry can't run into the same refusal.
    expect(choice(row, 'Branch only')).toBeDisabled();
    expect(choice(row, 'Branch and files')).toBeDisabled();
    expect(within(row).getByText("Only a private, invite-only pod can see an agent's work.")).toBeInTheDocument();
  });

  const turnOnBranch = async (row: HTMLElement) => {
    fireEvent.click(choice(row, 'Branch only'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
  };

  it('a save refused because the agent or the owner left the pod takes the pod off the list', async () => {
    client.put.mockRejectedValue(refusal(404, 'agent_not_in_pod'));
    renderSharing();
    await turnOnBranch(await rowFor('Launch'));

    expect(await screen.findByRole('alert')).toHaveTextContent("This agent isn't in Launch anymore, or you aren't, so the pod is off the list.");
    expect(screen.queryByText('Launch')).not.toBeInTheDocument();
    expect(await rowFor('Lobby')).toBeInTheDocument();
  });

  it('when the last pod goes that way, the section stays to say why', async () => {
    client.get.mockResolvedValue({ data: { pods: [POD] } });
    client.put.mockRejectedValue(refusal(404, 'agent_not_in_pod'));
    renderSharing();
    await turnOnBranch(await rowFor('Launch'));

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.refusedGone', { pod: 'Launch' }));
    expect(screen.queryByText('Launch')).not.toBeInTheDocument();
  });

  it('a save that lost a race with a reinstall says so and reads the list again', async () => {
    client.put.mockRejectedValue(refusal(409, 'work_sharing_install_changed'));
    renderSharing();
    const row = await rowFor('Launch');
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'branch' }, PUBLIC_POD] } });
    await turnOnBranch(row);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This agent was removed from Launch, or removed and added back, while you were saving, so your change wasn\'t saved. Try again.',
    );
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.get).toHaveBeenLastCalledWith('/api/registry/agents/codex/work-sharing?instanceId=laptop');
    // The row shows what the second read says is stored, and isn't locked to Off.
    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
    expect(choice(row, 'Branch and files')).not.toBeDisabled();
  });

  it('after a reinstall race, the second read changes only the refused pod\'s row', async () => {
    client.put.mockRejectedValue(refusal(409, 'work_sharing_install_changed'));
    renderSharing();
    const row = await rowFor('Launch');
    // Another pod's save landed after this read was served, so its row on
    // screen is newer than the read.
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'branch' }, { ...PUBLIC_POD, podName: 'Old name' }] } });
    await turnOnBranch(row);

    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
    expect(await rowFor('Lobby')).toBeInTheDocument();
    expect(screen.queryByText('Old name')).not.toBeInTheDocument();
  });

  it('after a reinstall race, a pod the agent is no longer in goes', async () => {
    client.put.mockRejectedValue(refusal(409, 'work_sharing_install_changed'));
    renderSharing();
    const row = await rowFor('Launch');
    client.get.mockResolvedValue({ data: { pods: [PUBLIC_POD] } });
    await turnOnBranch(row);

    await waitFor(() => expect(screen.queryByText('Launch')).not.toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.refusedReinstalled', { pod: 'Launch' }));
  });

  it('after a reinstall race, a second read that fails leaves the rows as they were', async () => {
    client.put.mockRejectedValue(refusal(409, 'work_sharing_install_changed'));
    renderSharing();
    const row = await rowFor('Launch');
    client.get.mockRejectedValue(new Error('down'));
    await turnOnBranch(row);

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.refusedReinstalled', { pod: 'Launch' }));
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    expect(choice(row, 'Off')).toBeChecked();
    expect(choice(row, 'Branch only')).not.toBeDisabled();
    expect(await rowFor('Lobby')).toBeInTheDocument();
  });

  it('a 409 the shell doesn\'t know reads as a failed save and leaves the pod open', async () => {
    client.put.mockRejectedValue(refusal(409));
    renderSharing();
    const row = await rowFor('Launch');
    await turnOnBranch(row);

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.saveFailed'));
    expect(choice(row, 'Branch only')).not.toBeDisabled();
  });

  it('a save refused for not being the owner says so', async () => {
    client.put.mockRejectedValue(refusal(403));
    renderSharing();
    const row = await rowFor('Launch');
    fireEvent.click(choice(row, 'Branch only'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.refusedOwner'));
    expect(screen.getByRole('alert')).not.toHaveTextContent(i18n.t('agentSettings.workSharing.saveFailed'));
  });

  it('one save per pod at a time; another pod stays usable meanwhile', async () => {
    const SECOND = { ...POD, podId: 'pod-3', podName: 'Studio' };
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'files' }, { ...SECOND, mode: 'files' }] } });
    let finish: (value: unknown) => void = () => {};
    client.put.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderSharing();
    const row = await rowFor('Launch');
    const other = await rowFor('Studio');

    fireEvent.click(choice(row, 'Off'));
    fireEvent.click(choice(row, 'Branch only'));
    expect(client.put).toHaveBeenCalledTimes(1);
    expect(choice(row, 'Branch only')).toBeDisabled();

    fireEvent.click(choice(other, 'Off'));
    await waitFor(() => expect(client.put).toHaveBeenCalledTimes(2));
    expect(client.put).toHaveBeenLastCalledWith('/api/registry/agents/codex/work-sharing/pods/pod-3', { mode: 'off', instanceId: 'laptop' });

    finish({ data: { ...POD, mode: 'off' } });
    await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
    expect(choice(row, 'Branch only')).not.toBeDisabled();
  });

  it('a save that lands after switching to another agent changes nothing on the new one', async () => {
    let finish: (value: unknown) => void = () => {};
    client.put.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { rerender } = renderSharing();
    const row = await rowFor('Launch');
    fireEvent.click(choice(row, 'Branch only'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(client.put).toHaveBeenCalledTimes(1));

    // The same pod, read for the other instance under a name the old rows never had,
    // so the row below is the new read's and not a leftover.
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, podName: 'Launch (desk)' }] } });
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="desk" /></MemoryRouter>);
    const fresh = await rowFor('Launch (desk)');
    await act(async () => { finish({ data: { ...POD, mode: 'branch' } }); });
    expect(choice(fresh, 'Off')).toBeChecked();
    expect(choice(fresh, 'Branch only')).not.toBeDisabled();
  });

  it('a confirm answered after switching to another agent saves nothing', async () => {
    const { rerender } = renderSharing();
    const row = await rowFor('Launch');
    fireEvent.click(choice(row, 'Branch only'));
    const dialog = await screen.findByRole('alertdialog');
    const turnOn = within(dialog).getByRole('button', { name: 'Turn on' });
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="desk" /></MemoryRouter>);
    await rowFor('Launch');
    if (turnOn.isConnected) fireEvent.click(turnOn);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(client.put).not.toHaveBeenCalled();
  });

  it('shows nothing to anyone but the owner', async () => {
    client.get.mockRejectedValue(refusal(403));
    const { container } = renderSharing();
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('shows nothing when the list cannot be read', async () => {
    client.get.mockRejectedValue(refusal(500));
    const { container } = renderSharing();
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('an agent in no pod shows nothing', async () => {
    client.get.mockResolvedValue({ data: { pods: [] } });
    const { container } = renderSharing();
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('reads Chinese under zh-CN', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderSharing();
      const row = await rowFor('Launch');
      expect(within(row).getByText('4位成员')).toBeInTheDocument();
      expect(choice(row, '关闭')).toBeChecked();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
