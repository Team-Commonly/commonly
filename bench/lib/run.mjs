// One run: one task, one arm, one try. Four steps in every arm: set up, start
// the agents, collect the result, tear down. Scoring comes after, on the
// collected change alone (scoreRun in grade.mjs).
//
// The clock starts at the first prompt, after setup. It stops at the last push
// to main, once every agent has stopped. The two checkouts are containers on
// one machine. They share no disk, but they are not two real computers.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gatherTools, makeDir, openNetwork, openRemote, openWorkspace } from './box.mjs';
import { watchMachine } from './machine.mjs';
import { REPLY_AFTER_MS, watchMailboxes } from './owner.mjs';
import { workInTurn, workTogether } from './schedule.mjs';
import { toolsFor } from './task.mjs';

const TEST_TIMEOUT_S = 1800;
// An agent the hook has sent back this often in one turn is let go.
const MAX_BLOCKS = 8;

const now = () => new Date().toISOString();
const minutes = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 600) / 100;

const hookLog = (file) => {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  } catch (error) {
    // The agent never got as far as finishing, which is itself worth knowing.
    if (error.code === 'ENOENT') return [];
    throw error;
  }
};

// Puts what a stopped agent leaves behind on main, the same way in every arm.
async function handIn(seat) {
  const { box } = seat;
  const left = (await box.mustExec('git status --porcelain')).trimEnd();
  seat.leftover_files = left ? left.split('\n').length : 0;
  if (left) await box.mustExec('git add -A && git commit -q --no-verify -m "Left uncommitted when the agent stopped"');
  await box.mustExec('git fetch -q origin main');
  const landed = await box.exec('git merge-base --is-ancestor HEAD origin/main');
  if (landed.code === 0) return;
  seat.pushed_by_runner = true;
  const merge = await box.exec('git merge -q --no-edit origin/main');
  if (merge.code !== 0) {
    seat.hand_in_conflict = true;
    return;
  }
  await box.mustExec('git push -q origin HEAD:main');
}

export async function runTask({ task, image, arm, n, agents, work, limitMin = task.time_limit_min, askAfterMs = REPLY_AFTER_MS, log = () => {} }) {
  const id = `bench-${process.pid}`;
  const tools = toolsFor(n);
  const about = {
    task: task.id,
    arm: arm.id,
    setting: 'separate clones in two containers on one machine, not two real computers',
    n,
    tool_order: tools,
    model: agents.model,
    ...(agents.label && { label: agents.label }),
  };
  const opened = [];
  const open = async (thing) => { const it = await thing; opened.push(it); return it; };
  const setupStarted = now();
  try {
    const network = await open(openNetwork(id));
    const remote = await open(openRemote(task, { image, network, name: `${id}-remote` }));
    const bin = gatherTools(join(work, 'bin'), ['land.mjs', 'ask-owner.mjs', ...(arm.notes ? ['notes.mjs'] : []), ...agents.files]);
    const names = ['owner-1', 'owner-2'].slice(0, arm.agents);
    let layer = null;
    if (arm.layer) {
      try {
        layer = await open(arm.layer.setUp({ network, seats: names, requests: task.requests, work }));
      } catch (error) {
        // The layer was ready to run and didn't start. That is its own fault,
        // so the run counts, as a failure that took all the time there was.
        writeFileSync(join(work, 'change.patch'), '');
        return { ...about, layer_did_not_start: error.message, setup_min: minutes(setupStarted, now()), minutes: limitMin, time_limit_reached: false, restarts: 0, agents: [], questions: [] };
      }
    }
    const seats = [];
    for (const [i, name] of names.entries()) {
      const folder = makeDir(join(work, name));
      makeDir(join(folder, 'mail'));
      const box = await open(openWorkspace(task, {
        image, network, remote, name, box: `${id}-${name}`, tools: bin, folder, mounts: layer?.mounts, commands: ['ask-owner', ...(arm.notes ? ['notes'] : [])],
      }));
      seats.push({ i, name, folder, box, tool: tools[`owner_${i + 1}`], turns: [], restarts: 0, limit_reached: 0, leftover_files: 0, pushed_by_runner: false, hand_in_conflict: false });
    }

    const owner = watchMailboxes(Object.fromEntries(seats.map((s) => [s.name, join(s.folder, 'mail')])), askAfterMs);
    opened.push({ close: owner.stop });
    const readNotes = async () => {
      if (!arm.notes || !(await remote.tips()).notes) return [];
      // Each line reads "- <time> <name>: <text>".
      return (await remote.notes()).split('\n').filter(Boolean).map((line) => ({ from: line.split(' ')[2]?.replace(/:$/, ''), text: line }));
    };
    // A layer that breaks during a run is that arm's own fault. The run goes on
    // without it and is scored like any other.
    const layerFaults = [];
    let lastHeard = [];
    const readLayer = async () => {
      try {
        lastHeard = await layer.messages();
      } catch (error) {
        layerFaults.push({ at: now(), error: error.message });
      }
      return lastHeard;
    };
    // Everything the agents have told each other so far, by where they said it.
    const readTalk = async () => ({ 'the notes file': await readNotes(), ...(layer && { [layer.name]: await readLayer() }) });

    const machine = watchMachine(work);
    opened.push({ close: machine.stop });
    const startedAt = now();
    const deadline = Date.parse(startedAt) + limitMin * 60_000;
    const outOfTime = () => Date.now() >= deadline;

    async function start(seat, news) {
      // Owner 2 of a_then_b was set up before owner 1's work existed. For
      // everyone else main hasn't moved yet, and this does nothing.
      if (!news) await seat.box.mustExec('git fetch -q origin main && git merge -q --ff-only origin/main');
      const turn = { started_at: now(), restart: news !== null };
      seat.turns.push(turn);
      const hookFile = `turn-${seat.turns.length}-hook.jsonl`;
      writeFileSync(join(seat.folder, 'hook.json'), JSON.stringify({
        repo: '/app', log: `/bench/${seat.name}/${hookFile}`, test_cmd: task.test_cmd, test_timeout_s: TEST_TIMEOUT_S, max_blocks: MAX_BLOCKS,
      }));
      const result = await agents.turn(seat.box, { seat: seat.i, agents: arm.agents, arm, news, tool: seat.tool, servers: layer?.servers[seat.name], layerScript: layer?.script[seat.name], timeoutMs: Math.max(deadline - Date.now(), 1) });
      Object.assign(turn, { stopped_at: now(), exit: result.exit, timed_out: result.timedOut });
      writeFileSync(join(seat.folder, `turn-${seat.turns.length}.log`), result.log);
      turn.hook = hookLog(join(seat.folder, hookFile)).map(({ at, result: outcome, why }) => ({ at, result: outcome, ...(why && { why }) }));
      seat.checkedMain = null;
      if (!outOfTime()) seat.heard = Object.fromEntries(Object.entries(await readTalk()).map(([place, lines]) => [place, lines.length]));
      log(`${seat.name} turn ${seat.turns.length}: exit ${result.exit}, ${turn.hook.at(-1)?.result ?? 'never reached the finish check'}`);
    }

    async function newsFor(seat) {
      const news = [];
      const { main } = await remote.tips();
      if (main !== seat.checkedMain) {
        seat.checkedMain = main;
        const commits = (await seat.box.mustExec('git fetch -q origin main && git log --oneline --max-count=20 HEAD..origin/main')).trim();
        if (commits) news.push(`Commits on main that you don't have yet:\n${commits}`);
      }
      for (const [place, lines] of Object.entries(await readTalk())) {
        // An agent's own line never wakes it.
        const fresh = lines.slice(seat.heard[place]).filter((line) => line.from !== seat.name);
        seat.heard[place] = lines.length;
        if (fresh.length > 0) news.push(`New in ${place}:\n${fresh.map((line) => `${line.from}: ${line.text}`).join('\n')}`);
      }
      return news;
    }

    const schedule = arm.order === 'in_turn' ? workInTurn : workTogether;
    await schedule(seats, { start, newsFor, handIn, outOfTime });
    const stoppedAt = now();
    const timedOut = outOfTime();
    const push = await remote.lastPush();
    writeFileSync(join(work, 'change.patch'), await remote.change());

    return {
      ...about,
      ...(layer && { layer_version: layer.version, layer_faults: layerFaults }),
      machine: machine.stop(),
      setup_min: minutes(setupStarted, startedAt),
      started_at: startedAt,
      stopped_at: stoppedAt,
      last_push_at: push?.at ?? null,
      // A run that ran out of time is charged all of it. One that never pushed
      // is charged until its agents stopped.
      minutes: timedOut ? limitMin : minutes(startedAt, push?.at ?? stoppedAt),
      time_limit_reached: timedOut,
      restarts: seats.reduce((sum, s) => sum + s.restarts, 0),
      agents: seats.map((s) => ({
        name: s.name,
        tool: s.tool,
        restarts: s.restarts,
        restart_limit_reached: s.limit_reached,
        leftover_files: s.leftover_files,
        pushed_by_runner: s.pushed_by_runner,
        hand_in_conflict: s.hand_in_conflict,
        changed_before_start: s.box.dirty,
        usage: agents.usage(s.name),
        turns: s.turns,
      })),
      questions: owner.asked,
    };
  } finally {
    for (const thing of opened.reverse()) await thing.close();
  }
}
