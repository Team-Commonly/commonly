/** F850: the command that deletes takes its cutoff and counts from the count's own last line, or refuses. */
const mockStores = 'AuditLog:mongo,NeedsYouEmail:dual';
const mockBacklog = {
  countPersonRecordBacklog: jest.fn(), deletePersonRecordBacklog: jest.fn(), storeModes: () => mockStores, KINDS: ['past90.securityLog', 'invitationNotes'],
};
jest.mock('../../../services/personRecordBacklog', () => mockBacklog);
jest.mock('../../../config/db-pg', () => ({ pool: null }));
const mongoose = require('mongoose');
const {
  describeError, main, parseArgs, run,
} = require('../../../scripts/delete-old-person-records');

const AT = '2026-09-30T06:59:46.844Z';
const counts = { 'past90.securityLog': 12, invitationNotes: 2 };

describe('delete-old-person-records', () => {
  let out;
  beforeEach(() => {
    out = [];
    jest.spyOn(console, 'log').mockImplementation((line) => out.push(line));
    mockBacklog.countPersonRecordBacklog.mockReset().mockResolvedValue({ cutoff: new Date(AT), counts, kept: { 'readPoints: person still in the pod': 3 }, accounts: 4 });
    mockBacklog.deletePersonRecordBacklog.mockReset();
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts by default, and its last line is accepted as the delete command', async () => {
    expect(await run(parseArgs([]))).toBe(0);
    expect(mockBacklog.deletePersonRecordBacklog).not.toHaveBeenCalled();
    expect(out).toContain('  readPoints: person still in the pod: 3');
    expect(out[0]).toContain('; 4 accounts already deleted.');
    const args = out[out.length - 1].split('\n')[1].trim().split(' ');
    expect(parseArgs(args)).toEqual({ apply: true, cutoff: new Date(AT), stores: mockStores, expected: counts });
  });

  it('one kind: the count and the delete command it prints both keep to it', async () => {
    const only = ['invitationNotes'];
    expect(await run(parseArgs(['--only=invitationNotes']))).toBe(0);
    expect(mockBacklog.countPersonRecordBacklog).toHaveBeenCalledWith(undefined, only);
    // The deleted accounts weren't looked up, so it gives no number for them.
    expect(out[0]).toBe(`COUNT ONLY, nothing deleted. Cutoff ${AT}.`);
    const options = parseArgs(out[out.length - 1].split('\n')[1].trim().split(' '));
    expect(options).toMatchObject({ apply: true, only });
    mockBacklog.deletePersonRecordBacklog.mockResolvedValue({ applied: true });
    expect(await run(options)).toBe(0);
    expect(mockBacklog.deletePersonRecordBacklog).toHaveBeenCalledWith(expect.objectContaining({ only }));
  });

  it.each([
    [['--only=']], [['--only=past90']], [['--only=invitationNotes,nope']],
    [['--apply']], [['--apply', `--cutoff=${AT}`, '--stores=s']], [['--apply', '--stores=s', '--expect=a=1']],
    [['--apply', `--cutoff=${AT}`, '--expect=a=1']], [['--apply', '--cutoff=2026-09-30', '--stores=s', '--expect=a=1']],
    [['--apply', `--cutoff=${AT}`, '--stores=s', '--expect=a']], [['--apply', `--cutoff=${AT}`, '--stores=s', '--expect=a=1,a=2']],
    [[`--cutoff=${AT}`]], [['--expect=a=1']], [['--aply']], [['--apply=true']],
  ])('refuses %j', (args) => {
    expect(() => parseArgs(args)).toThrow();
  });

  const apply = (stores = mockStores) => run({
    apply: true, cutoff: new Date(AT), stores, expected: counts,
  });

  it('stops when a store is in another mode than at the count', async () => {
    expect(await apply('AuditLog:mongo,NeedsYouEmail:mongo')).toBe(2);
    expect(mockBacklog.deletePersonRecordBacklog).not.toHaveBeenCalled();
  });

  it('says which numbers moved, and exits 2', async () => {
    mockBacklog.deletePersonRecordBacklog.mockResolvedValue({ applied: false, moved: ['invitationNotes'], counts: { ...counts, invitationNotes: 5 } });
    expect(await apply()).toBe(2);
    expect(out).toContain('  invitationNotes: 2 then, 5 now');
  });

  it('says how far a failed run got', async () => {
    mockBacklog.deletePersonRecordBacklog.mockImplementation(async ({ deleted }) => {
      deleted['past90.securityLog'] = 12;
      throw new Error('down');
    });
    await expect(apply()).rejects.toThrow('down');
    expect(out).toContain('  past90.securityLog: 12');
    expect(out.find((line) => line.startsWith('FAILED'))).toMatch(/may have deleted more/);
  });

  it('prints a store\'s error by name only', () => {
    expect(describeError(new Error('PG_HOST is required'))).toBe('PG_HOST is required');
    expect(describeError(Object.assign(new Error('Key (email)=(ada@example.test)'), { code: '23505' }))).toBe('Error');
    expect(describeError(new TypeError('ada@example.test'))).toBe('TypeError');
  });

  describe('connecting', () => {
    const env = { ...process.env };
    const { argv } = process;
    beforeEach(() => { process.argv = ['node', 'script']; process.env.MONGO_URI = 'mongodb://x'; });
    afterEach(() => { process.env = { ...env }; process.argv = argv; mongoose.set('autoIndex', true); mongoose.set('autoCreate', true); });

    it('refuses without Postgres, whose tables would count as empty', async () => {
      delete process.env.PG_HOST;
      const connect = jest.spyOn(mongoose, 'connect').mockResolvedValue();
      await expect(main()).rejects.toThrow('PG_HOST is required');
      expect(connect).not.toHaveBeenCalled();
    });

    it('turns index and collection creation off before it connects', async () => {
      process.env.PG_HOST = 'x';
      const seen = [];
      jest.spyOn(mongoose, 'connect').mockImplementation(async () => { seen.push(mongoose.get('autoIndex'), mongoose.get('autoCreate')); });
      jest.spyOn(mongoose, 'disconnect').mockResolvedValue();
      expect(await main()).toBe(0);
      expect(seen).toEqual([false, false]);
    });
  });
});
