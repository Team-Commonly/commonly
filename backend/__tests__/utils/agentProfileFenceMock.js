// AgentProfile as the agent-config PATCH uses it since F659
// (routes/registry/agent-config.ts, writeProfiles): it reads every profile's
// podId and updatedAt first, then writes each pod's profile with updateOne,
// only while updatedAt is still the time it read. A pod with no profile read
// is checked with exists and skipped when there is still none.
//
// Use from a jest.mock factory:
//   jest.mock('../../../models/AgentProfile', () => require('../../utils/agentProfileFenceMock').agentProfileModel());
// and call setProfileDefaults(AgentProfile) in beforeEach when the suite
// resets mock implementations.

const PROFILE_TIME = new Date('2026-12-01T00:00:00.000Z');
// Every pod id the registry route suites install into.
const PROFILE_PODS = ['6a00000000000000000000a1', 'pod-2', 'pod-3'];

const profilesRead = (podIds = PROFILE_PODS) => podIds.map((podId) => ({ podId, updatedAt: PROFILE_TIME }));

const setProfileDefaults = (AgentProfile, podIds = PROFILE_PODS) => {
  AgentProfile.find.mockImplementation(() => ({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(profilesRead(podIds)) }),
  }));
  AgentProfile.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
  AgentProfile.exists.mockResolvedValue(null);
  // The check before any write that every profile read is still as read and
  // unmarked: all of them are.
  AgentProfile.countDocuments.mockImplementation(async (filter) => filter.$or.length);
  return AgentProfile;
};

// The route asks again, just before the profile writes, whether every
// installation row it saved is still as its save left it
// (AgentInstallation.countDocuments over one $or entry per row). The default
// answer: none of them changed.
const setInstallationsUnchanged = (AgentInstallation) => {
  AgentInstallation.countDocuments.mockImplementation(async (filter) => filter.$or.length);
  return AgentInstallation;
};

const agentProfileModel = (extra = {}) => setProfileDefaults({
  find: jest.fn(),
  updateOne: jest.fn(),
  exists: jest.fn(),
  countDocuments: jest.fn(),
  updateMany: jest.fn(),
  ...extra,
});

// The filter, fields and options one pod's profile write is sent with: only
// while its time is still the one read, no handover has it marked, and it is
// not a new profile still waiting to take the agent's marks; stamping a new time.
const profileWrite = (agentId, podId, fields) => [
  {
    agentId,
    podId,
    updatedAt: PROFILE_TIME,
    $expr: { $lte: [{ $ifNull: ['$handoverMarkedThrough', 0] }, { $ifNull: ['$handoverClearedThrough', 0] }] },
    handoverBirthLock: { $ne: true },
  },
  { $set: expect.objectContaining({ ...fields, updatedAt: expect.any(Date) }) },
  { runValidators: true, timestamps: false },
];

module.exports = {
  PROFILE_TIME, PROFILE_PODS, agentProfileModel, setProfileDefaults, setInstallationsUnchanged, profileWrite,
};
