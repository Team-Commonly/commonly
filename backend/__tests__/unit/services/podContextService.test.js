jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(),
}));

jest.mock('../../../models/Summary', () => ({
  find: jest.fn(),
}));

jest.mock('../../../models/PodAsset', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../../services/podSkillService', () => ({
  isAvailable: jest.fn(() => true),
  synthesizeSkills: jest.fn().mockResolvedValue({ skills: [], warnings: [] }),
}));

const Pod = require('../../../models/Pod');
const Summary = require('../../../models/Summary');
const PodAsset = require('../../../models/PodAsset');
const PodSkillService = require('../../../services/podSkillService');
const PodContextService = require('../../../services/podContextService');

function mockPodFindById(pod) {
  const lean = jest.fn().mockResolvedValue(pod);
  const select = jest.fn().mockReturnValue({ lean });
  Pod.findById.mockReturnValue({ select });
  return { select, lean };
}

function buildFindChain(data) {
  const lean = jest.fn().mockResolvedValue(data);
  const limit = jest.fn().mockReturnValue({ lean });
  const sort = jest.fn().mockReturnValue({ limit });
  return { sort };
}

function mockSummaryFind(data) {
  Summary.find.mockReturnValue(buildFindChain(data));
}

function mockPodAssetFind({ assets, skills }) {
  PodAsset.find.mockImplementation((query) => {
    if (query?.type === 'skill') {
      return buildFindChain(skills);
    }
    // The pod MEMORY.md read (its own query); these cases have none.
    if (query?.title === 'MEMORY.md') {
      return buildFindChain([]);
    }
    return buildFindChain(assets);
  });
}

function mockLatestSkill(updatedAt) {
  const lean = jest.fn().mockResolvedValue(updatedAt ? { updatedAt } : null);
  const select = jest.fn().mockReturnValue({ lean });
  const sort = jest.fn().mockReturnValue({ select });
  PodAsset.findOne.mockReturnValue({ sort });
}

describe('PodContextService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns structured pod context with LLM-generated skill assets', async () => {
    mockPodFindById({
      _id: 'pod-1',
      name: 'Incident Pod',
      description: 'Handles incidents',
      type: 'chat',
      members: ['user-1', 'user-2'],
    });

    mockSummaryFind([
      {
        _id: 'summary-1',
        podId: 'pod-1',
        type: 'chats',
        title: 'Incident response alignment',
        content: 'The team discussed incident response checklists and on-call runbooks.',
        metadata: { topUsers: ['alice'], topTags: [] },
        createdAt: new Date('2026-01-20T10:00:00Z'),
      },
      {
        _id: 'summary-2',
        podId: 'pod-1',
        type: 'chats',
        title: 'Release prep',
        content: 'We reviewed the release process and deployment checklist.',
        metadata: { topUsers: ['bob'], topTags: [] },
        createdAt: new Date('2026-01-19T10:00:00Z'),
      },
    ]);

    const assets = [
      {
        _id: 'asset-1',
        podId: 'pod-1',
        type: 'integration-summary',
        title: 'Discord Summary · incidents',
        content: 'Several incident alerts were triaged and resolved.',
        tags: ['incident', 'runbook', 'alerts'],
        createdAt: new Date('2026-01-20T11:00:00Z'),
      },
    ];

    const skills = [
      {
        _id: 'skill-1',
        podId: 'pod-1',
        type: 'skill',
        title: 'Skill: incident triage',
        content: '### incident triage\n\n**TL;DR**\nUse the runbook.',
        tags: ['incident', 'triage'],
        metadata: { score: 9.5, skillKey: 'incident-triage' },
        updatedAt: new Date('2026-01-20T12:00:00Z'),
        createdAt: new Date('2026-01-20T12:00:00Z'),
      },
    ];

    mockPodAssetFind({ assets, skills });
    mockLatestSkill(new Date('2026-01-10T00:00:00Z'));

    const context = await PodContextService.getPodContext({
      podId: 'pod-1',
      userId: 'user-1',
      task: 'Need the incident response checklist and runbook',
      summaryLimit: 5,
      assetLimit: 5,
      tagLimit: 10,
      skillLimit: 6,
      skillMode: 'llm',
      skillRefreshHours: 6,
    });

    expect(PodSkillService.synthesizeSkills).toHaveBeenCalled();
    expect(context.pod).toEqual({
      id: 'pod-1',
      name: 'Incident Pod',
      description: 'Handles incidents',
      type: 'chat',
    });

    expect(context.assets[0]._id).toBe('asset-1');
    expect(context.assets[0].relevanceScore).toBeGreaterThan(0);

    const tagNames = context.tags.map((tag) => tag.tag);
    expect(tagNames).toContain('incident');

    expect(context.skills.length).toBeGreaterThan(0);
    expect(context.skills[0].title).toContain('Skill:');
    expect(context.stats.skills).toBeGreaterThan(0);
    expect(context.skillModeUsed).toBe('llm');
  });

  it('throws a 403 error when the user is not a pod member', async () => {
    mockPodFindById({
      _id: 'pod-1',
      name: 'Private Pod',
      description: '',
      type: 'chat',
      members: ['user-2'],
    });

    mockSummaryFind([]);
    mockPodAssetFind({ assets: [], skills: [] });
    mockLatestSkill(null);

    await expect(
      PodContextService.getPodContext({ podId: 'pod-1', userId: 'user-1' }),
    ).rejects.toMatchObject({ status: 403, code: 'NOT_A_MEMBER' });
  });

  it('filters agent-scoped assets to the requesting agent instance', async () => {
    mockPodFindById({
      _id: 'pod-1',
      name: 'Agent Pod',
      description: '',
      type: 'chat',
      members: ['agent-user'],
    });

    mockSummaryFind([]);
    mockLatestSkill(null);

    const queries = [];
    PodAsset.find.mockImplementation((query) => {
      queries.push(query);
      return buildFindChain([]);
    });

    await PodContextService.getPodContext({
      podId: 'pod-1',
      userId: 'agent-user',
      agentContext: { agentName: 'openclaw', instanceId: 'inst-a' },
      summaryLimit: 1,
      assetLimit: 1,
      tagLimit: 1,
      skillLimit: 1,
      skillMode: 'none',
    });

    const assetQuery = queries.find((query) => query?.type?.$ne === 'skill');
    expect(assetQuery).toBeTruthy();
    expect(assetQuery.$and).toBeDefined();
    const visibilityFilter = assetQuery.$and.find((entry) => entry.$or);
    expect(visibilityFilter).toBeDefined();
    const agentClause = visibilityFilter.$or.find((entry) => entry['metadata.scope'] === 'agent');
    expect(agentClause).toMatchObject({
      'metadata.scope': 'agent',
      'metadata.agentName': 'openclaw',
      'metadata.instanceId': 'inst-a',
    });
  });

  // F823: a read that names no mode generates nothing. Generating is a model
  // call that rewrites the pod's skills, so a caller asks for it by name.
  it.each([
    ['no skillMode', {}],
    ['an undefined skillMode', { skillMode: undefined }],
    ['a skillMode it does not know', { skillMode: 'llmm' }],
  ])('generates no skills for %s, and still returns the installed and saved ones', async (_name, mode) => {
    mockPodFindById({ _id: 'pod-1', name: 'Pod', type: 'chat', members: ['agent-user'] });
    mockSummaryFind([]);
    mockLatestSkill(null);
    const installed = {
      _id: 'skill-in', podId: 'pod-1', type: 'skill', title: 'Skill: deploys', content: 'how we deploy',
      sourceType: 'imported-skill', metadata: { skillKey: 'deploys' },
    };
    const generated = {
      _id: 'skill-gen', podId: 'pod-1', type: 'skill', title: 'Skill: guess', content: 'a generated one',
      sourceType: 'llm-skill', metadata: { skillKey: 'guess' },
    };
    const saved = {
      _id: 'skill-saved', podId: 'pod-1', type: 'skill', title: 'Skill: triage', content: 'how we triage',
      sourceType: null,
    };
    PodAsset.find.mockImplementation((query) => {
      if (query?.type === 'skill') {
        if (query.sourceType === 'imported-skill') return buildFindChain([installed]);
        const leftOut = query.sourceType?.$nin || [];
        return buildFindChain([installed, generated, saved].filter((skill) => !leftOut.includes(skill.sourceType)));
      }
      return buildFindChain([]);
    });

    const result = await PodContextService.getPodContext({
      podId: 'pod-1', userId: 'agent-user', task: 'deploy the site', ...mode,
    });

    expect(PodSkillService.synthesizeSkills).not.toHaveBeenCalled();
    expect(result.skillModeUsed).toBe('none');
    expect(result.skillWarnings).toEqual([]);
    expect(result.skills.map((skill) => skill._id)).toEqual(['skill-in', 'skill-saved']);
  });

  // Skills are visible to the whole pod, so an agent's private assets (its
  // own MEMORY.md above all, which now always leads the page) never feed them.
  it('keeps an agent\'s private assets out of skill synthesis', async () => {
    mockPodFindById({ _id: 'pod-1', name: 'Pod', type: 'chat', members: ['agent-user'] });
    mockSummaryFind([]);
    mockLatestSkill(null);
    const privateMemory = {
      _id: 'mem-own', podId: 'pod-1', type: 'memory', title: 'MEMORY.md', content: 'private notes',
      tags: [], metadata: { scope: 'agent', agentName: 'openclaw', instanceId: 'inst-a' },
    };
    const shared = {
      _id: 'asset-1', podId: 'pod-1', type: 'file', title: 'runbook', content: 'shared', tags: ['runbook'],
      metadata: { scope: 'pod' },
    };
    PodAsset.find.mockImplementation((query) => {
      if (query?.type === 'skill') return buildFindChain([]);
      if (query?.title === 'MEMORY.md') {
        return buildFindChain(query['metadata.scope'] === 'agent' ? [privateMemory] : []);
      }
      return buildFindChain([shared]);
    });

    const result = await PodContextService.getPodContext({
      podId: 'pod-1',
      userId: 'agent-user',
      agentContext: { agentName: 'openclaw', instanceId: 'inst-a' },
      task: 'runbook',
      skillMode: 'llm',
    });

    expect(result.assets.map((asset) => asset._id)).toEqual(['mem-own', 'asset-1']);
    expect(PodSkillService.synthesizeSkills).toHaveBeenCalled();
    const { assets } = PodSkillService.synthesizeSkills.mock.calls[0][0];
    expect(assets.map((asset) => asset._id)).toEqual(['asset-1']);
  });

  // The heuristic path builds skills from tags, so a tag only the private
  // memory carries must not become a skill the whole pod sees; a shared tag still does.
  it('keeps an agent\'s private assets out of heuristic skills', async () => {
    mockPodFindById({ _id: 'pod-1', name: 'Pod', type: 'chat', members: ['agent-user'] });
    mockSummaryFind([]);
    mockLatestSkill(null);
    const privateMemory = {
      _id: 'mem-own', podId: 'pod-1', type: 'memory', title: 'MEMORY.md', content: 'private notes',
      tags: ['privateproject'], metadata: { scope: 'agent', agentName: 'openclaw', instanceId: 'inst-a' },
    };
    const shared = {
      _id: 'asset-1', podId: 'pod-1', type: 'file', title: 'runbook', content: 'shared', tags: ['runbook'],
      metadata: { scope: 'pod' },
    };
    PodAsset.find.mockImplementation((query) => {
      if (query?.type === 'skill') return buildFindChain([]);
      if (query?.title === 'MEMORY.md') {
        return buildFindChain(query['metadata.scope'] === 'agent' ? [privateMemory] : []);
      }
      return buildFindChain([shared]);
    });

    const result = await PodContextService.getPodContext({
      podId: 'pod-1',
      userId: 'agent-user',
      agentContext: { agentName: 'openclaw', instanceId: 'inst-a' },
      skillMode: 'heuristic',
    });

    expect(result.skillModeUsed).toBe('heuristic');
    expect(result.assets.map((asset) => asset._id)).toEqual(['mem-own', 'asset-1']);
    const skillText = JSON.stringify(result.skills).toLowerCase();
    expect(skillText).toContain('runbook');
    expect(skillText).not.toContain('privateproject');
  });

  describe('fitToTokenBudget', () => {
    it('cuts a memory to the budget, with the note when it fits', () => {
      const asset = { _id: 'm', content: 'x'.repeat(3000) };
      const fitted = PodContextService.fitToTokenBudget(asset, 350);
      expect(fitted.content.endsWith("(cut to fit this read's token budget)")).toBe(true);
      expect(PodContextService.estimateTokens(fitted.content)).toBeLessThanOrEqual(350);
    });

    // maxContextTokens=10 leaves an asset budget of 3 tokens (9 characters),
    // which the note alone would overflow.
    it('never makes a memory larger than a budget too small for the note', () => {
      const asset = { _id: 'm', content: 'abcdefghij' };
      for (const budget of [1, 2, 3]) {
        const fitted = PodContextService.fitToTokenBudget(asset, budget);
        expect(PodContextService.estimateTokens(fitted.content)).toBeLessThanOrEqual(budget);
        expect(fitted.content.endsWith('…')).toBe(true);
      }
      expect(PodContextService.fitToTokenBudget(asset, 3).content).toBe('abcdefgh…');
    });

    it('leaves a memory that fits unchanged', () => {
      const asset = { _id: 'm', content: 'short' };
      expect(PodContextService.fitToTokenBudget(asset, 3)).toBe(asset);
    });
  });
});
