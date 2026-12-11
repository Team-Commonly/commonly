/**
 * F775: the context API's search never returns an agent note. A `types` filter
 * that asks only for agent notes has nothing left to ask for, and an empty type
 * list means "no filter" to vector search, so it must return nothing, not
 * every other type.
 */
jest.mock('../../../services/vectorSearchService', () => ({ search: jest.fn() }));
jest.mock('../../../models/PodAsset', () => {
  const lean = jest.fn().mockResolvedValue([]);
  const chain = { sort: () => chain, limit: () => chain, lean };
  return { find: jest.fn(() => chain) };
});

const vectorSearch = require('../../../services/vectorSearchService');
const PodAsset = require('../../../models/PodAsset');
const ContextAssemblerService = require('../../../services/contextAssemblerService');

describe('searchAssets with a type filter of agent notes only', () => {
  beforeEach(() => {
    vectorSearch.search.mockReset();
    PodAsset.find.mockClear();
  });

  it('a search asking only for agent-note returns nothing with vector search on', async () => {
    vectorSearch.search.mockResolvedValue([{ asset_id: 'a1', combinedScore: 1 }]);
    const results = await ContextAssemblerService.searchAssets('pod-1', 'zebra notes', { types: ['agent-note'] });
    expect(results).toEqual([]);
    expect(vectorSearch.search).not.toHaveBeenCalled();
    expect(PodAsset.find).not.toHaveBeenCalled();
  });

  it('a search naming another type still runs, without agent-note', async () => {
    vectorSearch.search.mockResolvedValue([]);
    await ContextAssemblerService.searchAssets('pod-1', 'zebra notes', { types: ['doc', 'agent-note'] });
    expect(vectorSearch.search).toHaveBeenCalledWith('pod-1', 'zebra notes', expect.objectContaining({ types: ['doc'] }));
  });
});
