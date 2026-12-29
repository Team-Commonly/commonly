// The benchmark's public record and its spending limit. Both live in two files
// on a branch of their own:
//
//   started.csv  run,started_at   a line for every run, before anything else happens
//   spent.csv    run,usd_max      a line for every run that is over
//
// They hold run numbers, which say nothing about an arm or a task. The pilot and
// rehearsals have files of their own.
//
// Before a run starts, everything spent so far is added up over all batches,
// with the most a run can cost for each one that is still going or never said
// what it spent. GitHub takes a new version of a file only from someone who has
// read the last one, so two runs that start together can't both take the same
// money.
const HEADERS = { started: 'run,started_at', spent: 'run,usd_max' };
const TRIES = 30;

const linesOf = (text) => text.trim().split('\n').slice(1).filter(Boolean).map((line) => line.split(','));
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

export const fileFor = (kind, { run, rehearsal }) => `${rehearsal ? 'rehearsal-' : ''}${run.startsWith('pilot-') ? 'pilot-' : ''}${kind}.csv`;

// commit is where the branch starts if it isn't there yet.
export function publicRecord({ api, repository, token, branch = 'bench-record', commit, pauseMs = 1000 }) {
  const ask = async (method, path, body) => {
    const response = await fetch(`${api}/repos/${repository}/${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }, ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, ok: response.ok, body: await response.json() };
  };
  const refused = (what, { status, body }) => new Error(`GitHub answered ${status} to ${what}: ${body.message}`);

  async function openBranch() {
    const there = await ask('GET', `git/ref/heads/${branch}`);
    if (there.ok) return;
    if (there.status !== 404) throw refused('a look at the branch', there);
    const made = await ask('POST', 'git/refs', { ref: `refs/heads/${branch}`, sha: commit });
    // Another run may have made it in the meantime.
    if (!made.ok && made.status !== 422) throw refused('a new branch', made);
  }

  async function read(file) {
    const found = await ask('GET', `contents/${file}?ref=${branch}`);
    if (found.status === 404) return { text: '', version: undefined };
    if (!found.ok) throw refused(`a look at ${file}`, found);
    return { text: Buffer.from(found.body.content, 'base64').toString('utf8'), version: found.body.sha };
  }

  return {
    read: async (file) => linesOf((await read(file)).text),

    // Adds a line. allow gets the lines there are, and throws to prevent it.
    async add(file, header, line, allow = async () => {}) {
      await openBranch();
      for (let left = TRIES; left > 0; left -= 1) {
        const { text, version } = await read(file);
        // An answer that got lost on its way can have been a yes.
        if (text.split('\n').includes(line)) return;
        await allow(linesOf(text));
        const put = await ask('PUT', `contents/${file}`, {
          branch, message: `${file}: ${line}`, content: Buffer.from(`${text || `${header}\n`}${line}\n`).toString('base64'), ...(version && { sha: version }),
        }).catch((error) => ({ ok: false, status: 409, body: { message: error.message } }));
        if (put.ok) return;
        if (![409, 422].includes(put.status) && put.status < 500) throw refused(`a new line in ${file}`, put);
        await pause(pauseMs * (1 + Math.random()));
      }
      throw new Error(`${file} could not be written in ${TRIES} tries`);
    },
  };
}

const cents = (usd) => Math.ceil(usd * 100 - 1e-6);

// What everything can have cost by now, in dollars. mostPerRun is for runs that
// never said what they spent.
export function spentSoFar(started, spent, mostPerRun) {
  const known = new Map(spent.map(([run, usd]) => [run, cents(Number(usd))]));
  return started.reduce((sum, [run]) => sum + (known.get(run) ?? cents(mostPerRun)), 0) / 100;
}

export class NotStarted extends Error {}

// Puts the run on the list, or throws NotStarted. A run starts once and never
// again under the same number.
export async function startRun(record, { run, rehearsal, at, mostPerRun, totalCapUsd }) {
  const file = (kind, of = run) => fileFor(kind, { run: of, rehearsal });
  await record.add(file('started'), HEADERS.started, `${run},${at}`, async (lines) => {
    if (lines.some(([id]) => id === run)) throw new NotStarted(`${run} has been started before`);
    // The pilot's money counts too, so the other list is read as well.
    const other = run.startsWith('pilot-') ? '1-001' : 'pilot-001';
    const started = [...lines, ...await record.read(file('started', other))];
    const spent = [...await record.read(file('spent')), ...await record.read(file('spent', other))];
    if (cents(spentSoFar([...started, [run]], spent, mostPerRun)) > cents(totalCapUsd)) throw new NotStarted(`${run} did not start, because the benchmark could then pass its spending limit`);
  });
}

export const endRun = (record, { run, rehearsal, usdMax }) => record.add(fileFor('spent', { run, rehearsal }), HEADERS.spent, `${run},${(cents(usdMax) / 100).toFixed(2)}`);
