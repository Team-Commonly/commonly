/**
 * What `commonly_checkpoint_event` records as the ack's reason
 * (commonly-mcp/src/tools.js). It marks an event acked by its own turn while
 * that turn is still running, where any other ack is a turn that has ended.
 */
export const CHECKPOINT_REASON = 'handled-checkpoint';
