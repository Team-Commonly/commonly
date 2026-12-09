import { isSoloHumanPod, teammateInviteMoment } from '../utils/teammateInviteMoment';
import type { V2Message } from '../hooks/useV2PodDetail';

// F781: the teammate card waits for a work moment by the person's OWN agent:
// a file it shared, a task assigned to it that's done, or an answer to the
// person's ask on a later UTC day. A plain first answer no longer carries it.

const human = { _id: 'person', username: 'person', isBot: false };
const agent = { _id: 'bot', username: 'scout-person', isBot: true };
const at = (day: number, minute = 0) => `2026-12-0${day}T10:${String(minute).padStart(2, '0')}:00Z`;
const msg = (id: string, user_id: string, username: string, isBot: boolean, content = 'A useful answer', created_at = at(1)): V2Message => ({
  id, pod_id: 'pod', user_id, content, message_type: 'text', created_at, user: { username, isBot },
});
const ask = (id: string, created_at = at(1)) => msg(id, 'person', 'person', false, 'Can you look at this?', created_at);
const reply = (id: string, created_at = at(1, 1), content = 'A useful answer', username = 'helper') => (
  msg(id, 'bot', username, true, content, created_at)
);
const own = new Set(['helper']);
const boards = new Map([['helper', 'helper']]);
const noScout = new Set<string>();
const upload = '[[upload:user-bot-1.pdf|launch-checklist.pdf|1200|file]]';

test('only the sole human member of a group pod qualifies; unknown and DM members do not', () => {
  expect(isSoloHumanPod({ _id: 'pod', name: 'Work' }, [human, agent], 'person')).toBe(true);
  expect(isSoloHumanPod({ _id: 'pod', name: 'Work' }, [human, agent, { _id: 'other' }], 'person')).toBe(false);
  expect(isSoloHumanPod({ _id: 'pod', name: 'Work' }, [human, agent], 'outsider')).toBe(false);
  for (const type of ['agent-admin', 'agent-room', 'agent-dm']) {
    expect(isSoloHumanPod({ _id: 'pod', name: 'Work', type }, [human, agent], 'person')).toBe(false);
  }
});

test('a first answer is not a work moment any more', () => {
  expect(teammateInviteMoment([ask('1'), reply('2')], 'person', own, noScout, false)).toBeNull();
});

test('a file the person\'s own agent shared is one, and carries its stored name and title', () => {
  expect(teammateInviteMoment([ask('1'), reply('2', at(1, 1), `Here it is ${upload}`)], 'person', own, noScout, false)).toEqual({
    messageId: '2', username: 'helper', source: 'first-agent-post',
    moment: { kind: 'file-shared', refId: 'user-bot-1.pdf', title: 'launch-checklist.pdf' },
  });
});

test('another person\'s agent, a kernel line or a failed run never carries it', () => {
  const others = reply('2', at(1, 1), `Here ${upload}`, 'someone-elses');
  const kernel = { ...reply('3', at(1, 2), `x ${upload}`), author_kind: 'kernel' as const };
  const failed = { ...reply('4', at(1, 3), `x ${upload}`), metadata: { runFailed: true } };
  expect(teammateInviteMoment([ask('1'), others, kernel, failed], 'person', own, noScout, false)).toBeNull();
});

test('coming back on a later UTC day and getting an answer is one; the same day is not', () => {
  const sameDay = [ask('1', at(1)), reply('2', at(1, 1)), ask('3', at(1, 30)), reply('4', at(1, 31))];
  expect(teammateInviteMoment(sameDay, 'person', own, noScout, false)).toBeNull();
  const nextDay = [ask('1', at(1)), reply('2', at(1, 1)), ask('3', at(2)), reply('4', at(2, 1))];
  expect(teammateInviteMoment(nextDay, 'person', own, noScout, false)).toEqual({
    messageId: '4', username: 'helper', source: 'first-agent-post', moment: { kind: 'came-back' },
  });
});

test('an unprompted post on a later day is not an answer, and one already answered stays answered', () => {
  const unprompted = [ask('1', at(1)), reply('2', at(1, 1)), reply('3', at(2))];
  expect(teammateInviteMoment(unprompted, 'person', own, noScout, false)).toBeNull();
  // The day-1 ask was answered on day 1; a second post on day 2 answers nothing.
  const answered = [ask('1', at(1)), reply('2', at(1, 1)), reply('3', at(2)), reply('4', at(2, 1))];
  expect(teammateInviteMoment(answered, 'person', own, noScout, false)).toBeNull();
});

test('another agent speaking first does not stop the person\'s own agent answering their ask', () => {
  const messages = [ask('1', at(1)), ask('2', at(2)), reply('3', at(2, 1), 'one', 'someone-elses'), reply('4', at(2, 2))];
  expect(teammateInviteMoment(messages, 'person', own, noScout, false)?.messageId).toBe('4');
});

test('a task assigned to the person\'s agent that is done is one; the card follows the last post by then', () => {
  const messages = [ask('1', at(1)), reply('2', at(1, 1)), reply('3', at(1, 50))];
  const tasks = [
    { taskId: 'TASK-1', title: 'Draft the pricing page', status: 'done', assignee: 'helper', completedAt: at(1, 20) },
  ];
  expect(teammateInviteMoment(messages, 'person', own, noScout, false, { tasks, ownBoards: boards })).toEqual({
    messageId: '2', username: 'helper', source: 'first-agent-post',
    moment: { kind: 'task-done', refId: 'TASK-1', title: 'Draft the pricing page' },
  });
});

test('a task not done, or done by someone else, is not one', () => {
  const messages = [ask('1'), reply('2')];
  const tasks = [
    { taskId: 'TASK-1', title: 'a', status: 'in_progress', assignee: 'helper', completedAt: null },
    // Reopened: the old finish time stays on the row, but it isn't done.
    { taskId: 'TASK-4', title: 'd', status: 'in_progress', assignee: 'helper', completedAt: at(1, 4) },
    { taskId: 'TASK-2', title: 'b', status: 'done', assignee: 'someone-elses', completedAt: at(1, 5) },
    { taskId: 'TASK-3', title: 'c', status: 'done', assignee: 'person', completedAt: at(1, 6) },
  ];
  expect(teammateInviteMoment(messages, 'person', own, noScout, false, { tasks, ownBoards: boards })).toBeNull();
});

test('with older history above, a task finished before the first loaded message waits for it', () => {
  const messages = [reply('2', at(2, 1)), reply('3', at(2, 40), `Done ${upload}`)];
  const before = [{ taskId: 'TASK-1', title: 'Old', status: 'done', assignee: 'helper', completedAt: at(1, 10) }];
  // Above the window: the file in view is the first moment.
  expect(teammateInviteMoment(messages, 'person', own, noScout, false, { tasks: before, ownBoards: boards, historyAbove: true })?.moment.kind)
    .toBe('file-shared');
  // With the whole history loaded, it follows the first message.
  expect(teammateInviteMoment(messages, 'person', own, noScout, false, { tasks: before, ownBoards: boards })).toMatchObject({
    messageId: '2', moment: { kind: 'task-done', refId: 'TASK-1' },
  });
  // One finished inside the window still counts.
  const inside = [{ taskId: 'TASK-2', title: 'New', status: 'done', assignee: 'helper', completedAt: at(2, 10) }];
  expect(teammateInviteMoment(messages, 'person', own, noScout, false, { tasks: inside, ownBoards: boards, historyAbove: true })?.moment.kind)
    .toBe('task-done');
});

test('the earliest work moment wins, a file or a task', () => {
  const messages = [ask('1', at(1)), reply('2', at(1, 1)), reply('3', at(1, 40), `Done ${upload}`)];
  const early = [{ taskId: 'TASK-1', title: 'Early', status: 'done', assignee: '@helper', completedAt: at(1, 10) }];
  expect(teammateInviteMoment(messages, 'person', own, noScout, false, { tasks: early, ownBoards: boards })?.moment.kind)
    .toBe('task-done');
  const late = [{ taskId: 'TASK-1', title: 'Late', status: 'done', assignee: 'helper', completedAt: at(1, 45) }];
  expect(teammateInviteMoment(messages, 'person', own, noScout, false, { tasks: late, ownBoards: boards })?.moment.kind)
    .toBe('file-shared');
});

test('in the owned workspace a task Scout finished first doesn\'t take the place of the person\'s own agent\'s file', () => {
  const scout = new Set(['scout-person']);
  const both = new Map([['helper', 'helper'], ['scout', 'scout-person']]);
  const messages = [ask('1', at(1)), reply('2', at(1, 1), 'On it', 'scout-person'), reply('3', at(1, 40), `Mine ${upload}`)];
  const tasks = [{ taskId: 'TASK-1', title: 'Scout\'s', status: 'done', assignee: 'scout', completedAt: at(1, 10) }];
  expect(teammateInviteMoment(messages, 'person', new Set(['scout-person', 'helper']), scout, true, { tasks, ownBoards: both }))
    .toEqual({
      messageId: '3', username: 'helper', source: 'workspace-own-agent',
      moment: { kind: 'file-shared', refId: 'user-bot-1.pdf', title: 'launch-checklist.pdf' },
    });
  // Outside the workspace Scout's finished task counts like any agent's.
  expect(teammateInviteMoment(messages, 'person', new Set(['scout-person', 'helper']), scout, false, { tasks, ownBoards: both }))
    .toMatchObject({ username: 'scout-person', moment: { kind: 'task-done', refId: 'TASK-1' } });
});

test('in the owned workspace Scout\'s work never counts; the person\'s own agent\'s does, as its own placement', () => {
  const scout = new Set(['scout-person']);
  const scoutFile = reply('2', at(1, 1), `Here ${upload}`, 'scout-person');
  expect(teammateInviteMoment([ask('1'), scoutFile], 'person', new Set(['scout-person', 'helper']), scout, true)).toBeNull();
  expect(teammateInviteMoment([ask('1'), scoutFile, reply('3', at(1, 2), `Mine ${upload}`)], 'person',
    new Set(['scout-person', 'helper']), scout, true)?.source).toBe('workspace-own-agent');
});
