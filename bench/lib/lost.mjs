// Decides which runs are lost, and so get repeated. It decides alone, before
// anything is graded, and only from logs that the runner and GitHub wrote. It
// never sees an arm, a change, a test or a grade. There are three reasons, and
// none is something an arm can cause:
//
//   image_download       something the run needs could not be downloaded
//   model_service_error  an agent stopped with an error, and the last thing it
//                        heard from the model service was a fault of the service
//   host_crash           GitHub says that the machine went away
//
// Everything else that goes wrong counts, a fault in Commonly or Concord too.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

// Turned away, overloaded, broken or out of credit. Not a call the service
// found wrong, and not one that our own proxy refused.
const TURNED_AWAY = [401, 402, 403, 408, 429];
const serviceFault = (call) => !call.refused && (call.status === null || TURNED_AWAY.includes(call.status) || call.status >= 500 || Boolean(call.broke_off) || /credit balance is too low/i.test(call.error ?? ''));

const endOf = ({ at, ms = 0 }) => Date.parse(at) + ms;

// turn is a turn_ended line of the runner's log, calls are the proxy's log.
export function endedByService(turn, calls) {
  if (turn.exit === 0 || turn.timed_out) return false;
  const last = calls.filter((call) => call.agent === turn.agent && endOf(call) <= Date.parse(turn.at)).sort((a, b) => endOf(a) - endOf(b)).at(-1);
  return last !== undefined && serviceFault(last);
}

// work is the run's folder. Null means that the run counts.
export function whyLost(work) {
  const events = read(join(work, 'runner.jsonl'));
  if (events.some(({ event }) => event === 'download_failed')) return 'image_download';
  const calls = read(join(work, 'model-calls.jsonl'));
  return events.some((line) => line.event === 'turn_ended' && endedByService(line, calls)) ? 'model_service_error' : null;
}

// What GitHub writes on a job whose machine went away.
const MACHINE_GONE = /lost communication with the server|received a shutdown signal/;

// jobs: [{run, messages}], one per run. A run that could still seal its results
// was not cut short, whatever its job says.
export const crashedRuns = (jobs, sealed) => jobs.filter((job) => !sealed.includes(job.run) && job.messages.some((text) => MACHINE_GONE.test(text))).map((job) => job.run);
