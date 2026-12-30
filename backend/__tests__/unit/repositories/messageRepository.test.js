/**
 * TASK-503: the one pod-message read. With PG_HOST set it reads PG only; without
 * it, MongoDB only, in the PG row shape, oldest first.
 */
jest.mock('../../../models/pg/Message', () => ({ findByPodId: jest.fn(), deletedAmong: jest.fn() }));
jest.mock('../../../models/Message', () => ({ find: jest.fn() }));

const PGMessage = require('../../../models/pg/Message');
const MongoMessage = require('../../../models/Message');
const { deletedMessages, listPodMessages, toPodMessage } = require('../../../repositories/messageRepository');

const mongoChain = (docs) => {
  const calls = {};
  const chain = {
    populate: (...args) => { calls.populate = args; return chain; },
    sort: (arg) => { calls.sort = arg; return chain; },
    limit: (arg) => { calls.limit = arg; return chain; },
    lean: async () => docs,
  };
  MongoMessage.find.mockImplementation((query) => { calls.query = query; return chain; });
  return calls;
};

describe('listPodMessages', () => {
  const priorPgHost = process.env.PG_HOST;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PG_HOST = 'pg.test';
  });
  afterEach(() => {
    if (priorPgHost === undefined) delete process.env.PG_HOST;
    else process.env.PG_HOST = priorPgHost;
  });

  it('returns the PG rows as they are and never reads MongoDB', async () => {
    const rows = [{ id: '1' }, { id: '2' }];
    PGMessage.findByPodId.mockResolvedValue(rows);
    await expect(listPodMessages('p1', { limit: 20, before: '2026-10-01T00:00:00.000Z' })).resolves.toBe(rows);
    expect(PGMessage.findByPodId).toHaveBeenCalledWith('p1', 20, '2026-10-01T00:00:00.000Z');
    expect(MongoMessage.find).not.toHaveBeenCalled();
  });

  it('with PG configured, a PG failure is an error and MongoDB is never read', async () => {
    PGMessage.findByPodId.mockRejectedValue(new Error('connect ECONNREFUSED 10.9.8.7:5432'));
    mongoChain([{ _id: 'm1', podId: 'p1', userId: 'u1', content: 'stale', createdAt: new Date() }]);
    const failure = await listPodMessages('p1').catch((error) => error);
    expect(failure).toMatchObject({ code: 'MESSAGE_STORE_UNAVAILABLE', statusCode: 503 });
    // The driver text names the store's address; agent tool results echo err.message.
    expect(failure.message).not.toMatch(/10\.9\.8\.7|5432|ECONNREFUSED/);
    expect(MongoMessage.find).not.toHaveBeenCalled();
  });

  it('clamps the limit to 1..200 for both stores', async () => {
    PGMessage.findByPodId.mockResolvedValue([]);
    await listPodMessages('p1', { limit: 5000 });
    expect(PGMessage.findByPodId).toHaveBeenLastCalledWith('p1', 200, null);

    delete process.env.PG_HOST;
    const calls = mongoChain([]);
    await listPodMessages('p1', { limit: 5000 });
    expect(calls.limit).toBe(200);
  });

  it('without PG configured, reads MongoDB only, newest page first, and returns it oldest first', async () => {
    delete process.env.PG_HOST;
    const calls = mongoChain([
      { _id: 'm2', podId: 'p1', userId: 'u2', content: 'second', createdAt: new Date('2026-01-02') },
      { _id: 'm1', podId: 'p1', userId: 'u1', content: 'first', createdAt: new Date('2026-01-01') },
    ]);
    const rows = await listPodMessages('p1', { limit: 2, before: '2026-02-01T00:00:00.000Z' });
    expect(rows.map((r) => r.id)).toEqual(['m1', 'm2']);
    expect(PGMessage.findByPodId).not.toHaveBeenCalled();
    expect(calls.query).toEqual({ podId: 'p1', createdAt: { $lt: new Date('2026-02-01T00:00:00.000Z') } });
    expect(calls.sort).toEqual({ createdAt: -1 });
    expect(calls.populate).toEqual(['userId', 'username profilePicture isBot']);
  });
});

describe('toPodMessage', () => {
  it('carries the summary and kind when the document has them', () => {
    const row = toPodMessage({
      _id: 'm2', podId: 'p1', userId: 'u1', content: 'Fixed the redirect.', summary: 'Fixed it', kind: 'result',
    });
    expect(row).toMatchObject({ summary: 'Fixed it', kind: 'result' });
    const plain = toPodMessage({
      _id: 'm3', podId: 'p1', userId: 'u1', content: 'hi',
    });
    expect(plain).not.toHaveProperty('summary');
    expect(plain).not.toHaveProperty('kind');
    expect(plain).not.toHaveProperty('receipt');
    const receipt = { adapter: 'codex', source: 'self-reported' };
    expect(toPodMessage({
      _id: 'm4', podId: 'p1', userId: 'u1', content: 'done', receipt,
    }).receipt).toEqual(receipt);
  });

  it('maps a populated MongoDB message onto the PG row shape', () => {
    const at = new Date('2026-01-01');
    const row = toPodMessage({
      _id: 'm1',
      podId: 'p1',
      userId: { _id: 'u1', username: 'sam', profilePicture: 'pic', isBot: false },
      content: 'hi',
      messageType: 'text',
      authorKind: 'kernel',
      payload: { kind: 'card' },
      createdAt: at,
      updatedAt: at,
    });
    expect(row).toEqual({
      id: 'm1',
      _id: 'm1',
      pgId: '',
      pod_id: 'p1',
      user_id: 'u1',
      content: 'hi',
      text: 'hi',
      message_type: 'text',
      messageType: 'text',
      author_kind: 'kernel',
      payload: { kind: 'card' },
      created_at: at,
      createdAt: at,
      updated_at: at,
      username: 'sam',
      profile_picture: 'pic',
      is_bot: false,
      userId: { _id: 'u1', username: 'sam', profilePicture: 'pic', isBot: false },
      replyTo: null,
    });
  });

  it('keeps an unpopulated author as a plain id, and an unknown bot flag absent', () => {
    const row = toPodMessage({ _id: 'm1', podId: 'p1', userId: 'u1', content: 'hi' });
    expect(row.userId).toBe('u1');
    expect(row.user_id).toBe('u1');
    expect(row).not.toHaveProperty('is_bot');
    expect(row.message_type).toBe('text');
    expect(row.author_kind).toBeNull();
    expect(row.pgId).toBe('');
  });

  it('carries a reconciled row\'s PG id, so its reactions still resolve', () => {
    const row = toPodMessage({ _id: 'm1', podId: 'p1', userId: 'u1', content: 'hi', reconciledPgId: 42 });
    expect(row.pgId).toBe('42');
    expect(row.id).toBe('m1');
  });
});

describe('deletedMessages', () => {
  const priorPgHost = process.env.PG_HOST;
  const kept = 'a'.repeat(24);
  const gone = 'b'.repeat(24);
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PG_HOST = 'pg.test';
  });
  afterEach(() => {
    if (priorPgHost === undefined) delete process.env.PG_HOST;
    else process.env.PG_HOST = priorPgHost;
  });

  it('asks PG alone, and an answer it cannot give is an error', async () => {
    PGMessage.deletedAmong.mockResolvedValueOnce([{ messageId: '7', message: null }]);
    await expect(deletedMessages('p1', ['7', '8'])).resolves.toEqual([{ messageId: '7', message: null }]);
    expect(PGMessage.deletedAmong).toHaveBeenCalledWith('p1', ['7', '8']);

    PGMessage.deletedAmong.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.9.8.7:5432'));
    await expect(deletedMessages('p1', ['7'])).rejects.toMatchObject({ code: 'MESSAGE_STORE_UNAVAILABLE' });
    expect(MongoMessage.find).not.toHaveBeenCalled();
  });

  it('without PG, says which ids MongoDB no longer has in this pod, and leaves out what is no id', async () => {
    delete process.env.PG_HOST;
    const distinct = jest.fn().mockResolvedValue([kept]);
    MongoMessage.find.mockReturnValue({ distinct });
    await expect(deletedMessages('p1', [kept, gone, gone, 'temp-1'])).resolves.toEqual([{ messageId: gone, message: null }]);
    expect(MongoMessage.find).toHaveBeenCalledWith({ _id: { $in: [kept, gone] }, podId: 'p1' });
    expect(distinct).toHaveBeenCalledWith('_id');
    expect(PGMessage.deletedAmong).not.toHaveBeenCalled();
  });
});
