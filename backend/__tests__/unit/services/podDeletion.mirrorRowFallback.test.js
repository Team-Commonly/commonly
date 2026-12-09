/**
 * F659: a pod delete removes the pod's Postgres row in a transaction. When only
 * the commit fails, after Mongo's pod is gone, the row is deleted again on its
 * own. That delete takes a client from the pool, so the transaction's client
 * goes back first: with one client in the pool it would otherwise wait for the
 * client its own caller still holds.
 */
const mockOrder = [];
const mockClient = {
  query: jest.fn(),
  release: jest.fn(() => { mockOrder.push('release'); }),
};
jest.mock('../../../config/db-pg', () => ({ pool: { connect: jest.fn(async () => mockClient) } }));
jest.mock('../../../models/pg/Pod', () => ({
  delete: jest.fn(async () => { mockOrder.push('PGPod.delete'); }),
}));

describe('the mirror row delete after a failed commit (F659)', () => {
  let withMirrorRowGone;
  let PGPod;
  const savedHost = process.env.PG_HOST;

  beforeAll(() => {
    process.env.PG_HOST = 'pg.test';
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      ({ withMirrorRowGone } = require('../../../services/podDeletionService'));
      // eslint-disable-next-line global-require
      PGPod = require('../../../models/pg/Pod');
    });
  });
  afterAll(() => {
    if (savedHost === undefined) delete process.env.PG_HOST;
    else process.env.PG_HOST = savedHost;
  });
  beforeEach(() => {
    mockOrder.length = 0;
    mockClient.release.mockClear();
    PGPod.delete.mockClear();
  });
  const failOn = (failing, message) => mockClient.query.mockImplementation(async (sql) => {
    mockOrder.push(sql);
    if (sql === failing) throw new Error(message);
    return { rows: [] };
  });

  it('gives the transaction\'s client back before deleting the row again', async () => {
    failOn('COMMIT', 'connection reset');
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    let gone;
    try {
      gone = await withMirrorRowGone('a'.repeat(24), async () => ({ deletedCount: 1 }));
    } finally {
      logged.mockRestore();
    }
    expect(gone).toEqual({ deletedCount: 1 });
    expect(mockOrder).toEqual(['BEGIN', 'DELETE FROM pods WHERE id = $1', 'COMMIT', 'ROLLBACK', 'release', 'PGPod.delete']);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back and throws, deleting nothing again, when the row delete fails before Mongo\'s pod goes', async () => {
    failOn('DELETE FROM pods WHERE id = $1', 'lock timeout');
    const mongoDelete = jest.fn(async () => ({ deletedCount: 1 }));
    await expect(withMirrorRowGone('b'.repeat(24), mongoDelete)).rejects.toThrow('lock timeout');
    expect(mongoDelete).not.toHaveBeenCalled();
    expect(mockOrder).toEqual(['BEGIN', 'DELETE FROM pods WHERE id = $1', 'ROLLBACK', 'release']);
    expect(PGPod.delete).not.toHaveBeenCalled();
  });
});
