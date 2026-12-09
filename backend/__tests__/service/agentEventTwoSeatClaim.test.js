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
// A claim alone at the gate this long goes ahead anyway, so a poller whose
// page skipped an event can't hang the test; the overlap assertion then fails.
const GATE_WAIT_MS = 2000;

/**
 * Holds each claim of an event at the database call until a second poller's
 * claim of the same event has reached it too, then lets both run the real
 * update. So every event is raced by two compare-and-swaps on every run, not
 * only when Promise.all happens to interleave the pollers.
 */
const gateClaims = () => {
  const realFindOneAndUpdate = AgentEvent.findOneAndUpdate;
  const gates = new Map();
  const gateFor = (id) => {
    if (!gates.has(id)) {
      let open;
      const opened = new Promise((resolve) => { open = resolve; });
      const timer = setTimeout(open, GATE_WAIT_MS);
      gates.set(id, { arrivals: 0, opened, open: () => { clearTimeout(timer); open(); } });
    }
    return gates.get(id);
  };
  const spy = jest.spyOn(AgentEvent, 'findOneAndUpdate').mockImplementation(function claim(filter, update, ...rest) {
    const real = () => realFindOneAndUpdate.call(this, filter, update, ...rest);
    // A claim is the update that marks one event delivered. Known by its
    // update, not its filter, so a filter that lost `status: 'pending'` is
    // still held at the gate and its double claim shows.
    if (update?.$set?.status !== 'delivered' || !filter?._id) return real();
    const gate = gateFor(String(filter._id));
    gate.arrivals += 1;
    if (gate.arrivals >= 2) gate.open();
    return { lean: () => gate.opened.then(() => real().lean()) };
  });
  return { arrivals: (id) => gates.get(id)?.arrivals || 0, restore: () => spy.mockRestore() };
};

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
    const gate = gateClaims();
    let pages;
    try {
      // Both read paths a seat uses: the HTTP poller's one-pod page, and list().
      pages = await Promise.all(Array.from({ length: POLLERS }, (_, i) => (i % 2
        ? AgentEventService.listInboxPage({ agentName: 'two-seats', instanceId: 'default', limit: 20 })
          .then((page) => page.events)
        : AgentEventService.list({ agentName: 'two-seats', instanceId: 'default', limit: 20 }))));
    } finally {
      gate.restore();
    }

    // Every event really was raced: at least two claims reached the update.
    expect(events.map((event) => gate.arrivals(String(event._id))).every((count) => count >= 2)).toBe(true);
    const claimed = pages.flat().map((event) => String(event._id));
    expect(claimed).toHaveLength(new Set(claimed).size);
    expect(new Set(claimed)).toEqual(new Set(events.map((event) => String(event._id))));
    const rows = await AgentEvent.find({ podId }).lean();
    expect(rows.every((row) => row.status === 'delivered' && row.attempts === 1)).toBe(true);
  });
});
