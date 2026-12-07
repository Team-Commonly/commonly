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
import { MentionIdentityLabelsContext, MentionLabelsContext } from '../components/V2MentionChip';
import { buildMentionIdentityLabels, buildMentionLabels, mentionPinsFor } from '../utils/mentionLabels';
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
const AGENTS_AFTER = [
  {
    agentName: 'f730-cc-a', instanceId: 'default', displayName: 'First Claude',
    mention: 'f730-cc-a', mentionKeys: ['f730-cc-a', 'f730-cc-a-default'],
  },
  {
    agentName: 'f730-cc-b', instanceId: 'default', displayName: 'Second Claude',
    mention: 'f730-cc-b', mentionKeys: ['claude-code', 'f730-cc-b', 'f730-cc-b-default'],
  },
];
const POD_AFTER = buildMentionLabels([], AGENTS_AFTER);
const IDS_AFTER = buildMentionIdentityLabels([], AGENTS_AFTER);
// The two maps V2Thread provides, for a pod with these agents.
const podOf = (agents) => ({ labels: buildMentionLabels([], agents), identities: buildMentionIdentityLabels([], agents) });

const PINNED_TO_A = [{ handle: 'claude-code', agentName: 'f730-cc-a', instanceId: 'default', label: 'Claude Code' }];

const chipsOf = (message, { labels = POD_AFTER, identities = IDS_AFTER } = {}) => {
  const { container, unmount } = render(
    <MemoryRouter>
      <MentionLabelsContext.Provider value={labels}>
        <MentionIdentityLabelsContext.Provider value={identities}>
          <V2MessageRow message={{
            id: 'm-1', pod_id: 'pod-1', user_id: 'viewer-1', message_type: 'text',
            created_at: '2026-12-07T12:05:00.000Z', user: { username: 'viewer' }, ...message,
          }} />
        </MentionIdentityLabelsContext.Provider>
      </MentionLabelsContext.Provider>
    </MemoryRouter>,
  );
  const chips = Array.from(container.querySelectorAll('.v2-msg__mention'))
    .map((chip) => ({ text: chip.textContent, title: chip.getAttribute('title') }));
  unmount();
  return chips;
};

const authorOf = (message, { labels = POD_AFTER, identities = IDS_AFTER } = {}) => {
  const { container, unmount } = render(
    <MemoryRouter>
      <MentionLabelsContext.Provider value={labels}>
        <MentionIdentityLabelsContext.Provider value={identities}>
          <V2MessageRow message={{
            id: 'm-2', pod_id: 'pod-1', user_id: 'bot-1', message_type: 'text',
            created_at: '2026-12-07T12:06:00.000Z', ...message,
          }} />
        </MentionIdentityLabelsContext.Provider>
      </MentionLabelsContext.Provider>
    </MemoryRouter>,
  );
  const author = container.querySelector('.v2-msg__author')?.textContent;
  unmount();
  return author;
};

describe('a chip names the agent its handle reached (F740)', () => {
  // Only chips read the pins. A message whose author's username is one of the
  // handles it pinned still signs with the pod's label for that author.
  it('the author line keeps the pod\'s label for its author', () => {
    expect(authorOf({
      user: { username: 'claude-code', isBot: true },
      content: '@claude-code over to you',
      mention_targets: PINNED_TO_A,
    })).toBe('Second Claude');
  });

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
    const podWithoutA = podOf([{
      agentName: 'f730-cc-b', instanceId: 'default', displayName: 'Second Claude',
      mention: 'f730-cc-b', mentionKeys: ['claude-code', 'f730-cc-b'],
    }]);
    expect(chipsOf({ content: '@claude-code hi', mention_targets: PINNED_TO_A }, podWithoutA)).toEqual([
      { text: '@Claude Code', title: '@claude-code' },
    ]);
  });

  // reviewer/default was asked, then left. helper/reviewer's instanceId now
  // answers to @reviewer, so the pod's handle map names helper for it, but
  // the message never reached helper.
  it('an agent that left keeps its stored name even when another now answers to its username', () => {
    const pinned = [{ handle: 'reviewer', agentName: 'reviewer', instanceId: 'default', label: 'Code Reviewer' }];
    const podAfterReviewerLeft = podOf([{
      agentName: 'helper', instanceId: 'reviewer', displayName: 'Helper',
      mention: 'helper-reviewer', mentionKeys: ['helper-reviewer', 'reviewer'],
    }]);
    expect(podAfterReviewerLeft.labels.get('reviewer')).toBe('Helper');
    expect(chipsOf({ content: '@reviewer take a look', mention_targets: pinned }, podAfterReviewerLeft)).toEqual([
      { text: '@Code Reviewer', title: '@reviewer' },
    ]);
    // CONTROL: unpinned, the same handle reads as whoever answers to it now.
    expect(chipsOf({ content: '@reviewer take a look' }, podAfterReviewerLeft)).toEqual([
      { text: '@Helper', title: '@reviewer' },
    ]);
  });

  it('only the recorded handles are pinned; a person and an unrecorded handle read as before', () => {
    const labels = new Map([...POD_AFTER, ['alex', 'Alex Kim']]);
    expect(chipsOf({
      content: '@claude-code and @alex, see @f730-cc-b',
      mention_targets: PINNED_TO_A,
    }, { labels })).toEqual([
      { text: '@First Claude', title: '@claude-code' },
      { text: '@Alex Kim', title: '@alex' },
      { text: '@Second Claude', title: '@f730-cc-b' },
    ]);
  });
});

describe('mentionPinsFor', () => {
  it('returns one shared empty map when there is nothing to pin', () => {
    const none = mentionPinsFor(IDS_AFTER, undefined);
    expect(none.size).toBe(0);
    expect(mentionPinsFor(IDS_AFTER, null)).toBe(none);
    expect(mentionPinsFor(IDS_AFTER, [])).toBe(none);
  });

  it('holds only the recorded handles, and never changes the identity map', () => {
    const before = new Map(IDS_AFTER);
    const pins = mentionPinsFor(IDS_AFTER, [...PINNED_TO_A, { handle: '', agentName: 'f730-cc-a' },
      { handle: 'f730-cc-b' }, null, 'claude-code']);
    expect([...pins]).toEqual([['claude-code', 'First Claude']]);
    expect(new Map(IDS_AFTER)).toEqual(before);
  });

  it('matches a handle in any case', () => {
    const pins = mentionPinsFor(IDS_AFTER, [{ ...PINNED_TO_A[0], handle: 'Claude-Code' }]);
    expect(pins.get('claude-code')).toBe('First Claude');
  });
});

describe('buildMentionIdentityLabels', () => {
  it('keys each agent by its own username only, never by a handle it answers to', () => {
    expect([...IDS_AFTER]).toEqual([['f730-cc-a', 'First Claude'], ['f730-cc-b', 'Second Claude']]);
    expect(POD_AFTER.get('claude-code')).toBe('Second Claude');
    expect(IDS_AFTER.has('claude-code')).toBe(false);
  });

  it('keys a non-default instance by agentName-instanceId, and a bot member with no install by its username', () => {
    const ids = buildMentionIdentityLabels(
      [{ username: 'scout', isBot: true, displayLabel: 'Scout' }, { username: 'alex', displayName: 'Alex Kim' }],
      [{ agentName: 'helper', instanceId: 'reviewer', displayName: 'Helper', mentionKeys: ['reviewer'] }],
    );
    expect([...ids]).toEqual([['helper-reviewer', 'Helper'], ['scout', 'Scout']]);
  });
});
