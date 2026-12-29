/**
 * Whether storing an event failed because the agent already has one for this owed
 * wake: one event per agent may carry each key (the `owed_wake_once` index).
 */
export const isAlreadyTold = (err: unknown): boolean => {
  const duplicate = err as { code?: number; message?: string };
  return duplicate.code === 11000 && Boolean(duplicate.message?.includes('owed_wake_once'));
};
