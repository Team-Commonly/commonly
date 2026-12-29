import {
  canShowToolCall, prWriteView, showInvisibles, toolCallView, withoutInvisibles,
} from '../components/toolCallView';

// The card is a consent surface: the readable view may relabel, but it must
// show every pinned argument, and it may only link to github.com paths built
// from validated values.
const merge = {
  pullNumber: 42,
  mergeMethod: 'squash',
  headSha: 'abc1234def5678abc1234def5678abc1234def56',
  owner: 'Team-Commonly',
  repo: 'demo-day',
};

const keysShown = (args: Record<string, unknown>, tool: string) => (
  toolCallView(tool, args).rows.flatMap((row) => row.keys).sort()
);

describe('toolCallView', () => {
  test('a merge reads as a verb with the repo, the PR, the pinned head and the method', () => {
    const view = toolCallView('github.merge_pull_request', merge);
    expect(view.verb).toEqual({ key: 'approvalCard.toolCall.verb.mergePullRequest', vars: { number: '42' } });
    const byKey = Object.fromEntries(view.rows.map((row) => [row.keys.join('+'), row]));
    expect(byKey['owner+repo']).toMatchObject({ value: 'Team-Commonly/demo-day', href: 'https://github.com/Team-Commonly/demo-day' });
    expect(byKey.pullNumber).toMatchObject({ value: '#42', href: 'https://github.com/Team-Commonly/demo-day/pull/42' });
    expect(byKey.headSha).toMatchObject({
      value: 'abc1234',
      title: merge.headSha,
      kind: 'mono',
      href: `https://github.com/Team-Commonly/demo-day/commit/${merge.headSha}`,
    });
    expect(byKey.mergeMethod).toMatchObject({ value: 'squash', labelKey: 'approvalCard.toolCall.label.mergeMethod' });
  });

  test('every pinned argument is shown, including ones the view has no name for', () => {
    const args = { ...merge, commitTitle: 'Fix #3', commitMessage: 'line one\nline two', extra: { nested: true } };
    expect(keysShown(args, 'github.merge_pull_request')).toEqual(Object.keys(args).sort());
    const extra = toolCallView('github.merge_pull_request', args).rows.find((row) => row.keys[0] === 'extra');
    expect(extra).toMatchObject({ label: 'extra', value: '{"nested":true}', kind: 'mono' });
    expect(extra?.labelKey).toBeUndefined();
  });

  test('a hosted-MCP call keeps its tool name and shows its arguments as plain rows', () => {
    const args = { parent: 'page-1', title: 'Weekly notes', properties: { status: 'draft' } };
    const view = toolCallView('notion.create_page', args);
    expect(view.verb).toBeNull();
    expect(keysShown(args, 'notion.create_page')).toEqual(Object.keys(args).sort());
    expect(view.rows.some((row) => row.href)).toBe(false);
  });

  test('a body stays one literal block, and labels read as a list', () => {
    const view = toolCallView('github.create_issue', {
      title: 'Bug', body: 'Steps:\n1. open\n2. <script>alert(1)</script>', labels: ['bug', 'p1'], owner: 'o', repo: 'r',
    });
    expect(view.verb).toEqual({ key: 'approvalCard.toolCall.verb.createIssue', vars: {} });
    const body = view.rows.find((row) => row.keys[0] === 'body');
    expect(body).toMatchObject({ kind: 'block', value: 'Steps:\n1. open\n2. <script>alert(1)</script>' });
    expect(view.rows.find((row) => row.keys[0] === 'labels')).toMatchObject({ value: '["bug","p1"]', kind: 'text' });
  });

  test('no link is built from an owner, repo, number or SHA that fails validation', () => {
    const view = toolCallView('github.merge_pull_request', {
      owner: 'evil.example/../x', repo: 'demo-day', pullNumber: 4, headSha: 'not-a-sha',
    });
    expect(view.rows.every((row) => row.href === undefined)).toBe(true);
    expect(view.rows.find((row) => row.keys[0] === 'headSha')).toMatchObject({ value: 'not-a-sha' });
    const bad = toolCallView('github.close_issue', { owner: 'o', repo: 'r', issueNumber: '3; drop' });
    expect(bad.rows.find((row) => row.keys[0] === 'issueNumber')).toMatchObject({ value: '3; drop' });
    expect(bad.rows.find((row) => row.keys[0] === 'issueNumber')?.href).toBeUndefined();
    // A numbered verb with no valid number falls back to the tool name rather than "#undefined".
    expect(bad.verb).toBeNull();
  });

  test('only github tools get github links', () => {
    const view = toolCallView('linear.create_issue', { owner: 'Team-Commonly', repo: 'demo-day', issueNumber: 3 });
    expect(view.rows.every((row) => row.href === undefined)).toBe(true);
  });

  test('another tool keeps owner, repo, number and SHA keys as plain rows under their own names', () => {
    const view = toolCallView('linear.create_issue', { owner: 'alice', repo: 'notes', issueNumber: 3, headSha: 'abc1234' });
    expect(view.rows.map((row) => row.keys)).toEqual([['owner'], ['repo'], ['issueNumber'], ['headSha']]);
    expect(view.rows.every((row) => row.labelKey === undefined)).toBe(true);
    expect(view.rows.map((row) => row.value)).toEqual(['alice', 'notes', '3', 'abc1234']);
  });

  test('a multi-line string keeps its line breaks whatever its key', () => {
    const view = toolCallView('linear.create_issue', { description: 'one\ntwo', team: 'ENG' });
    expect(view.rows.find((row) => row.keys[0] === 'description')).toMatchObject({ kind: 'block' });
    expect(view.rows.find((row) => row.keys[0] === 'team')).toMatchObject({ kind: 'text' });
  });
});

test.each(['toString', 'constructor', 'hasOwnProperty', '__proto__', 'extra'])('unknown argument %s retains its raw label', key => {
  const args = JSON.parse(JSON.stringify({ title:'Pinned title', [key]:'pinned-not-prose' }));
  const view = toolCallView('github.create_issue', args);
  const row = view.rows.find(candidate => candidate.keys.includes(key));
  expect(row).toMatchObject({ label:key, value:'pinned-not-prose' });
  expect(row?.labelKey).toBeUndefined();
  expect(keysShown(args,'github.create_issue')).toEqual(Object.keys(args).sort());
});

test.each(['toString','constructor','__proto__'])('unknown tool %s has no inherited verb', tool => {
  expect(toolCallView(tool,{issueNumber:1,extra:'kept'}).verb).toBeNull();
});


describe.each([
  ['github.merge_pull_request', 'mergePullRequest', 'pullNumber', 'issueNumber'],
  ['github.comment_on_issue', 'commentOnIssue', 'issueNumber', 'pullNumber'],
  ['github.close_issue', 'closeIssue', 'issueNumber', 'pullNumber'],
])('%s number selection', (tool, verb, required, irrelevant) => {
  test('uses the required field when both numbers differ', () => {
    expect(toolCallView(tool, { [required]: 42, [irrelevant]: 7 }).verb).toEqual({
      key: `approvalCard.toolCall.verb.${verb}`, vars: { number: '42' },
    });
  });

  test.each([undefined, 0, -1, 1.5, '42'])('invalid required number %s never uses the other field', invalid => {
    expect(toolCallView(tool, { [required]: invalid, [irrelevant]: 7 }).verb).toBeNull();
  });
});


test.each(['.', '..'])('dot segment %s never creates a GitHub link', segment => {
  for (const args of [{ owner: segment, repo: 'valid-repo' }, { owner: 'valid-owner', repo: segment }]) {
    const view = toolCallView('github.merge_pull_request', { ...args, pullNumber: 42, headSha: 'abc1234' });
    expect(view.rows.every(row => row.href === undefined)).toBe(true);
  }
});

test('label boundaries remain distinct when a label contains a comma', () => {
  const labelsRow = (labels: string[]) => toolCallView('github.create_issue', { labels }).rows[0];
  const comma = labelsRow(['security, urgent', 'p1']);
  const separate = labelsRow(['security', 'urgent', 'p1']);
  expect(comma.value).not.toBe(separate.value);
  expect(JSON.parse(comma.value)).toEqual(['security, urgent', 'p1']);
  expect(JSON.parse(separate.value)).toEqual(['security', 'urgent', 'p1']);
});

// These fixtures are the shapes prWriteApprovalSummary sends, not a tidier copy:
// `message` is an object, and a file past the cap has empty content.
describe('a PR write summary', () => {
  const sha = 'a'.repeat(40);
  const file = (path: string, content: string, bytes: number, truncated = false) => ({
    path, bytes, content, truncated,
  });
  const commit = {
    repo: 'Team-Commonly/d14-walk-sandbox',
    base: 'main',
    head: 'walk/one',
    lands: 'new branch walk/one from main at aaaaaaa',
    subject: 'add notes',
    message: {
      label: 'Full commit message, exactly as it will be recorded',
      text: 'add notes\n\nwith a body',
      length: 21,
      truncated: false,
    },
    files: [file('a.md', 'first', 5), file('b.md', 'second', 6)],
    contents: { label: 'File contents', shownBytes: 11, totalBytes: 11, truncated: false },
    fileCount: 2,
    parentSha: sha,
    branchExists: false,
  };
  const row = (view: ReturnType<typeof prWriteView>, key: string) => view.rows.find((r) => r.keys[0] === key);

  test('every key but the byte total lands in a row, and every file gets its own', () => {
    const view = prWriteView('github.commit_files', commit);
    const shown = new Set(view.rows.map((r) => r.keys[0]));
    Object.keys(commit).filter((key) => key !== 'contents').forEach((key) => expect(shown.has(key)).toBe(true));
    expect(view.rows.filter((r) => r.keys[0] === 'files').map((r) => [r.value, r.detail]))
      .toEqual([['a.md', 'first'], ['b.md', 'second']]);
    expect(view.notices).toEqual([]);
  });

  test('the commit message is its text, not the object carrying it', () => {
    const view = prWriteView('github.commit_files', commit);
    expect(row(view, 'message')).toMatchObject({ value: 'add notes\n\nwith a body', kind: 'block' });
  });

  test('a path never becomes a row label, so a file called Repository reads as a file', () => {
    const view = prWriteView('github.commit_files', { files: [file('Repository', 'x', 1)] });
    expect(view.rows[0]).toMatchObject({
      labelKey: 'approvalCard.toolCall.label.file', label: 'file', value: 'Repository',
    });
  });

  test('a file past the cap says it is not shown, and never reads as an empty file', () => {
    const view = prWriteView('github.commit_files', {
      files: [file('src/auth.js', '', 1680, true)],
      contents: { shownBytes: 65536, totalBytes: 67216, truncated: true },
    });
    expect(view.rows[0].detail).toBeUndefined();
    expect(view.rows[0].note).toEqual({ key: 'approvalCard.toolCall.file.notShown', vars: { bytes: '1680' } });
    expect(view.notices).toEqual([{
      key: 'approvalCard.toolCall.notice.contentsCut', vars: { shown: '65536', total: '67216' },
    }]);
  });

  test('a really empty file stays an empty file, and a cut one says so', () => {
    const view = prWriteView('github.commit_files', {
      files: [file('empty', '', 0), file('long', 'start', 90000, true)],
    });
    expect(view.rows[0]).toMatchObject({ detail: '', note: { key: 'approvalCard.toolCall.file.size' } });
    expect(view.rows[1]).toMatchObject({ detail: 'start', note: { key: 'approvalCard.toolCall.file.cut' } });
  });

  test('a cut commit message and a cut PR body each get a notice', () => {
    const cutMessage = prWriteView('github.commit_files', {
      message: { text: 'start', length: 9000, truncated: true },
    });
    expect(cutMessage.notices).toEqual([{ key: 'approvalCard.toolCall.notice.messageCut', vars: { total: '9000' } }]);
    const body = prWriteView('github.create_pull_request', { bodyPreview: 'abc', bodyLength: 3000 });
    expect(body.notices).toEqual([{ key: 'approvalCard.toolCall.notice.bodyCut', vars: { shown: '3', total: '3000' } }]);
    expect(prWriteView('github.create_pull_request', { bodyPreview: 'abc', bodyLength: 3 }).notices).toEqual([]);
  });

  // F464: the merge card has no server summary; its free-text commit title and
  // message are pinned arguments, and every row shows a format character as
  // its code point, as the PR-write rows do.
  test('a merge card shows a bidi control in its commit message as its code point', () => {
    const view = toolCallView('github.merge_pull_request', {
      owner: 'Team-Commonly', repo: 'commonly', pullNumber: 42, mergeMethod: 'squash',
      commitTitle: 'Fix\u202Eexe.txt', commitMessage: 'Squash\n\n\u2066x\u2069',
    });
    const value = (key: string) => view.rows.find((row) => row.keys.includes(key))?.value;
    expect(value('commitTitle')).toBe('Fix\\u{202E}exe.txt');
    expect(value('commitMessage')).toBe('Squash\n\n\\u{2066}x\\u{2069}');
  });

  test('a PR card shows a bidi control in its title and body as its code point', () => {
    const view = prWriteView('github.create_pull_request', { title: 'a\u202Eb', bodyPreview: 'c\u2066d', bodyLength: 3 });
    expect(view.rows.map((row) => row.value)).toEqual(['a\\u{202E}b', 'c\\u{2066}d', '3']);
  });

  test('a push always says its contents are not shown', () => {
    const view = prWriteView('github.push_branch', {
      repo: 'a/b', head: 'x', baseOid: sha, newOid: sha, bundleBytes: 2048,
    });
    expect(view.notices).toEqual([{ key: 'approvalCard.toolCall.notice.pushContents', vars: {} }]);
    expect(row(view, 'bundleBytes')?.value).toBe('2048 B');
  });

  test('a boolean reads as a yes or no', () => {
    expect(row(prWriteView('github.create_pull_request', { draft: true }), 'draft'))
      .toMatchObject({ valueKey: 'approvalCard.toolCall.yes' });
    expect(row(prWriteView('github.commit_files', commit), 'branchExists'))
      .toMatchObject({ valueKey: 'approvalCard.toolCall.no' });
  });

  test('a key the view has never heard of is still shown under its own name', () => {
    const { rows } = prWriteView('github.commit_files', { newField: 'still here' });
    expect(rows).toEqual([expect.objectContaining({ label: 'newField', value: 'still here' })]);
  });

  test('a commit id is shortened with the full id one hover away, and the repo links to GitHub', () => {
    const view = prWriteView('github.commit_files', commit);
    expect(row(view, 'parentSha')).toMatchObject({ value: 'aaaaaaa', title: sha, kind: 'mono' });
    expect(row(view, 'repo')).toMatchObject({ href: 'https://github.com/Team-Commonly/d14-walk-sandbox' });
  });

  test('a repo that is not a plain owner/name never becomes a link', () => {
    ['../evil', 'a/b/c', 'owner/..', 'no-slash'].forEach((repo) => {
      expect(prWriteView('github.push_branch', { repo }).rows[0].href).toBeUndefined();
    });
  });

  test('each tool has its verb, and one with no branch to name has none', () => {
    expect(prWriteView('github.create_pull_request', {}).verb)
      .toEqual({ key: 'approvalCard.toolCall.verb.createPullRequest', vars: {} });
    expect(prWriteView('github.commit_files', { head: 'x' }).verb)
      .toEqual({ key: 'approvalCard.toolCall.verb.commitFiles', vars: { head: 'x' } });
    expect(prWriteView('github.push_branch', { head: 'x' }).verb)
      .toEqual({ key: 'approvalCard.toolCall.verb.pushBranch', vars: { head: 'x' } });
    expect(prWriteView('github.commit_files', {}).verb).toBeNull();
  });

  test.each([
    ['no tool', { summary: { repo: 'a/b' } }, false],
    ['neither arguments nor a summary', { tool: 'github.commit_files' }, false],
    ['a list for arguments', { tool: 'github.create_issue', canonicalArgs: ['x'] }, false],
    ['a summary that is not an object', { tool: 'github.commit_files', summary: 'trust me' }, false],
    ['an empty summary', { tool: 'github.commit_files', summary: {} }, false],
    ['a summary on a tool that has none', { tool: 'github.create_issue', summary: { repo: 'a/b' } }, false],
    ['arguments', { tool: 'github.create_issue', canonicalArgs: { title: 'x' } }, true],
    ['a summary on a PR write', { tool: 'github.commit_files', summary: { repo: 'a/b' } }, true],
  ])('canShowToolCall with %s', (_label, envelope, expected) => {
    expect(canShowToolCall(envelope)).toBe(expected);
  });
});

describe('what the owner reads is what runs (F215)', () => {
  const row = (args: Record<string, unknown>, key: string) => toolCallView('sentry.update_issue', args)
    .rows.find((candidate) => candidate.keys.includes(key));

  test.each([
    ['a right-to-left override', 'safe‮txt.exe', 'safe\\u{202E}txt.exe'],
    ['a zero-width space', 'res​olved', 'res\\u{200B}olved'],
    ['a tag character', 'ok\u{E0041}', 'ok\\u{E0041}'],
    ['a line separator', 'one two', 'one\\u{2028}two'],
    ['a bare control character', 'a\u0007b', 'a\\u{7}b'],
  ])('%s is shown, not obeyed', (_name, raw, shown) => {
    expect(row({ reason: raw }, 'reason')?.value).toBe(shown);
  });

  test('an invisible character inside a structured value is shown too', () => {
    expect(row({ assignedTo: { name: 'a‮b' } }, 'assignedTo')?.value).toContain('\\u{202E}');
  });

  test('the text people actually write comes through untouched', () => {
    const text = '第一行\n\tsecond line, café 🙂';
    expect(row({ reason: text }, 'reason')?.value).toBe(text);
  });

  test('showInvisibles covers what the exact-arguments box prints', () => {
    expect(showInvisibles(JSON.stringify({ reason: 'a‮b' }))).toBe('{"reason":"a\\u{202E}b"}');
  });

  test.each([
    ['a variation selector that can carry hidden text', 0xE0141],
    ['a Hangul filler', 0x3164],
    ['a grapheme joiner', 0x034F],
    ['a tag character', 0xE0041],
  ])('shows %s, and the narrow box drops it', (_name, code) => {
    const text = `run${String.fromCodePoint(code)} tests`;
    expect(showInvisibles(text)).toBe(`run\\u{${code.toString(16).toUpperCase()}} tests`);
    expect(withoutInvisibles(text)).toBe('run tests');
  });

  test('the selector ordinary emoji carry stays as it is', () => {
    const heart = 'ship it \u2764\uFE0F';
    expect(showInvisibles(heart)).toBe(heart);
    expect(withoutInvisibles(heart)).toBe(heart);
  });

  test.each([
    ['a family emoji', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} ship it'],
    ['an emoji with a skin tone', '\u{1F469}\u{1F3FD}\u200D\u{1F4BB} ship it'],
    ['a Persian word', '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645'],
    ['a Hindi half letter', '\u0915\u094D\u200D\u0937'],
    ['an older Malayalam final letter', '\u0D05\u0D35\u0D28\u0D4D\u200D.'],
    ['a rainbow flag', '\u{1F3F3}\uFE0F\u200D\u{1F308} ship it'],
    ['a heart on fire', '\u2764\uFE0F\u200D\u{1F525} ship it'],
  ])('the narrow box keeps the joiner in %s', (_name, text) => {
    expect(withoutInvisibles(text)).toBe(text);
  });

  test.each([
    ['beside a space', 'run\u200D tests'],
    ['at the start', '\u200Crun tests'],
    ['at the end', 'run tests\u200D'],
    ['in a run', 'r\u200C\u200D\u200Cun tests'],
    ['between Latin letters', 'r\u200Cu\u200Dn tests'],
  ])('the narrow box drops a joiner %s', (_name, text) => {
    expect(withoutInvisibles(text)).toBe('run tests');
  });

  test.each([
    ['Chinese characters', '\u8FD0\u200C\u884C', '\u8FD0\u884C'],
    ['a Persian and a Latin letter', '\u0645\u200Cx', '\u0645x'],
    ['a letter and an emoji', 'x\u200D\u{1F469}', 'x\u{1F469}'],
  ])('the narrow box drops a joiner between %s', (_name, text, drawn) => {
    expect(withoutInvisibles(text)).toBe(drawn);
  });

  test('a keycap keeps its selector', () => {
    expect(withoutInvisibles('step 1\uFE0F\u20E3')).toBe('step 1\uFE0F\u20E3');
  });

  // Each neighbour here is invisible itself, so it can't make a joiner count.
  test.each([
    ['Khmer marks that draw nothing', 'r\u17B4\u200D\u17B4\u200C\u17B4\u200Dun'],
    ['Mongolian selectors', 'r\u180B\u200C\u180Bun'],
    ['emoji selectors on their own', 'r\uFE0F\u200C\uFE0F\u200D\uFE0Fun'],
    ['a selector on a letter', 'ru\uFE0Fn'],
  ])('the narrow box drops joiners held up by %s', (_name, text) => {
    expect(withoutInvisibles(text)).toBe('run');
  });

  test('a digit keeps no selector unless it is a keycap', () => {
    expect(withoutInvisibles('\u8FD01\uFE0F2\uFE0F')).toBe('\u8FD012');
    expect(withoutInvisibles('\u2764\uFE0F\uFE0F')).toBe('\u2764\uFE0F');
  });

  test('a value too long for its box says how long it is, on one line or many', () => {
    const oneLine = row({ reason: 'x'.repeat(5000) }, 'reason');
    expect(oneLine).toMatchObject({ kind: 'block', fullLength: 5000 });
    expect(oneLine?.value).toHaveLength(5000);
    expect(row({ reason: 'line\n'.repeat(20) }, 'reason')).toMatchObject({ kind: 'block', fullLength: 100 });
  });

  test('a short value carries no length', () => {
    expect(row({ reason: 'fixed' }, 'reason')?.fullLength).toBeUndefined();
    expect(row({ reason: 'one\ntwo' }, 'reason')?.fullLength).toBeUndefined();
  });
});
