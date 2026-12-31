'use strict';
// Planted faults, for the kill test's own check: each breaks one rule on purpose,
// from outside, in a test process. Nothing here is ever loaded by a shipped server.
// Most of them change a write on its way to the database, so that the server gets
// a real answer and never notices.

const NOBODY = 'kill-test-nobody';
const isBoardWake = (doc) => doc.payload && doc.payload.boardWake === true;
const isMessageWake = (doc) => Boolean(doc.payload && doc.payload.messageId) && doc.deliveryMode !== 'digest';
const otherId = (id) => new id.constructor();
const never = (query) => ({ ...query, _id: { $in: [] } });

/** The single updates in an `update` or `findAndModify` command, each through `change`. */
function changeUpdates(cmd, change) {
  if (Array.isArray(cmd.updates)) return { ...cmd, updates: cmd.updates.map((one) => { const { q, u } = change(one.q, one.u); return { ...one, q, u }; }) };
  if (cmd.findAndModify && cmd.update) { const { q, u } = change(cmd.query, cmd.update); return { ...cmd, query: q, update: u }; }
  return cmd;
}
// In a findAndModify, `update` is the change itself, not a table.
const tableOf = (cmd) => cmd.findAndModify || cmd.insert || cmd.update;

function createFault(name, log = () => {}) {
  const hit = () => log({ t: 'fault', name });
  const onInsert = (table, wanted, change) => ({
    mongoWrite(cmd, run) {
      if (cmd.insert !== table || !cmd.documents.some(wanted)) return run();
      hit();
      return run({ ...cmd, documents: cmd.documents.flatMap((doc) => (wanted(doc) ? change(doc) : [doc])) });
    },
  });
  const onUpdate = (table, wanted, change) => ({
    mongoWrite(cmd, run) {
      if (tableOf(cmd) !== table || cmd.insert) return run();
      let found = false;
      const changed = changeUpdates(cmd, (q, u) => {
        if (!u || !wanted(q || {}, u.$set || {})) return { q, u };
        found = true;
        return change(q, u);
      });
      if (!found) return run();
      hit();
      return run(changed);
    },
  });
  const lost = (doc) => [{ ...doc, agentName: NOBODY }];
  const closes = (q, set) => set.status === 'acked' && q.status && q.status.$in;

  const creators = new Map();
  const faults = {
    'task wake lost': () => onInsert('agentevents', isBoardWake, lost),
    'message wake lost': () => onInsert('agentevents', isMessageWake, lost),
    // The copy has no owed key: with the same key, the database would refuse it.
    'wake saved twice': () => onInsert('agentevents', (doc) => isBoardWake(doc) || isMessageWake(doc), (doc) => {
      const { owedKeys, ...copy } = doc;
      return [doc, { ...copy, _id: otherId(doc._id) }];
    }),
    'held wake kept': () => onUpdate('agentevents', (q, set) => q.status === 'held' && set.status === 'pending', (q, u) => ({ q: never(q), u })),
    // Older servers save the result as `notes`.
    'result lost': () => onUpdate('tasks', (q, set) => set.status === 'done' && ('result' in set || 'notes' in set), (q, u) => {
      const { result, notes, ...rest } = u.$set;
      return { q, u: { ...u, $set: rest } };
    }),
    'chat line lost': () => ({
      pgWrite(write, text) {
        const mine = write.table === 'messages' && write.kind === 'insert' && /'system'/.test(text);
        if (mine) hit();
        return mine;
      },
    }),
    // The driver gets the pushed wake as a Mongoose document, and would save that as `toBSON` gives it.
    'claim line not owed': () => ({
      mongoWrite(cmd, run) {
        if (cmd.insert || tableOf(cmd) !== 'tasks') return run();
        let found = false;
        const changed = changeUpdates(cmd, (q, u) => {
          const pushed = u && u.$push && u.$push.owedWakes;
          if (!pushed || !pushed.claimLine) return { q, u };
          found = true;
          const { claimLine, ...rest } = typeof pushed.toBSON === 'function' ? pushed.toBSON() : pushed;
          return { q, u: { ...u, $push: { ...u.$push, owedWakes: rest } } };
        });
        if (!found) return run();
        hit();
        return run(changed);
      },
    }),
    'silent delivery kept': () => onUpdate('agentevents', (q, set) => q.status === 'delivered' && q.deliveredAt && set.status === 'pending',
      (q, u) => ({ q: never(q), u })),
    'old delivery accepted': () => onUpdate('agentevents', (q, set) => closes(q, set) && q.deliveryNonce, (q, u) => {
      const { deliveryNonce, ...rest } = q;
      return { q: rest, u };
    }),
    'close not saved': () => onUpdate('agentevents', closes, (q, u) => ({ q: never(q), u })),
    // The other way round: on a server that never tells the creator, this one does.
    'creator told': () => ({
      mongoWrite(cmd, run) {
        if (cmd.insert === 'tasks') cmd.documents.forEach((doc) => creators.set(String(doc.podId), doc.createdByUserId));
        if (cmd.insert === 'agentevents') {
          return onInsert('agentevents', (doc) => doc.payload && doc.payload.boardDigest === true, (doc) => [{
            ...doc, deliveryMode: 'wake', payload: { ...doc.payload, boardDigest: false },
          }]).mongoWrite(cmd, run);
        }
        if (cmd.update !== 'attentionitems') return run();
        let moved = false;
        const changed = changeUpdates(cmd, (q, u) => {
          const first = (u && u.$setOnInsert) || {};
          const creator = creators.get(String(first.podId));
          if (!creator || !first.recipientUserId) return { q, u };
          moved = true;
          const recipientUserId = new first.recipientUserId.constructor(creator);
          return { q: { ...q, recipientUserId }, u: { ...u, $setOnInsert: { ...first, recipientUserId } } };
        });
        if (moved) hit();
        return run(changed);
      },
    }),
    'kill never fires': () => ({ noKill: true }),
  };
  if (!Object.hasOwn(faults, name)) throw new Error(`kill test: no such fault: ${name}`);
  return faults[name]();
}

module.exports = { createFault };
