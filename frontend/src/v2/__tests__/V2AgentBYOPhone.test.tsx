// @ts-nocheck
// F847: an Android phone was shown the Mac steps. A phone has no terminal, so
// the page says it needs a computer, and offers hosting where there is any.
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2AgentBYO from '../components/V2AgentBYO';
import { AuthContext } from '../../context/AuthContext';

jest.mock('../utils/byoTelemetry', () => ({ recordByoStep: jest.fn(), recordByoStepOnce: jest.fn() }));
jest.mock('axios', () => {
  const mock = {
    get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: { request: { use: jest.fn(), eject: jest.fn() }, response: { use: jest.fn(), eject: jest.fn() } },
  };
  return { __esModule: true, default: mock, ...mock };
});
const axios = jest.requireMock('axios').default;
const user = { _id: 'u1', username: 'sam' };
const authValue = { currentUser: user, user, token: 'user-jwt', loading: false, error: null, isAuthenticated: true };

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64)';

let ua;
let touch;
const setDevice = (value, touchPoints = 0) => {
  ua = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(value);
  touch = Object.getOwnPropertyDescriptor(window.navigator, 'maxTouchPoints');
  Object.defineProperty(window.navigator, 'maxTouchPoints', { value: touchPoints, configurable: true });
};
afterEach(() => {
  ua.mockRestore();
  if (touch) Object.defineProperty(window.navigator, 'maxTouchPoints', touch); else delete window.navigator.maxTouchPoints;
  window.history.pushState({}, '', '/');
});

const open = async (hosting) => {
  axios.get.mockImplementation((url) => {
    if (url.startsWith('/api/registry/agents/next-free-name?')) return Promise.resolve({ data: { name: new URLSearchParams(url.split('?')[1]).get('base') } });
    if (url.startsWith('/api/hosted/availability')) return Promise.resolve({ data: { configured: hosting, caps: { agentsPerUser: 1, turnsPerDay: 200 } } });
    if (url === '/api/pods') return Promise.resolve({ data: [{ _id: 'p1', name: 'Workspace', type: 'chat', createdBy: { _id: 'u1' } }] });
    return Promise.resolve({ data: {} });
  });
  render(<AuthContext.Provider value={authValue}><MemoryRouter><V2AgentBYO /></MemoryRouter></AuthContext.Provider>);
  if (hosting) fireEvent.click(await screen.findByTestId('byo-mode-byo'));
  for (let i = 0; i < 5; i += 1) await act(async () => {});
};
const install = () => screen.queryByRole('button', { name: /get my connect command/i });

test.each([['Android', ANDROID, 0], ['iPhone', IPHONE, 0], ['an iPad reporting a Mac', MAC, 5]])('%s: needs a computer, or runs it here', async (_name, value, points) => {
  setDevice(value, points);
  await open(true);
  expect(screen.getByTestId('byo-phone')).toHaveTextContent('You need a computer for this, or run it here.');
  expect(install()).toBeNull();
  expect(screen.queryByTestId('byo-prereqs')).toBeNull();
  fireEvent.click(screen.getByTestId('byo-phone-hosted'));
  expect(screen.queryByTestId('byo-phone')).toBeNull();
  expect(screen.getByTestId('byo-mode-hosted')).toHaveAttribute('aria-pressed', 'true');
  expect(document.querySelector('.v2-byo__submit')).toHaveTextContent('Run it here');
});

test('with no hosting it says only that a computer is needed, and the steps are one press away', async () => {
  setDevice(ANDROID);
  await open(false);
  expect(await screen.findByTestId('byo-phone')).toHaveTextContent('open this page there');
  expect(screen.queryByTestId('byo-phone-hosted')).toBeNull();
  fireEvent.click(screen.getByTestId('byo-phone-continue'));
  expect(install()).toBeInTheDocument();
});

test('the card link’s short form says the same', async () => {
  window.history.pushState({}, '', '/v2/agents/byo?from=card&name=sam-claude');
  setDevice(ANDROID);
  await open(false);
  expect(await screen.findByTestId('byo-phone')).toBeInTheDocument();
  expect(install()).toBeNull();
});

test.each([['Mac', MAC], ['Linux', LINUX]])('a %s computer sees the steps', async (_name, value) => {
  setDevice(value);
  await open(false);
  await waitFor(() => expect(install()).toBeInTheDocument());
  expect(screen.queryByTestId('byo-phone')).toBeNull();
});
