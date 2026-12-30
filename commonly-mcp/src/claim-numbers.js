/**
 * F848: the numbers of the claims this running copy of the agent has won.
 *
 * Each claim that is won gives the task a higher number, and the holder's writes
 * carry it, so a copy that lost the task can't change it. The model never handles
 * the number: the claim's answer returns it, and it's kept here.
 *
 * A wrapper starts this server anew for each turn. It gives its copies an id
 * (`COMMONLY_COPY_ID`), and the server is asked for the numbers that id won. Some
 * writes ask again, because somebody may have had the task since.
 *
 * After a refusal the number is still sent. Without it, a copy that lost the task
 * could pass for the agent itself. For the same reason a write that has none changes
 * nothing while the server can't say which numbers there are.
 */
import { HttpError, request } from './client.js';

export const COPY_HEADER = 'X-Commonly-Copy';

// The server takes a pod's id in either case, and answers with it in lower case.
const keyOf = (podId, taskId) => `${String(podId).toLowerCase()}/${taskId}`;

/** A server from before numbers takes the list's name for a pod's id. */
const isOlderServer = ({ status, body }) => [400, 404].includes(status)
  || (status === 500 && body?.error === 'Failed to list tasks');

export const createClaimNumbers = (config) => {
  /**
   * key → { number, over, asOf }: `over` is 'own' once this claim ended, and 'later' if
   * somebody had the task after it. `asOf` says what was learned last, since answers can
   * arrive out of order. A list is only as new as the moment it was asked for.
   */
  const known = new Map();
  let clock = 0;
  const tick = () => {
    clock += 1;
    return clock;
  };
  let asked = config.copy ? null : Promise.resolve();

  /** Resolves to the error if the server couldn't say. The next write asks again. */
  const ask = async () => {
    const asOf = tick();
    try {
      const { claims = [] } = await request(config, {
        method: 'GET', path: '/api/v1/tasks/claim-numbers', headers: { [COPY_HEADER]: config.copy },
      });
      for (const { podId, taskId, claimNumber, over } of claims) {
        const key = keyOf(podId, taskId);
        const mine = known.get(key);
        // A claim may have been won, or have ended, while the list was on its way.
        const isOld = mine && (mine.number > claimNumber || (mine.number === claimNumber && mine.asOf > asOf));
        if (!isOld) known.set(key, { number: claimNumber, over, asOf });
      }
    } catch (error) {
      if (!isOlderServer(error)) {
        asked = null;
        return error;
      }
    }
    return null;
  };

  const find = async (podId, taskId) => {
    asked ??= ask();
    const failure = await asked;
    return { mine: known.get(keyOf(podId, taskId)), failure };
  };

  return {
    /** What a claim says about numbers, and as which copy. */
    async forClaim(podId, taskId) {
      const { mine } = await find(podId, taskId);
      return {
        headers: config.copy ? { [COPY_HEADER]: config.copy } : {},
        // A promise to send the number from now on. Without a copy id the next
        // process couldn't find it, and would be locked out of its own claim.
        fields: { ...(config.copy ? { claimNumbers: true } : {}), ...(mine ? { claimNumber: mine.number } : {}) },
      };
    },

    /**
     * The number for a write that the holder makes. Some writes need no claim: once
     * this one is over in one of the ways in `freeAfter`, they go without its number.
     * `isNote`: it changes nothing on the task.
     */
    async forWrite(podId, taskId, { freeAfter = [], isNote = false } = {}) {
      const isFree = (claim) => freeAfter.includes(claim?.over);
      const isFresh = !asked;
      let { mine, failure } = await find(podId, taskId);
      // Somebody may have had the task since this copy last heard of its claim.
      const isOldNews = isFree(mine) || (mine && freeAfter.includes('later'));
      if (isOldNews && config.copy && !isFresh && !isNote) {
        asked = null;
        ({ mine, failure } = await find(podId, taskId));
      }
      if (failure && (!mine || isFree(mine)) && !isNote) {
        const why = failure.body?.error || failure.message;
        throw new Error(`Nothing was changed: the server couldn't say whether ${taskId} is still yours (${why}). Try again.`, { cause: failure });
      }
      return mine && !isFree(mine) ? { claimNumber: mine.number } : {};
    },

    won(podId, taskId, claimNumber) {
      const mine = known.get(keyOf(podId, taskId));
      // The answer may come late: this copy has given the task back since, or claimed it again.
      const isOld = mine && (mine.number > claimNumber || (mine.number === claimNumber && mine.over));
      if (claimNumber && !isOld) known.set(keyOf(podId, taskId), { number: claimNumber, asOf: tick() });
    },

    /** Something may have happened to a claim that only the server can tell. */
    askAgain() {
      if (config.copy) asked = null;
    },

    /** A claim failed. If its answer got lost, it may have been won, so ask again. */
    lost(podId, taskId, error) {
      if (!config.copy || (error instanceof HttpError && error.status < 500)) return;
      // It has a new number then, unless it renewed a claim that this copy still has.
      if (known.get(keyOf(podId, taskId))?.over) known.delete(keyOf(podId, taskId));
      asked = null;
    },

    /** This server's own write ended the claim with this number, as the answer has it. */
    ended(podId, taskId, claimNumber) {
      const mine = known.get(keyOf(podId, taskId));
      if (mine?.number === claimNumber) Object.assign(mine, { over: mine.over ?? 'own', asOf: tick() });
    },
  };
};
