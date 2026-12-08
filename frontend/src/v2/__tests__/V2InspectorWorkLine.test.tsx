import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import V2InspectorWorkLine from '../components/V2InspectorWorkLine';
import { agentKey, readWork, repoLabel } from '../utils/agentWork';
import i18n, { i18nReady } from '../../i18n';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const record = (extra: Record<string, unknown> = {}) => ({
  repo: 'github.com/team/app', branch: 'feature/login', headSha: 'a'.repeat(40),
  paths: ['src/auth.ts', 'src/login.ts'], pathsTruncated: false, untrackedCount: 0,
  receivedAt: '2026-12-06T11:57:00Z', ownerName: 'Ana', viewerOwns: false, ...extra,
});
const LABELS: Record<string, string> = { wren: 'Wren', kai: 'Kai', juno: 'Juno' };

const renderLine = (work: unknown, { owns = [] as string[] } = {}) => render(
  <V2InspectorWorkLine
    work={readWork(work)}
    agentLabel="Wren"
    labelFor={(agentName) => LABELS[agentName] || agentName}
    ownsAgent={(agentName) => owns.includes(agentName)}
    now={NOW}
  />,
);
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Where Wren is working' }));
/** The list item for a path; a shared one also carries words for the mark. */
const item = (path: string) => screen.getAllByRole('listitem').find((li) => li.firstChild?.textContent === path) as HTMLElement;

// ADR-038 §2 and §5 (F657): one line under an agent in the pod inspector,
// `owner/name · branch · N files`, that opens to the paths, how old the
// record is, and the collision hint.
describe('where an agent is working, in the pod inspector', () => {
  beforeAll(async () => {
    await i18nReady;
    await i18n.changeLanguage('en');
  });

  it('reads owner/name, the branch and the file count, folded', () => {
    renderLine(record());
    const toggle = screen.getByRole('button', { name: 'Where Wren is working' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('team/app · feature/login · 2 files');
    expect(screen.queryByText('src/auth.ts')).not.toBeInTheDocument();
  });

  it('opens to the paths, who shared it and how old it is', () => {
    renderLine(record({ untrackedCount: 3 }));
    open();
    expect(screen.getByRole('button', { name: 'Where Wren is working' })).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['src/auth.ts', 'src/login.ts']);
    expect(screen.getByText('3 untracked files')).toBeInTheDocument();
    expect(screen.getByText('Shared by Ana · 3m ago')).toBeInTheDocument();
  });

  it('under branch only, shows no file count and no paths', () => {
    renderLine(record({ paths: undefined, pathsTruncated: undefined }));
    expect(screen.getByRole('button', { name: 'Where Wren is working' })).toHaveTextContent(/^team\/app · feature\/login$/);
    open();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.getByText('Its owner shares the branch only.')).toBeInTheDocument();
  });

  it('a cut list reads as at least that many, and an empty one says so', () => {
    const { unmount } = renderLine(record({ paths: ['a.ts'], pathsTruncated: true }));
    expect(screen.getByRole('button', { name: 'Where Wren is working' })).toHaveTextContent('1+ files');
    unmount();
    renderLine(record({ paths: [] }));
    expect(screen.getByRole('button', { name: 'Where Wren is working' })).toHaveTextContent('team/app · feature/login · no changed files');
  });

  // Every path was too long to keep, so the list came back empty but cut:
  // there were changes, so it never reads as "no changed files".
  it('an empty list that was cut short says the files aren\'t listed', async () => {
    renderLine(record({ paths: [], pathsTruncated: true }));
    const toggle = screen.getByRole('button', { name: 'Where Wren is working' });
    expect(toggle).toHaveTextContent('team/app · feature/login · files not listed');
    expect(toggle).not.toHaveTextContent('no changed files');
  });

  it('leaves out a repo or a branch it does not have', () => {
    renderLine(record({ repo: null, branch: null }));
    expect(screen.getByRole('button', { name: 'Where Wren is working' })).toHaveTextContent(/^2 files$/);
  });

  it('the owner of either agent reads the collision sentence; the shared path is marked for everyone', () => {
    const work = record({
      viewerOwns: true,
      overlap: { paths: ['src/auth.ts'], with: [{ agentName: 'kai', instanceId: 'default', ownerName: 'Ben' }] },
    });
    renderLine(work);
    open();
    expect(screen.getByText('Wren and Kai both changed src/auth.ts.')).toBeInTheDocument();
    const shared = item('src/auth.ts');
    expect(shared).toHaveAttribute('data-shared', 'true');
    expect(shared).toHaveAttribute('title', 'Kai changed this too');
    // The mark is read aloud too, not only hovered.
    expect(shared).toHaveTextContent('src/auth.ts (Kai changed this too)');
    expect(item('src/login.ts')).not.toHaveAttribute('data-shared');
    expect(item('src/login.ts')).toHaveTextContent(/^src\/login\.ts$/);
  });

  it('owning the other agent shows the sentence too; owning neither shows only the mark', () => {
    const work = record({
      overlap: { paths: ['src/auth.ts'], with: [{ agentName: 'kai', instanceId: 'default', ownerName: 'Ben' }] },
    });
    const { unmount } = renderLine(work, { owns: ['kai'] });
    open();
    expect(screen.getByText('Wren and Kai both changed src/auth.ts.')).toBeInTheDocument();
    unmount();

    renderLine(work);
    // The folded line says it aloud too, before anyone opens it.
    expect(screen.getByRole('button', { name: 'Where Wren is working' }))
      .toHaveAccessibleDescription(/Another agent in this pod changed some of these files too\./);
    open();
    expect(screen.queryByText(/both changed/)).not.toBeInTheDocument();
    // Everyone else gets the quiet mark: no agent named, on hover or aloud.
    const shared = item('src/auth.ts');
    expect(shared).toHaveAttribute('data-shared', 'true');
    expect(shared).not.toHaveAttribute('title');
    expect(shared).toHaveTextContent('src/auth.ts (another agent in this pod changed this too)');
    expect(shared).not.toHaveTextContent('Kai');
  });

  it('names at most three shared paths, and says a cut list may hide more', () => {
    renderLine(record({
      viewerOwns: true,
      paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
      pathsTruncated: true,
      overlap: {
        paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
        with: [{ agentName: 'kai', instanceId: 'default' }, { agentName: 'juno', instanceId: 'default' }],
      },
    }));
    open();
    // A server without per-peer paths (before F712) sends only the union, which
    // with two peers says only "some of the same files".
    expect(screen.getByText('Wren, Kai and Juno changed some of the same files: a.ts, b.ts, c.ts and 2 more files.')).toBeInTheDocument();
    // Each shared path is shared with at least one of them, so the mark says "or".
    expect(item('a.ts')).toHaveAttribute('title', 'Kai or Juno changed this too');
    expect(item('a.ts')).toHaveTextContent('a.ts (Kai or Juno changed this too)');
    expect(screen.getByText('Only the listed files were compared, so there may be more overlap.')).toBeInTheDocument();
  });

  // F712: each peer names the shared paths it changed, so with two peers the
  // owner reads one sentence per peer and each mark names exactly who.
  it('with each peer\'s paths, says which peer changed which file', () => {
    renderLine(record({
      viewerOwns: true,
      paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
      overlap: {
        paths: ['a.ts', 'b.ts', 'c.ts'],
        with: [
          { agentName: 'kai', instanceId: 'default', paths: ['a.ts', 'b.ts'] },
          { agentName: 'juno', instanceId: 'default', paths: ['b.ts', 'c.ts'] },
        ],
      },
    }));
    open();
    expect(screen.getByText('Wren and Kai both changed a.ts and b.ts.')).toBeInTheDocument();
    expect(screen.getByText('Wren and Juno both changed b.ts and c.ts.')).toBeInTheDocument();
    expect(screen.queryByText(/some of the same files/)).toBeNull();
    expect(item('a.ts')).toHaveAttribute('title', 'Kai changed this too');
    expect(item('b.ts')).toHaveTextContent('b.ts (Kai and Juno changed this too)');
    expect(item('c.ts')).toHaveAttribute('title', 'Juno changed this too');
    expect(item('d.ts')).not.toHaveAttribute('data-shared');
  });

  it('a peer\'s paths cut at three name the rest as more files', () => {
    renderLine(record({
      viewerOwns: true,
      paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
      overlap: {
        paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
        with: [
          { agentName: 'kai', instanceId: 'default', paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] },
          { agentName: 'juno', instanceId: 'default', paths: ['e.ts'] },
        ],
      },
    }));
    open();
    expect(screen.getByText('Wren and Kai both changed a.ts, b.ts, c.ts and 1 more file.')).toBeInTheDocument();
    expect(screen.getByText('Wren and Juno both changed e.ts.')).toBeInTheDocument();
  });

  it('owning neither agent still shows only the quiet mark, with per-peer paths too', () => {
    renderLine(record({
      paths: ['a.ts', 'b.ts'],
      overlap: {
        paths: ['a.ts', 'b.ts'],
        with: [
          { agentName: 'kai', instanceId: 'default', paths: ['a.ts'] },
          { agentName: 'juno', instanceId: 'default', paths: ['b.ts'] },
        ],
      },
    }));
    open();
    expect(screen.queryByText(/both changed/)).toBeNull();
    expect(item('a.ts')).not.toHaveAttribute('title');
    expect(item('a.ts')).toHaveTextContent('a.ts (another agent in this pod changed this too)');
    expect(screen.queryByText(/Kai|Juno/)).toBeNull();
  });

  it('reads a peer\'s paths only where they are shared, and a peer without them keeps the union\'s words', () => {
    const work = readWork(record({
      paths: ['a.ts', 'b.ts'],
      overlap: {
        paths: ['a.ts'],
        with: [
          { agentName: 'kai', instanceId: 'default', paths: ['a.ts', 'z.ts'] },
          { agentName: 'juno', instanceId: 'default', paths: 'b.ts' },
        ],
      },
    }));
    expect(work?.overlap?.with).toEqual([
      { agentName: 'kai', instanceId: 'default', ownerName: null, paths: ['a.ts'] },
      { agentName: 'juno', instanceId: 'default', ownerName: null },
    ]);
    renderLine(record({
      viewerOwns: true,
      paths: ['a.ts', 'b.ts'],
      overlap: {
        paths: ['a.ts'],
        with: [
          { agentName: 'kai', instanceId: 'default', paths: ['a.ts'] },
          { agentName: 'juno', instanceId: 'default' },
        ],
      },
    }));
    open();
    expect(screen.getByText('Wren, Kai and Juno changed some of the same files: a.ts.')).toBeInTheDocument();
    expect(item('a.ts')).toHaveAttribute('title', 'Kai or Juno changed this too');
  });

  it('a record it cannot read shows nothing', () => {
    const { container } = renderLine({ repo: 7, paths: 'src' });
    expect(container).toBeEmptyDOMElement();
    expect(readWork(null)).toBeNull();
    expect(readWork({ repo: null, branch: null })).toBeNull();
    // A good repo and branch with a paths value that isn't a list of names is not half-shown.
    expect(readWork({ repo: 'github.com/team/app', branch: 'main', paths: 'src' })).toBeNull();
    expect(readWork({ repo: 'github.com/team/app', branch: 'main', paths: ['a.ts', 3] })).toBeNull();
  });

  it('counts untracked files only from a number or a numeric string, and never throws', () => {
    const base = { repo: 'github.com/team/app', branch: 'main' };
    // Number() on this throws: it has neither toString nor valueOf.
    const hostile = { toString: null, valueOf: null };
    expect(() => readWork({ ...base, untrackedCount: hostile })).not.toThrow();
    expect(readWork({ ...base, untrackedCount: hostile })?.untrackedCount).toBe(0);
    expect(readWork({ ...base, untrackedCount: [3] })?.untrackedCount).toBe(0);
    expect(readWork({ ...base, untrackedCount: '3' })?.untrackedCount).toBe(3);
    expect(readWork({ ...base, untrackedCount: 3 })?.untrackedCount).toBe(3);
  });

  it('matches an agent whatever the case of its name or instance, and a missing instance as default', () => {
    expect(agentKey('Wren', 'Default')).toBe(agentKey('wren', 'default'));
    expect(agentKey('wren', undefined)).toBe('wren:default');
    expect(agentKey('wren', 'laptop')).not.toBe(agentKey('wren', 'default'));
  });

  it('points the toggle at its panel only while the panel is there', () => {
    renderLine(record());
    const toggle = screen.getByRole('button', { name: 'Where Wren is working' });
    expect(toggle).not.toHaveAttribute('aria-controls');
    fireEvent.click(toggle);
    expect(document.getElementById(toggle.getAttribute('aria-controls') as string)).toBeInTheDocument();
  });

  it('keeps the repo name without its host', () => {
    expect(repoLabel('github.com/team/app')).toBe('team/app');
    expect(repoLabel('gitlab.example.com/group/sub/app')).toBe('group/sub/app');
    expect(repoLabel(null)).toBeNull();
  });

  it('reads Chinese under zh-CN', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderLine(record({
        viewerOwns: true,
        overlap: { paths: ['src/auth.ts'], with: [{ agentName: 'kai', instanceId: 'default' }] },
      }));
      const toggle = screen.getByRole('button', { name: 'Wren 的工作位置' });
      expect(toggle).toHaveTextContent('team/app · feature/login · 2个文件');
      fireEvent.click(toggle);
      expect(screen.getByText('Wren 和 Kai 都改了 src/auth.ts。')).toBeInTheDocument();
      expect(screen.getByText('由 Ana 共享 · 3分钟前')).toBeInTheDocument();
      // Read-aloud punctuation belongs to the locale: full-width brackets, no leading space.
      expect(item('src/auth.ts')).toHaveTextContent(/^src\/auth\.ts（Kai 也改了这个文件）$/);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('in Chinese, each peer gets its own sentence and the mark names both', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderLine(record({
        viewerOwns: true,
        paths: ['a.ts', 'b.ts'],
        overlap: {
          paths: ['a.ts', 'b.ts'],
          with: [
            { agentName: 'kai', instanceId: 'default', paths: ['a.ts', 'b.ts'] },
            { agentName: 'juno', instanceId: 'default', paths: ['b.ts'] },
          ],
        },
      }));
      fireEvent.click(screen.getByRole('button', { name: 'Wren 的工作位置' }));
      expect(screen.getByText('Wren 和 Kai 都改了 a.ts 和 b.ts。')).toBeInTheDocument();
      expect(screen.getByText('Wren 和 Juno 都改了 b.ts。')).toBeInTheDocument();
      expect(item('b.ts')).toHaveTextContent(/^b\.ts（Kai 和 Juno 也改了这个文件）$/);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('in Chinese, an empty cut list says 文件未列出', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderLine(record({ paths: [], pathsTruncated: true }));
      expect(screen.getByRole('button', { name: 'Wren 的工作位置' })).toHaveTextContent('team/app · feature/login · 文件未列出');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('in Chinese, a cut list of shared files ends on 和另外, with no space', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderLine(record({
        viewerOwns: true,
        paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
        overlap: { paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'], with: [{ agentName: 'kai', instanceId: 'default' }] },
      }));
      fireEvent.click(screen.getByRole('button', { name: 'Wren 的工作位置' }));
      expect(screen.getByText('Wren 和 Kai 都改了 a.ts、b.ts、c.ts 和另外1个文件。')).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
