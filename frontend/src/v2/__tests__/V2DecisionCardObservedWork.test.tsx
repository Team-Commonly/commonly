import React from 'react';
import { render, screen, within } from '@testing-library/react';
import V2DecisionCard, { reportedClaim, toHandBackView } from '../components/V2DecisionCard';
import type { HandBackRecordWire, V2HandBackObserved } from '../components/V2DecisionCard';
import { i18nReady } from '../../i18n';

jest.mock('../hooks/useV2Api', () => ({ useV2Api: () => ({ post: jest.fn() }) }));

// F765 (ADR-038 §8): a result card shows what the agent's computer reported
// just after it handed back, next to what the agent says it changed, and
// marks a claimed file the computer didn't report.

const SHA = 'b'.repeat(40);
const card = (observed?: V2HandBackObserved, stage: 'plan' | 'result' = 'result') => ({
  id: 'decision-hb',
  title: 'Result: fix the flaky login test',
  actorName: 'claude',
  options: [{ label: 'Accept' }, { label: 'Refuse' }],
  allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
  handBack: {
    status: 'handed_back',
    stage,
    asked: { text: 'Fix the flaky login test', provenance: 'message' as const, requesterName: 'alice' },
    changed: [
      { kind: 'file', ref: 'src/auth.ts' },
      { kind: 'file', ref: 'src/session.ts', note: 'new helper' },
      { kind: 'commit', ref: 'c0ffee1' },
    ],
    checked: [{ what: 'login spec', how: 'ran it 50 times' }],
    unverified: [],
    ...(observed ? { observed } : {}),
  },
});
const item = (text: string) => screen.getByText((_, el) => el?.tagName === 'LI' && (el.textContent || '').startsWith(text));

describe('a hand-back card shows the work its computer reported (F765)', () => {
  beforeAll(() => i18nReady);

  test('files: the branch, head and paths, and a mark on a claimed file it didn\'t report', () => {
    render(<V2DecisionCard decision={card({
      mode: 'files', branch: 'feature/login', headSha: SHA, paths: ['src/auth.ts', 'src/login.ts'], pathsTruncated: false,
      committedRead: true,
    })} />);
    expect(screen.getByText('Seen on its computer')).toBeInTheDocument();
    expect(screen.getByText('feature/login · bbbbbbb · 2 files')).toBeInTheDocument();
    const listed = screen.getByText('feature/login · bbbbbbb · 2 files').closest('details') as HTMLElement;
    expect(within(listed).getByText('src/login.ts')).toBeInTheDocument();
    expect(screen.getByText('Reported by its computer after the hand-back, not written by the agent.')).toBeInTheDocument();

    expect(item('file: src/auth.ts')).not.toHaveAttribute('data-not-reported');
    expect(item('file: src/session.ts')).toHaveAttribute('data-not-reported', 'true');
    expect(within(item('file: src/session.ts')).getByText('not in the files its computer reported')).toBeInTheDocument();
    // A commit claim is shown as it is, never marked.
    expect(item('commit: c0ffee1')).not.toHaveAttribute('data-not-reported');
  });

  test('untracked files soften the mark, since a new file may be one of them', () => {
    render(<V2DecisionCard decision={card({
      mode: 'files', branch: 'feature/login', headSha: SHA, paths: ['src/auth.ts'], pathsTruncated: false, untrackedCount: 2,
      committedRead: true,
    })} />);
    expect(screen.getByText('2 untracked files')).toBeInTheDocument();
    expect(within(item('file: src/session.ts'))
      .getByText('not in the files its computer reported, unless it\'s untracked')).toBeInTheDocument();
  });

  test('a list cut short marks nothing, since the file may be past the cut', () => {
    render(<V2DecisionCard decision={card({
      mode: 'files', branch: 'feature/login', headSha: SHA, paths: ['src/auth.ts', 'src/login.ts'], pathsTruncated: true,
      committedRead: true,
    })} />);
    expect(screen.getByText('feature/login · bbbbbbb · 2+ files')).toBeInTheDocument();
    expect(item('file: src/session.ts')).not.toHaveAttribute('data-not-reported');
  });

  test('branch: the branch and head only, and nothing is marked', () => {
    render(<V2DecisionCard decision={card({ mode: 'branch', branch: 'feature/login', headSha: SHA })} />);
    expect(screen.getByText('feature/login · bbbbbbb')).toBeInTheDocument();
    expect(screen.getByText('Its owner shares the branch only.')).toBeInTheDocument();
    expect(item('file: src/session.ts')).not.toHaveAttribute('data-not-reported');
  });

  test('without a snapshot, or on a plan card, there is no observed block', () => {
    const { unmount } = render(<V2DecisionCard decision={card()} />);
    expect(screen.queryByText('Seen on its computer')).not.toBeInTheDocument();
    unmount();
    render(<V2DecisionCard decision={card({ mode: 'files', branch: 'main', headSha: SHA, paths: [] }, 'plan')} />);
    expect(screen.queryByText('Seen on its computer')).not.toBeInTheDocument();
  });

  test('a clean tree reads "no changed files" and marks every claimed file', () => {
    render(<V2DecisionCard decision={card({
      mode: 'files', branch: 'main', headSha: SHA, paths: [], pathsTruncated: false, committedRead: true,
    })} />);
    expect(screen.getByText('main · bbbbbbb · no changed files')).toBeInTheDocument();
    expect(item('file: src/auth.ts')).toHaveAttribute('data-not-reported', 'true');
  });

  test('a computer that didn\'t read its committed changes, or doesn\'t say, marks nothing', () => {
    const { unmount } = render(<V2DecisionCard decision={card({
      mode: 'files', branch: 'main', headSha: SHA, paths: [], pathsTruncated: false, committedRead: false,
    })} />);
    expect(screen.getByText('main · bbbbbbb · no changed files')).toBeInTheDocument();
    expect(item('file: src/auth.ts')).not.toHaveAttribute('data-not-reported');
    unmount();
    render(<V2DecisionCard decision={card({ mode: 'files', branch: 'main', headSha: SHA, paths: [], pathsTruncated: false })} />);
    expect(item('file: src/auth.ts')).not.toHaveAttribute('data-not-reported');
  });

  test('toHandBackView keeps a well-formed snapshot and drops anything else', () => {
    const record = (workSnapshot: HandBackRecordWire['workSnapshot']): HandBackRecordWire => ({
      id: 'hb-1', status: 'handed_back', workSnapshot,
    });
    expect(toHandBackView(record({
      mode: 'files', branch: 'feature/login', headSha: SHA, paths: ['a.ts', 7, '', 'b.ts'], pathsTruncated: false, untrackedCount: 0,
      committedRead: true,
    }), {}, 'result').observed).toEqual({
      mode: 'files', branch: 'feature/login', headSha: SHA, paths: ['a.ts', 'b.ts'], pathsTruncated: false, committedRead: true,
    });
    // Under branch, any paths the record carried are not drawn.
    expect(toHandBackView(record({ mode: 'branch', branch: null, headSha: SHA, paths: ['a.ts'] }), {}, 'result').observed)
      .toEqual({ mode: 'branch', headSha: SHA });
    expect(toHandBackView(record({ mode: 'everything' }), {}, 'result').observed).toBeUndefined();
    expect(toHandBackView(record(null), {}, 'result')).not.toHaveProperty('observed');
  });

  test('a claim matches the path, a folder holding one, a diff\'s a/ b/ form, or an absolute path ending in it', () => {
    const paths = ['src/auth.ts', 'notes/guide/intro.md', 'a.ts'];
    expect(reportedClaim(paths, 'src/auth.ts')).toBe(true);
    expect(reportedClaim(paths, './src/auth.ts')).toBe(true);
    expect(reportedClaim(paths, 'src\\auth.ts')).toBe(true);
    expect(reportedClaim(paths, 'src/auth.ts:42')).toBe(true);
    expect(reportedClaim(paths, 'src/auth.ts:10-20')).toBe(true);
    expect(reportedClaim(paths, 'src/auth.ts#L10-L20')).toBe(true);
    expect(reportedClaim(paths, 'b/src/auth.ts')).toBe(true);
    expect(reportedClaim(paths, '/home/dev/app/src/auth.ts')).toBe(true);
    expect(reportedClaim(paths, 'C:\\code\\app\\src\\auth.ts')).toBe(true);
    expect(reportedClaim(paths, 'notes/guide/')).toBe(true);
    expect(reportedClaim(paths, 'src/session.ts')).toBe(false);
    // A name that merely ends the same way is not the same file.
    expect(reportedClaim(paths, 'src/oauth.ts')).toBe(false);
    expect(reportedClaim(paths, 'auth.ts')).toBe(false);
    expect(reportedClaim(paths, 'lib/a.ts')).toBe(false);
    expect(reportedClaim(paths, `src/auth.ts${'/'.repeat(20000)}`)).toBe(true);
  });

  // A file whose name really ends like a line reference is the file itself.
  test('a reported name that ends in :12 or #L12 matches as written', () => {
    const paths = ['notes/build:12', 'logs/run#L3', 'src/auth.ts'];
    for (const ref of ['notes/build:12', './logs/run#L3', 'src/auth.ts:40', 'src/auth.ts#L4-L9']) {
      expect(reportedClaim(paths, ref)).toBe(true);
    }
    expect(reportedClaim(paths, 'notes/build:13')).toBe(false);
    expect(reportedClaim(['notes/build'], 'notes/build:12')).toBe(true);
    // A line of a file whose name ends like a line reference.
    expect(reportedClaim(['notes/build:12'], 'notes/build:12#L3')).toBe(true);
    expect(reportedClaim(['notes/build:12'], 'notes/build:13#L3')).toBe(false);
  });

  // Its computer never lists these names, so a claim under one is never
  // marked, wherever it sits in the path and in any case.
  test('a claim under a name no report lists is never marked', () => {
    const paths = ['src/auth.ts'];
    for (const ref of [
      '.env', 'config/.env.example', 'pkg/.npmrc', '.yarnrc.yml', '.codex/config.toml',
      '/home/dev/.commonly/state.json', 'C:\\code\\app\\.ENV.local',
    ]) expect(reportedClaim(paths, ref)).toBe(true);
    // Names that only look alike are listed, so they are checked.
    for (const ref of ['src/env.ts', 'src/.envrc', 'notes/npmrc.md']) expect(reportedClaim(paths, ref)).toBe(false);
  });
});
