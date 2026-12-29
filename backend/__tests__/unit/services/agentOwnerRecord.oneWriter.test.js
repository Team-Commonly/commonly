/**
 * F818: an owner goes on an existing agent's record in one place only,
 * services/agentOwnerRecord, because the same write has to say when nobody was
 * on record before. A second writer that leaves that out would let its owner
 * clear a memory somebody else may share. An account made with its owner
 * (`ownerUserId` in the object it is created from) is not such a write.
 *
 * It reads the code as text, so it catches the usual ways to write it (WRITES),
 * not an update put together in a variable first.
 */
const fs = require('fs');
const path = require('path');

const BACKEND = path.resolve(__dirname, '../../..');
const NOT_OURS = new Set(['node_modules', '__tests__', 'dist', 'coverage', 'uploads', 'vendor', 'external']);
const THE_WRITER = 'services/agentOwnerRecord.ts';
const WRITES = [
  /\$set(?:OnInsert)?\s*:\s*\{[^{}]*['"]botMetadata\.ownerUserId['"]\s*:/,
  /botMetadata[?!]?\.ownerUserId\s*=(?![=>])/,
  /\.set\(\s*['"]botMetadata\.ownerUserId['"]/,
  /Object\.assign\([^(){}]*botMetadata\s*,\s*\{[^{}]*\bownerUserId\b/,
];

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  if (entry.isSymbolicLink() || NOT_OURS.has(entry.name)) return [];
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return walk(full);
  return /\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
});
const writesOwner = (text) => WRITES.some((write) => write.test(text));

describe('the owner on an agent\'s record has one writer', () => {
  test('no other file writes it', () => {
    const files = walk(BACKEND);
    expect(files.map((file) => path.relative(BACKEND, file))).toContain(THE_WRITER);
    const others = files.filter((file) => path.relative(BACKEND, file) !== THE_WRITER);
    const writers = others.filter((file) => writesOwner(fs.readFileSync(file, 'utf8')));
    expect(writers.map((file) => path.relative(BACKEND, file))).toEqual([]);
  });

  test.each([
    ["User.updateOne(filter, { $set: { 'botMetadata.ownerUserId': to, ...RELEASED } })", true],
    ["User.updateOne(filter, {\n  $set: {\n    'botMetadata.ownerUserId': to,\n  },\n})", true],
    ['agentUser.botMetadata.ownerUserId = userId;', true],
    ["agentUser.set('botMetadata.ownerUserId', userId);", true],
    ['Object.assign(agentUser.botMetadata, { displayName, ownerUserId: userId });', true],
    ["User.find({ 'botMetadata.ownerUserId': userId })", false],
    ["User.updateOne({ 'botMetadata.ownerUserId': from }, { $set: { lastTurn: null } })", false],
    ['if (bot.botMetadata.ownerUserId === userId) return;', false],
  ])('reads %s as a write: %s', (text, expected) => expect(writesOwner(text)).toBe(expected));
});
