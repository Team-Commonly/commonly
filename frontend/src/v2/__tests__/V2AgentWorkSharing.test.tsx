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
    client.put.mockImplementation(async (_url: string, body: { mode: string; toAgents?: boolean }) => ({
      data: { ...POD, mode: body.mode, toAgents: body.toAgents === true },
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
      '/api/registry/agents/codex/work-sharing/pods/pod-1', { mode: 'branch', toAgents: false, instanceId: 'laptop' },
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
      '/api/registry/agents/codex/work-sharing/pods/pod-1', { mode: 'branch', toAgents: false, instanceId: 'laptop' },
    ));
    fireEvent.click(choice(row, 'Off'));
    await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(
      '/api/registry/agents/codex/work-sharing/pods/pod-1', { mode: 'off', toAgents: false, instanceId: 'laptop' },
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

  // A reinstall resets the choice to Off, so the row's old Branch and files is
  // stale. If the second read fails, nothing shows as stored: a retry of Branch
  // only asks first (it may be turning sharing on), and Off still goes at once.
  it('after a reinstall race, a second read that fails shows no choice as stored; a retry asks first', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'files' }, PUBLIC_POD] } });
    client.put.mockRejectedValueOnce(refusal(409, 'work_sharing_install_changed'));
    renderSharing();
    const row = await rowFor('Launch');
    client.get.mockRejectedValue(new Error('down'));
    // Narrowing from files never asks.
    fireEvent.click(choice(row, 'Branch only'));

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Launch' }));
    expect(client.get).toHaveBeenCalledTimes(2);
    ['Off', 'Branch only', 'Branch and files'].forEach((label) => {
      expect(choice(row, label)).not.toBeChecked();
      expect(choice(row, label)).not.toBeDisabled();
    });
    expect(await rowFor('Lobby')).toBeInTheDocument();

    fireEvent.click(choice(row, 'Branch only'));
    const dialog = await screen.findByRole('alertdialog');
    expect(client.put).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(client.put).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
  });

  it('a row whose stored choice is unknown can be turned off without asking', async () => {
    client.put.mockRejectedValueOnce(refusal(500, 'work_sharing_unavailable'));
    renderSharing();
    const row = await rowFor('Launch');
    client.get.mockRejectedValue(new Error('down'));
    await turnOnBranch(row);
    await waitFor(() => expect(choice(row, 'Off')).not.toBeChecked());

    fireEvent.click(choice(row, 'Off'));
    await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(
      '/api/registry/agents/codex/work-sharing/pods/pod-1', { mode: 'off', toAgents: false, instanceId: 'laptop' },
    ));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
  });

  // The server stores the choice before its cleanup, so a 500 can follow a
  // save that landed. A second read whose version moved shows what is stored,
  // and a choice that landed after all isn't a failure.
  it('a failed save reads the pod again, and shows a choice that was stored anyway', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, version: '0.1' }, PUBLIC_POD] } });
    client.put.mockRejectedValue(refusal(500, 'work_sharing_unavailable'));
    renderSharing();
    const row = await rowFor('Launch');
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'branch', version: '0.2' }, PUBLIC_POD] } });
    await turnOnBranch(row);

    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a save lost on the way back reads the pod again too, and one whose version moved is settled', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, version: '0.1' }, PUBLIC_POD] } });
    client.put.mockRejectedValue(new Error('Network Error'));
    renderSharing();
    const row = await rowFor('Launch');
    // Another choice landed first: the row shows it, and says this one failed.
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'files', version: '0.2' }, PUBLIC_POD] } });
    await turnOnBranch(row);

    await waitFor(() => expect(choice(row, 'Branch and files')).toBeChecked());
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.saveFailed'));
  });

  // A save lost on the network may still land after the second read. The
  // list's version, sent with each save, is how the page knows.
  describe('the version a save is sent against', () => {
    const pods = (pod: Record<string, unknown>) => ({ data: { pods: [{ ...POD, ...pod }, PUBLIC_POD] } });
    const url = '/api/registry/agents/codex/work-sharing/pods/pod-1';

    it('a save sends the version the list gave, and the next save sends the one it answered', async () => {
      client.get.mockResolvedValue(pods({ version: '3.7' }));
      client.put.mockResolvedValueOnce({ data: { ...POD, mode: 'branch', version: '3.8' } });
      renderSharing();
      const row = await rowFor('Launch');
      await turnOnBranch(row);
      await waitFor(() => expect(client.put).toHaveBeenCalledWith(url, { mode: 'branch', toAgents: false, instanceId: 'laptop', expectedVersion: '3.7' }));
      await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());

      fireEvent.click(choice(row, 'Off'));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, { mode: 'off', toAgents: false, instanceId: 'laptop', expectedVersion: '3.8' }));
    });

    it('a lost save whose second read is at the same version shows no choice as stored; Off still goes, on that version', async () => {
      client.get.mockResolvedValue(pods({ version: '1.4' }));
      client.put.mockRejectedValueOnce(new Error('Network Error'));
      renderSharing();
      const row = await rowFor('Launch');
      await turnOnBranch(row);

      await waitFor(() => expect(choice(row, 'Off')).not.toBeChecked());
      expect(choice(row, 'Branch only')).not.toBeChecked();
      expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Launch' }));
      expect(client.get).toHaveBeenCalledTimes(2);

      // The read said Off, but the lost save may land: Off is sent anyway, with
      // no question, so it either stands or says what landed.
      client.put.mockResolvedValueOnce({ data: { ...POD, mode: 'off', version: '1.5' } });
      fireEvent.click(choice(row, 'Off'));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, { mode: 'off', toAgents: false, instanceId: 'laptop', expectedVersion: '1.4' }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
    });

    it('the lost save landing after the read: Off is refused as late and the row shows what landed, then Off goes on the new version', async () => {
      client.get.mockResolvedValue(pods({ version: '1.4' }));
      client.put.mockRejectedValueOnce(new Error('Network Error'));
      renderSharing();
      const row = await rowFor('Launch');
      await turnOnBranch(row);
      await waitFor(() => expect(choice(row, 'Off')).not.toBeChecked());

      client.put.mockRejectedValueOnce(Object.assign(new Error('refused'), {
        response: { status: 409, data: { code: 'work_sharing_changed', mode: 'branch', toAgents: false, version: '1.5' } },
      }));
      fireEvent.click(choice(row, 'Off'));
      await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
      expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.changed', { pod: 'Launch' }));
      expect(client.get).toHaveBeenCalledTimes(2);

      client.put.mockResolvedValueOnce({ data: { ...POD, mode: 'off', version: '1.6' } });
      fireEvent.click(choice(row, 'Off'));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, { mode: 'off', toAgents: false, instanceId: 'laptop', expectedVersion: '1.5' }));
      await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
    });

    // A server from before versions (the backend rolls separately) gives
    // none, so nothing can show the lost save is settled.
    it('a lost save against a server that gives no version shows no choice as stored', async () => {
      client.put.mockRejectedValueOnce(new Error('Network Error'));
      renderSharing();
      const row = await rowFor('Launch');
      await turnOnBranch(row);

      await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(choice(row, 'Off')).not.toBeChecked());
      expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Launch' }));
      expect(client.put).toHaveBeenCalledWith(url, { mode: 'branch', toAgents: false, instanceId: 'laptop' });
    });

    // Mid-rollout: the list came from a server that gave no version, and the
    // second read from one that does. The lost save wasn't fenced, so that
    // version can't say it won't still land: the row stays unconfirmed, and
    // Off still goes, fenced on the version the second read gave.
    it('a lost unversioned save read back by a server that gives versions stays unconfirmed; Off still goes', async () => {
      client.get.mockResolvedValueOnce(pods({ version: undefined }));
      client.put.mockRejectedValueOnce(new Error('Network Error'));
      renderSharing();
      const row = await rowFor('Launch');
      client.get.mockResolvedValue(pods({ version: '1.4' }));
      await turnOnBranch(row);

      await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByRole('alert'))
        .toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Launch' })));
      expect(client.put).toHaveBeenCalledWith(url, { mode: 'branch', toAgents: false, instanceId: 'laptop' });
      expect(choice(row, 'Off')).not.toBeChecked();
      expect(choice(row, 'Branch only')).not.toBeChecked();

      client.put.mockResolvedValueOnce({ data: { ...POD, mode: 'off', version: '1.5' } });
      fireEvent.click(choice(row, 'Off'));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, { mode: 'off', toAgents: false, instanceId: 'laptop', expectedVersion: '1.4' }));
      await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
    });

    it('a reinstall\'s refusal is final: the second read shows Off even at the same version', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch', version: '2.3' }));
      client.put.mockRejectedValueOnce(refusal(409, 'work_sharing_install_changed'));
      renderSharing();
      const row = await rowFor('Launch');
      client.get.mockResolvedValue(pods({ mode: 'off', version: '2.3' }));
      fireEvent.click(choice(row, 'Off'));

      await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
      expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.refusedReinstalled', { pod: 'Launch' }));
    });
  });

  it('a saved answer says whether the pod can still see work', async () => {
    // Under branch, files is the wider choice the pod can't take; only a
    // narrower one stays open (F767).
    client.get.mockResolvedValue({ data: { pods: [{ ...PUBLIC_POD, mode: 'branch' }] } });
    client.put.mockResolvedValueOnce({ data: { ...PUBLIC_POD, mode: 'off', eligible: true } });
    renderSharing();
    const row = await rowFor('Lobby');
    expect(choice(row, 'Branch and files')).toBeDisabled();
    fireEvent.click(choice(row, 'Off'));
    await waitFor(() => expect(choice(row, 'Off')).toBeChecked());
    // The pod went private again since the list was read.
    await waitFor(() => expect(choice(row, 'Branch and files')).not.toBeDisabled());
    expect(choice(row, 'Branch only')).not.toBeDisabled();
  });

  it('a saved answer that says the pod went public leaves only Off', async () => {
    client.put.mockResolvedValueOnce({ data: { ...POD, mode: 'branch', eligible: false } });
    renderSharing();
    const row = await rowFor('Launch');
    await turnOnBranch(row);
    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
    expect(choice(row, 'Branch and files')).toBeDisabled();
    expect(choice(row, 'Off')).not.toBeDisabled();
  });

  it('a 409 the shell doesn\'t know reads as a failed save, reads the pod again and leaves it open', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, version: '0.4' }, PUBLIC_POD] } });
    client.put.mockRejectedValue(refusal(409));
    renderSharing();
    const row = await rowFor('Launch');
    await turnOnBranch(row);

    // Its outcome is unknown and the version didn't move: no choice shows as stored.
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Launch' }));
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    expect(choice(row, 'Off')).not.toBeChecked();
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
    expect(client.put).toHaveBeenLastCalledWith('/api/registry/agents/codex/work-sharing/pods/pod-3', { mode: 'off', toAgents: false, instanceId: 'laptop' });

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

  // Sharing may be on, so a list that can't be read says so rather than
  // looking like there's nothing to manage.
  it('says when the list cannot be read, and reads it again on retry', async () => {
    client.get.mockRejectedValueOnce(refusal(500));
    renderSharing();
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.loadFailed'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('agentSettings.workSharing.retry') }));

    const row = await rowFor('Launch');
    expect(choice(row, 'Off')).toBeChecked();
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a list lost on the way says so too', async () => {
    client.get.mockRejectedValueOnce(new Error('Network Error'));
    renderSharing();
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.loadFailed'));
  });

  it('reads the list again when the page adds the agent to a pod', async () => {
    const { rerender } = renderSharing();
    await rowFor('Launch');
    client.get.mockResolvedValue({ data: { pods: [POD, PUBLIC_POD, { ...POD, podId: 'pod-3', podName: 'Design' }] } });
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    expect(await rowFor('Design')).toBeInTheDocument();
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  // The read was served before the save landed, and arrives after it: Launch
  // still reads Off there, and the row keeps the saved answer.
  it('a read for an added pod never undoes a save that landed while it was on the way', async () => {
    let finishSave: (value: unknown) => void = () => {};
    let finishRead: (value: unknown) => void = () => {};
    client.put.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    const { rerender } = renderSharing();
    const row = await rowFor('Launch');
    await turnOnBranch(row);
    await waitFor(() => expect(client.put).toHaveBeenCalledTimes(1));

    client.get.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));

    await act(async () => { finishSave({ data: { ...POD, mode: 'branch', eligible: true } }); });
    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
    await act(async () => {
      finishRead({ data: { pods: [POD, { ...PUBLIC_POD, podName: 'Lobby renamed' }, { ...POD, podId: 'pod-3', podName: 'Design' }] } });
    });

    expect(await rowFor('Design')).toBeInTheDocument();
    // Rows the save didn't touch take the read.
    expect(await rowFor('Lobby renamed')).toBeInTheDocument();
    expect(choice(row, 'Branch only')).toBeChecked();
  });

  // A save lost on the network may land later. A read for an added pod at the
  // same version can't tell, so the row still shows no choice as stored; one
  // whose version moved settles it.
  it('a read for an added pod keeps a lost save unconfirmed until the version moves', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, version: '1.4' }, PUBLIC_POD] } });
    client.put.mockRejectedValueOnce(new Error('Network Error'));
    const { rerender } = renderSharing();
    const row = await rowFor('Launch');
    await turnOnBranch(row);
    await waitFor(() => expect(choice(row, 'Off')).not.toBeChecked());

    const DESIGN = { ...POD, podId: 'pod-3', podName: 'Design', version: '0.0' };
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, version: '1.4' }, PUBLIC_POD, DESIGN] } });
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    expect(await rowFor('Design')).toBeInTheDocument();
    expect(choice(row, 'Off')).not.toBeChecked();
    expect(choice(row, 'Branch only')).not.toBeChecked();

    // The lost save landed: the next read shows it at a new version.
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, mode: 'branch', version: '1.5' }, PUBLIC_POD, DESIGN] } });
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={2} /></MemoryRouter>);
    await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
  });

  // A refusal as gone takes the row off. A read for an added pod that was
  // sent before it still lists the pod at its old choice, and must not bring
  // it back: a later choice there would read as narrowing and skip the ask.
  it('a read for an added pod never brings back a pod a save found gone', async () => {
    const FILES = { ...POD, mode: 'files', version: '1.4' };
    client.get.mockResolvedValue({ data: { pods: [FILES, PUBLIC_POD] } });
    let finishRead: (value: unknown) => void = () => {};
    const { rerender } = renderSharing();
    const row = await rowFor('Launch');
    expect(choice(row, 'Branch and files')).toBeChecked();

    client.get.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    client.put.mockRejectedValueOnce(refusal(404, 'agent_not_in_pod'));
    fireEvent.click(choice(row, 'Branch only'));
    await waitFor(() => expect(screen.queryByText('Launch')).not.toBeInTheDocument());

    await act(async () => {
      finishRead({ data: { pods: [FILES, { ...PUBLIC_POD, podName: 'Lobby renamed' }, { ...POD, podId: 'pod-3', podName: 'Design' }] } });
    });
    expect(await rowFor('Design')).toBeInTheDocument();
    expect(await rowFor('Lobby renamed')).toBeInTheDocument();
    expect(screen.queryByText('Launch')).not.toBeInTheDocument();
  });

  it('a read for an added pod that lands before the first list is the list, and the older one never replaces it', async () => {
    let finishFirst: (value: unknown) => void = () => {};
    client.get.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    const { rerender } = renderSharing();
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(1));
    client.get.mockResolvedValueOnce({ data: { pods: [POD, PUBLIC_POD, { ...POD, podId: 'pod-3', podName: 'Design' }] } });
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    expect(await rowFor('Design')).toBeInTheDocument();

    await act(async () => { finishFirst({ data: { pods: [POD, PUBLIC_POD] } }); });
    expect(await rowFor('Design')).toBeInTheDocument();
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  it('a read for an added pod that fails keeps the list, says so and offers a retry', async () => {
    const { rerender } = renderSharing();
    await rowFor('Launch');
    client.get.mockRejectedValueOnce(refusal(500));
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.loadFailed'));
    expect(await rowFor('Launch')).toBeInTheDocument();

    client.get.mockResolvedValue({ data: { pods: [POD, PUBLIC_POD, { ...POD, podId: 'pod-3', podName: 'Design' }] } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('agentSettings.workSharing.retry') }));
    expect(await rowFor('Design')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  // Retry after a failed read for an added pod reads the list the same way,
  // so a save on the way meanwhile keeps its answer: the retry's read was
  // served before the save landed and arrives after it.
  it('a retry with rows on screen never undoes a save that landed while it was on the way', async () => {
    client.get.mockResolvedValue({ data: { pods: [{ ...POD, version: '1.4' }, PUBLIC_POD] } });
    const { rerender } = renderSharing();
    await rowFor('Launch');
    client.get.mockRejectedValueOnce(refusal(500));
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    await screen.findByRole('button', { name: i18n.t('agentSettings.workSharing.retry') });

    let finishSave: (value: unknown) => void = () => {};
    let finishRead: (value: unknown) => void = () => {};
    client.put.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    await turnOnBranch(await rowFor('Launch'));
    await waitFor(() => expect(client.put).toHaveBeenCalledTimes(1));
    client.get.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('agentSettings.workSharing.retry') }));
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(3));

    await act(async () => { finishSave({ data: { ...POD, mode: 'branch', eligible: true, version: '1.5' } }); });
    await act(async () => { finishRead({ data: { pods: [{ ...POD, version: '1.4' }, PUBLIC_POD] } }); });
    expect(choice(await rowFor('Launch'), 'Branch only')).toBeChecked();
    expect(screen.queryByRole('button', { name: i18n.t('agentSettings.workSharing.retry') })).not.toBeInTheDocument();
  });

  // The first list was still on the way when the read for the added pod
  // failed: the first list predates the pod, so it says it may be missing.
  it('a failed read for an added pod still says so when the first list lands after it', async () => {
    let finishFirst: (value: unknown) => void = () => {};
    client.get.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    const { rerender } = renderSharing();
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(1));
    client.get.mockRejectedValueOnce(new Error('Network Error'));
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));

    await act(async () => { finishFirst({ data: { pods: [POD, PUBLIC_POD] } }); });
    expect(await rowFor('Launch')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.loadFailed'));
  });

  // The first list failed, the page added a pod, and the owner pressed retry
  // while that read was on the way. Retry's list is newer, so the older one
  // landing after it changes nothing.
  it('a read for an added pod that lands after a newer retry changes nothing', async () => {
    client.get.mockRejectedValueOnce(refusal(500));
    const { rerender } = renderSharing();
    await screen.findByRole('alert');
    let finishAdd: (value: unknown) => void = () => {};
    client.get.mockImplementationOnce(() => new Promise((resolve) => { finishAdd = resolve; }));
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));

    client.get.mockResolvedValueOnce({ data: { pods: [{ ...POD, mode: 'branch' }, PUBLIC_POD, { ...POD, podId: 'pod-3', podName: 'Design' }] } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('agentSettings.workSharing.retry') }));
    const row = await rowFor('Launch');
    expect(await rowFor('Design')).toBeInTheDocument();

    await act(async () => { finishAdd({ data: { pods: [POD, PUBLIC_POD] } }); });
    expect(await rowFor('Design')).toBeInTheDocument();
    expect(choice(row, 'Branch only')).toBeChecked();
  });

  it('a read for an added pod refused as not the owner changes nothing', async () => {
    const { rerender } = renderSharing();
    await rowFor('Launch');
    client.get.mockRejectedValueOnce(refusal(403));
    rerender(<MemoryRouter><V2AgentWorkSharing agentName="codex" instanceId="laptop" refreshKey={1} /></MemoryRouter>);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    expect(await rowFor('Launch')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('an agent in no pod shows nothing', async () => {
    client.get.mockResolvedValue({ data: { pods: [] } });
    const { container } = renderSharing();
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  // ADR-038 §9 (F767): the owner can also let other agents in the pod be told
  // this agent's work. Only agents whose owners did the same get anything.
  describe('telling other agents in the pod', () => {
    const url = '/api/registry/agents/codex/work-sharing/pods/pod-1';
    const LABEL = 'Also tell other agents in this pod';
    const pods = (pod: Record<string, unknown>) => ({
      data: { pods: [{ ...POD, otherAgents: 3, version: '2.0', ...pod }, PUBLIC_POD] },
    });
    const agentsSwitch = (row: HTMLElement) => within(row).getByRole('switch', { name: LABEL }) as HTMLInputElement;

    it('shows only under branch or files', async () => {
      client.get.mockResolvedValue({
        data: {
          pods: [
            { ...POD, otherAgents: 3 },
            { ...POD, podId: 'pod-3', podName: 'Branchy', mode: 'branch' },
            { ...POD, podId: 'pod-4', podName: 'Filey', mode: 'files', toAgents: true },
          ],
        },
      });
      renderSharing();
      expect(within(await rowFor('Launch')).queryByRole('switch')).not.toBeInTheDocument();
      expect(agentsSwitch(await rowFor('Branchy'))).not.toBeChecked();
      expect(agentsSwitch(await rowFor('Filey'))).toBeChecked();
    });

    it('turning it on asks first, naming the pod and how many other agents are in it, and differs by mode', async () => {
      client.get.mockResolvedValue({
        data: {
          pods: [
            { ...POD, otherAgents: 3, mode: 'files' },
            { ...POD, podId: 'pod-3', podName: 'Branchy', otherAgents: 1, mode: 'branch' },
          ],
        },
      });
      renderSharing();
      fireEvent.click(agentsSwitch(await rowFor('Launch')));
      const files = await screen.findByRole('alertdialog');
      expect(files).toHaveTextContent('3 other agents are in Launch.');
      expect(files).toHaveTextContent('Any whose owner turned this on too will see your name, this agent\'s branch');
      expect(files).toHaveTextContent('the names of files they both changed. They won\'t see any other file names.');
      expect(files).toHaveTextContent("other companies' AI models");
      expect(files).toHaveTextContent("turning this off later can't take back what they've already seen.");
      expect(files).not.toHaveTextContent('nothing about its files');
      fireEvent.click(within(files).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

      fireEvent.click(agentsSwitch(await rowFor('Branchy')));
      const branch = await screen.findByRole('alertdialog');
      expect(branch).toHaveTextContent('1 other agent is in Branchy.');
      expect(branch).toHaveTextContent('will see your name and the branch this agent is working on, but nothing about its files.');
      // Branch mode stores no paths, so no count either.
      expect(branch).not.toHaveTextContent('how many files');
      expect(branch).not.toHaveTextContent('both changed');
      expect(branch).toHaveTextContent("other companies' AI models");
      expect(branch).toHaveTextContent("can't take back what it's already seen");
    });

    it('a pod with no other agents yet still asks, and says so', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch', otherAgents: 0 }));
      renderSharing();
      fireEvent.click(agentsSwitch(await rowFor('Launch')));
      expect(await screen.findByRole('alertdialog')).toHaveTextContent('No other agents are in Launch yet.');
    });

    it('a cancelled confirm sends nothing and leaves it off', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch' }));
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(agentsSwitch(row));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      expect(client.put).not.toHaveBeenCalled();
      expect(agentsSwitch(row)).not.toBeChecked();
    });

    it('a confirmed one sends the mode, toAgents and the version, and shows it on', async () => {
      client.get.mockResolvedValue(pods({ mode: 'files' }));
      client.put.mockResolvedValueOnce({ data: { ...POD, mode: 'files', toAgents: true, version: '2.1' } });
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(agentsSwitch(row));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(client.put).toHaveBeenCalledWith(url, {
        mode: 'files', toAgents: true, instanceId: 'laptop', expectedVersion: '2.0',
      }));
      await waitFor(() => expect(agentsSwitch(row)).toBeChecked());
    });

    it('turning it off sends false without asking', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch', toAgents: true }));
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(agentsSwitch(row));
      await waitFor(() => expect(client.put).toHaveBeenCalledWith(url, {
        mode: 'branch', toAgents: false, instanceId: 'laptop', expectedVersion: '2.0',
      }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(agentsSwitch(row)).not.toBeChecked());
    });

    it('setting the mode to off sends toAgents false and hides the switch', async () => {
      client.get.mockResolvedValue(pods({ mode: 'files', toAgents: true }));
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(choice(row, 'Off'));
      await waitFor(() => expect(client.put).toHaveBeenCalledWith(url, {
        mode: 'off', toAgents: false, instanceId: 'laptop', expectedVersion: '2.0',
      }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(within(row).queryByRole('switch')).not.toBeInTheDocument());
    });

    it('moving between branch and files keeps it, and widening to files says agents get file names too', async () => {
      client.get.mockResolvedValue(pods({ mode: 'files', toAgents: true }));
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(choice(row, 'Branch only'));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, {
        mode: 'branch', toAgents: true, instanceId: 'laptop', expectedVersion: '2.0',
      }));
      await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
      expect(agentsSwitch(row)).toBeChecked();

      fireEvent.click(choice(row, 'Branch and files'));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('The 4 members of Launch will see the repo, branch and changed file names');
      expect(dialog).toHaveTextContent('Other agents in this pod whose owners turned this on too will now also see how many files this agent changed and the names of files they both changed.');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, expect.objectContaining({ mode: 'files', toAgents: true })));
      await waitFor(() => expect(agentsSwitch(row)).toBeChecked());
    });

    it('a pod that went public can turn it off but not on', async () => {
      client.get.mockResolvedValue({
        data: {
          pods: [
            { ...PUBLIC_POD, mode: 'branch', toAgents: true },
            { ...PUBLIC_POD, podId: 'pod-5', podName: 'Plaza', mode: 'branch' },
          ],
        },
      });
      renderSharing();
      expect(agentsSwitch(await rowFor('Lobby'))).not.toBeDisabled();
      expect(agentsSwitch(await rowFor('Plaza'))).toBeDisabled();
    });

    // The server takes a save that only narrows on a pod that went public, so
    // turning the switch off there saves, and the row shows what was saved.
    it('on a pod that went public, turning it off saves without asking and shows the saved answer', async () => {
      client.get.mockResolvedValue({ data: { pods: [{ ...PUBLIC_POD, mode: 'branch', toAgents: true, version: '3.0' }] } });
      client.put.mockResolvedValue({ data: { ...PUBLIC_POD, mode: 'branch', toAgents: false, version: '3.1' } });
      renderSharing();
      const row = await rowFor('Lobby');
      fireEvent.click(agentsSwitch(row));
      await waitFor(() => expect(client.put).toHaveBeenCalledWith('/api/registry/agents/codex/work-sharing/pods/pod-2', {
        mode: 'branch', toAgents: false, instanceId: 'laptop', expectedVersion: '3.0',
      }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(agentsSwitch(row)).not.toBeChecked());
      expect(choice(row, 'Branch only')).toBeChecked();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      // Off now, it can't come back on there.
      expect(agentsSwitch(row)).toBeDisabled();
    });

    // A lost withdrawal leaves the row unconfirmed. On a public pod the owner
    // can still send it again, fenced on the version read, and nothing wider.
    it('on a pod that went public, a lost "agents off, keep files" can be sent again', async () => {
      const lobby = '/api/registry/agents/codex/work-sharing/pods/pod-2';
      client.get.mockResolvedValue({ data: { pods: [{ ...PUBLIC_POD, mode: 'files', toAgents: true, version: '5.0' }] } });
      client.put.mockRejectedValueOnce(new Error('Network Error'));
      renderSharing();
      const row = await rowFor('Lobby');
      fireEvent.click(agentsSwitch(row));
      await waitFor(() => expect(client.put).toHaveBeenCalledWith(lobby, {
        mode: 'files', toAgents: false, instanceId: 'laptop', expectedVersion: '5.0',
      }));
      // Read again at the same version: unconfirmed, nothing shows as stored.
      await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Lobby' }));
      expect(choice(row, 'Branch and files')).not.toBeChecked();

      // Files again (on an unconfirmed row a mode turns the switch off) and
      // Branch narrow what was read; both stay open, and Off does too.
      expect(choice(row, 'Branch and files')).not.toBeDisabled();
      expect(choice(row, 'Branch only')).not.toBeDisabled();
      expect(choice(row, 'Off')).not.toBeDisabled();
      client.put.mockResolvedValueOnce({ data: { ...PUBLIC_POD, mode: 'files', toAgents: false, version: '5.1' } });
      fireEvent.click(choice(row, 'Branch and files'));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(lobby, {
        mode: 'files', toAgents: false, instanceId: 'laptop', expectedVersion: '5.0',
      }));
      // A narrowing on a pod that shows nobody anything doesn't ask.
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(choice(row, 'Branch and files')).toBeChecked());
      expect(agentsSwitch(row)).not.toBeChecked();
      expect(agentsSwitch(row)).toBeDisabled();
    });

    it('on a pod that went public, an unconfirmed row offers nothing wider than what it read', async () => {
      client.get.mockResolvedValue({ data: { pods: [{ ...PUBLIC_POD, mode: 'branch', toAgents: false, version: '6.0' }] } });
      client.put.mockRejectedValueOnce(new Error('Network Error'));
      renderSharing();
      const row = await rowFor('Lobby');
      fireEvent.click(choice(row, 'Off'));
      await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Lobby' }));
      // branch, agents off: nothing but Off narrows it.
      expect(choice(row, 'Branch only')).toBeDisabled();
      expect(choice(row, 'Branch and files')).toBeDisabled();
      expect(choice(row, 'Off')).not.toBeDisabled();
    });

    it('on a pod that went public, a narrower mode can be chosen and a wider one can\'t', async () => {
      client.get.mockResolvedValue({ data: { pods: [{ ...PUBLIC_POD, mode: 'files', toAgents: true, version: '4.0' }] } });
      client.put.mockResolvedValue({ data: { ...PUBLIC_POD, mode: 'branch', toAgents: true, version: '4.1' } });
      renderSharing();
      const row = await rowFor('Lobby');
      expect(choice(row, 'Branch only')).not.toBeDisabled();
      fireEvent.click(choice(row, 'Branch only'));
      await waitFor(() => expect(client.put).toHaveBeenCalledWith('/api/registry/agents/codex/work-sharing/pods/pod-2', {
        mode: 'branch', toAgents: true, instanceId: 'laptop', expectedVersion: '4.0',
      }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(choice(row, 'Branch only')).toBeChecked());
      expect(choice(row, 'Branch and files')).toBeDisabled();
      expect(agentsSwitch(row)).toBeChecked();
    });

    it('a 409 for a choice that landed first shows what is stored now, switch included', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch' }));
      client.put.mockRejectedValueOnce(Object.assign(new Error('refused'), {
        response: { status: 409, data: { code: 'work_sharing_changed', mode: 'files', toAgents: true, version: '2.4' } },
      }));
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(agentsSwitch(row));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.changed', { pod: 'Launch' }));
      await waitFor(() => expect(choice(row, 'Branch and files')).toBeChecked());
      expect(agentsSwitch(row)).toBeChecked();
      // The next save goes on the version the refusal named.
      fireEvent.click(agentsSwitch(row));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, {
        mode: 'files', toAgents: false, instanceId: 'laptop', expectedVersion: '2.4',
      }));
    });

    it('a 409 that doesn\'t say what is stored for the switch reads the pod again', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch' }));
      client.put.mockRejectedValueOnce(Object.assign(new Error('refused'), {
        response: { status: 409, data: { code: 'work_sharing_changed', mode: 'branch', version: '2.4' } },
      }));
      renderSharing();
      const row = await rowFor('Launch');
      client.get.mockResolvedValue(pods({ mode: 'branch', toAgents: true, version: '2.4' }));
      fireEvent.click(agentsSwitch(row));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));

      await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(agentsSwitch(row)).toBeChecked());
      expect(choice(row, 'Branch only')).toBeChecked();
    });

    it('a save whose outcome is unknown reads again; at the same version nothing shows as stored and the switch hides', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch' }));
      client.put.mockRejectedValueOnce(new Error('Network Error'));
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(agentsSwitch(row));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));

      await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.unconfirmed', { pod: 'Launch' }));
      expect(choice(row, 'Branch only')).not.toBeChecked();
      expect(within(row).queryByRole('switch')).not.toBeInTheDocument();

      // Choosing a mode again asks first (the stored choice counts as off) and
      // doesn't carry the unconfirmed switch with it.
      fireEvent.click(choice(row, 'Branch only'));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).not.toHaveTextContent('other agents');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(client.put).toHaveBeenLastCalledWith(url, {
        mode: 'branch', toAgents: false, instanceId: 'laptop', expectedVersion: '2.0',
      }));
    });

    it('a 400 keeps the row as it was and says the save failed', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch' }));
      client.put.mockRejectedValueOnce(refusal(400, 'invalid_to_agents'));
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(agentsSwitch(row));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('agentSettings.workSharing.saveFailed'));
      expect(agentsSwitch(row)).not.toBeChecked();
      expect(client.get).toHaveBeenCalledTimes(1);
    });

    it('a server that doesn\'t answer with the switch shows it off', async () => {
      client.get.mockResolvedValue(pods({ mode: 'branch' }));
      client.put.mockResolvedValueOnce({ data: { ...POD, mode: 'branch', version: '2.1' } });
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(agentsSwitch(row));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn on' }));
      await waitFor(() => expect(client.put).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(agentsSwitch(row)).not.toBeChecked());
    });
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

  it('the switch and its confirm read Chinese under zh-CN', async () => {
    client.get.mockResolvedValue({
      data: {
        pods: [
          { ...POD, otherAgents: 3, mode: 'files' },
          { ...POD, podId: 'pod-3', podName: '设计组', otherAgents: 2, mode: 'branch' },
        ],
      },
    });
    await i18n.changeLanguage('zh-CN');
    try {
      renderSharing();
      const row = await rowFor('Launch');
      fireEvent.click(within(row).getByRole('switch', { name: '也告诉这个 Pod 里的其他智能体' }));
      const files = await screen.findByRole('alertdialog');
      expect(files).toHaveTextContent('Launch 里还有3个其他智能体。');
      expect(files).toHaveTextContent('会看到你的名字、这个智能体的分支');
      expect(files).toHaveTextContent('以及双方都改动过的文件名');
      expect(files).toHaveTextContent('其他公司的 AI 模型');
      fireEvent.click(within(files).getByRole('button', { name: '取消' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

      fireEvent.click(within(await rowFor('设计组')).getByRole('switch'));
      const branch = await screen.findByRole('alertdialog');
      expect(branch).toHaveTextContent('设计组里还有2个其他智能体。');
      expect(branch).toHaveTextContent('会看到你的名字和这个智能体正在处理的分支，但看不到任何文件信息');
      expect(branch).not.toHaveTextContent('改动了几个文件');
      expect(within(branch).getByRole('button', { name: '开启共享' })).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
