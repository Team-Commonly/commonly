// A message given `once` is looked for and inserted in one transaction, under a
// lock on its delivery. What the lock does between two runs is on real Postgres,
// in service/githubGigDelivery.realPg.test.js.
const mockConnect = jest.fn();
const mockQuery = jest.fn();
jest.mock('../../../config/db-pg', () => ({
  pool: { query: (...args) => mockQuery(...args), connect: (...args) => mockConnect(...args) },
}));
jest.mock('../../../services/attentionItemService', () => ({
  recordMentionedUsers: jest.fn().mockResolvedValue(undefined),
  resolveMentionAttentionForReply: jest.fn().mockResolvedValue(0),
}));

const Message = require('../../../models/pg/Message');

const receivedAt = new Date('2026-05-04T03:02:01Z');
const create = () => Message.create(
  'p', 'u', 'card', 'card', null, { deliveryId: 'delivery-1' },
  null, null, null, null, false, null, null, { deliveryId: 'delivery-1', receivedAt },
);
const row = {
  id: '7', pod_id: 'p', user_id: 'u', content: 'card', message_type: 'card', created_at: receivedAt,
};

describe('PG Message create, once per delivery', () => {
  let client;
  let answers;
  const steps = () => client.query.mock.calls.map(([sql]) => sql.trim().split(/\s+/).slice(0, 2).join(' '));

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    answers = {};
    client = {
      query: jest.fn(async (sql) => {
        const key = Object.keys(answers).find((part) => sql.includes(part));
        if (key && answers[key] instanceof Error) throw answers[key];
        return { rows: key ? answers[key] : [] };
      }),
      on: jest.fn(),
      removeListener: jest.fn(),
      release: jest.fn(),
    };
    mockConnect.mockResolvedValue(client);
    mockQuery.mockResolvedValue({ rows: [] });
  });
  afterEach(() => {
    // Whatever happened, the connection goes back, and listened for until then.
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.removeListener.mock.calls).toEqual(client.on.mock.calls);
    jest.restoreAllMocks();
  });

  it('locks, looks, inserts and commits on one connection', async () => {
    answers = { 'INSERT INTO messages': [row] };
    expect(await create()).toMatchObject({ id: '7' });
    expect(steps()).toEqual(['BEGIN', 'SET LOCAL', 'SET LOCAL', 'SELECT pg_advisory_xact_lock(hashtextextended($1,', 'SELECT 1', 'INSERT INTO', 'COMMIT']);
    expect(client.query.mock.calls[2][0]).toContain('lock_timeout');
    expect(client.query.mock.calls[3][1]).toEqual(['delivery-1']);
    // A minute before the event, for clocks that differ.
    expect(client.query.mock.calls[4][1]).toEqual(['p', new Date('2026-05-04T03:01:01Z'), 'delivery-1']);
    // A connection lost in the middle is no uncaught error.
    expect(client.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect(client.on.mock.calls[0][1]()).toBeUndefined();
  });

  it('inserts nothing when the message is there, and says so without an error line', async () => {
    answers = { 'SELECT 1 FROM messages': [{}] };
    await expect(create()).rejects.toMatchObject({ code: 'MESSAGE_ALREADY_POSTED' });
    expect(steps().slice(-2)).toEqual(['SELECT 1', 'ROLLBACK']);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('fails, and is not "already posted", when it waits too long for the lock', async () => {
    answers = { pg_advisory_xact_lock: Object.assign(new Error('lock timeout'), { code: '55P03' }) };
    await expect(create()).rejects.toMatchObject({ code: '55P03' });
    expect(steps().slice(-1)).toEqual(['ROLLBACK']);
    expect(steps()).not.toContain('INSERT INTO');
  });

  it('passes on why the insert failed, even when the rollback fails too', async () => {
    answers = { 'INSERT INTO messages': new Error('insert failed'), ROLLBACK: new Error('connection lost') };
    await expect(create()).rejects.toThrow('insert failed');
    expect(steps().slice(-1)).toEqual(['ROLLBACK']);
  });
});
