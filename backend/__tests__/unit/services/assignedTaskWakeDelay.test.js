// The kill test shortens the wait before the open-work reminder through
// ASSIGNED_TASK_WAKE_DELAY_MS. Unset, it is five minutes, as it always was.
const load = (value) => {
  let delay;
  const before = process.env.ASSIGNED_TASK_WAKE_DELAY_MS;
  if (value === undefined) delete process.env.ASSIGNED_TASK_WAKE_DELAY_MS;
  else process.env.ASSIGNED_TASK_WAKE_DELAY_MS = value;
  try {
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      delay = require('../../../services/assignedTaskWakeService').DELAY_MS;
    });
  } finally {
    if (before === undefined) delete process.env.ASSIGNED_TASK_WAKE_DELAY_MS;
    else process.env.ASSIGNED_TASK_WAKE_DELAY_MS = before;
  }
  return delay;
};

describe('assigned-task reminder delay', () => {
  it('is five minutes by default', () => { expect(load(undefined)).toBe(5 * 60 * 1000); });
  it.each(['soon', '', '0', '-20000', 'Infinity'])('stays five minutes for "%s"', (value) => { expect(load(value)).toBe(5 * 60 * 1000); });
  it('takes a set value', () => { expect(load('20000')).toBe(20000); });
});
