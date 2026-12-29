/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * A refused sign-in or file link is noted by account, file id and hour, with a
 * count. The upsert itself runs in service/refusedAccess.realPg.test.js.
 */
const fs = require('fs');
const path = require('path');

const mockQuery = jest.fn();
jest.mock('../../../config/db-pg', () => ({ pool: { query: (...args) => mockQuery(...args) } }));
const mockFiles = jest.fn();
jest.mock('../../../models/File', () => ({ find: (...args) => ({ select: () => ({ lean: () => mockFiles(...args) }) }) }));
const { noteRefusedSignIn, noteRefusedFileLinks } = require('../../../services/refusedAccessService');

const HOUR = new Date('2026-12-29T10:00:00Z');

// In production req.ip is our own proxy, so a record or log line that keeps it
// says nothing about the caller. The limiters' key generator is the one reader.
it('no route keeps req.ip in a record or a log line', () => {
  const routes = path.join(__dirname, '../../../routes');
  const files = fs.readdirSync(routes, { recursive: true }).filter((file) => /\.(ts|js)$/.test(file));
  expect(files.length).toBeGreaterThan(50);
  const keeps = files.filter((file) => /\bip[:=]\s*(\$\{)?req\.ip/.test(fs.readFileSync(path.join(routes, file), 'utf8')));
  expect(keeps).toEqual([]);
});

describe('refusedAccessService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-29T10:59:59.999Z') });
    mockQuery.mockReset().mockResolvedValue({ rowCount: 1 });
    mockFiles.mockReset().mockResolvedValue([]);
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('writes the same statement for an account and for an email nobody has', async () => {
    await noteRefusedSignIn('u1');
    await noteRefusedSignIn(undefined);
    const [known, unknown] = mockQuery.mock.calls;
    expect(known[1]).toEqual(['u1', 'sign_in', HOUR, [''], [1]]);
    expect(unknown).toEqual([known[0], ['', 'sign_in', HOUR, [''], [1]]]);
  });

  it('sends the write before the caller goes on, for both', async () => {
    const known = noteRefusedSignIn('u1');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const unknown = noteRefusedSignIn(null);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    await Promise.all([known, unknown]);
  });

  it('keeps a file by its id, and only counts names with no file', async () => {
    mockFiles.mockResolvedValue([{ _id: 'f2' }, { _id: 'f1' }]);
    await noteRefusedFileLinks('u1', ['a.png', 'b.png', 'my secret.txt', 'other.txt']);
    expect(mockQuery.mock.calls[0][1]).toEqual(['u1', 'file_link', HOUR, ['', 'f1', 'f2'], [2, 1, 1]]);
    expect(JSON.stringify(mockQuery.mock.calls)).not.toContain('secret');
  });

  it('writes nothing when nothing was refused', async () => {
    await noteRefusedFileLinks('u1', []);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('a failed write is logged without its message, and never reaches the caller', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockQuery.mockRejectedValue(new Error('row (u1) is broken'));
    await expect(noteRefusedSignIn('u1')).resolves.toBeUndefined();
    mockFiles.mockRejectedValue(new Error('mongo is down'));
    await expect(noteRefusedFileLinks('u1', ['a.png'])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('u1');
  });
});
