// Who works when. Knows nothing about containers or tools, so its rules can be
// tested on their own:
//
//   - in "together", all agents start at once;
//   - a stopped agent starts again when there is something new for it, and one
//     restart hands over everything new since it stopped;
//   - after MAX_RESTARTS it stays stopped, and each time that costs it news is
//     counted;
//   - in "in_turn", an agent's finish starts the next one, and nobody restarts.
//
// A seat is one agent's place in the run. The caller supplies:
//   start(seat, news)  runs one turn; news is null the first time
//   newsFor(seat)      everything new for a stopped seat, each thing only once
//   handIn(seat)       puts a stopped seat's work on main
//   outOfTime()        true once the run's time is up
export const MAX_RESTARTS = 2;

const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

export async function workTogether(seats, { start, newsFor, handIn, outOfTime, pollMs = 2000 }) {
  const running = new Map();
  const go = (seat, news) => running.set(seat, start(seat, news).finally(() => running.delete(seat)));
  for (const seat of seats) go(seat, null);
  for (;;) {
    await Promise.race([...running.values(), pause(pollMs)]);
    if (outOfTime()) {
      await Promise.all(running.values());
      return;
    }
    // Work that lands while this loop looks around must get one more look, so
    // only a round that began with everyone stopped can be the last.
    const quiet = running.size === 0;
    for (const seat of seats) {
      if (running.has(seat)) continue;
      const news = await newsFor(seat);
      if (news.length === 0) continue;
      if (seat.restarts === MAX_RESTARTS) seat.limit_reached += 1;
      else {
        seat.restarts += 1;
        go(seat, news);
      }
    }
    if (quiet && running.size === 0) break;
  }
  for (const seat of seats) await handIn(seat);
}

export async function workInTurn(seats, { start, handIn, outOfTime }) {
  for (const seat of seats) {
    await start(seat, null);
    if (outOfTime()) return;
    await handIn(seat);
  }
}
