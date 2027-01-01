/** F882: the daily reads of the newest Codex and Claude Code become one issue. */
import { LABEL, nextStep, report } from '../scripts/newest-agent-tools-report.mjs';

const RUN = 'https://example.invalid/runs/1';
const read = (product, os, unknown = [], version = '9.1.0') => ({
  product, version, os, unknown,
});
const bothSystems = (product, unknown, version) => ['darwin', 'linux'].map((os) => read(product, os, unknown, version));
const CLEAN = [...bothSystems('Codex'), ...bothSystems('Claude Code')];
const NEW_TOOL = [...bothSystems('Codex', ['new_tool']), ...bothSystems('Claude Code')];
const issueAfter = (reads) => ({ number: 7, body: nextStep(null, reads, RUN).body });

describe('the issue about tools nobody has checked', () => {
  test('opens with the version, the tool, and what people notice', () => {
    const { action, body } = nextStep(null, NEW_TOOL, RUN);
    expect(action).toBe('open');
    expect(body).toContain('| Codex 9.1.0 | `new_tool` |');
    expect(body).toContain('A public agent on this Codex version refuses messages until we\'ve checked them.');
    expect(body).toContain(RUN);
    expect(body).not.toContain('| Claude Code');
  });

  test('says nothing about refused messages when only Claude Code has one', () => {
    const { body } = nextStep(null, [...bothSystems('Codex'), ...bothSystems('Claude Code', ['NewTool'])], RUN);
    expect(body).toContain('| Claude Code 9.1.0 | `NewTool` |');
    expect(body).not.toContain('refuses messages');
  });

  test('names the system when only one of them offers the tool', () => {
    const reads = [read('Codex', 'darwin'), read('Codex', 'linux', ['new_tool']), ...bothSystems('Claude Code')];
    expect(nextStep(null, reads, RUN).body).toContain('`new_tool (Linux only)`');
  });

  test('no issue while nothing is new', () => {
    expect(nextStep(null, CLEAN, RUN)).toEqual({ action: 'none' });
  });

  test('the same result the next day adds nothing', () => {
    expect(nextStep(issueAfter(NEW_TOOL), NEW_TOOL, 'https://example.invalid/runs/2')).toEqual({ action: 'none' });
  });

  test.each([
    ['another version', bothSystems('Codex', ['new_tool'], '9.2.0'), '| Codex 9.2.0 | `new_tool` |'],
    ['another tool', bothSystems('Codex', ['new_tool', 'second_tool']), '| Codex 9.1.0 | `new_tool`, `second_tool` |'],
  ])('%s adds one comment and renews the text', (_what, codex, row) => {
    const { action, body, comment } = nextStep(issueAfter(NEW_TOOL), [...codex, ...bothSystems('Claude Code')], RUN);
    expect(action).toBe('update');
    expect(comment).toContain(row);
    expect(body).toContain(row);
  });

  test('closes when every read succeeded and found nothing', () => {
    expect(nextStep(issueAfter(NEW_TOOL), CLEAN, RUN)).toEqual({ action: 'close', comment: expect.stringContaining(RUN) });
  });

  test.each(CLEAN.map((left, index) => [`${left.product} on ${left.os}`, index]))('stays open when the read of %s is missing', (_what, index) => {
    expect(nextStep(issueAfter(NEW_TOOL), CLEAN.filter((_, at) => at !== index), RUN)).toEqual({ action: 'none' });
  });

  test('a run that read nothing opens nothing', () => {
    expect(nextStep(null, [], RUN)).toEqual({ action: 'none' });
  });

  test('a broken read of one product keeps its part and still reports the other', () => {
    const { action, body } = nextStep(issueAfter(NEW_TOOL), bothSystems('Claude Code', ['NewTool']), RUN);
    expect(action).toBe('update');
    expect(body).toContain('| Codex 9.1.0 | `new_tool` |');
    expect(body).toContain('| Claude Code 9.1.0 | `NewTool` |');
  });

  test('a tool name can\'t carry markdown, or end the hidden record early', () => {
    const { body } = nextStep(null, [...bothSystems('Codex', ['a` --> @someone |']), ...bothSystems('Claude Code')], RUN);
    expect(body).toContain('`a??--???someone??`');
    expect(body.match(/-->/g)).toHaveLength(1);
  });
});

describe('the calls to GitHub', () => {
  const run = (open, reads) => {
    const calls = [];
    const action = report(reads, RUN, (...args) => {
      calls.push(args);
      return args[1] === 'list' ? JSON.stringify(open) : '';
    });
    return { action, calls: calls.map((args) => args.slice(0, 3).join(' ')) };
  };

  test('makes the label, then the issue', () => {
    expect(run([], NEW_TOOL)).toEqual({ action: 'open', calls: ['issue list --label', `label create ${LABEL}`, 'issue create --label'] });
  });

  test('comments before it renews the text, so a failed comment is tried again', () => {
    expect(run([issueAfter(NEW_TOOL)], [...bothSystems('Codex', ['other']), ...bothSystems('Claude Code')]))
      .toEqual({ action: 'update', calls: ['issue list --label', 'issue comment 7', 'issue edit 7'] });
  });

  test('closes the open one', () => {
    expect(run([issueAfter(NEW_TOOL)], CLEAN)).toEqual({ action: 'close', calls: ['issue list --label', 'issue close 7'] });
  });

  test('only looks when there is nothing to say', () => {
    expect(run([], CLEAN)).toEqual({ action: 'none', calls: ['issue list --label'] });
  });
});
