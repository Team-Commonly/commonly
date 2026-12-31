'use strict';
// Reads a database command and says what it writes: store, table, kind, and for an
// agent's event the agent's name and whether it is held. Never content.

const MONGO_WRITES = { insert: 'insert', update: 'update', delete: 'delete', findAndModify: 'update' };

/** The one agent an event write is for, if the command itself names it. */
function eventAgent(command) {
  // findAndModify first: its own `update` is the change, not a table.
  if ((command.findAndModify || command.insert || command.update) !== 'agentevents') return null;
  const named = command.findAndModify ? [command.query]
    : command.insert ? command.documents : (command.updates || []).map((one) => one.q);
  const names = new Set((named || []).map((one) => one && one.agentName));
  const [name] = names;
  return names.size === 1 && typeof name === 'string' ? name : null;
}

/** @returns {{store: string, table: string, kind: string, agent?: string, digest?: boolean, held?: boolean} | null} null when it writes nothing */
function mongoWrite(command) {
  if (!command || typeof command !== 'object') return null;
  for (const name of Object.keys(MONGO_WRITES)) {
    if (typeof command[name] === 'string') {
      const kind = name === 'findAndModify' && command.remove ? 'delete' : MONGO_WRITES[name];
      const agent = eventAgent(command);
      // A digest line waits for the agent's next wake; it's never handed over alone.
      const digest = agent && command.insert && command.documents.every((doc) => doc.deliveryMode === 'digest');
      // Saved, but over the server's limit on agents waking one another: it goes out later.
      const held = agent && command.insert && command.documents.every((doc) => doc.status === 'held');
      return { store: 'mongo', table: command[name], kind, ...(agent ? { agent } : {}), ...(digest ? { digest } : {}), ...(held ? { held } : {}) };
    }
  }
  if (command.bulkWrite && Array.isArray(command.nsInfo)) {
    const tables = command.nsInfo.map((entry) => String(entry.ns).split('.').slice(1).join('.'));
    return { store: 'mongo', table: tables.join('+'), kind: 'bulk' };
  }
  if (typeof command.aggregate === 'string' && Array.isArray(command.pipeline)) {
    const last = command.pipeline[command.pipeline.length - 1] || {};
    if (last.$out || last.$merge) return { store: 'mongo', table: command.aggregate, kind: 'aggregate' };
  }
  if (command.commitTransaction) return { store: 'mongo', table: '-', kind: 'commit' };
  return null;
}

const stripSql = (text) => text
  .replace(/--[^\n]*/g, ' ')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/'(?:[^']|'')*'/g, "''")
  .trim();
const TABLE = '(?:only\\s+)?((?:"[^"]+"|[\\w$]+)(?:\\.(?:"[^"]+"|[\\w$]+))?)';
const SQL_WRITES = [
  ['insert', new RegExp(`\\binsert\\s+into\\s+${TABLE}`, 'i')],
  ['delete', new RegExp(`\\bdelete\\s+from\\s+${TABLE}`, 'i')],
  ['update', new RegExp(`(?:^|\\(|\\)\\s*)update\\s+${TABLE}`, 'i')],
];

/** @returns {{store: string, table: string, kind: string} | null} */
function pgWrite(text) {
  if (typeof text !== 'string') return null;
  const sql = stripSql(text);
  const word = (/^\w+/.exec(sql) || [''])[0].toLowerCase();
  if (word === 'commit' || word === 'end') return { store: 'pg', table: '-', kind: 'commit' };
  if (!['insert', 'update', 'delete', 'with'].includes(word)) return null;
  let first = null;
  for (const [kind, pattern] of SQL_WRITES) {
    const match = pattern.exec(sql);
    if (match && (!first || match.index < first.index)) {
      first = { index: match.index, kind, table: match[1].replace(/"/g, '') };
    }
  }
  return first ? { store: 'pg', table: first.table, kind: first.kind } : null;
}

/** BEGIN / COMMIT / ROLLBACK, or null. */
function pgTransactionWord(text) {
  if (typeof text !== 'string') return null;
  const word = (/^\w+/.exec(stripSql(text)) || [''])[0].toLowerCase();
  if (word === 'begin' || word === 'start') return 'begin';
  if (word === 'commit' || word === 'end') return 'commit';
  // ROLLBACK TO SAVEPOINT stays inside the transaction.
  if (word === 'rollback') return /^rollback\s+(work\s+|transaction\s+)?to\b/i.test(stripSql(text)) ? null : 'rollback';
  return null;
}

module.exports = { mongoWrite, pgWrite, pgTransactionWord };
