// One run: one task, one arm, one try. Four steps in every arm: set up, start
// the agents, collect the result, tear down. Scoring comes after, on the
// collected change alone (scoreRun in grade.mjs), and only if the run isn't lost
// (lost.mjs).
//
// The clock starts at the first prompt, after setup. It stops at the last push
// to main, once every agent has stopped.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gatherTools, makeDir, openDisk, openNetwork, openRemote, openWorkspace } from './box.mjs';
import { watchMachine } from './machine.mjs';
import { whyLost } from './lost.mjs';
import { REPLY_AFTER_MS, watchMailboxes } from './owner.mjs';
import { promptFor, restartPrompt } from './prompt.mjs';
import { workInTurn, workTogether } from './schedule.mjs';
import { whatWasOpen } from './stuck.mjs';
import { toolsFor } from './task.mjs';

// Every record says in plain words what its setting was.
export const SETTINGS = {
  separate_clones: 'separate clones in two containers that share no disk. They are on one computer, not two.',
  one_machine: 'two worktrees of one repository on one disk, in two containers that see each other\'s processes.',
};

const TEST_TIMEOUT_S = 1800;
// On one disk an agent can be moving origin/main at the same moment. Git then
// refuses one of the two, and the next try works.
const FETCH_MAIN = 'n=0; until git fetch -q origin main; do n=$((n+1)); [ $n -lt 5 ] || exit 1; sleep 1; done';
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
  await box.mustExec(FETCH_MAIN);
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

// note writes a line in the runner's log.
export async function runTask({ task, upstream, image, arm, setting = 'separate_clones', n, agents, work, limitMin = task.time_limit_min, askAfterMs = REPLY_AFTER_MS, note, log = () => {} }) {
  if (!arm.settings.includes(setting)) throw new Error(`the ${arm.id} arm does not run in the setting ${setting}`);
  const id = `bench-${process.pid}`;
  const tools = toolsFor(n);
  const about = {
    task: task.id,
    arm: arm.id,
    setting,
    setting_means: SETTINGS[setting],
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
    const seats = names.map((name, i) => ({
      i, name, tool: tools[`owner_${i + 1}`], folder: makeDir(join(work, name)), turns: [], restarts: 0, limit_reached: 0, leftover_files: 0, pushed_by_runner: false, hand_in_conflict: false,
    }));
    const crew = await open(agents.open({ network, seats, arm, work }));
    const spent = () => {
      const usage = Object.fromEntries(names.map((name) => [name, crew.usageOf(name)]));
      // Scripted agents have no usage, and then the cost is unknown, not zero.
      const sum = (kind) => (names.some((name) => usage[name] === null) ? null : names.reduce((all, name) => all + usage[name][kind], 0));
      return { usage, usd: sum('usd'), usd_max: sum('usd_max') };
    };
    // The layer was ready to run and didn't start. That is its own fault, so
    // the run counts, as a failure that took all the time there was.
    const didNotStart = (error) => {
      writeFileSync(join(work, 'change.patch'), '');
      const { usd, usd_max } = spent();
      return { ...about, ...crew.about, layer_did_not_start: error.message, setup_min: minutes(setupStarted, now()), minutes: limitMin, time_limit_reached: false, cap_reached: false, usd, usd_max, restarts: 0, agents: [], questions: [] };
    };

    let layer = null;
    if (arm.layer) {
      try {
        layer = await open(arm.layer.setUp({ id, network, seats: seats.map(({ name, tool }) => ({ name, tool })), requests: task.requests, work }));
      } catch (error) {
        return didNotStart(error);
      }
    }
    const disk = setting === 'one_machine' ? await open(openDisk(`${id}-disk`)) : null;
    const commands = { 'ask-owner': '/bench/bin/ask-owner.mjs', ...(arm.notes && { notes: '/bench/bin/notes.mjs' }), ...layer?.commands };
    for (const seat of seats) {
      const { i, name, folder } = seat;
      makeDir(join(folder, 'mail'));
      const env = await crew.equip(seat, { servers: layer?.servers[name], configure: layer?.configure });
      seat.box = await open(openWorkspace(task, {
        image, network, remote, name, box: `${id}-${name}`, tools: bin, folder, disk, processesOf: disk && i > 0 ? seats[0].box.name : null, mounts: [...crew.mounts, ...(layer?.mounts ?? [])], env: { ...layer?.env?.[name], ...env }, commands,
      }));
    }

    if (layer?.begin) {
      try {
        await layer.begin(seats[0].box);
      } catch (error) {
        return didNotStart(error);
      }
    }

    const owner = watchMailboxes(Object.fromEntries(seats.map((s) => [s.name, join(s.folder, 'mail')])), askAfterMs);
    opened.push({ close: owner.stop });
    const readNotes = async () => {
      if (!arm.notes || !(await remote.tips()).notes) return [];
      // Each line reads "- <time> <name>: <text>".
      return (await remote.notes()).split('\n').filter(Boolean).map((line) => ({ at: line.split(' ')[1], from: line.split(' ')[2]?.replace(/:$/, ''), text: line }));
    };
    // A layer that breaks during a run is that arm's own fault. The run goes on
    // without it and is scored like any other.
    const layerFaults = [];
    const askLayer = async (question, otherwise) => {
      try {
        return await question();
      } catch (error) {
        layerFaults.push({ at: now(), error: error.message });
        return otherwise;
      }
    };
    let lastHeard = [];
    const readLayer = async () => {
      lastHeard = await askLayer(() => layer.messages(seats[0].box), lastHeard);
      return lastHeard;
    };
    // Everything the agents have told each other so far, by where they said it.
    const readTalk = async () => ({ 'the notes file': await readNotes(), ...(layer && { [layer.name]: await readLayer() }) });

    const machine = watchMachine(work);
    opened.push({ close: machine.stop });
    const startedAt = now();
    const deadline = Date.parse(startedAt) + limitMin * 60_000;
    const outOfTime = () => Date.now() >= deadline;
    let lost = null;
    const isOver = () => outOfTime() || crew.capReached() || lost !== null;

    async function start(seat, news) {
      // Owner 2 of a_then_b was set up before owner 1's work existed. For
      // everyone else main hasn't moved yet, and this does nothing.
      if (!news) await seat.box.mustExec(`${FETCH_MAIN}; git merge -q --ff-only origin/main`);
      const turn = { started_at: now(), restart: news !== null };
      seat.turns.push(turn);
      const hookFile = `turn-${seat.turns.length}-hook.jsonl`;
      writeFileSync(join(seat.folder, 'hook.json'), JSON.stringify({
        repo: '/app', log: `/bench/${seat.name}/${hookFile}`, test_cmd: task.test_cmd, test_timeout_s: TEST_TIMEOUT_S, max_blocks: MAX_BLOCKS,
      }));
      const prompt = news ? restartPrompt(news) : promptFor({ task, upstream, arm, seat: seat.i, layerBrief: layer?.brief[seat.name] });
      writeFileSync(join(seat.folder, `turn-${seat.turns.length}-prompt.md`), prompt);
      const result = await crew.turn(seat.box, { ...seat, prompt, news, servers: layer?.servers[seat.name] ?? {}, layerScript: layer?.script[seat.name], timeoutMs: Math.max(deadline - Date.now(), 1) });
      note('turn_ended', { agent: seat.name, exit: result.exit, timed_out: result.timedOut });
      lost = whyLost(work);
      Object.assign(turn, { stopped_at: now(), exit: result.exit, timed_out: result.timedOut });
      writeFileSync(join(seat.folder, `turn-${seat.turns.length}.log`), result.log);
      turn.hook = hookLog(join(seat.folder, hookFile)).map(({ at, result: outcome, why }) => ({ at, result: outcome, ...(why && { why }) }));
      seat.checkedMain = null;
      if (!isOver()) seat.heard = Object.fromEntries(Object.entries(await readTalk()).map(([place, lines]) => [place, lines.length]));
      log(`${seat.name} turn ${seat.turns.length}: exit ${result.exit}, ${turn.hook.at(-1)?.result ?? 'never reached the finish check'}`);
    }

    async function newsFor(seat) {
      const news = [];
      const { main } = await remote.tips();
      if (main !== seat.checkedMain) {
        seat.checkedMain = main;
        const commits = (await seat.box.mustExec(`${FETCH_MAIN}; git log --oneline --max-count=20 HEAD..origin/main`)).trim();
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
    await schedule(seats, { start, newsFor, handIn, isOver });
    const stoppedAt = now();
    const timedOut = outOfTime();
    const push = await remote.lastPush();
    writeFileSync(join(work, 'change.patch'), await remote.change());
    const talk = await readTalk();
    writeFileSync(join(work, 'talk.json'), JSON.stringify(talk, null, 2));
    // Null means that nobody knows, an empty list that nothing was open.
    const claims = layer?.openClaims ? await askLayer(layer.openClaims, null) : [];
    // Stops whatever is still running in there. What the tools wrote belongs to
    // root, and the runner has to read it. The last counts come in after that.
    for (const seat of seats) await seat.box.exec('chmod -R a+rwX "/bench/$BENCH_AGENT"');
    for (const seat of seats) await seat.box.close();
    await crew.close();
    const { usage, usd, usd_max } = spent();
    const capped = crew.capReached();

    return {
      ...about,
      ...crew.about,
      ...(layer && { layer_version: layer.version, layer_faults: layerFaults }),
      machine: machine.stop(),
      setup_min: minutes(setupStarted, startedAt),
      started_at: startedAt,
      stopped_at: stoppedAt,
      last_push_at: push?.at ?? null,
      // A run that ran out of time or money, or never got anything onto main, is
      // charged all the time there was.
      minutes: timedOut || capped || !push ? limitMin : minutes(startedAt, push.at),
      time_limit_reached: timedOut,
      cap_reached: capped,
      usd,
      usd_max,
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
        usage: usage[s.name],
        turns: s.turns,
      })),
      questions: owner.asked,
      at_the_end: whatWasOpen({ work, agents: seats, talk, claims }),
    };
  } finally {
    for (const thing of opened.reverse()) await thing.close();
  }
}
