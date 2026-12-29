/** F850: the command that deletes takes its cutoff and counts from the count's own last line, or refuses. */
const mockBacklog = { countPersonRecordBacklog: jest.fn(), deletePersonRecordBacklog: jest.fn() };
jest.mock('../../../services/personRecordBacklog', () => mockBacklog);
const { formatCounts, parseArgs, run } = require('../../../scripts/delete-old-person-records');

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
    const args = out[out.length - 1].split('\n')[1].trim().split(' ');
    expect(parseArgs(args)).toEqual({ apply: true, cutoff: new Date(AT), expected: counts });
  });

  it.each([
    [['--apply']], [['--apply', `--cutoff=${AT}`]], [['--apply', '--expect=a=1']], [['--apply', '--cutoff=2026-09-30', '--expect=a=1']],
    [['--apply', `--cutoff=${AT}`, '--expect=a']], [['--apply', `--cutoff=${AT}`, '--expect=a=1,a=2']],
    [[`--cutoff=${AT}`]], [['--expect=a=1']], [['--aply']], [['--apply=true']],
  ])('refuses %j', (args) => {
    expect(() => parseArgs(args)).toThrow();
  });

  const apply = () => run({ apply: true, cutoff: new Date(AT), expected: counts });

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
    expect(out).toContain(`  ${formatCounts({ 'past90.securityLog': 12 }).replace('=', ': ')}`);
  });
});
