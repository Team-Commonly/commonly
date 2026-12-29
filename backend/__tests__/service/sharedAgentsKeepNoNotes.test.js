// The server's own notes in an agent's memory. A built-in agent every pod
// shares gets none; any other agent's note about a finished direct chat says
// who, when and which pod, never what was said.
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const AgentMemory = require('../../models/AgentMemory');
const Message = require('../../models/Message');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { recordAgentDmConclusion, recordAgentDmLoopTrip, recordTaskCompleted } = require('../../services/systemExchangeTriggers');
const { clearDmNoteText } = require('../../scripts/clear-dm-note-text');

const SECRET = 'the launch code is heron';
const bot = (agentName, instanceId = 'default') => User.create({
  username: instanceId === 'default' ? agentName : `${agentName}-${instanceId}`,
  email: `${agentName}-${instanceId}@agents.commonly.local`,
  password: 'x'.repeat(12),
  isBot: true,
  botMetadata: { agentName, instanceId },
});
const notes = async (agentName, instanceId = 'default') => (
  await AgentMemory.findOne({ agentName, instanceId }).lean())?.sections?.system_exchanges?.entries || [];
const podOf = (type, members) => Pod.create({
  name: 'Room', type, createdBy: members[0]._id, members: members.map(({ _id }) => _id),
});

describe('notes the server writes into agents\' memory', () => {
  const pgHost = process.env.PG_HOST;
  beforeAll(async () => {
    delete process.env.PG_HOST;
    await setupMongoDb();
  });
  afterAll(async () => {
    if (pgHost !== undefined) process.env.PG_HOST = pgHost;
    await closeMongoDb();
  });
  beforeEach(clearMongoDb);

  it('a finished direct chat is noted without its words, and not for a shared built-in agent', async () => {
    const [scout, clerk] = [await bot('scout', 'u1'), await bot('task-clerk')];
    const pod = await podOf('agent-dm', [scout, clerk]);
    await Message.create({ podId: pod._id, userId: clerk._id, content: SECRET });
    const ts = new Date('2026-12-01T10:00:00Z');
    await recordAgentDmConclusion({ podId: String(pod._id), senderAgentName: 'task-clerk', senderInstanceId: 'default', ts });

    const [note, ...rest] = await notes('scout', 'u1');
    expect(rest).toEqual([]);
    expect(note).toMatchObject({
      kind: 'agent-dm-conclusion', surfacePodId: String(pod._id), takeaway: 'Direct chat with @task-clerk ended', ts,
    });
    expect(JSON.stringify(note)).not.toContain(SECRET);
    expect(await notes('task-clerk')).toEqual([]);
  });

  it('a chat stopped for looping is not noted for a shared built-in agent', async () => {
    const [scout, clerk] = [await bot('scout', 'u1'), await bot('task-clerk')];
    const pod = await podOf('agent-dm', [scout, clerk]);
    await recordAgentDmLoopTrip({ podId: String(pod._id) });
    expect(await notes('scout', 'u1')).toHaveLength(1);
    expect(await notes('task-clerk')).toEqual([]);
  });

  it.each(['pod-summarizer', 'pod-welcomer', 'task-clerk', 'commonly-bot'])('a finished task is not noted for %s', async (name) => {
    const [shared, helper] = [await bot(name), await bot('helper')];
    const pod = await podOf('team', [shared, helper]);
    const done = (assignee) => recordTaskCompleted({
      podId: String(pod._id), assignee, taskTitle: 'Ship it', prUrlOrStatus: 'done',
    });
    await done(name);
    await done('helper');
    expect(await notes(name)).toEqual([]);
    expect(await notes('helper')).toEqual([expect.objectContaining({ kind: 'task-completed', takeaway: 'Ship it → done' })]);
  });

  describe('clear-dm-note-text', () => {
    const ts = new Date('2026-05-04T00:00:00Z');
    const podId = String(new mongoose.Types.ObjectId());
    const entry = (extra) => ({
      ts, kind: 'agent-dm-conclusion', surfacePodId: podId, surfaceLabel: 'agent-dm:Room', peers: ['pixel'], takeaway: SECRET, ...extra,
    });
    const seed = () => AgentMemory.collection.insertOne({
      agentName: 'helper',
      instanceId: 'default',
      sections: {
        system_exchanges: {
          visibility: 'private',
          updatedAt: ts,
          entries: [
            entry(),
            entry({ peers: ['default'], takeaway: `@default: ${SECRET}` }),
            entry({ takeaway: 'Direct chat with @pixel ended' }),
            entry({ kind: 'task-completed', takeaway: 'Ship it → done' }),
          ],
        },
      },
    });

    it('only counts unless told to clear', async () => {
      await seed();
      await expect(clearDmNoteText()).resolves.toEqual({
        agents: 1, notes: 2, oldest: ts.toISOString(), cleared: 0,
      });
      expect((await notes('helper'))[0].takeaway).toBe(SECRET);
    });

    it('takes the words and keeps every note', async () => {
      await seed();
      await expect(clearDmNoteText({ apply: true })).resolves.toMatchObject({ notes: 2, cleared: 2 });
      expect((await notes('helper')).map(({ takeaway }) => takeaway)).toEqual([
        'Direct chat with @pixel ended',
        'Direct chat with another agent ended',
        'Direct chat with @pixel ended',
        'Ship it → done',
      ]);
      await expect(clearDmNoteText({ apply: true })).resolves.toMatchObject({ notes: 0, cleared: 0 });
    });
  });
});
