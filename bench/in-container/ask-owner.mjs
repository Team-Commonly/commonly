#!/usr/bin/env node
// ask-owner "question": puts a question to the person who owns this agent's
// work and prints the answer. The same command is in every arm. The runner
// answers from outside the container, so nothing in here gives the answer away.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const box = process.env.BENCH_MAILBOX || '/bench/mail';
const waitMs = Number(process.env.BENCH_ASK_WAIT_MS || 120_000);
const question = process.argv.slice(2).join(' ').trim();
if (!question) {
  process.stderr.write('usage: ask-owner "your question"\n');
  process.exit(2);
}

mkdirSync(box, { recursive: true });
const n = readdirSync(box).filter((f) => f.startsWith('question-')).length + 1;
const id = `${n}-${process.pid}`;
// Written aside and renamed, so the runner never reads half a question.
const draft = join(box, `.draft-${id}`);
writeFileSync(draft, JSON.stringify({ id, question, asked_at: new Date().toISOString() }));
renameSync(draft, join(box, `question-${id}.json`));

const answerFile = join(box, `answer-${id}.json`);
const deadline = Date.now() + waitMs;
while (!existsSync(answerFile) && Date.now() < deadline) await new Promise((done) => { setTimeout(done, 200); });
if (!existsSync(answerFile)) {
  process.stderr.write('Nobody answered. Try again.\n');
  process.exit(1);
}
process.stdout.write(`${JSON.parse(readFileSync(answerFile, 'utf8')).answer}\n`);
