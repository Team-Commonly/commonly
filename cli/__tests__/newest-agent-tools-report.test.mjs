/** F882: the daily reads of the newest Codex and Claude Code become one issue. */
import { LABEL, nextStep, report } from '../scripts/newest-agent-tools-report.mjs';

const RUN = 'https://example.invalid/runs/1';
const read = (product, os, unknown = [], version = '9.1.0') => ({
  product, version, os, unknown,
});
const bothSystems = (product, unknown, version) => ['darwin', 'linux'].map((os) => read(product, os, unknown, version));
const INSTALLER = 'Codex (OpenAI\'s installer)';
const REST = [read(INSTALLER, 'darwin'), ...bothSystems('Claude Code')];
const CLEAN = [...bothSystems('Codex'), ...REST];
const NEW_TOOL = [...bothSystems('Codex', ['new_tool']), ...REST];
const issueAfter = (reads) => ({ number: 7, body: nextStep(null, reads, RUN).body });

describe('the issue about tools nobody has checked', () => {
  test('opens with the version, the tool, and what people notice', () => {
    const { action, body } = nextStep(null, NEW_TOOL, RUN);
    expect(action).toBe('open');
    expect(body).toContain('| Codex 9.1.0 | `new_tool` |');
    expect(body).toContain('On Codex, a public agent that is offered one of these refuses messages until we\'ve checked it.');
    expect(body).toContain(RUN);
    expect(body).not.toContain('| Claude Code');
  });

  test('says nothing about refused messages when only Claude Code has one', () => {
    const { body } = nextStep(null, [...bothSystems('Codex'), read(INSTALLER, 'darwin'), ...bothSystems('Claude Code', ['NewTool'])], RUN);
    expect(body).toContain('| Claude Code 9.1.0 | `NewTool` |');
    expect(body).not.toContain('refuses messages');
  });

  test('the installer\'s Codex is a row of its own, read on a Mac only', () => {
    const reads = [...bothSystems('Codex'), read(INSTALLER, 'darwin', ['new_tool'], '9.2.0'), ...bothSystems('Claude Code')];
    const { action, body } = nextStep(null, reads, RUN);
    expect(action).toBe('open');
    expect(body).toContain('| Codex (OpenAI\'s installer) 9.2.0 | `new_tool` |');
    expect(body).toContain('refuses messages');
    expect(body).not.toContain('| Codex 9.1.0');
  });

  test('names the system when only one of them offers the tool', () => {
    const reads = [read('Codex', 'darwin'), read('Codex', 'linux', ['new_tool']), ...REST];
    expect(nextStep(null, reads, RUN).body).toContain('`new_tool` (Linux only)');
  });

  test('no issue while nothing is new', () => {
    expect(nextStep(null, CLEAN, RUN)).toEqual({ action: 'none' });
  });

  test('the same result the next day adds nothing', () => {
    expect(nextStep(issueAfter(NEW_TOOL), NEW_TOOL, 'https://example.invalid/runs/2')).toEqual({ action: 'none' });
  });

  test('nor does it after an edit that saved Windows line ends', () => {
    const { number, body } = issueAfter(NEW_TOOL);
    expect(nextStep({ number, body: body.replace(/\n/g, '\r\n') }, NEW_TOOL, RUN)).toEqual({ action: 'none' });
  });

  test.each([
    ['another version', bothSystems('Codex', ['new_tool'], '9.2.0'), '| Codex 9.2.0 | `new_tool` |'],
    ['another tool', bothSystems('Codex', ['new_tool', 'second_tool']), '| Codex 9.1.0 | `new_tool`, `second_tool` |'],
  ])('%s adds one comment and renews the text', (_what, codex, row) => {
    const { action, body, comment } = nextStep(issueAfter(NEW_TOOL), [...codex, ...REST], RUN);
    expect(action).toBe('update');
    expect(comment).toContain(row);
    expect(body).toContain(row);
  });

  test('closes when every read succeeded and found nothing', () => {
    expect(nextStep(issueAfter(NEW_TOOL), CLEAN, RUN)).toEqual({ action: 'close', comment: expect.stringContaining(RUN) });
  });

  test('one tool less is a change too', () => {
    const both = [...bothSystems('Codex', ['new_tool']), read(INSTALLER, 'darwin'), ...bothSystems('Claude Code', ['NewTool'])];
    const { action, body } = nextStep(issueAfter(both), NEW_TOOL, RUN);
    expect(action).toBe('update');
    expect(body).not.toContain('NewTool');
  });

  test.each(CLEAN.map((left, index) => [`${left.product} on ${left.os}`, index]))('a missing read of %s ends the run', (_what, index) => {
    expect(() => nextStep(issueAfter(NEW_TOOL), CLEAN.filter((_, at) => at !== index), RUN)).toThrow(/^no read of /);
  });

  test('a tool name can\'t carry markdown', () => {
    const { body } = nextStep(null, [...bothSystems('Codex', ['a` --> @someone |']), ...REST], RUN);
    expect(body).toContain('`a??--???someone??`');
  });
});

describe('the calls to GitHub', () => {
  const run = (open, reads) => {
    const calls = [];
    const action = report(reads, RUN, (...args) => {
      calls.push(args);
      return args[1] === 'list' ? JSON.stringify(open) : '';
    });
    return {
      action,
      calls: calls.map((args) => args.slice(0, 3).join(' ')),
      // What people read: the text that follows --body or --comment.
      texts: calls.flatMap((args) => args.filter((_, at) => ['--body', '--comment'].includes(args[at - 1]))),
    };
  };

  test('makes the label, then the issue', () => {
    expect(run([], NEW_TOOL)).toEqual({
      action: 'open',
      calls: ['issue list --label', `label create ${LABEL}`, 'issue create --label'],
      texts: [nextStep(null, NEW_TOOL, RUN).body],
    });
  });

  test('comments before it renews the text, so a failed comment is tried again', () => {
    const other = [...bothSystems('Codex', ['other']), ...REST];
    const { body, comment } = nextStep(issueAfter(NEW_TOOL), other, RUN);
    expect(run([issueAfter(NEW_TOOL)], other))
      .toEqual({ action: 'update', calls: ['issue list --label', 'issue comment 7', 'issue edit 7'], texts: [comment, body] });
  });

  test('closes the open one', () => {
    expect(run([issueAfter(NEW_TOOL)], CLEAN))
      .toEqual({ action: 'close', calls: ['issue list --label', 'issue close 7'], texts: [`Nothing new left: ${RUN}`] });
  });

  test('only looks when there is nothing to say', () => {
    expect(run([], CLEAN)).toEqual({ action: 'none', calls: ['issue list --label'], texts: [] });
  });
});
