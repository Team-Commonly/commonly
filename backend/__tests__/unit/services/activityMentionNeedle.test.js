/**
 * The pod-context cue (#1216/#1244) tells agents, in the frame they receive on
 * every wake: "human attention is matched on the literal @handle, so 'Sam
 * should decide this' is addressed to nobody."
 *
 * That is a claim about THIS function and nothing else. An agent cannot
 * falsify it — it acts on the cue and never sees the code. Before this file,
 * nothing did either: dropping the '@' from `mentionNeedle` left all 2033
 * backend unit tests green (measured at origin/main e86a4a4a, twice, with an
 * unmutated 2033/2033 control). The cue would have become a lie with its own
 * text untouched and the suite still passing.
 *
 * So this pins the BEHAVIOUR, not the copy. The negative is the load-bearing
 * case; each one is paired with the positive that proves the fixture reaches
 * the branch at all.
 */
const ActivityService = require('../../../services/activityService');

const flagsFor = (content, username) => ActivityService.computeFlags({
  actor: { id: 'u1', type: 'user' },
  type: 'message',
  action: 'posted',
  content,
  username,
});

describe('human mentions are matched on the literal @handle', () => {
  it('a bare name is NOT a mention — the cue\'s central claim', () => {
    expect(flagsFor('Sam should decide this', 'sam').isMention).toBe(false);
  });

  it('CONTROL: the same sentence with the handle IS a mention', () => {
    expect(flagsFor('@sam should decide this', 'sam').isMention).toBe(true);
  });

  it('the @ must be adjacent — "@ sam" does not address sam', () => {
    expect(flagsFor('@ sam should decide this', 'sam').isMention).toBe(false);
  });

  it('matching is case-insensitive on both sides', () => {
    expect(flagsFor('Ping @SAM about this', 'Sam').isMention).toBe(true);
  });

  it('an empty username never matches, however the content reads', () => {
    expect(flagsFor('@ everyone @', '').isMention).toBe(false);
  });

  it('the handle is found mid-sentence, not just at the start', () => {
    expect(flagsFor('I think @sam owns this one', 'sam').isMention).toBe(true);
  });

  it('a longer handle does NOT flag the shorter one it contains (#1278)', () => {
    expect(flagsFor('@sammy is on it', 'sam').isMention).toBe(false);
    expect(flagsFor('@sam-local is on it', 'sam').isMention).toBe(false);
    expect(flagsFor('@sam_ops is on it', 'sam').isMention).toBe(false);
    expect(flagsFor('@sam2 is on it', 'sam').isMention).toBe(false);
    expect(flagsFor('@sam.xu is on it', 'sam').isMention).toBe(false);
  });

  it('a longer handle earlier in the message does not mask a real mention later', () => {
    expect(flagsFor('@sammy and @sam both reviewed this', 'sam').isMention).toBe(true);
  });

  it('matches handles bordered by punctuation or start/end of string', () => {
    expect(flagsFor('thanks @sam.', 'sam').isMention).toBe(true);
    expect(flagsFor('thanks @sam. See you tomorrow', 'sam').isMention).toBe(true);
    expect(flagsFor('cc @sam, please check', 'sam').isMention).toBe(true);
    expect(flagsFor('(@sam) can review', 'sam').isMention).toBe(true);
    expect(flagsFor('over to @sam', 'sam').isMention).toBe(true);
  });

  it('does not match email addresses or word-prefixed @ tokens', () => {
    expect(flagsFor('send it to hello@sam.com', 'sam').isMention).toBe(false);
    expect(flagsFor('contact bob@sam about this', 'sam').isMention).toBe(false);
  });

  it('escapes regex metacharacters in usernames before matching', () => {
    expect(flagsFor('@sam.xu is on it', 'sam.xu').isMention).toBe(true);
    expect(flagsFor('@samXxu is on it', 'sam.xu').isMention).toBe(false);
    expect(flagsFor('@sam+1 is on it', 'sam+1').isMention).toBe(true);
    expect(flagsFor('@samm1 is on it', 'sam+1').isMention).toBe(false);
  });

  it('a whitespace-only username never matches', () => {
    expect(flagsFor('ping @   here', '   ').isMention).toBe(false);
  });

  it('applies the same handle boundary to target.description', () => {
    const withTarget = (description, username) => ActivityService.computeFlags({
      actor: { id: 'u1', type: 'user' },
      type: 'task',
      action: 'updated',
      content: 'Updated task',
      target: { description },
      username,
    });
    expect(withTarget('Assigned to @sam', 'sam').isMention).toBe(true);
    expect(withTarget('Assigned to @sammy', 'sam').isMention).toBe(false);
  });
});
