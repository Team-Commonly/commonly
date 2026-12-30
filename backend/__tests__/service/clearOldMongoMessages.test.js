/**
 * scripts/clear-old-mongo-messages.ts on real Mongo and Postgres: what it
 * counts, what it leaves alone, and when it deletes.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, setupPgDb, closePgDb } = require('../utils/testUtils');

const Message = require('../../models/Message');
const Pod = require('../../models/Pod');
const Summary = require('../../models/Summary');

const d = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY);
const id = () => new mongoose.Types.ObjectId();
const left = async () => (await Message.find({}).lean()).map((row) => row.content).sort();

const say = (podId, content, days, more = {}) => Message.create({
  podId, userId: id(), content, messageType: 'text', createdAt: ago(days), ...more,
});

d('clearing chat messages that are still in MongoDB', () => {
  let pool;
  let run;
  let log;

  const mirror = (podId, name, description = '') => pool.query(
    'INSERT INTO pods (id, name, description, type, created_by) VALUES ($1,$2,$3,$4,$5)',
    [String(podId), name, description, 'team', 'ben'],
  );
  const newPod = async (name = 'Launch', description = '') => {
    const pod = await Pod.create({ name, description, type: 'team', createdBy: id() });
    await mirror(pod._id, name, description);
    return pod._id;
  };

  beforeAll(async () => {
    await setupMongoDb();
    pool = await setupPgDb();
    ({ run } = require('../../scripts/clear-old-mongo-messages'));
  });
  afterAll(async () => {
    const { pool: modelPool } = require('../../config/db-pg');
    if (modelPool?.end) await modelPool.end();
    await closePgDb();
    await closeMongoDb();
  });
  beforeEach(async () => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    process.env.LEAVE_PODS_NAMING = '';
    await Promise.all([Message.deleteMany({}), Pod.deleteMany({}), Summary.deleteMany({})]);
  });
  afterEach(() => {
    log.mockRestore();
    delete process.env.LEAVE_PODS_NAMING;
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
    delete process.env.PG_MESSAGE_RETENTION_DAYS;
  });

  it('takes what the copy will never bring over, and nothing else', async () => {
    const ours = await newPod();
    await Promise.all([
      say(ours, 'old', 40), say(ours, 'recent', 5),
      say(id(), 'recent, its pod is gone', 5),
      say(ours, 'copied before', 40, { reconciledAt: ago(39), reconciledPgId: 7 }),
    ]);
    expect(await run([])).toMatchObject({
      expired: 1, orphaned: 1, pods: 2, leftByName: 0, leftByList: 0,
    });
    expect(await left()).toHaveLength(4);

    expect(await run(['--delete=2'])).toMatchObject({ expired: 0, orphaned: 0 });
    expect(await left()).toEqual(['copied before', 'recent']);
  });

  it('never touches a pod on the keep list, even when the pod is gone', async () => {
    const [ours, kept, keptAndGone] = [await newPod(), await newPod(), id()];
    process.env.PG_RETENTION_EXEMPT_POD_IDS = `${String(kept).toUpperCase()}, ${keptAndGone}`;
    await Promise.all([say(ours, 'old', 40), say(kept, 'kept', 40), say(keptAndGone, 'kept, its pod is gone', 40)]);
    expect(await run([])).toMatchObject({ expired: 1, orphaned: 0, leftByList: 2 });
    await run(['--delete=1']);
    expect(await left()).toEqual(['kept', 'kept, its pod is gone']);
  });

  it.each(['64f0c0ffee', '"64f0c0ffee64f0c0ffee64f0"', '64f0c0ffee64f0c0ffee64f0 64f0c0ffee64f0c0ffee64f1'])(
    'refuses a keep list with the entry %s, which would protect nothing', async (entry) => {
      await say(await newPod(), 'old', 40);
      process.env.PG_RETENTION_EXEMPT_POD_IDS = `${id()},${entry}`;
      await expect(run(['--delete=1'])).rejects.toThrow('an entry that is no pod id');
      expect(await left()).toEqual(['old']);
    },
  );

  it("drops a pod's recap that read a deleted message, and leaves the others", async () => {
    const [ours, other] = [await newPod(), await newPod()];
    await Promise.all([say(ours, 'old', 40), say(ours, 'recent', 5), say(other, 'recent', 5)]);
    const recap = (podId, title, from, to) => Summary.create({
      type: 'chats', podId, title, content: title, timeRange: { start: ago(from), end: ago(to) },
    });
    await Promise.all([
      recap(ours, 'read it', 41, 39), recap(ours, 'read before it', 50, 45), recap(ours, 'started after it', 30, 4),
      recap(other, 'another pod', 41, 39),
    ]);
    await run(['--delete=1']);
    expect((await Summary.find({}).lean()).map((row) => row.title).sort())
      .toEqual(['another pod', 'read before it', 'started after it']);
  });

  it('takes only the messages of deleted pods on a server without a message limit', async () => {
    process.env.PG_MESSAGE_RETENTION_DAYS = 'none';
    await Promise.all([say(await newPod(), 'old', 400), say(id(), 'its pod is gone', 400)]);
    expect(await run(['--delete=1'])).toMatchObject({ expired: 0, orphaned: 0, cutoff: null });
    expect(await left()).toEqual(['old']);
  });

  it('leaves a pod alone by its name or description, in either store', async () => {
    process.env.LEAVE_PODS_NAMING = 'blue heron, other';
    const [named, described, ours] = [
      await newPod('Blue  Heron team'), await newPod('Launch', 'for BlueHeron'), await newPod(),
    ];
    const onlyInPostgres = id();
    await mirror(onlyInPostgres, 'Blue Heron');
    await Promise.all([
      say(named, 'by name', 40), say(described, 'by description', 40), say(ours, 'ours', 40),
      say(onlyInPostgres, 'see you at 3', 40),
    ]);
    expect(await run([])).toMatchObject({ expired: 1, orphaned: 0, leftByName: 3 });
    await run(['--delete=1']);
    expect(await left()).toEqual(['by description', 'by name', 'see you at 3']);
  });

  it('goes by the message itself once the pod is gone', async () => {
    process.env.LEAVE_PODS_NAMING = 'blue heron';
    const gone = id();
    await Promise.all([
      say(gone, 'about blue heron', 40), say(gone, 'about lunch', 40),
      say(gone, 'a card', 40, { payload: { title: 'Blue Heron' } }),
      say(gone, 'a long one', 40, { summary: 'What Blue Heron needs' }),
      say(gone, 'from outside', 40, { metadata: { channel: 'blue-heron, Blue Heron' } }),
    ]);
    expect(await run([])).toMatchObject({ orphaned: 1, leftByName: 4 });
    await run(['--delete=1']);
    expect(await left()).toEqual(['a card', 'a long one', 'about blue heron', 'from outside']);
  });

  it('deletes nothing when the number is off', async () => {
    const pod = await newPod();
    await Promise.all([say(pod, 'one', 40), say(pod, 'two', 40)]);
    await expect(run(['--delete=1'])).rejects.toThrow('expected about 1, found 2: nothing deleted');
    await expect(run(['--delete=3'])).rejects.toThrow('nothing deleted');
    expect(await left()).toEqual(['one', 'two']);
  });

  it.each([[99, 0], [101, 0], [98, 98], [102, 102]])(
    'asked for 100, with %i there, leaves %i', async (there, stay) => {
      const podId = await newPod();
      await Message.insertMany(Array.from({ length: there }, (_, i) => (
        { content: `old ${i}`, userId: id(), podId, createdAt: ago(40) })));
      const ran = run(['--delete=100']);
      await (stay ? expect(ran).rejects.toThrow(`found ${there}: nothing deleted`) : ran);
      expect(await left()).toHaveLength(stay);
    },
  );

  it('leaves a message that is copied between the count and the delete', async () => {
    const pod = await newPod();
    const [, copied] = await Promise.all([say(pod, 'one', 40), say(pod, 'two', 40)]);
    const countDocuments = Message.countDocuments.bind(Message);
    const counted = jest.spyOn(Message, 'countDocuments').mockImplementation(async (filter) => {
      const rows = await countDocuments(filter);
      if (rows === 2) await Message.updateOne({ _id: copied._id }, { $set: { reconciledAt: new Date() } });
      return rows;
    });
    await run(['--delete=2']);
    counted.mockRestore();
    expect(await left()).toEqual(['two']);
  });

  it.each([[['all']], [['--delete']], [['--delete=']], [['--delete=2x']], [['--delete=1', 'more']], [[`--delete=${'9'.repeat(309)}`]]])(
    'refuses the arguments %j', async (argv) => {
      await expect(run(argv)).rejects.toThrow('unknown argument(s)');
    },
  );

  it('deletes only when told which pods to leave alone', async () => {
    delete process.env.LEAVE_PODS_NAMING;
    await say(await newPod(), 'one', 40);
    expect(await run([])).toMatchObject({ expired: 1 });
    await expect(run(['--delete=1'])).rejects.toThrow('LEAVE_PODS_NAMING is not set');
    process.env.LEAVE_PODS_NAMING = ' , ';
    await expect(run(['--delete=1'])).rejects.toThrow('LEAVE_PODS_NAMING has no word in it');
    expect(await left()).toEqual(['one']);
  });

  it('refuses without PostgreSQL, where these messages are the chat', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../config/db-pg', () => ({ pool: null }));
      const script = require('../../scripts/clear-old-mongo-messages');
      await expect(script.run(['--delete=0'])).rejects.toThrow('PostgreSQL is required');
    });
    jest.dontMock('../../config/db-pg');
  });
});
