// The search index keeps its own copy of pod memory's text, so a deleted copy
// has to leave it as well. The index packages are optional and not installed
// here, so a stand-in records what would run.
const mockRuns = [];
const mockOpened = [];
jest.mock('better-sqlite3', () => class {
  constructor(file) { mockOpened.push(file); }

  exec() {}

  prepare(sql) {
    return {
      all: () => [{ id: 7 }],
      run: (id) => {
        if (id === 'broken') throw new Error('disk full');
        mockRuns.push([sql, id]);
        return { lastInsertRowid: 8 };
      },
    };
  }

  transaction(work) { return work; }
}, { virtual: true });
jest.mock('sqlite-vec', () => ({ load: () => {} }), { virtual: true });
jest.mock('../../../models/PodAsset', () => ({ find: jest.fn(), exists: jest.fn() }));

const fs = require('fs');
const path = require('path');
const PodAsset = require('../../../models/PodAsset');
const { dropFromIndex, rebuildIndex, VectorSearchService } = require('../../../services/vectorSearchService');

describe('taking deleted pod memory out of the search index', () => {
  let indexed;
  beforeEach(() => {
    mockRuns.length = 0;
    mockOpened.length = 0;
    const real = fs.existsSync;
    jest.spyOn(fs, 'existsSync').mockImplementation((file) => (
      String(file).endsWith('.sqlite') ? indexed.includes(path.basename(file, '.sqlite')) : real(file)
    ));
    jest.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("removes a copy's text and its vectors", async () => {
    indexed = ['pod-1'];
    await dropFromIndex([{ podId: 'pod-1', assetId: 'copy-1' }]);
    expect(mockRuns).toEqual([
      ['DELETE FROM chunk_embeddings WHERE chunk_id = ?', 7],
      ['DELETE FROM chunks WHERE asset_id = ?', 'copy-1'],
    ]);
  });

  it('makes no index for a pod that has none', async () => {
    indexed = [];
    await dropFromIndex([{ podId: 'pod-2', assetId: 'copy-1' }]);
    expect(mockOpened).toEqual([]);
    expect(mockRuns).toEqual([]);
  });

  it("isn't undone by a rebuild that listed the copy before it was deleted", async () => {
    jest.spyOn(VectorSearchService.prototype, 'embed').mockResolvedValue(null);
    const [podId, gone, there] = ['65f1c0a2b3d4e5f601234567', '65f1c0a2b3d4e5f601234568', '65f1c0a2b3d4e5f601234569'];
    const assets = [gone, there].map((_id) => ({ _id, type: 'summary', title: 't', content: 'what Ben said' }));
    PodAsset.find.mockReturnValue({ lean: async () => assets });
    PodAsset.exists.mockImplementation(async ({ _id }) => (_id === gone ? null : { _id }));
    await rebuildIndex(podId);
    const last = (assetId) => mockRuns.filter(([, id]) => id === assetId).pop()[0].trim().split(' ')[0];
    expect([last(gone), last(there)]).toEqual(['DELETE', 'INSERT']);
  });

  it('goes on to the next copy when one fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    indexed = ['pod-3'];
    await dropFromIndex([{ podId: 'pod-3', assetId: 'broken' }, { podId: 'pod-3', assetId: 'copy-2' }]);
    expect(mockRuns).toContainEqual(['DELETE FROM chunks WHERE asset_id = ?', 'copy-2']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not removed'), 'pod-3', 'broken', 'disk full');
  });
});
