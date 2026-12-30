// Whether a wake's outcome means its seat read the digest it carried: a post,
// an ack, a plain decline, or a reply the server reduced to silence.
// `silent_or_empty` is what agentMessageService returns for an intentional
// NO_REPLY (a suppressed runtime failure is `runtime_*_suppressed` instead), so
// it is the seat's decision, not a refusal. Treating it as unread left a
// silent seat's digest pending, and the hourly unread-digest wake re-woke it to
// be silent again. A turn that printed nothing acks as
// `empty-output`, which is not a read: that is what a silently failing seat
// sends every turn, and reading on it would drain a backlog nobody saw
// (#2753).
export const digestConsumedBy = (outcome?: string, reason?: string): boolean => outcome === 'posted'
  || outcome === 'acknowledged'
  || (outcome === 'no_action' && (!reason || reason === 'silent_or_empty'));

/**
 * Whether the agent got through a wake: it was acked, and the outcome says the
 * agent read it. A failed, expired or unfinished run saw nothing, and neither
 * did one the server stopped before the model ran (a spend cap). An ack with no
 * outcome comes from an older client and counts.
 */
export const wakeWorked = (
  { status, outcome, reason }: { status?: string | null; outcome?: string | null; reason?: string | null },
): boolean => status === 'acked' && (!outcome || digestConsumedBy(outcome, reason || undefined));
