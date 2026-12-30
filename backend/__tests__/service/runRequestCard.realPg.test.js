/**
 * A server can stop right after it posted the card that puts a request to an
 * agent's owner, before it saved that the card is there. The server that goes
 * on finds the card where it is stored, on real PostgreSQL, and posts no second one.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
jest.setTimeout(60000);

const POD = 'aaaaaaaaaaaaaaaaaaaaaa71';
const OTHER_POD = 'aaaaaaaaaaaaaaaaaaaaaa72';
const OWNER = 'bbbbbbbbbbbbbbbbbbbbbb71';
const SENDER = 'cccccccccccccccccccccc71';
const AGENT = 'cccccccccccccccccccccc72';

real('a card posted just before the server stopped', () => {
  let database;
  let PGMessage;
  let ApprovalAction;
  let buildCardPayload;
  let alreadyPutToOwner;

  const request = (messageId) => ({
    agentName: 'cody', instanceId: 'default', podId: POD, type: 'chat.mention', payload: { messageId, content: '@cody the release is yours' },
  });
  // As the server leaves it when it stops there: open, and with no messageId.
  const unsaved = (messageId) => ApprovalAction.create({
    podId: POD, ownerUserId: OWNER, agentName: 'cody', actionType: 'run_request', summary: 'aria asked Cody to run a request',
    params: { requesterUserId: SENDER, requesterName: 'aria', request: '@cody the release is yours' },
    heldEvent: { type: 'chat.mention', payload: request(messageId).payload },
  });
  const postCard = (row, podId = POD) => PGMessage.create(
    podId, AGENT, `[approval needed] ${row.summary}`, 'card', null, buildCardPayload(row),
  );
  const statusOf = async (row) => (await ApprovalAction.findById(row._id).lean()).status;

  beforeAll(async () => {
    await setupMongoDb();
    database = await createRealPgSchema();
    mockDbPg.pool = database.pool;
    await runPgMigrations(database.pool);
    await database.pool.query(
      "INSERT INTO users (_id, username, is_bot) VALUES ($1, 'olive', false), ($2, 'aria', true), ($3, 'cody', true)", [OWNER, SENDER, AGENT],
    );
    await database.pool.query(
      "INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Launch', 'team', $3), ($2, 'Elsewhere', 'team', $3)", [POD, OTHER_POD, OWNER],
    );
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    PGMessage = require('../../models/pg/Message');
    ApprovalAction = require('../../models/ApprovalAction');
    ({ buildCardPayload } = require('../../services/approvalActionService'));
    ({ alreadyPutToOwner } = require('../../services/runRequestService'));
    /* eslint-enable global-require */
  });
  afterAll(async () => {
    if (database) await database.close();
    await closeMongoDb();
  });
  beforeEach(async () => {
    await clearMongoDb();
    await database.pool.query('DELETE FROM messages');
  });

  it('is found, and the owner can still answer it', async () => {
    const row = await unsaved('41');
    await postCard(row);
    expect(await alreadyPutToOwner(request('41'))).toBe(true);
    expect(await statusOf(row)).toBe('flagged');
  });

  it.each([
    ['no card is stored', async () => {}],
    ['the only card is another request\'s', async () => postCard(await unsaved('42'))],
    ['the only card is in another pod', async (row) => postCard(row, OTHER_POD)],
  ])('nothing is found when %s, so the request can be put to the owner again', async (_name, before) => {
    const row = await unsaved('41');
    await before(row);
    expect(await alreadyPutToOwner(request('41'))).toBe(false);
    expect(await statusOf(row)).toBe('moot');
  });
});
