import React from 'react';
import {
  act, fireEvent, render, screen, waitFor, within,
} from '@testing-library/react';
import V2AgentDeleteRow from '../agents/V2AgentDeleteRow';
import i18n, { i18nReady } from '../../i18n';

// F818: the owner deletes an agent in one action, told first what goes and what
// stays. Clearing its memory is a separate choice, unticked until they tick it.

jest.mock('../../utils/axiosConfig', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const client = (jest.requireMock('../../utils/axiosConfig') as {
  default: { get: jest.Mock; post: jest.Mock };
}).default;

const answer = (fields = {}) => ({ data: { agentName: 'scout', instanceId: 'default', pods: 3, dms: 1, ...fields } });
const refusal = (status: number, error?: string) => Object.assign(new Error('refused'), {
  response: { status, data: error ? { error } : {} },
});
const row = (props = {}) => (
  <V2AgentDeleteRow agentName="scout" instanceId="default" label="Scout" onDeleted={jest.fn()} {...props} />
);
const press = () => fireEvent.click(screen.getByRole('button', { name: 'Delete agent' }));
const accept = async () => {
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete agent' }));
  return dialog;
};

describe('an owner deletes their agent from its settings (F818)', () => {
  beforeAll(async () => {
    await i18nReady;
    await i18n.changeLanguage('en');
  });
  beforeEach(() => { jest.clearAllMocks(); });

  test('says what goes and what stays, then deletes it and keeps its memory', async () => {
    client.get.mockResolvedValue(answer());
    client.post.mockResolvedValue({ data: { deleted: true, memoryCleared: false } });
    const onDeleted = jest.fn();
    render(row({ onDeleted }));
    const fold = await screen.findByTestId('agent-delete');
    expect(client.get).toHaveBeenCalledWith('/api/registry/agents/scout/deletion', { params: { instanceId: 'default' } });
    expect(fold).toHaveTextContent("It's in 3 pods and 1 DM.");
    expect(fold).toHaveTextContent('Everything it posted stays, under its name.');
    expect(screen.getByRole('checkbox', { name: /Also clear its memory/ })).not.toBeChecked();
    press();
    const dialog = await accept();
    expect(dialog).toHaveTextContent('Delete Scout?');
    expect(dialog).toHaveTextContent('Its memory is kept.');
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(false));
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(client.post).toHaveBeenCalledWith('/api/registry/agents/scout/delete', { instanceId: 'default', clearMemory: false });
  });

  test('clears its memory only once that is ticked, and says it cannot come back', async () => {
    client.get.mockResolvedValue(answer());
    client.post.mockResolvedValue({ data: { deleted: true, memoryCleared: true } });
    const onDeleted = jest.fn();
    render(row({ onDeleted }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Also clear its memory/ }));
    press();
    const dialog = await accept();
    expect(dialog).toHaveTextContent('Delete Scout and clear its memory?');
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(true));
    expect(client.post).toHaveBeenCalledWith('/api/registry/agents/scout/delete', { instanceId: 'default', clearMemory: true });
  });

  test('says so in place of the box when its memory stays, and never asks to clear it', async () => {
    client.get.mockResolvedValue(answer({ memoryStays: true }));
    client.post.mockResolvedValue({ data: { deleted: true, memoryCleared: false, memoryStays: true } });
    const onDeleted = jest.fn();
    render(row({ onDeleted }));
    expect(await screen.findByTestId('agent-delete-memory-stays')).toHaveTextContent(i18n.t('deleteAgent.memoryStays'));
    expect(screen.queryByRole('checkbox')).toBeNull();
    press();
    const dialog = await accept();
    expect(dialog).toHaveTextContent('Its memory is kept.');
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(false));
    expect(client.post).toHaveBeenCalledWith('/api/registry/agents/scout/delete', { instanceId: 'default', clearMemory: false });
  });

  test('a box ticked before the memory was known to stay asks for nothing', async () => {
    client.get.mockResolvedValueOnce(answer()).mockResolvedValue(answer({ memoryStays: true }));
    client.post.mockResolvedValue({ data: { deleted: true, memoryCleared: false, memoryStays: true } });
    const { rerender } = render(row({ refreshKey: 0 }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Also clear its memory/ }));
    rerender(row({ refreshKey: 1 }));
    await screen.findByTestId('agent-delete-memory-stays');
    press();
    expect(await accept()).toHaveTextContent('Its memory is kept.');
    await waitFor(() => expect(client.post).toHaveBeenCalledTimes(1));
    expect(client.post).toHaveBeenCalledWith('/api/registry/agents/scout/delete', { instanceId: 'default', clearMemory: false });
  });

  test('cancelling the question sends nothing', async () => {
    client.get.mockResolvedValue(answer());
    render(row());
    await screen.findByTestId('agent-delete');
    press();
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(client.post).not.toHaveBeenCalled();
  });

  test.each([403, 404])('anyone the server refuses (%i) sees no row', async (status) => {
    client.get.mockRejectedValue(refusal(status, 'not_owner'));
    render(row());
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('agent-delete')).toBeNull());
  });

  test.each([
    ['another_installer', 'Someone else added it to a pod too'],
    ['accept_in_progress', 'Someone is accepting it from you right now'],
  ])('%s explains why and offers no button', async (blocked, text) => {
    client.get.mockResolvedValue(answer({ blocked }));
    render(row());
    expect(await screen.findByTestId('agent-delete-blocked')).toHaveTextContent(text);
    expect(screen.queryByRole('button', { name: 'Delete agent' })).toBeNull();
  });

  test('a delete that stopped partway is not called done, and can be tried again', async () => {
    client.get.mockResolvedValue(answer());
    client.post.mockRejectedValueOnce(refusal(500, 'server_error'))
      .mockResolvedValueOnce({ data: { deleted: true, memoryCleared: false } });
    const onDeleted = jest.fn();
    render(row({ onDeleted }));
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    expect(await screen.findByRole('alert')).toHaveTextContent('part of it may already be done');
    expect(onDeleted).not.toHaveBeenCalled();
    press();
    await accept();
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  });

  test('an answer that does not say it was deleted is not called done', async () => {
    client.get.mockResolvedValue(answer());
    client.post.mockResolvedValue({ data: {} });
    const onDeleted = jest.fn();
    render(row({ onDeleted }));
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  test('someone adding it while the question is open turns into the reason, not a failure', async () => {
    client.get.mockResolvedValueOnce(answer()).mockResolvedValue(answer({ blocked: 'another_installer' }));
    client.post.mockRejectedValue(refusal(409, 'another_installer'));
    render(row());
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    expect(await screen.findByTestId('agent-delete-blocked')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test.each([
    ['another_installer', 'Someone else added it to a pod too'],
    ['accept_in_progress', 'Someone is accepting it from you right now'],
  ])('a refused delete keeps its reason (%s) when the read after it fails', async (code, text) => {
    client.get.mockResolvedValueOnce(answer()).mockRejectedValue(new Error('offline'));
    client.post.mockRejectedValue(refusal(409, code));
    render(row());
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    expect(await screen.findByTestId('agent-delete-blocked')).toHaveTextContent(text);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('agent-delete-blocked')).toHaveTextContent(text);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test.each([
    ['another_installer', 'Someone else added it to a pod too'],
    ['accept_in_progress', 'Someone is accepting it from you right now'],
  ])('a delete that stopped partway still says so when trying again is refused (%s), beside the reason', async (code, text) => {
    client.get.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer({ pods: 1 }))
      .mockResolvedValue(answer({ pods: 1, blocked: code }));
    client.post.mockRejectedValueOnce(refusal(500, 'server_error')).mockRejectedValue(refusal(409, code));
    render(row());
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    expect(await screen.findByRole('alert')).toHaveTextContent('part of it may already be done');
    press();
    await accept();
    expect(await screen.findByTestId('agent-delete-blocked')).toHaveTextContent(text);
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('alert')).toHaveTextContent('part of it may already be done');
    expect(screen.getByTestId('agent-delete-blocked')).toHaveTextContent(text);
    // They can finish it from here once the reason is gone.
    expect(screen.getByRole('button', { name: 'Delete agent' })).toBeEnabled();
    // While that runs, the panel says it is deleting, not only the old reason.
    client.post.mockReturnValue(new Promise(() => {}));
    press();
    await accept();
    expect(await screen.findByRole('button', { name: 'Deleting…' })).toBeDisabled();
  });

  test('a delete stopped partway by somebody adding it says both', async () => {
    client.get.mockResolvedValueOnce(answer()).mockResolvedValue(answer({ blocked: 'another_installer' }));
    client.post.mockRejectedValue(refusal(409, 'agent_changed'));
    render(row());
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    expect(await screen.findByRole('alert')).toHaveTextContent('part of it may already be done');
    expect(await screen.findByTestId('agent-delete-blocked')).toHaveTextContent('Someone else added it to a pod too');
  });

  test('a delete that stopped partway still says so once the agent is not theirs to read', async () => {
    client.get.mockResolvedValueOnce(answer()).mockRejectedValue(refusal(403, 'not_owner'));
    client.post.mockRejectedValueOnce(refusal(500, 'server_error')).mockRejectedValue(refusal(403, 'not_owner'));
    render(row());
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alert')).toHaveTextContent('part of it may already be done');
    // Trying again is refused, which undoes nothing of what the first try did.
    press();
    await accept();
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole('alert')).toHaveTextContent('part of it may already be done');
  });

  test.each([
    ['the first delete', false],
    ['trying again', true],
  ])('a read refused while %s runs hides nothing, so one that stops partway still says so', async (_label, again) => {
    let refuseRead = () => {};
    let stopDelete = () => {};
    client.get.mockResolvedValueOnce(answer())
      .mockImplementationOnce(() => new Promise((_ok, no) => { refuseRead = () => no(refusal(403, 'not_owner')); }))
      .mockRejectedValue(refusal(403, 'not_owner'));
    if (again) client.post.mockRejectedValueOnce(refusal(500, 'server_error'));
    client.post.mockImplementation(() => new Promise((_ok, no) => { stopDelete = () => no(refusal(500, 'server_error')); }));
    const { rerender } = render(row({ refreshKey: 0 }));
    await screen.findByTestId('agent-delete');
    if (again) {
      press();
      await accept();
      await screen.findByRole('alert');
    } else rerender(row({ refreshKey: 1 }));
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(2));
    press();
    await accept();
    await screen.findByRole('button', { name: 'Deleting…' });
    await act(async () => { refuseRead(); });
    expect(screen.getByRole('button', { name: 'Deleting…' })).toBeDisabled();
    await act(async () => { stopDelete(); });
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole('alert')).toHaveTextContent('part of it may already be done');
  });

  test('a delete refused because it is not theirs any more takes the row away, and claims no partial delete', async () => {
    client.get.mockResolvedValueOnce(answer()).mockRejectedValue(refusal(403, 'not_owner'));
    client.post.mockRejectedValue(refusal(403, 'not_owner'));
    render(row());
    await screen.findByTestId('agent-delete');
    press();
    await accept();
    await waitFor(() => expect(screen.queryByTestId('agent-delete')).toBeNull());
  });

  test.each([
    ['a network error', () => new Error('offline')],
    ['a server error', () => refusal(500, 'server_error')],
  ])('%s on the first read is said, and can be tried again', async (_, failure) => {
    client.get.mockRejectedValueOnce(failure()).mockResolvedValue(answer());
    render(row());
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this.");
    expect(screen.queryByRole('button', { name: 'Delete agent' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByTestId('agent-delete')).toHaveTextContent("It's in 3 pods and 1 DM."));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('counts again when the page says its pods changed', async () => {
    client.get.mockResolvedValueOnce(answer({ pods: 1 })).mockResolvedValue(answer({ pods: 2 }));
    const { rerender } = render(row({ refreshKey: 0 }));
    expect(await screen.findByTestId('agent-delete')).toHaveTextContent("It's in 1 pod and 1 DM.");
    rerender(row({ refreshKey: 1 }));
    await waitFor(() => expect(screen.getByTestId('agent-delete')).toHaveTextContent("It's in 2 pods and 1 DM."));
  });

  test('in Chinese, spaces the counts by the text beside them', async () => {
    client.get.mockResolvedValue(answer());
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    try {
      render(row());
      expect(await screen.findByTestId('agent-delete')).toHaveTextContent('它目前在3个 Pod 和1个私信会话里。');
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});
