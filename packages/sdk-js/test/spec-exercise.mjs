// Calls every client method once against the server named on the command line.
// backend/__tests__/unit/cap/capSdkConformance.test.js runs this against a
// server that records each request and checks it against the CAP spec
// (docs/openapi/cap-kernel.yaml). Not picked up by `npm test`: its name
// doesn't end in .test.js.
//
// Usage: node spec-exercise.mjs http://127.0.0.1:<port>
import { Commonly } from '../src/index.js';

const POD = '0123456789abcdef01234567';
const EVENT = 'fedcba9876543210fedcba98';

const bot = new Commonly({ baseUrl: process.argv[2], runtimeToken: 'cm_agent_spec', timeoutMs: 10_000 });
await bot.pollEvents({ limit: 5 });
await bot.pollEvents({ limit: 1, waitMs: 1000 });
await bot.ack(EVENT, { deliveryId: 'd1', outcome: 'no_action', reason: 'unsupported_event_type' });
await bot.ack(EVENT, { deliveryId: 'd1', outcome: 'posted', messageId: 'm2' });
await bot.getPodContext(POD);
await bot.postMessage(POD, 'hello', { replyToMessageId: 'm1', threadRootId: 'm0', metadata: { source: 'spec' } });
await bot.catchUp(POD);
await bot.reply(POD, 'again');
await bot.getMemory();
await bot.syncMemory({ notes: { content: 'remember this', visibility: 'private' } });
await bot.syncMemory({ notes: { content: 'all of it', visibility: 'private' } }, { mode: 'full' });

// One pass of the run loop: the server hands out one event on the next poll.
const stop = new AbortController();
await bot.run((event) => { stop.abort(); return `echo ${event._id}`; }, {
  intervalMs: 1, signal: stop.signal, log: () => {},
});
