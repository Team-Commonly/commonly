/**
 * F775 test 21: the two pod tests memory uses (ADR-003 amendment §A1).
 * - podLocalNotesAllowed: DM types by type; otherwise not exposed to
 *   strangers (publicRead / communityListed read as the app's gates read them:
 *   only `true` exposes, a missing field doesn't).
 * - confirmedPrivate: agent-room / agent-dm by type, otherwise ADR-038 §4's
 *   exact field test, where a missing field fails.
 */
const fs = require('fs');
const path = require('path');
const { podLocalNotesAllowed, confirmedPrivate } = require('../../../services/agentMemoryScope');
const { podCarriesWork } = require('../../../services/agentWorkState');

const invite = { publicRead: false, communityListed: false, joinPolicy: 'invite-only' };

describe('podLocalNotesAllowed', () => {
  it.each([
    ['null pod', null, false],
    ['agent-room, fields missing', { type: 'agent-room' }, true],
    ['agent-dm, fields missing', { type: 'agent-dm' }, true],
    ['agent-room even if marked public', { type: 'agent-room', publicRead: true }, true],
    ['agent-admin, public-read', { type: 'agent-admin', publicRead: true }, false],
    ['agent-admin, private fields', { type: 'agent-admin', ...invite }, true],
    ['team, invite-only private', { type: 'team', ...invite }, true],
    ['team, open, unlisted, not public', { type: 'team', publicRead: false, communityListed: false, joinPolicy: 'open' }, true],
    ['team, all three fields missing', { type: 'team' }, true],
    ['team, publicRead true', { type: 'team', publicRead: true, communityListed: false }, false],
    // Listing needs publicRead too (podListing.isCommunityListed), so this pod is reachable by neither path.
    ['team, communityListed true but not public-read', { type: 'team', publicRead: false, communityListed: true }, true],
    ['team, both true', { type: 'team', publicRead: true, communityListed: true }, false],
    ['team, publicRead "true" string is not the app\'s true', { type: 'team', publicRead: 'true' }, true],
  ])('%s', (_label, pod, expected) => {
    expect(podLocalNotesAllowed(pod)).toBe(expected);
  });
});

describe('confirmedPrivate', () => {
  it.each([
    ['null pod', null, false],
    ['agent-room by type', { type: 'agent-room' }, true],
    ['agent-dm by type', { type: 'agent-dm' }, true],
    ['agent-admin, fields missing', { type: 'agent-admin' }, false],
    ['agent-admin, exact fields', { type: 'agent-admin', ...invite }, true],
    ['team, exact fields', { type: 'team', ...invite }, true],
    ['team, open', { type: 'team', ...invite, joinPolicy: 'open' }, false],
    ['team, joinPolicy missing', { type: 'team', publicRead: false, communityListed: false }, false],
    ['team, publicRead missing', { type: 'team', communityListed: false, joinPolicy: 'invite-only' }, false],
    ['team, communityListed missing', { type: 'team', publicRead: false, joinPolicy: 'invite-only' }, false],
    ['team, public-read', { type: 'team', ...invite, publicRead: true }, false],
    ['team, listed', { type: 'team', ...invite, communityListed: true }, false],
  ])('%s', (_label, pod, expected) => {
    expect(confirmedPrivate(pod)).toBe(expected);
  });

  it('work sharing keeps excluding DMs while memory counts them private', () => {
    expect(podCarriesWork({ type: 'agent-room', ...invite })).toBe(false);
    expect(podCarriesWork({ type: 'agent-dm', ...invite })).toBe(false);
    expect(podCarriesWork({ type: 'agent-admin', ...invite })).toBe(false);
    expect(confirmedPrivate({ type: 'agent-room', ...invite })).toBe(true);
    expect(podCarriesWork({ type: 'team', ...invite })).toBe(true);
  });
});

describe('one field test, two callers (presence)', () => {
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8');

  it('podCarriesWork and confirmedPrivate both call confirmedPrivateFields, and neither restates the fields', () => {
    const work = read('services/agentWorkState.ts');
    const memory = read('services/agentMemoryScope.ts');
    expect(work).toMatch(/import \{ confirmedPrivateFields \} from '\.\/podPrivacy'/);
    expect(memory).toMatch(/confirmedPrivateFields/);
    for (const source of [work, memory]) {
      expect(source).not.toMatch(/joinPolicy === 'invite-only'/);
    }
  });

  it('podLocalNotesAllowed reads exposure through exposedToStrangers', () => {
    const memory = read('services/agentMemoryScope.ts');
    expect(memory).toMatch(/exposedToStrangers\(/);
    expect(memory).not.toMatch(/publicRead === true/);
  });
});
