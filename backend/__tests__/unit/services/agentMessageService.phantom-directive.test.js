/**
 * Regression test for the phantom-upload-directive defence
 * (smoke 2026-05-20 cycle 11, P0).
 *
 * The original false-attach footer (PR #68) caught past-tense narration
 * with NO `[[upload:` directive. It does NOT catch an agent who TYPES a
 * `[[upload:X]]` directive as plain text without actually calling
 * `commonly_attach_file`. Aria did this — her message contained the
 * directive substring but the pod had zero File rows, so the directive
 * was completely fake but the safety chain treated it as valid.
 *
 * This second-layer check validates each `[[upload:X|...]]` directive's
 * first segment against the File collection scoped to the podId.
 * Anything not matching gets a different system note so the two failure
 * modes (narration-with-no-directive vs typed-fake-directive) can be
 * told apart in logs and UI.
 */

const AgentMessageService = require('../../../services/agentMessageService');
const Message = require('../../../models/Message');
const Summary = require('../../../models/Summary');
const AgentIdentityService = require('../../../services/agentIdentityService');
const PodAssetService = require('../../../services/podAssetService');
const socketConfig = require('../../../config/socket');
const DMService = require('../../../services/dmService');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const User = require('../../../models/User');
const Pod = require('../../../models/Pod');
const File = require('../../../models/File');

jest.mock('../../../models/Message');
jest.mock('../../../models/Summary', () => ({
  findOne: jest.fn().mockResolvedValue(null),
  create: jest.fn(),
}));
jest.mock('../../../services/agentIdentityService', () => ({
  getOrCreateAgentUser: jest.fn(),
  ensureAgentInPod: jest.fn(),
  buildAgentUsername: jest.fn((agentName, instanceId) => `${agentName}-${instanceId}`),
}));
jest.mock('../../../services/podAssetService', () => ({
  createChatSummaryAsset: jest.fn(),
}));
jest.mock('../../../config/socket', () => ({
  getIO: jest.fn(),
}));
jest.mock('../../../services/dmService', () => ({
  resolveAgentOwner: jest.fn(),
  getOrCreateAdminDMPod: jest.fn(),
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: {
    find: jest.fn(() => ({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    })),
  },
}));
jest.mock('../../../models/User', () => ({
  find: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue([]),
  })),
  findOne: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(null),
  })),
}));
// F719: a pod being deleted refuses an agent's post (podWriteFence); these
// pods are open.
jest.mock('../../../services/podWriteFence', () => ({
  refuseIfPodClosed: async () => {},
  PodClosedError: class PodClosedError extends Error {},
}));
jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue({ type: 'chat' }),
  })),
}));
jest.mock('../../../models/File', () => ({
  find: jest.fn(),
  findOne: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(null),
  })),
}));

// Configure File.find to return the rows whose fileName/originalName are
// in the `present` map. The implementation does a single `File.find({podId})`
// then builds an in-memory Set from the result. Test by handing back a
// canned list whose fileName/originalName cover the legitimate directives.
const mockFindAgainst = (present) => {
  // `present` is { canonicalName: rowOrAlias } — produce rows where
  // fileName === canonical (and optionally originalName === alias).
  const rows = Object.entries(present).map(([name, row]) => ({
    fileName: row?.fileName || name,
    originalName: row?.originalName || null,
  }));
  File.find.mockReturnValue({
    select: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(rows),
  });
};

// Capture the persisted Message doc so we can assert what content actually
// landed (with or without the footer appended).
let persistedDoc;
beforeEach(() => {
  jest.clearAllMocks();
  persistedDoc = null;
  jest.spyOn(AgentMessageService, 'getRecentMessages').mockResolvedValue([]);
  AgentIdentityService.getOrCreateAgentUser.mockResolvedValue({
    _id: 'agent-user-1',
    username: 'openclaw-aria',
    profilePicture: 'default',
  });
  AgentIdentityService.ensureAgentInPod.mockResolvedValue({ _id: 'pod-1' });
  socketConfig.getIO.mockReturnValue({
    to: () => ({ emit: jest.fn() }),
  });
  Message.mockImplementation(function MockMessage(doc) {
    persistedDoc = doc;
    return {
      ...doc,
      _id: 'msg-1',
      createdAt: new Date(),
      save: jest.fn().mockResolvedValue(true),
      populate: jest.fn().mockResolvedValue({ ...doc, _id: 'msg-1' }),
    };
  });
  DMService.resolveAgentOwner.mockResolvedValue(null);
  DMService.getOrCreateAdminDMPod.mockResolvedValue({ _id: 'dm-pod-1' });
});

afterEach(() => {
  if (AgentMessageService.getRecentMessages.mockRestore) {
    AgentMessageService.getRecentMessages.mockRestore();
  }
});

describe('AgentMessageService phantom-upload-directive footer', () => {
  it('appends a phantom-directive footer when [[upload:X]] references no File row', async () => {
    // No File row matches any directive → phantom.
    mockFindAgainst({});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'aria',
      podId: '6a0da39bae757028b39f87a6',
      content: '[[upload:smoke-postmortem-2026-05-20-v2.md]]',
    });

    expect(persistedDoc).toBeTruthy();
    expect(persistedDoc.content).toContain('no matching attachment was found');
    expect(persistedDoc.content).toContain('smoke-postmortem-2026-05-20-v2.md');
    // The original directive must STILL be preserved so the existing
    // false-attach footer (which gates on `[[upload:` presence) doesn't
    // double-fire.
    expect(persistedDoc.content).toContain('[[upload:smoke-postmortem-2026-05-20-v2.md]]');
    // The name came from the message, so the log only counts it.
    const line = warn.mock.calls.map((args) => args.join(' ')).find((l) => l.includes('phantom-upload-directive'));
    warn.mockRestore();
    expect(line).toContain('count=1');
    expect(line).not.toContain('smoke-postmortem');
  });

  it('does NOT fire when the directive sits inside backticks or a fence — quoting the grammar is not a claim', async () => {
    mockFindAgainst({});

    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'aria',
      podId: '6a0da39bae757028b39f87a6',
      content: 'The manifest looks like `[[upload:abc.png|abc.png|12|image]]` and in a fence:\n```\n[[upload:def.md|def.md|3|document]]\n```',
    });

    expect(persistedDoc).toBeTruthy();
    expect(persistedDoc.content).not.toContain('no matching attachment');
    expect(persistedDoc.content).toContain('`[[upload:abc.png|abc.png|12|image]]`');
  });

  // QA walk 2026-10-16: explaining that it cannot open attachments, an agent
  // typed the grammar's placeholder and drew a note it then retracted.
  it.each([
    ["I can't open attached files ([[upload:...]]) in this pod — paste the text instead."],
    ['Shared files show up as [[upload:…]] in chat; paste the text and I will work from that.'],
  ])('a placeholder directive with no letter or digit is not a file reference: %s', async (content) => {
    mockFindAgainst({});

    await AgentMessageService.postMessage({
      agentName: 'openclaw', instanceId: 'aria', podId: '6a0da39bae757028b39f87a6', content,
    });
    expect(persistedDoc.content).not.toContain('system note');
    expect(persistedDoc.content).toContain(content);
  });

  it('a made-up name still draws the note beside a placeholder', async () => {
    mockFindAgainst({});

    await AgentMessageService.postMessage({
      agentName: 'openclaw', instanceId: 'aria', podId: '6a0da39bae757028b39f87a6',
      content: 'Like [[upload:...]] — here it is: [[upload:report.md]]',
    });

    expect(persistedDoc.content).toContain('no matching attachment was found');
    expect(persistedDoc.content).toContain('report.md');
  });

  it('does NOT append a footer when a File row matches the directive', async () => {
    // Real upload exists → no phantom.
    mockFindAgainst({
      'storage-key-abc': { _id: 'file-1' },
    });

    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'aria',
      podId: '6a0da39bae757028b39f87a6',
      content: 'Here is the file: [[upload:storage-key-abc|real-doc.md|1234|file]]',
    });

    expect(persistedDoc).toBeTruthy();
    expect(persistedDoc.content).not.toContain('no matching attachment was found');
    expect(persistedDoc.content).toContain('[[upload:storage-key-abc');
  });

  it('matches when the directive references originalName instead of fileName', async () => {
    // Real scenario: agents sometimes put the human-readable name (the
    // file's `originalName`) in the directive's first segment instead of
    // the storage-key `fileName`. The impl's Set comparison must accept
    // both. Configure the mock to return a row where the storage key
    // and the human name DIFFER, then make the directive reference the
    // human name — only the originalName branch can resolve this.
    mockFindAgainst({
      // key is just a label for the test map; the explicit row sets the
      // two fields independently so we know which one the impl matched.
      stored: { fileName: 'opaque-storage-key-xyz', originalName: 'pitch.pptx' },
    });

    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'pixel',
      podId: '6a0da39bae757028b39f87a6',
      content: '[[upload:pitch.pptx]]',
    });

    expect(persistedDoc).toBeTruthy();
    expect(persistedDoc.content).not.toContain('no matching attachment was found');
  });

  it('flags only the phantom directive when multiple are present and some are real', async () => {
    // 'real-storage-key' resolves, 'made-up.md' does not.
    mockFindAgainst({
      'real-storage-key': { _id: 'file-3' },
    });

    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'nova',
      podId: '6a0da39bae757028b39f87a6',
      content: 'Two files: [[upload:real-storage-key|real.md]] and [[upload:made-up.md]]',
    });

    expect(persistedDoc.content).toContain('no matching attachment was found');
    expect(persistedDoc.content).toContain('made-up.md');
    // The real one should not be flagged in the phantom list.
    const phantomLine = persistedDoc.content.split('\n').find((l) => l.includes('no matching attachment'));
    expect(phantomLine).toBeTruthy();
    expect(phantomLine).not.toContain('real-storage-key');
  });

  it('does not append a footer when there is no upload directive at all', async () => {
    // No directive → impl should skip the lookup entirely.
    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'theo',
      podId: '6a0da39bae757028b39f87a6',
      content: 'Just a regular chat message with no upload reference.',
    });

    expect(persistedDoc.content).not.toContain('no matching attachment was found');
    // File lookup should not even fire when no directive is present.
    expect(File.find).not.toHaveBeenCalled();
  });

  it('does not block the message when the File lookup throws', async () => {
    File.find.mockImplementationOnce(() => {
      throw new Error('mongo connection lost');
    });

    const result = await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'aria',
      podId: '6a0da39bae757028b39f87a6',
      content: '[[upload:something.md]]',
    });

    expect(persistedDoc).toBeTruthy();
    expect(persistedDoc.content).toContain('[[upload:something.md]]');
    // Lookup failure must NOT corrupt the message with a footer.
    expect(persistedDoc.content).not.toContain('no matching attachment was found');
    expect(result).toBeTruthy();
  });
});

describe('AgentMessageService false-attach footer (recent-attach suppression)', () => {
  const FALSE_ATTACH_NOTE = 'this message claims an attachment but no';

  it('appends the false-attach footer when the agent did NOT recently attach a file', async () => {
    // Default mocks: User.findOne → null, File.findOne → null → no recent attach.
    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'pixel',
      podId: '6a0da39bae757028b39f87a6',
      content: 'Done — attached the launch deck here.',
    });

    expect(persistedDoc.content).toContain(FALSE_ATTACH_NOTE);
  });

  it('suppresses the footer when THIS agent uploaded a file to the pod moments ago', async () => {
    // The agent's `commonly_attach_file` call already landed a File row; the
    // follow-up narration ("Done — attached…") legitimately has no directive.
    User.findOne.mockReturnValueOnce({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({ _id: 'bot-user-1' }),
    });
    File.findOne.mockReturnValueOnce({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue({ _id: 'recent-file-1' }),
    });

    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'pixel',
      podId: '6a0da39bae757028b39f87a6',
      content: 'Done — attached the launch deck here.',
    });

    expect(persistedDoc.content).not.toContain(FALSE_ATTACH_NOTE);
    expect(persistedDoc.content).toContain('Done — attached the launch deck here.');
  });

  it('still appends the footer when the recent-attach lookup throws', async () => {
    User.findOne.mockImplementationOnce(() => {
      throw new Error('mongo connection lost');
    });

    await AgentMessageService.postMessage({
      agentName: 'openclaw',
      instanceId: 'pixel',
      podId: '6a0da39bae757028b39f87a6',
      content: 'Done — attached the report file here.',
    });

    expect(persistedDoc.content).toContain(FALSE_ATTACH_NOTE);
  });
});
