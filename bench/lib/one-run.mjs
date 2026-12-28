// One run from an empty folder to a scored record, for every kind of agent.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getArm } from '../arms/index.mjs';
import { DownloadFailed, makeDir, prepareImage } from './box.mjs';
import { makeGrader, scoreRun } from './grade.mjs';
import { runTask } from './run.mjs';
import { fetchUpstream } from './upstream.mjs';

// makeAgents gets the reference solution, which only agents without a model
// use. run says which run this is. Everything that can fail to download comes
// before the run itself.
export async function oneRun({ task, run, work, makeAgents, limitMin, askAfterMs, log = () => {} }) {
  makeDir(work);
  const record = { ...run, runner_commit: process.env.GITHUB_SHA ?? null };
  try {
    const arm = getArm(run.arm);
    const upstream = await fetchUpstream(task.source, makeDir(join(work, 'upstream')));
    const grader = makeGrader(task, upstream, work);
    const image = await prepareImage(task);
    await grader.prepare();
    await arm.layer?.prepare?.({ work });
    const agents = await makeAgents(() => grader.reference());
    Object.assign(record, await runTask({ task, upstream, image, arm, setting: run.setting, n: run.n, agents, work, limitMin, askAfterMs, log }));
    record.result = await scoreRun(record, readFileSync(join(work, 'change.patch'), 'utf8'), grader);
  } catch (error) {
    if (error instanceof DownloadFailed) Object.assign(record, { lost: 'image_download', lost_detail: error.message, restarts: 0, agents: [], usd: 0, usd_max: 0 });
    // Nothing an arm does can end up here, so this run has no result until the
    // runner is mended.
    else record.error = error.stack;
  }
  writeFileSync(join(work, 'record.json'), JSON.stringify(record, null, 2));
  return record;
}
