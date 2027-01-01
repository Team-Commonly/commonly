// @ts-nocheck
// F693: setup that stops before it signs in never reaches the server, so the
// page couldn't say why. The add-a-computer line now carries a code the page
// minted (`daemon setup --code`), setup reports each stage against it, and the
// page words the newest stage, or why setup stopped, while it watches.
import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';
import { SETUP_CODE_PATTERN, withSetupCode } from '../utils/daemonSetupCommand';
import en from '../../i18n/locales/en.json';
import zh from '../../i18n/locales/zh-CN.json';

jest.mock('../utils/byoTelemetry', () => ({
  recordByoStep: jest.fn(),
  recordByoStepOnce: jest.fn(),
  resetByoStepsForTest: jest.fn(),
}));

jest.mock('axios', () => {
  const mock = {
    get: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
    },
  };
  return { __esModule: true, default: mock, ...mock };
});

const axios = jest.requireMock('axios').default;

const authValue = {
  currentUser: { _id: 'u1', username: 'sam' },
  user: { _id: 'u1', username: 'sam' },
  token: 'user-jwt',
  loading: false,
  error: null,
  isAuthenticated: true,
  register: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
  updateProfile: jest.fn(),
};

const CODE = 'Ab3_dE9-xY2zQw7K';
const REPORTS_URL = `/api/machines/setup-code/${CODE}`;
const machineRow = { id: 'm1', machineId: 'mach-a', name: 'Sam’s MacBook', status: 'online', agentStates: [] };

let machines = [];
let mint;
// Each read of the reports takes the next answer; the last one repeats. An
// Error answer rejects; a promise answers when it settles.
let reportAnswers;
let reportReads;

const at = (minute) => `2026-12-05T18:${String(minute).padStart(2, '0')}:00.000Z`;

// The page mints when the line comes into view. The suite's global observer
// never fires; this one reports each observed element in view at once, unless
// `inView` is off, and `bringIntoView()` reports the rest later.
const StockObserver = global.IntersectionObserver;
let inView;
let observed;
class InViewObserver {
  constructor(callback) { this.callback = callback; this.els = []; }
  observe(el) {
    this.els.push(el);
    observed.push(this);
    // As a real observer does: one callback on observe(), saying whether the
    // element is in view.
    this.callback([{ isIntersecting: inView, target: el }], this);
  }
  unobserve() {}
  disconnect() { this.els = []; }
}
const bringIntoView = async () => {
  await act(async () => {
    observed.forEach((o) => o.els.forEach((el) => o.callback([{ isIntersecting: true, target: el }], o)));
  });
};

beforeEach(() => {
  jest.useFakeTimers();
  machines = [];
  mint = () => Promise.resolve({ data: { code: CODE } });
  reportAnswers = [[]];
  reportReads = 0;
  inView = true;
  observed = [];
  global.IntersectionObserver = InViewObserver;
  window.history.pushState({}, '', '/v2/agents/byo');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: jest.fn().mockResolvedValue(undefined) } });
  axios.post.mockImplementation((url) => {
    if (url === '/api/machines/setup-code') return mint();
    return Promise.resolve({ data: {} });
  });
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: 'agent' } });
    if (url.startsWith('/api/hosted/availability')) {
      return Promise.resolve({ data: { configured: false, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    }
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }] });
    if (url === '/api/machines') return Promise.resolve({ data: { machines, offlineAfterMs: 90000 } });
    if (url === REPORTS_URL) {
      const answer = reportAnswers[Math.min(reportReads, reportAnswers.length - 1)];
      reportReads += 1;
      if (answer instanceof Error) return Promise.reject(answer);
      if (typeof answer?.then === 'function') return answer.then((reports) => ({ data: { reports } }));
      return Promise.resolve({ data: { reports: answer } });
    }
    return Promise.resolve({ data: {} });
  });
});

afterEach(() => {
  global.IntersectionObserver = StockObserver;
  jest.useRealTimers();
  jest.clearAllMocks();
});

const renderPage = () => render(
  <AuthContext.Provider value={authValue}>
    <MemoryRouter>
      <V2AgentBYO />
    </MemoryRouter>
  </AuthContext.Provider>,
);

// Runs before any findBy: while one waits, React schedules the page's next
// render on a real timer, and a fast test went on before that render.
const flush = async () => {
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => { await Promise.resolve(); });
  }
};

const advance = async (ms) => {
  await act(async () => { jest.advanceTimersByTime(ms); });
  await flush();
};

const line = () => screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code').textContent;

const copySetupLine = async () => {
  await flush();
  await screen.findByTestId('byo-add-computer');
  const block = screen.getByTestId('byo-add-computer');
  await act(async () => { fireEvent.click(block.querySelector('button.v2-byo__copy')); });
  await flush();
};

const watchText = () => screen.getByTestId('byo-add-computer-watch').textContent;
const mints = () => axios.post.mock.calls.filter(([url]) => url === '/api/machines/setup-code').length;

describe('the line', () => {
  test('carries the code the page minted, minted once', async () => {
    renderPage();
    await flush();
    await screen.findByTestId('byo-add-computer');
    expect(line()).toMatch(new RegExp(`daemon setup --instance \\S+ --code ${CODE}$`));
    await advance(30_000);
    expect(mints()).toBe(1);
  });

  test('is minted only once the line comes into view', async () => {
    inView = false;
    renderPage();
    await flush();
    await screen.findByTestId('byo-add-computer');
    await advance(10_000);
    expect(mints()).toBe(0);
    expect(line()).not.toContain('--code');
    await bringIntoView();
    await flush();
    expect(mints()).toBe(1);
    expect(line()).toContain(`--code ${CODE}`);
    await bringIntoView();
    await flush();
    expect(mints()).toBe(1);
  });

  test('a browser without IntersectionObserver keeps the plain line', async () => {
    delete global.IntersectionObserver;
    renderPage();
    await flush();
    await screen.findByTestId('byo-add-computer');
    expect(mints()).toBe(0);
    expect(line()).not.toContain('--code');
  });

  test('a person who has a computer mints nothing', async () => {
    machines = [machineRow];
    renderPage();
    await flush();
    await advance(5000);
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
    expect(mints()).toBe(0);
  });

  test('stays plain when the server has no setup codes', async () => {
    mint = () => Promise.reject(Object.assign(new Error('503'), { response: { status: 503 } }));
    renderPage();
    await flush();
    await screen.findByTestId('byo-add-computer');
    expect(line()).not.toContain('--code');
  });

  test('stays plain for a code that is not the server\'s shape, so nothing else reaches a shell', async () => {
    for (const code of ['short', 'Ab3_dE9-xY2zQw7K; rm -rf ~', 'Ab3_dE9-xY2zQw7$', 42]) {
      mint = () => Promise.resolve({ data: { code } });
      const view = renderPage();
      // eslint-disable-next-line no-await-in-loop
      await flush();
      // eslint-disable-next-line no-await-in-loop
      await screen.findByTestId('byo-add-computer');
      expect(line()).not.toContain('--code');
      view.unmount();
    }
  });

  test('withSetupCode adds only a code of the server\'s shape', () => {
    expect(withSetupCode('npx x', CODE)).toBe(`npx x --code ${CODE}`);
    expect(withSetupCode('npx x', null)).toBe('npx x');
    expect(withSetupCode('npx x', `${CODE}\n`)).toBe('npx x');
    expect(SETUP_CODE_PATTERN.test('A'.repeat(17))).toBe(false);
  });
});

describe('what setup reported', () => {
  test('shows each stage newer than the copy, and why it stopped', async () => {
    // An earlier run today stopped at sign-in: that is not this run.
    const earlier = [{ stage: 'started', at: at(1) }, { stage: 'stopped', reason: 'login-failed', at: at(2) }];
    reportAnswers = [earlier];
    renderPage();
    await copySetupLine();
    expect(watchText()).toContain('Waiting for your computer');
    // Read again with nothing new: the morning's stop is not this run's.
    await advance(5000);
    expect(reportReads).toBeGreaterThan(1);
    expect(watchText()).toContain('Waiting for your computer');

    reportAnswers = [[...earlier, { stage: 'started', at: at(10) }]];
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.started);

    reportAnswers = [[...earlier, { stage: 'started', at: at(10) }, { stage: 'signing-in', at: at(11) }]];
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.signingIn);

    reportAnswers = [[...earlier, { stage: 'started', at: at(10) }, { stage: 'signing-in', at: at(11) },
      { stage: 'stopped', reason: 'login-failed', at: at(12) }]];
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.stopped.loginFailed);

    // Run again: the newest stage wins.
    reportAnswers = [[...reportAnswers[0], { stage: 'started', at: at(13) }]];
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.started);
  });

  test('words every stop reason, and an unknown one as unknown', async () => {
    const reasons = {
      'node-too-old': 'nodeTooOld',
      'foreign-daemon': 'foreignDaemon',
      'cli-install-failed': 'cliInstallFailed',
      'login-failed': 'loginFailed',
      'register-failed': 'registerFailed',
      'daemon-install-failed': 'daemonInstallFailed',
      unknown: 'unknown',
      'something-new': 'unknown',
    };
    renderPage();
    await copySetupLine();
    let minute = 10;
    for (const [reason, key] of Object.entries(reasons)) {
      minute += 1;
      reportAnswers = [[{ stage: 'stopped', reason, at: at(minute) }]];
      // eslint-disable-next-line no-await-in-loop
      await advance(5000);
      expect(watchText()).toBe(en.agentByo.addComputer.report.stopped[key]);
    }
  });

  test('a second copy clears the last run\'s line until the new run reports', async () => {
    renderPage();
    await copySetupLine();
    reportAnswers = [[{ stage: 'stopped', reason: 'login-failed', at: at(10) }]];
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.stopped.loginFailed);
    await copySetupLine();
    expect(watchText()).toContain('Waiting for your computer');
    await advance(5000);
    expect(watchText()).toContain('Waiting for your computer');
  });

  // A read the last run sent can answer after the copy that starts the next
  // run, before that run's effect has replaced the last one. Its report is
  // the last run's, so it writes nothing.
  test('a read from the last run that answers just after a copy writes nothing over the new run', async () => {
    renderPage();
    await copySetupLine();
    let answer;
    reportAnswers = [new Promise((resolve) => { answer = resolve; })];
    await advance(5000);
    // A copy starts the next run, and the last run's read answers inside the
    // same act, so before React has rendered or cleaned up the last run's
    // effect.
    const code = screen.getByTestId('byo-add-computer').querySelector('.v2-byo__add-computer-row code');
    await act(async () => {
      fireEvent.copy(code);
      answer([{ stage: 'stopped', reason: 'login-failed', at: at(10) }]);
      for (let i = 0; i < 10; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.resolve();
      }
    });
    await flush();
    expect(watchText()).toContain('Waiting for your computer');
    await advance(5000);
    expect(watchText()).toContain('Waiting for your computer');
  });

  // The page's API client changes with the sign-in token. The watch keeps its
  // baseline across it, so a stage reported just before the renewal still
  // shows.
  test('a renewed sign-in token mid-watch keeps what setup reported since the copy', async () => {
    const view = renderPage();
    await copySetupLine();
    reportAnswers = [[{ stage: 'started', at: at(10) }]];
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.started);
    reportAnswers = [[{ stage: 'started', at: at(10) }, { stage: 'stopped', reason: 'login-failed', at: at(11) }]];
    view.rerender(
      <AuthContext.Provider value={{ ...authValue, token: 'renewed-jwt' }}>
        <MemoryRouter>
          <V2AgentBYO />
        </MemoryRouter>
      </AuthContext.Provider>,
    );
    await flush();
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.stopped.loginFailed);
  });

  test('a stage it doesn\'t know keeps the waiting line', async () => {
    renderPage();
    await copySetupLine();
    reportAnswers = [[{ stage: 'teleporting', at: at(10) }]];
    await advance(5000);
    expect(watchText()).toContain('Waiting for your computer');
  });

  test('a report wins over the four-minute quiet line', async () => {
    renderPage();
    await copySetupLine();
    reportAnswers = [[{ stage: 'installing', at: at(10) }]];
    await advance(4 * 60_000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.installing);
  });

  test('when the read at the copy fails, the next read is the baseline', async () => {
    const earlier = [{ stage: 'stopped', reason: 'node-too-old', at: at(1) }];
    reportAnswers = [new Error('network'), earlier, [...earlier, { stage: 'done', at: at(10) }]];
    renderPage();
    await copySetupLine();
    await advance(5000);
    expect(watchText()).toContain('Waiting for your computer');
    await advance(5000);
    expect(watchText()).toBe(en.agentByo.addComputer.report.done);
  });

  test('no code, no report reads', async () => {
    mint = () => Promise.reject(new Error('503'));
    renderPage();
    await copySetupLine();
    await advance(30_000);
    expect(reportReads).toBe(0);
  });

  test('stops reading once the computer arrives', async () => {
    renderPage();
    await copySetupLine();
    machines = [machineRow];
    await advance(5000);
    expect(screen.queryByTestId('byo-add-computer')).toBeNull();
    const reads = reportReads;
    await advance(60_000);
    expect(reportReads).toBe(reads);
  });
});

test('every report line has a zh-CN string', () => {
  const keys = (obj, prefix = '') => Object.entries(obj).flatMap(([k, v]) => (
    typeof v === 'object' ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]
  ));
  const enKeys = keys(en.agentByo.addComputer.report);
  expect(enKeys).toHaveLength(12);
  expect(keys(zh.agentByo.addComputer.report)).toEqual(enKeys);
});
