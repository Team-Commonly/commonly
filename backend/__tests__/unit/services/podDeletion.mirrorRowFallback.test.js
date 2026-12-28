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
jest.mock('../../../models/Pod', () => ({ exists: jest.fn() }));

describe('the mirror row delete after a failed commit (F659)', () => {
  let withMirrorRowGone;
  let PGPod;
  let Pod;
  const savedHost = process.env.PG_HOST;

  beforeAll(() => {
    process.env.PG_HOST = 'pg.test';
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      ({ withMirrorRowGone } = require('../../../services/podDeletionService'));
      // eslint-disable-next-line global-require
      PGPod = require('../../../models/pg/Pod');
      // eslint-disable-next-line global-require
      Pod = require('../../../models/Pod');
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
    PGPod.delete.mockImplementation(async () => { mockOrder.push('PGPod.delete'); });
    Pod.exists.mockReset();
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

  describe('a Mongo delete that errors', () => {
    const lostAck = jest.fn(async () => { throw new Error('connection reset'); });
    const quietly = async (run) => {
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        return await run();
      } finally {
        logged.mockRestore();
      }
    };

    it('deletes the row on its own when Mongo no longer has the pod: the delete landed, its answer was lost', async () => {
      failOn(null);
      Pod.exists.mockResolvedValue(null);
      await quietly(() => expect(withMirrorRowGone('c'.repeat(24), lostAck)).resolves.toBeUndefined());
      expect(mockOrder).toEqual(['BEGIN', 'DELETE FROM pods WHERE id = $1', 'ROLLBACK', 'release', 'PGPod.delete']);
    });

    it('keeps the row and throws when Mongo still has the pod', async () => {
      failOn(null);
      Pod.exists.mockResolvedValue({ _id: 'd'.repeat(24) });
      await expect(withMirrorRowGone('d'.repeat(24), lostAck)).rejects.toThrow('connection reset');
      expect(PGPod.delete).not.toHaveBeenCalled();
    });

    it('keeps the row and throws when Mongo can\'t say', async () => {
      failOn(null);
      Pod.exists.mockRejectedValue(new Error('no primary'));
      await expect(withMirrorRowGone('e'.repeat(24), lostAck)).rejects.toThrow('connection reset');
      expect(PGPod.delete).not.toHaveBeenCalled();
    });
  });

  it('tells a strict caller when the row\'s own delete fails too, so it keeps the pod for a retry; others go on', async () => {
    failOn('COMMIT', 'connection reset');
    PGPod.delete.mockRejectedValue(new Error('pool exhausted'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(withMirrorRowGone('f'.repeat(24), async () => ({ deletedCount: 1 }), { strict: true }))
        .rejects.toThrow('pool exhausted');
      await expect(withMirrorRowGone('f'.repeat(24), async () => ({ deletedCount: 1 })))
        .resolves.toEqual({ deletedCount: 1 });
    } finally {
      logged.mockRestore();
    }
  });
});
