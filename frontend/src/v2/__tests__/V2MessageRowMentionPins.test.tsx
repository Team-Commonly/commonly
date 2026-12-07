// @ts-nocheck
// F740: a chip names the agent its handle reached when the message was sent.
// On prod (F730 walk) the first "Claude Code" was asked with @claude-code; a
// second "Claude Code" then joined, the handle came to resolve to it, and the
// old message's chip re-pointed to an agent it never reached. The message now
// carries `mention_targets`, and its chips read them before the pod's map.
import React from 'react';
import { TextEncoder } from 'util';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import V2MessageRow from '../components/V2MessageRow';
import { MentionLabelsContext } from '../components/V2MentionChip';
import { buildMentionLabels, pinnedMentionLabels } from '../utils/mentionLabels';
import i18n, { i18nReady } from '../../i18n';

Object.assign(global, { TextEncoder });

// The suite maps react-markdown to an echoing mock; chips render only through
// the real package's components.
jest.mock('react-markdown', () => jest.requireActual('../../../node_modules/react-markdown/index.js'));
jest.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ currentUser: { username: 'viewer' } }),
}));

beforeAll(async () => { await i18nReady; await i18n.changeLanguage('en'); });

// The pod after the second agent joined: the server now routes @claude-code to
// the second, as the walk saw before F740's routing fix.
const POD_AFTER = buildMentionLabels([], [
  {
    agentName: 'f730-cc-a', instanceId: 'default', displayName: 'First Claude',
    mention: 'f730-cc-a', mentionKeys: ['f730-cc-a', 'f730-cc-a-default'],
  },
  {
    agentName: 'f730-cc-b', instanceId: 'default', displayName: 'Second Claude',
    mention: 'f730-cc-b', mentionKeys: ['claude-code', 'f730-cc-b', 'f730-cc-b-default'],
  },
]);

const PINNED_TO_A = [{ handle: 'claude-code', agentName: 'f730-cc-a', instanceId: 'default', label: 'Claude Code' }];

const chipsOf = (message, labels = POD_AFTER) => {
  const { container, unmount } = render(
    <MemoryRouter>
      <MentionLabelsContext.Provider value={labels}>
        <V2MessageRow message={{
          id: 'm-1', pod_id: 'pod-1', user_id: 'viewer-1', message_type: 'text',
          created_at: '2026-12-07T12:05:00.000Z', user: { username: 'viewer' }, ...message,
        }} />
      </MentionLabelsContext.Provider>
    </MemoryRouter>,
  );
  const chips = Array.from(container.querySelectorAll('.v2-msg__mention'))
    .map((chip) => ({ text: chip.textContent, title: chip.getAttribute('title') }));
  unmount();
  return chips;
};

describe('a chip names the agent its handle reached (F740)', () => {
  it('CONTROL: without targets the handle resolves in the pod as it is now', () => {
    expect(chipsOf({ content: '@claude-code are you there?' })).toEqual([
      { text: '@Second Claude', title: '@claude-code' },
    ]);
  });

  it('with targets the chip keeps the agent the message reached, by its current name', () => {
    expect(chipsOf({ content: '@claude-code are you there?', mention_targets: PINNED_TO_A })).toEqual([
      { text: '@First Claude', title: '@claude-code' },
    ]);
  });

  it('an agent that left the pod keeps the name it had when the message was sent', () => {
    const podWithoutA = buildMentionLabels([], [{
      agentName: 'f730-cc-b', instanceId: 'default', displayName: 'Second Claude',
      mention: 'f730-cc-b', mentionKeys: ['claude-code', 'f730-cc-b'],
    }]);
    expect(chipsOf({ content: '@claude-code hi', mention_targets: PINNED_TO_A }, podWithoutA)).toEqual([
      { text: '@Claude Code', title: '@claude-code' },
    ]);
  });

  it('only the recorded handles are pinned; a person and an unrecorded handle read as before', () => {
    const labels = new Map([...POD_AFTER, ['alex', 'Alex Kim']]);
    expect(chipsOf({
      content: '@claude-code and @alex, see @f730-cc-b',
      mention_targets: PINNED_TO_A,
    }, labels)).toEqual([
      { text: '@First Claude', title: '@claude-code' },
      { text: '@Alex Kim', title: '@alex' },
      { text: '@Second Claude', title: '@f730-cc-b' },
    ]);
  });
});

describe('pinnedMentionLabels', () => {
  it('returns the pod map itself when there is nothing to pin', () => {
    expect(pinnedMentionLabels(POD_AFTER, undefined)).toBe(POD_AFTER);
    expect(pinnedMentionLabels(POD_AFTER, null)).toBe(POD_AFTER);
    expect(pinnedMentionLabels(POD_AFTER, [])).toBe(POD_AFTER);
  });

  it('ignores a malformed target and never changes the pod map', () => {
    const before = new Map(POD_AFTER);
    const pinned = pinnedMentionLabels(POD_AFTER, [
      { handle: '', agentName: 'f730-cc-a' },
      { handle: 'claude-code' },
      null,
      'claude-code',
    ]);
    expect(pinned.get('claude-code')).toBe('Second Claude');
    expect(new Map(POD_AFTER)).toEqual(before);
  });

  it('matches a handle in any case', () => {
    const pinned = pinnedMentionLabels(POD_AFTER, [{ ...PINNED_TO_A[0], handle: 'Claude-Code' }]);
    expect(pinned.get('claude-code')).toBe('First Claude');
  });
});
