// @ts-nocheck
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axios from 'axios';
import i18n, { i18nReady } from '../../i18n';
import V2ActivityPage from '../components/V2ActivityPage';

jest.mock('axios');
jest.mock('../components/V2Avatar', () => {
  const MockV2Avatar = ({ name }: { name: string }) => <span>{name} avatar</span>;
  MockV2Avatar.displayName = 'MockV2Avatar';
  return MockV2Avatar;
});

const mockGet = axios.get as jest.Mock;
const recap = { pods: [{ id: 'pod-1', name: 'Launch pod' }], needsYou: [], agents: [], board: [] };
const at = new Date(Date.now() - 5 * 60_000).toISOString();

// A hand-back left unruled (keyed title and detail, with a nested duration) and
// an older blocked row written before the keys existed.
const keyed = {
  id: 'hb-1:plan', attentionItemId: 'att-1', kind: 'blocked', sourceType: 'hand_back',
  title: 'Waiting on bob: Fix the flaky login test',
  detail: "Scribe sent this plan 2 days ago, and bob hasn't ruled it. The agent or its owner can withdraw it and send it to another reviewer.",
  i18n: {
    title: { key: 'handBackWaitingOn', params: { reviewer: 'bob', title: 'Fix the flaky login test' } },
    detail: { key: 'handBackOverdueRequesterPlan', params: { agent: 'Scribe', age: { key: 'durationDays', params: { count: 2 } }, reviewer: 'bob' } },
  },
  podId: 'pod-1', podName: 'Launch pod', createdAt: at,
};
const legacy = {
  id: 'msg-7', attentionItemId: 'att-2', kind: 'blocked', sourceType: 'message',
  title: 'Rivet is blocked', detail: '[BLOCKED] I need the staging key.', podId: 'pod-1', podName: 'Launch pod', createdAt: at,
};

const renderQueue = () => {
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/activity/decision-queue') {
      return Promise.resolve({ data: { items: [keyed, legacy], count: 2, countsByPod: { 'pod-1': 2 } } });
    }
    if (url === '/api/activity/decision-history') return Promise.resolve({ data: { items: [], count: 0, remaining: 0 } });
    return Promise.resolve({ data: recap });
  });
  return render(<MemoryRouter initialEntries={['/v2/activity']}><V2ActivityPage /></MemoryRouter>);
};

// F704: text the server wrote into a row reads in the viewer's language; the
// person's own words (the ask) and rows from before the keys stay as stored.
describe('Needs you rows in the viewer\'s language', () => {
  beforeAll(async () => { await i18nReady; });
  beforeEach(() => { jest.clearAllMocks(); sessionStorage.clear(); });
  afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

  test('in zh-CN, a keyed row reads in Chinese and a row from before the keys keeps its English', async () => {
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    renderQueue();
    expect(await screen.findByText('正在等 bob 审核：Fix the flaky login test')).toBeInTheDocument();
    expect(screen.getByText('Scribe 2天前发来了这个计划，bob 还没有裁定。智能体或它的所有者可以撤回，改交给其他审核人。')).toBeInTheDocument();
    expect(screen.queryByText('Waiting on bob: Fix the flaky login test')).not.toBeInTheDocument();
    expect(screen.getByText('Rivet is blocked')).toBeInTheDocument();
  });

  test('in English, the keyed row reads exactly as the server wrote it', async () => {
    renderQueue();
    expect(await screen.findByText(keyed.title)).toBeInTheDocument();
    expect(screen.getByText(keyed.detail)).toBeInTheDocument();
  });
});
