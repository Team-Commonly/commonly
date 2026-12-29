import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import V2DailySchedule, { formatScheduleTime, formatTimeZone, targetForStart } from '../components/V2DailySchedule';
import { i18nReady } from '../../i18n';

beforeAll(async () => { await i18nReady; });

const target = { agentName: 'maya-claude', instanceId: 'default', displayName: 'Maya Claude' };

test('under StrictMode a save still lands: the double mount must not drop its answer', async () => {
  const api = {
    get: jest.fn(() => Promise.resolve({ installations: [{ podId: 'pod-1', schedule: null }] })),
    put: jest.fn((url: string, body: Record<string, unknown>) => Promise.resolve({ settings: { schedule: body } })),
  } as never;
  render(<React.StrictMode><V2DailySchedule api={api} podId="pod-1" prompt="Triage new tickets" target={target} /></React.StrictMode>);
  const start = await screen.findByTestId('daily-schedule-start');
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  expect(await screen.findByTestId('daily-schedule-on')).toHaveTextContent('Maya Claude runs this every day at 9:00 AM');
  expect(screen.getByRole('button', { name: 'Turn off the daily run' })).toBeInTheDocument();
});

const apiWith = (schedule: unknown, put?: jest.Mock, get?: jest.Mock) => ({
  get: get || jest.fn(() => Promise.resolve({ installations: [{ podId: 'pod-1', schedule }] })),
  put: put || jest.fn(() => Promise.resolve({})),
}) as never;

test("the next run is the server's answer, said in words", async () => {
  render(<V2DailySchedule api={apiWith({ enabled: true, time: '09:00', timezone: 'America/Los_Angeles', prompt: 'Triage', nextRun: 'now' })}
    podId="pod-1" prompt="Triage" target={target} />);
  expect(await screen.findByTestId('daily-schedule-on')).toHaveTextContent(
    /^Maya Claude runs this every day at 9:00 AM \(Pacific (Standard|Daylight) Time\)\. Next run: starting now\.$/,
  );
});

test('with no answer from the server, it names no next run rather than guess one', async () => {
  render(<V2DailySchedule api={apiWith({ enabled: true, time: '09:00', timezone: 'UTC', prompt: 'Triage' })}
    podId="pod-1" prompt="Triage" target={target} />);
  expect((await screen.findByTestId('daily-schedule-on')).textContent).not.toMatch(/Next run/);
});

test("a refusal a retry can't change says why and drops the offer", async () => {
  const notYours = jest.fn(() => Promise.reject({ response: { status: 403, data: { code: 'another_installer' } } }));
  render(<V2DailySchedule api={apiWith(null, notYours)} podId="pod-1" prompt="Triage" target={target} />);
  const start = await screen.findByTestId('daily-schedule-start');
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  expect(await screen.findByTestId('daily-schedule-refused')).toHaveTextContent(
    "Only Maya Claude's owner can set a daily run for it, and only while no one else has it installed.",
  );
  expect(screen.queryByTestId('daily-schedule-start')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('an owner who left the pod is told to join it, not that the agent is not theirs', async () => {
  // The route's own refusal payload (manage-settings.ts, PUT …/schedule).
  const left = jest.fn(() => Promise.reject({ response: { status: 403, data: { code: 'not_pod_member', error: 'Join this pod to schedule an agent in it' } } }));
  render(<V2DailySchedule api={apiWith(null, left)} podId="pod-1" prompt="Triage" target={target} />);
  const start = await screen.findByTestId('daily-schedule-start');
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  expect(await screen.findByTestId('daily-schedule-refused')).toHaveTextContent('Join this pod to set a daily run in it.');
});

test('an agent Commonly runs is told a daily run is for an agent you run yourself', async () => {
  const byo = jest.fn(() => Promise.reject({ response: { status: 400, data: { code: 'schedule_byo_only' } } }));
  render(<V2DailySchedule api={apiWith(null, byo)} podId="pod-1" prompt="Triage" target={target} />);
  const start = await screen.findByTestId('daily-schedule-start');
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  expect(await screen.findByTestId('daily-schedule-refused')).toHaveTextContent('A daily run is for an agent you run yourself.');
});

test("when the agent's settings can't be read, nothing is offered: a save could replace a job it never named", async () => {
  const get = jest.fn(() => Promise.reject(new Error('500')));
  const { container } = render(<V2DailySchedule api={apiWith(null, undefined, get)} podId="pod-1" prompt="Triage" target={target} />);
  await waitFor(() => expect(get).toHaveBeenCalled());
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});

test('the zone reads in words, and an unknown zone falls back to its name', () => {
  expect(formatTimeZone('America/Los_Angeles', 'en', new Date('2026-11-14T16:00:00Z'))).toBe('Pacific Standard Time');
  expect(formatTimeZone('Not/AZone', 'en')).toBe('Not/AZone');
});

test('the time reads in the viewer\'s clock style', () => {
  expect(formatScheduleTime('09:00', 'en')).toBe('9:00 AM');
  expect(formatScheduleTime('09:00', 'zh-CN')).toMatch(/9:00/);
});

// F779: Scout's offer of a hosted agent's daily job. Commonly pays for those
// runs, so the owner can turn one off here but never start or replace one.
const hostedTarget = { agentName: 'helper', instanceId: 'default', displayName: 'Helper', hosted: true };

test("a hosted agent's daily job shows as on, and once turned off offers nothing to start", async () => {
  const put = jest.fn(() => Promise.resolve({ settings: { schedule: { enabled: false, prompt: 'Triage' } } }));
  const { container } = render(<V2DailySchedule
    api={apiWith({ enabled: true, time: '22:05', timezone: 'UTC', prompt: 'Triage', nextRun: 'tomorrow' }, put)}
    podId="pod-1" prompt="Triage" target={hostedTarget} />);
  expect(await screen.findByTestId('daily-schedule-on')).toHaveTextContent(/^Helper runs this every day at 10:05 PM/);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off the daily run' }));
  await waitFor(() => expect(put).toHaveBeenCalledWith(
    '/api/registry/agents/helper/manage-settings/pods/pod-1/schedule?instanceId=default', { enabled: false },
  ));
  await waitFor(() => expect(container).toBeEmptyDOMElement());
  expect(screen.queryByTestId('daily-schedule-start')).not.toBeInTheDocument();
});

test('a hosted agent with no job on, or another job, offers nothing', async () => {
  const { container, rerender } = render(<V2DailySchedule api={apiWith(null)} podId="pod-1" prompt="Triage" target={hostedTarget} />);
  await waitFor(() => expect(container).toBeEmptyDOMElement());
  rerender(<V2DailySchedule api={apiWith({ enabled: true, time: '09:00', timezone: 'UTC', prompt: 'Other' })}
    podId="pod-1" prompt="Triage" target={{ ...hostedTarget, agentName: 'helper-2' }} />);
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});

test('a start names its agent: the owner\'s own row, hosted or not; with none, the default target', () => {
  const agents = [
    { agentName: 'helper', instanceId: 'default', displayName: 'Helper', isOwner: true, hosted: true },
    { agentName: 'shared', instanceId: 'default', displayName: 'Shared', isOwner: false },
  ];
  expect(targetForStart({ agentName: 'helper', instanceId: 'default' }, agents, target)).toEqual(hostedTarget);
  expect(targetForStart({ agentName: 'helper' }, agents, target)).toEqual(hostedTarget);
  // Named, but not here or not theirs: nothing, never another agent.
  expect(targetForStart({ agentName: 'gone' }, agents, target)).toBeUndefined();
  expect(targetForStart({ agentName: 'shared' }, agents, target)).toBeUndefined();
  expect(targetForStart({}, agents, target)).toBe(target);
  expect(targetForStart({}, agents, null)).toBeNull();
});
