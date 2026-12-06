import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n';
import V2MessageRow from '../components/V2MessageRow';
import { kernelLineText } from '../utils/kernelLineText';

jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { username: 'viewer' } }),
}));

// F704: a stop line the platform posts for an agent stores its English as the
// content and a key in its payload; the row reads the key in the app's language.
const POD_TURNS = 'There are no turns left in this pod today, so I can\'t answer this one. They reset at midnight UTC.';
const MODEL_FAILED = 'DeepSeek V4 Flash could not answer just now. I couldn\'t finish a reply to this, and it didn\'t count '
  + 'against today\'s turns. You can ask again, or ask it a different way.';

const row = (overrides: Record<string, unknown>) => render(
  <MemoryRouter>
    <V2MessageRow
      message={{
        id: 'k1', pod_id: 'pod-1', user_id: 'agent-1', message_type: 'text', author_kind: 'kernel',
        content: POD_TURNS, payload: { kind: 'kernel-line', line: 'podTurnsUsed' },
        created_at: '2026-12-06T09:00:00.000Z', user: { username: 'nova', isBot: true },
        ...overrides,
      } as never}
    />
  </MemoryRouter>,
);

describe('a platform stop line in a pod', () => {
  afterEach(() => i18n.changeLanguage('en'));

  it('reads in Chinese under zh-CN, and keeps the platform byline', async () => {
    await i18n.changeLanguage('zh-CN');
    row({});
    expect(screen.getByText('这个 Pod 今天的轮数用完了，这条我没法回答。轮数会在 UTC 零点重置。')).toBeInTheDocument();
    expect(screen.queryByText(POD_TURNS)).toBeNull();
    expect(screen.getByLabelText('Commonly system message')).toBeInTheDocument();
  });

  it('reads the stored English under en', () => {
    row({});
    expect(screen.getByText(POD_TURNS)).toBeInTheDocument();
  });

  it('names the model in the Chinese line', async () => {
    await i18n.changeLanguage('zh-CN');
    row({
      content: MODEL_FAILED,
      payload: { kind: 'kernel-line', line: 'hostedModelFailed', params: { model: 'DeepSeek V4 Flash' } },
    });
    expect(screen.getByText(/^DeepSeek V4 Flash 刚才没能回答。/)).toBeInTheDocument();
  });

  it('reads a payload stored as JSON text', async () => {
    await i18n.changeLanguage('zh-CN');
    row({ payload: JSON.stringify({ kind: 'kernel-line', line: 'podTurnsUsed' }) });
    expect(screen.getByText(/^这个 Pod 今天的轮数用完了/)).toBeInTheDocument();
  });

  it.each([
    ['a key the app has no words for', { payload: { kind: 'kernel-line', line: 'somethingNew' } }],
    ['a line missing the name it needs', { content: MODEL_FAILED, payload: { kind: 'kernel-line', line: 'hostedModelFailed' } }],
    ['a name that is not text', { content: MODEL_FAILED, payload: { kind: 'kernel-line', line: 'hostedModelFailed', params: { model: 7 } } }],
    ['a message the platform did not write', { author_kind: null }],
  ])('shows the stored English for %s', async (_label, overrides) => {
    await i18n.changeLanguage('zh-CN');
    const { container } = row(overrides);
    const english = (overrides as { content?: string }).content ?? POD_TURNS;
    expect(container.querySelector('.v2-msg__content')).toHaveTextContent(english);
  });
});

describe('kernelLineText', () => {
  afterEach(() => i18n.changeLanguage('en'));

  it('reads only a letters-only key under kernelLine', async () => {
    await i18n.changeLanguage('zh-CN');
    const kernel = (line: unknown) => kernelLineText({ author_kind: 'kernel', payload: { kind: 'kernel-line', line } });
    expect(kernel('spendCap')).toMatch(/^我今天的花费已达到设定的每日上限/);
    expect(kernel('../podChat')).toBeNull();
    expect(kernel('kernelLine.spendCap')).toBeNull();
    expect(kernel(['spendCap'])).toBeNull();
    expect(kernelLineText({ author_kind: 'kernel', payload: { kind: 'system-action', line: 'spendCap' } })).toBeNull();
    expect(kernelLineText({ author_kind: 'kernel', payload: 'not json' })).toBeNull();
    expect(kernelLineText({ author_kind: 'kernel' })).toBeNull();
  });

  it('passes i18next only the names the label uses', async () => {
    await i18n.changeLanguage('zh-CN');
    const line = (params: Record<string, string>) => kernelLineText({
      author_kind: 'kernel', payload: { kind: 'kernel-line', line: 'spendCap', params },
    });
    expect(line({ lng: 'en' })).toMatch(/^我今天的花费已达到设定的每日上限/);
    expect(line({ ns: 'nope', context: 'x' })).toMatch(/^我今天的花费已达到设定的每日上限/);
  });

  // Even a label that names an option's word gets it as text only: the
  // value fills the placeholder and never picks the language.
  // (A probe key, only in this file's i18n instance.)
  it('a param a label names is only ever a value, never an option', () => {
    i18n.addResource('en', 'translation', 'kernelLine.probeOption', 'Stopped in {{lng}}');
    i18n.addResource('zh-CN', 'translation', 'kernelLine.probeOption', '停在 {{lng}}');
    expect(kernelLineText({
      author_kind: 'kernel', payload: { kind: 'kernel-line', line: 'probeOption', params: { lng: 'zh-CN' } },
    })).toBe('Stopped in zh-CN');
  });
});
