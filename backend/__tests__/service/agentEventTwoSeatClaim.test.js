// Two live seats for one agent poll the same inbox: a daemon seat beside a
// foreground run, or two computers. Each event must reach exactly one of them,
// or the agent answers it twice. The claim in AgentEventService.claimPage is a
// conditional update on `status: 'pending'`; without that condition every
// round below claims events more than once.
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const AgentEvent = require('../../models/AgentEvent');
const AgentEventService = require('../../services/agentEventService');

const POLLERS = 8;
const EVENTS = 12;

describe('two seats for one agent, one inbox', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(clearMongoDb);

  it.each([1, 2, 3, 4, 5])('each event is claimed by exactly one poller (round %i)', async () => {
    const podId = new mongoose.Types.ObjectId();
    const events = await AgentEvent.insertMany(Array.from({ length: EVENTS }, (_, i) => ({
      agentName: 'two-seats',
      instanceId: 'default',
      podId,
      type: 'chat.mention',
      payload: { content: `message ${i}` },
      status: 'pending',
      createdAt: new Date(Date.now() - (EVENTS - i) * 1000),
    })));
    // Both read paths a seat uses: the HTTP poller's one-pod page, and list().
    const pages = await Promise.all(Array.from({ length: POLLERS }, (_, i) => (i % 2
      ? AgentEventService.listInboxPage({ agentName: 'two-seats', instanceId: 'default', limit: 20 })
        .then((page) => page.events)
      : AgentEventService.list({ agentName: 'two-seats', instanceId: 'default', limit: 20 }))));

    const claimed = pages.flat().map((event) => String(event._id));
    expect(claimed).toHaveLength(new Set(claimed).size);
    expect(new Set(claimed)).toEqual(new Set(events.map((event) => String(event._id))));
    const rows = await AgentEvent.find({ podId }).lean();
    expect(rows.every((row) => row.status === 'delivered' && row.attempts === 1)).toBe(true);
  });
});
