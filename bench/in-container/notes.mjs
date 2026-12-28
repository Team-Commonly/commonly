#!/usr/bin/env node
// notes read, notes add "text": the shared notes file. It lives on its own
// branch of the remote, so two separate clones see the same file and it never
// ends up in the change that gets graded.
import { spawnSync } from 'node:child_process';

const REPO = process.env.BENCH_REPO || '/app';
const AUTHOR = process.env.BENCH_AGENT || 'agent';
const REMOTE_REF = 'refs/heads/notes';
// Refs under this name belong to one worktree, so agents that share a repository
// don't overwrite each other's copy.
const LOCAL_REF = 'refs/worktree/notes';
const TRIES = 10;

function git(args, { input, mayFail = false } = {}) {
  const r = spawnSync('git', ['-C', REPO, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: AUTHOR, GIT_AUTHOR_EMAIL: `${AUTHOR}@bench.invalid`, GIT_COMMITTER_NAME: AUTHOR, GIT_COMMITTER_EMAIL: `${AUTHOR}@bench.invalid` },
  });
  if (r.status !== 0 && !mayFail) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
  return r.status === 0 ? r.stdout : null;
}

function latest() {
  // Asking first tells "nobody has written yet" apart from "the remote is down".
  if (!git(['ls-remote', 'origin', REMOTE_REF]).trim()) return { parent: null, text: '' };
  git(['fetch', '-q', 'origin', `+${REMOTE_REF}:${LOCAL_REF}`]);
  return { parent: git(['rev-parse', LOCAL_REF]).trim(), text: git(['show', `${LOCAL_REF}:NOTES.md`]) };
}

function add(line) {
  for (let i = 0; i < TRIES; i += 1) {
    const { parent, text } = latest();
    const blob = git(['hash-object', '-w', '--stdin'], { input: `${text}- ${new Date().toISOString()} ${AUTHOR}: ${line}\n` }).trim();
    const tree = git(['mktree'], { input: `100644 blob ${blob}\tNOTES.md\n` }).trim();
    const commit = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'note']).trim();
    // Refused when the other agent wrote in between. Read theirs and add again.
    if (git(['push', '-q', 'origin', `${commit}:${REMOTE_REF}`], { mayFail: true }) !== null) return;
  }
  throw new Error('the notes file kept changing; try again');
}

const [command, ...words] = process.argv.slice(2);
const line = words.join(' ').replace(/\s+/g, ' ').trim();
try {
  if (command === 'read' && !line) process.stdout.write(latest().text || 'No notes yet.\n');
  else if (command === 'add' && line) add(line);
  else {
    process.stderr.write('usage: notes read\n       notes add "what the other agent should know"\n');
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
