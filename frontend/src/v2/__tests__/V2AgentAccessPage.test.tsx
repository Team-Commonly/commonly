import React from 'react';
import fs from 'fs';
import path from 'path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import i18n, { i18nReady } from '../../i18n';
import { setupFocusManagement } from '../../utils/focusUtils';
import V2AgentAccessPage, { agentAccessPath } from '../agents/V2AgentAccessPage';

// F788 PR A: the agent's ownership and access page. The API is mocked with
// the contract's exact shape (GET /api/agent-card/:agentName/:instanceId).

const mockGet = jest.fn();
const mockPut = jest.fn();
const mockApi = { get: mockGet, put: mockPut };
jest.mock('../hooks/useV2Api', () => ({ useV2Api: () => mockApi }));

const CARD_URL = '/api/agent-card/scout/ops';
const REVIEW_URL = '/api/agent-card/scout/ops/review';

type Card = Record<string, any>;
const card = (overrides: Card = {}): Card => ({
  agent: { agentName: 'scout', instanceId: 'ops', displayName: 'Scout', avatarUrl: null, userId: 'u-scout' },
  viewer: { role: 'member', canSetReview: false },
  owner: { userId: 'u-ana', username: 'ana', displayName: 'Ana' },
  installers: [{ podId: 'p-ops', podName: 'Ops', userId: 'u-dan', username: 'dan' }],
  runs: {
    kind: 'computer', runtimeType: 'wrapper', model: null, keySource: 'owner', machineName: null, ownKey: null,
  },
  grants: [{
    id: 'g1', podId: 'p-ops', podName: 'Ops', connector: 'GitHub', tools: ['read_issues', 'open_pull_requests'],
    // Local noon: Jan 3 wherever the suite runs, as dateLabel formats it.
    writeMode: null, endsAt: new Date(2027, 0, 3, 12).toISOString(),
    connection: { kind: 'person', userId: 'u-ana', username: 'Ana' },
  }],
  workSharing: null,
  approvals: [{
    id: 'a1', kind: 'tool_call', summary: 'post to #ops', decision: 'approved', detail: null,
    decidedAt: '2026-12-03T14:02:00.000Z', podId: 'p-ops', podName: 'Ops',
    decidedBy: { userId: 'u-ana', username: 'Ana' },
  }],
  review: { reviewBy: null, setBy: null, setAt: null, due: false, dueReason: null },
  pods: [{ podId: 'p-ops', name: 'Ops', type: 'team' }],
  hiddenPods: 0,
  ...overrides,
});
const ownerCard = (overrides: Card = {}) => card({
  viewer: { role: 'owner', canSetReview: true },
  runs: {
    kind: 'computer', runtimeType: 'wrapper', model: 'claude-sonnet', keySource: 'owner',
    machineName: 'ana-macbook', ownKey: { set: true, setAt: '2026-11-20T09:00:00.000Z' },
  },
  workSharing: [{ podId: 'p-ops', podName: 'Ops', mode: 'branch' }],
  ...overrides,
});

const wire = (body: Card | (() => Promise<unknown>)) => {
  mockGet.mockImplementation((url: string) => {
    if (url === CARD_URL) return typeof body === 'function' ? body() : Promise.resolve(body);
    return Promise.reject(new Error(`unexpected ${url}`));
  });
};
const httpError = (status: number, code?: string) => Object.assign(new Error('http'), { response: { status, data: code ? { code } : {} } });
const setup = () => render(
  <MemoryRouter initialEntries={['/v2/agents/scout/ops/access']}>
    <Routes><Route path="/v2/agents/:agentName/:instanceId/access" element={<V2AgentAccessPage />} /></Routes>
  </MemoryRouter>,
);
const readBlob = (blob: Blob) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsText(blob);
});
// A day the date input accepts whenever the suite runs: 30 days out.
const IN_RANGE = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
const section = (name: RegExp | string) => screen.getByRole('region', { name });

beforeEach(async () => {
  mockGet.mockReset();
  mockPut.mockReset();
  await i18nReady;
  await i18n.changeLanguage('en');
});
afterEach(async () => { await i18n.changeLanguage('en'); });

test('builds the page path from the agent identity', () => {
  expect(agentAccessPath('scout', 'ops')).toBe('/v2/agents/scout/ops/access');
  expect(agentAccessPath('a b', undefined)).toBe('/v2/agents/a%20b/default/access');
});

test('a member sees owner, installers, runs, reach and approvals, but no date input, machine or work sharing', async () => {
  wire(card());
  setup();
  expect(await screen.findByRole('heading', { level: 1, name: 'Scout' })).toBeInTheDocument();
  expect(mockGet).toHaveBeenCalledWith(CARD_URL);
  const owns = section('Who owns it');
  expect(within(owns).getByText('Ana')).toBeInTheDocument();
  expect(within(owns).getByText('Installed in Ops by dan')).toBeInTheDocument();
  expect(within(section('Where it runs')).getByText("Runs on its owner's computer, on its owner's own model account.")).toBeInTheDocument();
  expect(screen.queryByText(/ana-macbook/)).toBeNull();
  expect(screen.queryByRole('region', { name: "Where it's working" })).toBeNull();
  expect(screen.queryByLabelText('Review date')).toBeNull();
  expect(within(section('Review')).getByText('No review date set.')).toBeInTheDocument();
  expect(screen.queryByText('Review due')).toBeNull();
  // No hidden pods, no footer.
  expect(screen.queryByText(/pods? you're not in/)).toBeNull();
});

test('the owner gets the machine line, own-key line, work sharing and the date input', async () => {
  wire(ownerCard());
  setup();
  const runs = await screen.findByRole('region', { name: 'Where it runs' });
  expect(within(runs).getByText('Machine: ana-macbook')).toBeInTheDocument();
  expect(within(runs).getByText('Model: claude-sonnet')).toBeInTheDocument();
  expect(within(runs).getByText(/^Own model key set/)).toBeInTheDocument();
  expect(within(section("Where it's working")).getByText('Ops: Branch only')).toBeInTheDocument();
  expect(screen.getByLabelText('Review date')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  // PR B's Reassign owner lands in a marked slot; PR A puts no button there.
  const slot = section('Who owns it').querySelector('[data-slot="reassign-owner"]');
  expect(slot).not.toBeNull();
  expect(slot?.querySelector('button')).toBeNull();
});

test('a hosted agent on Commonly\'s key reads as one sentence', async () => {
  wire(card({ runs: { kind: 'hosted', runtimeType: 'native', model: null, keySource: 'commonly', machineName: null, ownKey: null } }));
  setup();
  expect(await screen.findByText("Runs on Commonly's hosted service, on Commonly's model key.")).toBeInTheDocument();
});

test.each([
  ['passed', '2026-11-01', 'The date has passed.'],
  ['owner_changed', '2027-03-01', 'A previous owner set it.'],
])('a due review shows the pill and the %s reason', async (reason, date, text) => {
  wire(card({ review: { reviewBy: date, setBy: { userId: 'u-old', username: 'olga' }, setAt: '2026-10-01T10:00:00.000Z', due: true, dueReason: reason } }));
  setup();
  expect(await screen.findByText('Review due')).toBeInTheDocument();
  const review = section('Review');
  expect(within(review).getByText(new RegExp(text.replace('.', '\\.')))).toBeInTheDocument();
  expect(within(review).getByText(/Set by olga on/)).toBeInTheDocument();
});

test('an approval whose decider is hidden reads "someone in this pod"', async () => {
  wire(card({
    approvals: [
      { id: 'a1', kind: 'tool_call', summary: 'post to #ops', decision: 'approved', detail: null, decidedAt: '2026-12-03T14:02:00.000Z', podId: 'p-ops', podName: 'Ops', decidedBy: { userId: 'u-ana', username: 'Ana' } },
      { id: 'a2', kind: 'tool_call', summary: 'ship the patch', decision: 'declined', detail: null, decidedAt: '2026-12-02T09:00:00.000Z', podId: 'p-ops', podName: 'Ops', decidedBy: null },
    ],
  }));
  setup();
  const list = await screen.findByRole('region', { name: 'Recent approvals' });
  const rows = within(list).getAllByRole('listitem');
  expect(rows[0]).toHaveTextContent(/Approved “post to #ops” · Ana · .+ · Ops/);
  expect(rows[1]).toHaveTextContent(/Turned down “ship the patch” · someone in this pod · .+ · Ops/);
});

test("a ruling whose reply was deleted says so in the reader's language", async () => {
  wire(card({
    approvals: [{ id: 'a4', kind: 'ruling', summary: 'Pick one', decision: 'ruled', detail: 'This message was deleted.', decidedAt: null, podId: 'p-ops', podName: 'Ops', decidedBy: { userId: 'u-ana', username: 'Ana' } }],
  }));
  setup();
  expect(await screen.findByText(/Ruled “This message was deleted\.” on “Pick one”/)).toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage('zh-CN'); });
  expect(screen.getByText(/就“Pick one”裁定：“这条消息已被删除。”/)).toBeInTheDocument();
});

test('an approval with no time, or a decider with no name left, still reads plainly', async () => {
  wire(card({
    approvals: [{ id: 'a3', kind: 'action', summary: 'add to pod', decision: 'resolved', detail: null, decidedAt: null, podId: 'p-ops', podName: 'Ops', decidedBy: { userId: 'u-gone', username: null } }],
  }));
  setup();
  const row = within(await screen.findByRole('region', { name: 'Recent approvals' })).getByRole('listitem');
  expect(row).toHaveTextContent('Closed “add to pod” · someone in this pod · Ops');
  expect(row).not.toHaveTextContent('1970');
});

test('empty grants and approvals each say so', async () => {
  wire(card({ grants: [], approvals: [] }));
  setup();
  expect(await screen.findByText("It has no access in any pod you're in.")).toBeInTheDocument();
  expect(screen.getByText("No approvals in pods you're in yet.")).toBeInTheDocument();
});

test('each grant connection kind names whose connection it uses', async () => {
  const grant = (id: string, connection: Card) => ({
    id, podId: 'p-ops', podName: 'Ops', connector: 'GitHub', tools: ['read_issues', 'open_pull_requests'], writeMode: null, endsAt: null, connection,
  });
  wire(card({
    grants: [
      grant('g1', { kind: 'owner', userId: 'u-ana', username: 'ana' }),
      grant('g2', { kind: 'person', userId: 'u-bo', username: 'Bo' }),
      grant('g3', { kind: 'hidden', userId: null, username: null }),
    ],
  }));
  setup();
  const rows = within(await screen.findByRole('region', { name: 'What it can reach' })).getAllByRole('listitem');
  expect(rows[0]).toHaveTextContent("GitHub in Ops: read issues, open pull requests. Uses its owner's connection.");
  expect(rows[1]).toHaveTextContent("Uses Bo's connection.");
  expect(rows[2]).toHaveTextContent("Uses someone's connection.");
});

test('a grant line names its connector once, keeps tool namespaces across connectors, and words a grant with no tools', async () => {
  const grant = (id: string, connector: string, tools: string[]) => ({
    id, podId: 'p-ops', podName: 'Ops', connector, tools, writeMode: null, endsAt: null,
    connection: { kind: 'hidden', userId: null, username: null },
  });
  wire(card({
    grants: [
      grant('g1', 'GitHub', ['github.read_issues', 'github.open_pull_request']),
      grant('g2', '', ['github.read_issues', 'linear.create_issue']),
      grant('g3', '', []),
    ],
  }));
  setup();
  const rows = within(await screen.findByRole('region', { name: 'What it can reach' })).getAllByRole('listitem');
  expect(rows[0]).toHaveTextContent(/^GitHub in Ops: read issues, open pull request\. /);
  expect(rows[1]).toHaveTextContent(/^In Ops: github\.read issues, linear\.create issue\. /);
  expect(rows[2]).toHaveTextContent(/^In Ops: no tools\. /);
});

test('a grant with an end date says when it ends', async () => {
  wire(card());
  setup();
  const row = within(await screen.findByRole('region', { name: 'What it can reach' })).getByRole('listitem');
  expect(row).toHaveTextContent(/^GitHub in Ops: read issues, open pull requests\. Uses Ana's connection\. Ends .*3.*\.$/);
});

test('hidden pods show as a count in the footer', async () => {
  wire(card({ hiddenPods: 2 }));
  setup();
  expect(await screen.findByText("It's also in 2 pods you're not in.")).toBeInTheDocument();
});

test('a 404 says you can\'t see this agent', async () => {
  wire(() => Promise.reject(httpError(404, 'agent_not_found')));
  setup();
  expect(await screen.findByRole('heading', { name: "You can't see this agent" })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
});

test('any other failure offers a retry', async () => {
  let calls = 0;
  wire(() => { calls += 1; return calls === 1 ? Promise.reject(httpError(500)) : Promise.resolve(card()); });
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Scout' })).toBeInTheDocument();
});

test('the owner saves a review date: the PUT body is the date, and the view takes the response', async () => {
  wire(ownerCard());
  mockPut.mockResolvedValue({ reviewBy: IN_RANGE, setBy: { userId: 'u-ana', username: 'ana' }, setAt: '2026-12-09T10:00:00.000Z', due: false, dueReason: null });
  setup();
  fireEvent.change(await screen.findByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledWith(REVIEW_URL, { reviewBy: IN_RANGE }));
  const review = section('Review');
  expect(await within(review).findByText(/Set by ana on/)).toBeInTheDocument();
  expect(within(review).getByText(/^Review by /)).toBeInTheDocument();
  expect(screen.getByLabelText('Review date')).toHaveValue(IN_RANGE);
});

test('clearing sends null', async () => {
  wire(ownerCard({ review: { reviewBy: '2027-01-01', setBy: { userId: 'u-ana', username: 'ana' }, setAt: '2026-12-01T00:00:00.000Z', due: false, dueReason: null } }));
  mockPut.mockResolvedValue({ reviewBy: null, setBy: null, setAt: null, due: false, dueReason: null });
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Clear' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledWith(REVIEW_URL, { reviewBy: null }));
  expect(await within(section('Review')).findByText('No review date set.')).toBeInTheDocument();
});

test('a 400 and a 403 on save each show their message', async () => {
  wire(ownerCard());
  mockPut.mockRejectedValueOnce(httpError(400, 'invalid_review_date'));
  setup();
  fireEvent.change(await screen.findByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Pick a date from today to two years from now.');
  mockPut.mockRejectedValueOnce(httpError(403, 'not_owner'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Only the agent's owner can set its review date."));
});

test('a 409 on save shows the save error and reloads the card, so the page shows the date as it now stands', async () => {
  let calls = 0;
  const now = { reviewBy: '2027-02-01', setBy: { userId: 'u-bo', username: 'bo' }, setAt: '2026-12-09T10:00:00.000Z', due: true, dueReason: 'owner_changed' };
  wire(() => {
    calls += 1;
    return Promise.resolve(calls === 1 ? ownerCard() : card({ review: now }));
  });
  mockPut.mockRejectedValueOnce(httpError(409, 'review_changed'));
  setup();
  fireEvent.change(await screen.findByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toHaveTextContent("The review date didn't save. Try again.");
  expect(await within(section('Review')).findByText(/Set by bo on/)).toBeInTheDocument();
  expect(mockGet).toHaveBeenCalledTimes(2);
  // The reloaded card says who may set it now: bo, not this viewer.
  expect(screen.queryByLabelText('Review date')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent("The review date didn't save. Try again.");
});

// The recovery read after a 409 is a late answer: it holds the save until it
// lands, and a newer save, another agent, or leaving the page drops it.
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const OLDER = '2027-02-01';
const olderReview = { reviewBy: OLDER, setBy: { userId: 'u-ana', username: 'ana' }, setAt: '2026-12-09T09:00:00.000Z', due: false, dueReason: null };

test('after a 409, the save stays busy until the recovery read has landed', async () => {
  const reload = deferred<Card>();
  let calls = 0;
  wire(() => { calls += 1; return calls === 1 ? Promise.resolve(ownerCard()) : reload.promise; });
  mockPut.mockRejectedValueOnce(httpError(409, 'review_changed'));
  setup();
  fireEvent.change(await screen.findByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toHaveTextContent("The review date didn't save. Try again.");
  await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  expect(screen.getByLabelText('Review date')).toBeDisabled();
  await act(async () => { reload.resolve(ownerCard({ review: olderReview })); });
  expect(await screen.findByRole('button', { name: 'Save' })).toBeEnabled();
  expect(screen.getByLabelText('Review date')).toHaveValue(OLDER);
});

test('a recovery read that lands after a retry saved a newer date is dropped: the page keeps the newer date and draft', async () => {
  const reload = deferred<Card>();
  let calls = 0;
  wire(() => { calls += 1; return calls === 1 ? Promise.resolve(ownerCard()) : reload.promise; });
  mockPut
    .mockRejectedValueOnce(httpError(409, 'review_changed'))
    .mockResolvedValueOnce({ reviewBy: IN_RANGE, setBy: { userId: 'u-ana', username: 'ana' }, setAt: '2026-12-09T10:00:00.000Z', due: false, dueReason: null });
  setup();
  fireEvent.change(await screen.findByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toHaveTextContent("The review date didn't save. Try again.");
  await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
  // The retry goes out (the form submits) while the recovery read is still out, and saves.
  const form = screen.getByLabelText('Review date').closest('form') as HTMLFormElement;
  fireEvent.submit(form);
  await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
  const review = section('Review');
  expect(await within(review).findByText(/Set by ana on/)).toBeInTheDocument();
  // Now the older recovery read lands.
  await act(async () => { reload.resolve(ownerCard({ review: olderReview })); });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
  expect(screen.getByLabelText('Review date')).toHaveValue(IN_RANGE);
  expect(within(review).queryByText(/Feb 1, 2027/)).toBeNull();
});

test('a recovery read that lands after the page moved to another agent is dropped', async () => {
  const reload = deferred<Card>();
  const ranger = card({ agent: { agentName: 'ranger', instanceId: 'ops', displayName: 'Ranger', avatarUrl: null, userId: 'u-ranger' } });
  let scoutCalls = 0;
  mockGet.mockImplementation((url: string) => {
    if (url === CARD_URL) { scoutCalls += 1; return scoutCalls === 1 ? Promise.resolve(ownerCard()) : reload.promise; }
    if (url === '/api/agent-card/ranger/ops') return Promise.resolve(ranger);
    return Promise.reject(new Error(`unexpected ${url}`));
  });
  mockPut.mockRejectedValueOnce(httpError(409, 'review_changed'));
  let go: (to: string) => void = () => {};
  const Nav = () => { const navigate = useNavigate(); go = navigate; return null; };
  render(
    <MemoryRouter initialEntries={['/v2/agents/scout/ops/access']}>
      <Nav />
      <Routes><Route path="/v2/agents/:agentName/:instanceId/access" element={<V2AgentAccessPage />} /></Routes>
    </MemoryRouter>,
  );
  fireEvent.change(await screen.findByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(scoutCalls).toBe(2));
  act(() => { go('/v2/agents/ranger/ops/access'); });
  expect(await screen.findByRole('heading', { level: 1, name: 'Ranger' })).toBeInTheDocument();
  await act(async () => { reload.resolve(ownerCard({ review: olderReview })); });
  expect(screen.getByRole('heading', { level: 1, name: 'Ranger' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { level: 1, name: 'Scout' })).toBeNull();
});

// The save's own answer is late in the same way: once the page has moved to
// another agent, scout's PUT must not write onto ranger's card or date box.
const RANGER_URL = '/api/agent-card/ranger/ops';
const rangerOwnerCard = () => ownerCard({ agent: { agentName: 'ranger', instanceId: 'ops', displayName: 'Ranger', avatarUrl: null, userId: 'u-ranger' } });
const saveThenSwitchToRanger = async () => {
  mockGet.mockImplementation((url: string) => {
    if (url === CARD_URL) return Promise.resolve(ownerCard());
    if (url === RANGER_URL) return Promise.resolve(rangerOwnerCard());
    return Promise.reject(new Error(`unexpected ${url}`));
  });
  let go: (to: string) => void = () => {};
  const Nav = () => { const navigate = useNavigate(); go = navigate; return null; };
  render(
    <MemoryRouter initialEntries={['/v2/agents/scout/ops/access']}>
      <Nav />
      <Routes><Route path="/v2/agents/:agentName/:instanceId/access" element={<V2AgentAccessPage />} /></Routes>
    </MemoryRouter>,
  );
  fireEvent.change(await screen.findByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledWith(REVIEW_URL, { reviewBy: IN_RANGE }));
  act(() => { go('/v2/agents/ranger/ops/access'); });
  expect(await screen.findByRole('heading', { level: 1, name: 'Ranger' })).toBeInTheDocument();
  expect(screen.getByLabelText('Review date')).toHaveValue('');
};

test('a save that succeeds after the page moved to another agent leaves that agent\'s card and date box alone', async () => {
  const put = deferred<unknown>();
  mockPut.mockReturnValueOnce(put.promise);
  await saveThenSwitchToRanger();
  await act(async () => {
    put.resolve({ reviewBy: IN_RANGE, setBy: { userId: 'u-ana', username: 'ana' }, setAt: '2026-12-09T10:00:00.000Z', due: false, dueReason: null });
  });
  const review = section('Review');
  expect(within(review).queryByText(/Set by ana on/)).toBeNull();
  expect(within(review).getByText('No review date set.')).toBeInTheDocument();
  expect(screen.getByLabelText('Review date')).toHaveValue('');
  expect(screen.getByLabelText('Review date')).toBeEnabled();
});

test('a save that fails after the page moved to another agent shows no error on that agent\'s page', async () => {
  let fail!: (error: unknown) => void;
  mockPut.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await saveThenSwitchToRanger();
  await act(async () => { fail(httpError(400, 'invalid_review_date')); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('heading', { level: 1, name: 'Ranger' })).toBeInTheDocument();
  expect(screen.getByLabelText('Review date')).toBeEnabled();
});

// The busy state belongs to the agent the page is on: moving to another agent
// frees its date box at once, and only that agent's newest save releases it.
test('a save still out for the last agent neither keeps the next agent busy nor frees that agent\'s own save early', async () => {
  const scoutPut = deferred<unknown>();
  const rangerPut = deferred<unknown>();
  mockPut.mockReturnValueOnce(scoutPut.promise).mockReturnValueOnce(rangerPut.promise);
  await saveThenSwitchToRanger();
  // Scout's PUT is still out, and Ranger's page is free.
  expect(screen.getByLabelText('Review date')).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Review date'), { target: { value: IN_RANGE } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mockPut).toHaveBeenCalledWith('/api/agent-card/ranger/ops/review', { reviewBy: IN_RANGE }));
  expect(screen.getByLabelText('Review date')).toBeDisabled();

  // Scout's answer lands: Ranger's save is still out, so the box stays busy.
  await act(async () => {
    scoutPut.resolve({ reviewBy: IN_RANGE, setBy: { userId: 'u-ana', username: 'ana' }, setAt: '2026-12-09T10:00:00.000Z', due: false, dueReason: null });
  });
  expect(screen.getByLabelText('Review date')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();

  // Ranger's own answer frees it.
  await act(async () => {
    rangerPut.resolve({ reviewBy: IN_RANGE, setBy: { userId: 'u-ana', username: 'ana' }, setAt: '2026-12-09T10:01:00.000Z', due: false, dueReason: null });
  });
  await waitFor(() => expect(screen.getByLabelText('Review date')).toBeEnabled());
  expect(within(section('Review')).getByText(/Set by ana on/)).toBeInTheDocument();
});

describe('download', () => {
  const created: Blob[] = [];
  // jsdom has neither; left in place after the block, since the page revokes
  // the URL on a timer that can fire after this block ends (as V2TaskRecord's test).
  beforeEach(() => {
    created.length = 0;
    Object.assign(URL, {
      createObjectURL: jest.fn((blob: Blob) => { created.push(blob); return 'blob:x'; }),
      revokeObjectURL: jest.fn(),
    });
  });

  test('JSON is the exact response plus exportedAt and a scope note, built without a second fetch', async () => {
    const body = ownerCard({ hiddenPods: 1 });
    wire(body);
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download as JSON' }));
    expect(created).toHaveLength(1);
    const parsed = JSON.parse(await readBlob(created[0]));
    const { exportedAt, scope, ...rest } = parsed;
    expect(rest).toEqual(body);
    expect(Number.isNaN(Date.parse(exportedAt))).toBe(false);
    expect(scope).toBe(i18n.t('agentCard.download.scope'));
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test('text holds the same facts, in plain lines', async () => {
    wire(card({ hiddenPods: 2 }));
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download as text' }));
    const text = await readBlob(created[0]);
    expect(text).toContain('Scout');
    expect(text).toContain('Installed in Ops by dan');
    expect(text).toContain("Runs on its owner's computer, on its owner's own model account.");
    expect(text).toContain("GitHub in Ops: read issues, open pull requests. Uses Ana's connection.");
    expect(text).toContain('Approved “post to #ops” · Ana');
    expect(text).toContain("It's also in 2 pods you're not in.");
    expect(text).toContain(i18n.t('agentCard.download.scope'));
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

test('renders in Chinese', async () => {
  await act(async () => { await i18n.changeLanguage('zh-CN'); });
  try {
    wire(card({ hiddenPods: 2, approvals: [{ id: 'a2', kind: 'ruling', summary: 'ship', decision: 'ruled', detail: 'Left', decidedAt: '2026-12-02T09:00:00.000Z', podId: 'p-ops', podName: 'Ops', decidedBy: null }] }));
    setup();
    expect(await screen.findByRole('heading', { name: '归属' })).toBeInTheDocument();
    expect(screen.getByText('在所有者的电脑上运行，使用所有者自己的模型账号。')).toBeInTheDocument();
    // Latin names and pod names get a half-width space from the zh gap formatter.
    expect(screen.getByText('由 dan 安装在 Ops 中')).toBeInTheDocument();
    // Sentences run together in Chinese, with no space between them.
    expect(within(screen.getByRole('region', { name: '访问范围' })).getByRole('listitem')).toHaveTextContent(/^Ops 中的 GitHub：read issues、open pull requests。使用 Ana 的连接。2027年1月3日到期。$/);
    expect(screen.getByText('它还在另外2个你不在的 Pod 中。')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '最近审批' })).toHaveTextContent('本 Pod 的一位成员');
    // A ruling's chosen value is the card's own text, quoted as it was written.
    expect(screen.getByRole('region', { name: '最近审批' })).toHaveTextContent('就“ship”裁定：“Left”');
  } finally {
    await act(async () => { await i18n.changeLanguage('en'); });
  }
});

test('in Chinese, a grant without one connector leaves no connector slot', async () => {
  await act(async () => { await i18n.changeLanguage('zh-CN'); });
  try {
    const hidden = { kind: 'hidden', userId: null, username: null };
    wire(card({ grants: [
      { id: 'g8', podId: 'p-ops', podName: 'Ops', connector: '', tools: ['github.read_issues', 'linear.create_issue'], writeMode: null, endsAt: null, connection: hidden },
      { id: 'g9', podId: 'p-ops', podName: 'Ops', connector: '', tools: [], writeMode: null, endsAt: null, connection: hidden },
    ] }));
    setup();
    const rows = within(await screen.findByRole('region', { name: '访问范围' })).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent(/^Ops 中：github\.read issues、linear\.create issue。/);
    expect(rows[1]).toHaveTextContent(/^Ops 中：没有工具。/);
  } finally {
    await act(async () => { await i18n.changeLanguage('en'); });
  }
});

// The app's handler is taken off again at the end of the test.
// App.tsx installs it in production, and its Escape listener blurs whatever
// has focus unless the menu consumes the key.
test('with the app\'s keyboard handler installed, Escape in the Download menu closes it and focus returns to Download', async () => {
  // Record the document listeners setupFocusManagement adds, so the test
  // takes them off again and no later test runs with them installed.
  const added: Array<[string, EventListenerOrEventListenerObject]> = [];
  const realAdd = document.addEventListener.bind(document);
  const spy = jest.spyOn(document, 'addEventListener').mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    added.push([type, listener]);
    realAdd(type, listener, options);
  }) as typeof document.addEventListener);
  try {
    try {
      setupFocusManagement();
    } finally {
      spy.mockRestore();
    }
    expect(added.map(([type]) => type)).toEqual(['keydown', 'mousedown']);
    wire(card());
    setup();
    const opener = await screen.findByRole('button', { name: 'Download' });
    fireEvent.click(opener);
    const item = screen.getByRole('menuitem', { name: 'Download as JSON' });
    item.focus();
    expect(item).toHaveFocus();

    fireEvent.keyDown(item, { key: 'Escape' });

    expect(screen.queryByRole('menu')).toBeNull();
    expect(opener).toHaveFocus();
  } finally {
    added.forEach(([type, listener]) => document.removeEventListener(type, listener));
  }

  // Taken off: a document Escape no longer blurs what has focus.
  const probe = document.createElement('input');
  document.body.appendChild(probe);
  probe.focus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(probe).toHaveFocus();
  probe.remove();
});

test('the route sits with the other agent pages, inside the app shell', () => {
  const app = fs.readFileSync(path.join(__dirname, '../V2App.tsx'), 'utf8');
  expect(app).toContain('path="agents/:agentName/:instanceId/access"');
  expect(app).toMatch(/<V2AgentAccessPage \/>, false, false, 'v2-feature--agent-access'\)/);
});
