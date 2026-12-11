// Guards SAFE_EMOJI_RE after the 2026-07-24 bug: `\p{Emoji}` alone rejected the
// combining marks real emoji carry — U+FE0F (variation selector, e.g. ❤️),
// U+200D (ZWJ sequences), skin-tone modifiers — so ❤️ (in the client palette)
// 400'd and the frontend swallowed it. Users couldn't add it → "reactions can't
// show more than one." These pin that the palette + common sequences are
// accepted, and that genuine non-emoji is still rejected.

jest.mock('../../../models/pg/MessageReaction', () => ({
  __esModule: true,
  default: {
    add: jest.fn().mockResolvedValue(false),
    remove: jest.fn().mockResolvedValue(undefined),
    listForMessage: jest.fn().mockResolvedValue([{ emoji: '👍', count: 1, mine: true, userIds: ['caller-1'] }]),
  },
}));
jest.mock('../../../services/reactionAttributionService', () => ({
  decorateReactionSummaries: jest.fn(async (s) => s),
}));
jest.mock('../../../config/db-pg', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../../models/AgentRegistry', () => ({ AgentInstallation: { findOne: jest.fn() } }));
jest.mock('../../../models/Pod', () => ({ findById: jest.fn() }));
// The pod write fence reads the real pod model, which this suite mocks; its
// own cases run on real stores (podWriteFence.contentPaths.test.js).
jest.mock('../../../services/podWriteFence', () => ({
  refuseIfPodClosed: async () => {},
  PodClosedError: class PodClosedError extends Error {},
}));
jest.mock('../../../config/socket', () => ({ getIO: jest.fn() }));

const reactionController = require('../../../controllers/reactionController');
const MessageReaction = require('../../../models/pg/MessageReaction').default;
const { pool } = require('../../../config/db-pg');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const socketConfig = require('../../../config/socket');

const buildRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const reactAs = async (emoji) => {
  // loadMessageContext → a pod + author; agent path → its active install in pod-1 → access granted.
  pool.query.mockResolvedValueOnce({ rows: [{ pod_id: 'pod-1', user_id: 'author-1' }], rowCount: 1 });
  const req = {
    params: { messageId: '9' },
    body: { emoji },
    agentUser: { _id: 'bot-1' },
    agentInstallations: [{ podId: 'pod-1', status: 'active' }],
  };
  const res = buildRes();
  await reactionController.addReaction(req, res);
  return res;
};

describe('reactionController.addReaction — emoji validation (❤️ bug 2026-07-24)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    socketConfig.getIO.mockReturnValue({ to: jest.fn().mockReturnValue({ emit: jest.fn() }) });
  });

  // ❤️ = U+2764 U+FE0F; 👍🏽 = thumb + skin-tone modifier; 👨‍👩‍👧 = ZWJ sequence;
  // 👍 = plain single code point (control that always worked).
  test.each(['👍', '❤️', '👍🏽', '👨‍👩‍👧'])('accepts %s', async (emoji) => {
    const res = await reactAs(emoji);
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(MessageReaction.add).toHaveBeenCalledWith('9', 'bot-1', emoji);
  });

  // #1329: the rest of what is a real emoji: a bare ❤ (no U+FE0F), a flag, a
  // keycap, a tag flag (England), a base + U+FE0F + skin tone (☝️🏽), and ZWJ
  // sequences with U+FE0F and skin tones.
  test.each([
    '❤', '\u{1F1EF}\u{1F1F5}', '1️⃣', '#️⃣',
    '\u{261D}\u{FE0F}\u{1F3FD}',
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    '\u{1F3F3}️‍\u{1F308}', '\u{1F9D1}\u{1F3FD}‍\u{1F680}', '\u{1F937}\u{1F3FB}‍♀️',
    '\u{1F469}\u{1F3FB}‍❤️‍\u{1F48B}‍\u{1F468}\u{1F3FF}',
    // Reserved for an emoji newer than any Unicode so far, bare and toned.
    '\u{1FAFF}', '\u{1FAFF}\u{1F3FD}',
  ])('accepts the sequence %s', async (emoji) => {
    const res = await reactAs(emoji);
    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(MessageReaction.add).toHaveBeenCalledWith('9', 'bot-1', emoji);
  });

  // Every row #1329 measured as wrongly accepted, and pieces of sequences.
  test.each([
    '0123', '#', '*', '12#*45', '‍', '‍'.repeat(8), '️', '\u{1F44D}‍', '‍\u{1F44D}',
    '\u{1F44D}‍‍\u{1F44D}', '\u{1F1EF}', '\u{1F44D}\u{1F44D}', '1️',
    // Tag characters on a non-flag emoji render invisibly and spoof 👍.
    '\u{1F44D}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    // A skin tone on an emoji that takes none, alone or inside a sequence.
    '\u{1F600}\u{1F3FD}', '❤\u{1F3FD}', '\u{1F9D1}‍\u{1F680}\u{1F3FD}',
  ])('rejects %j, which is not one emoji, with 400', async (emoji) => {
    const res = await reactAs(emoji);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(MessageReaction.add).not.toHaveBeenCalled();
  });

  test.each(['abc', 'a👍', '<script>'])('rejects non-emoji %p with 400', async (emoji) => {
    const res = await reactAs(emoji);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(MessageReaction.add).not.toHaveBeenCalled();
  });
});
