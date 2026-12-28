// The cap on a whole batch. Every run is a job of its own on its own machine, so
// before it starts, a job adds up what the batch can have cost by now: the
// dollars of each finished run, and a full run's cap for each one that is still
// going or never said what it spent. Two jobs that start at the same moment
// both count each other, so together they can't pass the cap.
const spendName = /^spend-(.+)-(\d+)-cents$/;
export const spendArtifact = (run, usdMax) => `spend-${run}-${Math.ceil(usdMax * 100)}-cents`;

const toCents = (usd) => Math.round(usd * 100);

// jobs: [{run, started}] of this batch. artifacts: their names. Sums are in
// whole cents, so they come out exact.
export function mayStart({ run, jobs, artifacts, runCapUsd, batchCapUsd }) {
  const spent = new Map(artifacts.map((name) => name.match(spendName)).filter(Boolean).map(([, id, cents]) => [id, Number(cents)]));
  const started = new Set([run, ...jobs.filter((job) => job.started).map((job) => job.run)]);
  const total = [...started].reduce((sum, id) => sum + (spent.get(id) ?? toCents(runCapUsd)), 0);
  return { ok: total <= toCents(batchCapUsd), usd: total / 100 };
}

// Reads the batch from GitHub. A job is named after its run.
export async function readBatch({ api, repository, runId, token }) {
  const list = async (what) => {
    const all = [];
    for (let page = 1; ; page += 1) {
      const response = await fetch(`${api}/repos/${repository}/actions/runs/${runId}/${what}?per_page=100&page=${page}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } });
      if (!response.ok) throw new Error(`GitHub answered ${response.status} when asked for this batch's ${what}`);
      const items = (await response.json())[what];
      all.push(...items);
      if (items.length < 100) return all;
    }
  };
  // Jobs first: a run that ends in between then counts twice at most, as its
  // dollars, never as nothing.
  const jobs = (await list('jobs')).map(({ name, status }) => ({ run: name.match(/^run \((.+)\)$/)?.[1], started: ['in_progress', 'completed'].includes(status) })).filter((job) => job.run);
  return { jobs, artifacts: (await list('artifacts')).map((a) => a.name) };
}
