const express = require('express');
const auth = require('../../middleware/auth');
const adminAuth = require('../../middleware/adminAuth');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');

const router = express.Router();

const toPositiveInt = (value: any, fallback: any, { min = 1, max = 500 } = {}) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
};

// This page is the queue's state, never what is in it: a payload holds the
// message that woke the agent, and an error or an agent's reason for not
// answering is free text that can quote one, even in the shape of a code. Only
// the codes named here are shown; anything else only says that there was some.
const KNOWN_CODES = new Set([
  // The server's own endings (agentEventService, agentMessageService).
  'native-runtime-completed', 'native-no-turn', 'message_posted', 'unseen_messages', 'inline_post_failed',
  'silent_or_empty', 'heartbeat_housekeeping', 'heartbeat_diagnostic_suppressed', 'duplicate_urls',
  'duplicate_recent', 'consecutive_run_cap', 'cloud_agents_not_entitled', 'stranded', 'handled-checkpoint',
  // Why a hosted run failed (AgentRun.errorKind).
  'config', 'guardrail_blocked', 'llm_error', 'spend_cap', 'spend_cap_check_failed', 'timeout', 'token_cap',
  'tool_error', 'turn_cap', 'user_ceiling', 'unknown',
  // What the CLI acks with (cli/src/commands/agent.js, cli/src/lib/claim-outcome.js).
  'account-not-owner', 'cascade-cap', 'claim-held', 'claimed-work', 'comment-outside-pod', 'delivery-refused',
  'digest-read', 'duplicate-delivery', 'empty-output', 'host-cannot-confine-turn', 'no-prompt',
  'outsider_grant_mcp_unconfined', 'own-key-requires-scoped-spawn', 'provider-refused',
  'unconfined-pod-not-private', 'upstream-refused',
]);
const CODE_WITH_STATUS = /^(?:upstream-refused|spawn-credential-refused)-(?:\d{3}|unknown)$/;
const NATIVE_FAILURE = 'native runtime failed:';
const codeOnly = (value: unknown): string | null => {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  const coded = text.startsWith(NATIVE_FAILURE) ? text.slice(NATIVE_FAILURE.length) : text;
  const head = coded.split(':')[0].trim();
  return KNOWN_CODES.has(head) || CODE_WITH_STATUS.test(head) ? head : 'text_not_shown';
};
// What the server starts a heartbeat with (schedulerService,
// agentScheduleService, the admin list's button).
const HEARTBEAT_TRIGGERS = new Set(['scheduled-interval', 'startup', 'schedule', 'unread-digest', 'admin-manual']);
const knownTrigger = (value: unknown): string | null => {
  if (value == null || value === '') return null;
  return typeof value === 'string' && HEARTBEAT_TRIGGERS.has(value) ? value : 'text_not_shown';
};
const triggerOf = (event: any): string | null => (event.type === 'heartbeat' ? knownTrigger(event.payload?.trigger) : null);
// The agent names the message when it acks, so only an id's own shape is
// shown: a Postgres message's number, or a Mongo one's ObjectId.
const MESSAGE_ID = /^(?:\d{1,10}|[0-9a-f]{24})$/i;
const messageIdOf = (value: unknown): string | null => (MESSAGE_ID.test(String(value ?? '')) ? String(value) : null);
const deliveryOf = (event: any) => (event.delivery ? {
  outcome: event.delivery.outcome || null,
  reason: codeOnly(event.delivery.reason),
  messageId: messageIdOf(event.delivery.messageId),
  updatedAt: event.delivery.updatedAt || null,
} : null);

router.get('/', auth, adminAuth, async (req: any, res: any) => {
  try {
    const limitPending = toPositiveInt(req.query.limitPending, 100);
    const limitRecent = toPositiveInt(req.query.limitRecent, 100);
    const stalePendingMinutes = toPositiveInt(
      req.query.stalePendingMinutes,
      Number(process.env.AGENT_EVENT_STALE_PENDING_MINUTES || 30),
      { min: 1, max: 1440 },
    );
    const staleThreshold = new Date(Date.now() - stalePendingMinutes * 60 * 1000);

    const [
      statusCountsRaw,
      deliveredByOutcomeRaw,
      pendingByAgent,
      pendingEventsRaw,
      recentEventsRaw,
      failedByAgentRaw,
      failedEventsRaw,
      stalePendingCount,
      installations,
      lastHeartbeatByInstallation,
    ] = await Promise.all([
      AgentEvent.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      AgentEvent.aggregate([
        { $match: { status: 'delivered' } },
        {
          $group: {
            _id: { $ifNull: ['$delivery.outcome', 'acknowledged'] },
            count: { $sum: 1 },
          },
        },
      ]),
      AgentEvent.aggregate([
        { $match: { status: 'pending' } },
        {
          $group: {
            _id: {
              agentName: '$agentName',
              instanceId: '$instanceId',
            },
            count: { $sum: 1 },
            oldestCreatedAt: { $min: '$createdAt' },
            newestCreatedAt: { $max: '$createdAt' },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 50 },
      ]),
      AgentEvent.find({ status: 'pending' })
        .sort({ createdAt: 1 })
        .limit(limitPending)
        .lean(),
      AgentEvent.find({})
        .sort({ createdAt: -1 })
        .limit(limitRecent)
        .lean(),
      AgentEvent.aggregate([
        { $match: { status: 'failed' } },
        { $sort: { createdAt: 1 } },
        {
          $group: {
            _id: {
              agentName: '$agentName',
              instanceId: '$instanceId',
            },
            count: { $sum: 1 },
            oldestCreatedAt: { $min: '$createdAt' },
            newestCreatedAt: { $max: '$createdAt' },
            newestError: { $last: '$error' },
          },
        },
        { $sort: { count: -1, newestCreatedAt: -1 } },
        { $limit: 50 },
      ]),
      AgentEvent.find({ status: 'failed' })
        .sort({ createdAt: -1 })
        .limit(limitRecent)
        .lean(),
      AgentEvent.countDocuments({
        status: 'pending',
        createdAt: { $lt: staleThreshold },
      }),
      AgentInstallation.find({ status: 'active' })
        .select('agentName instanceId podId status config.heartbeat.everyMinutes')
        .lean(),
      AgentEvent.aggregate([
        { $match: { type: 'heartbeat' } },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: {
              agentName: '$agentName',
              instanceId: '$instanceId',
              podId: '$podId',
            },
            eventId: { $first: '$_id' },
            createdAt: { $first: '$createdAt' },
            deliveredAt: { $first: '$deliveredAt' },
            status: { $first: '$status' },
            trigger: { $first: '$payload.trigger' },
          },
        },
      ]),
    ]);

    const statusCounts = statusCountsRaw.reduce((acc: any, row: any) => {
      if (row?._id) acc[row._id] = row.count || 0;
      return acc;
    }, {});
    const deliveredByOutcome = deliveredByOutcomeRaw.reduce((acc: any, row: any) => {
      if (row?._id) acc[row._id] = row.count || 0;
      return acc;
    }, {});

    const pendingEvents = pendingEventsRaw.map((event: any) => ({
      id: String(event._id),
      agentName: event.agentName,
      instanceId: event.instanceId || 'default',
      podId: String(event.podId),
      type: event.type,
      status: event.status,
      attempts: event.attempts || 0,
      createdAt: event.createdAt,
      error: codeOnly(event.error),
    }));

    const recentEvents = recentEventsRaw.map((event: any) => ({
      id: String(event._id),
      agentName: event.agentName,
      instanceId: event.instanceId || 'default',
      podId: String(event.podId),
      type: event.type,
      status: event.status,
      attempts: event.attempts || 0,
      createdAt: event.createdAt,
      deliveredAt: event.deliveredAt || null,
      trigger: triggerOf(event),
      delivery: deliveryOf(event),
      error: codeOnly(event.error),
    }));

    const lastHeartbeatMap = new Map(
      lastHeartbeatByInstallation.map((row: any) => ([
        `${row?._id?.agentName || ''}:${row?._id?.instanceId || 'default'}:${row?._id?.podId || ''}`,
        row,
      ])),
    );

    const installationHeartbeatStatus = installations.map((installation: any) => {
      const key = `${installation.agentName}:${installation.instanceId || 'default'}:${installation.podId}`;
      const last = lastHeartbeatMap.get(key) as any;
      const everyMinutesRaw = Number(installation?.config?.heartbeat?.everyMinutes);
      const everyMinutes = Number.isFinite(everyMinutesRaw) && everyMinutesRaw > 0
        ? Math.min(1440, Math.max(1, Math.trunc(everyMinutesRaw)))
        : 60;
      return {
        agentName: installation.agentName,
        instanceId: installation.instanceId || 'default',
        podId: String(installation.podId),
        everyMinutes,
        lastHeartbeatEventId: last?.eventId ? String(last.eventId) : null,
        lastHeartbeatAt: last?.createdAt || null,
        lastHeartbeatDeliveredAt: last?.deliveredAt || null,
        lastHeartbeatStatus: last?.status || null,
        lastHeartbeatTrigger: knownTrigger(last?.trigger),
      };
    });

    res.json({
      generatedAt: new Date().toISOString(),
      queue: {
        total: (statusCounts.pending || 0) + (statusCounts.delivered || 0) + (statusCounts.failed || 0),
        pending: statusCounts.pending || 0,
        delivered: statusCounts.delivered || 0,
        deliveredByOutcome,
        failed: statusCounts.failed || 0,
        // F381: unclaimed pending events past the retention window, kept.
        // Not in `total`, which counts the live queue.
        expired: statusCounts.expired || 0,
        stalePendingMinutes,
        stalePendingCount,
      },
      pendingByAgent: pendingByAgent.map((row: any) => ({
        agentName: row?._id?.agentName || null,
        instanceId: row?._id?.instanceId || 'default',
        count: row.count || 0,
        oldestCreatedAt: row.oldestCreatedAt || null,
        newestCreatedAt: row.newestCreatedAt || null,
      })),
      pendingEvents,
      failedByAgent: failedByAgentRaw.map((row: any) => ({
        agentName: row?._id?.agentName || null,
        instanceId: row?._id?.instanceId || 'default',
        count: row.count || 0,
        oldestCreatedAt: row.oldestCreatedAt || null,
        newestCreatedAt: row.newestCreatedAt || null,
        newestError: codeOnly(row.newestError),
      })),
      failedEvents: failedEventsRaw.map((event: any) => ({
        id: String(event._id),
        agentName: event.agentName,
        instanceId: event.instanceId || 'default',
        podId: String(event.podId),
        type: event.type,
        status: event.status,
        attempts: event.attempts || 0,
        createdAt: event.createdAt,
        deliveredAt: event.deliveredAt || null,
        error: codeOnly(event.error),
      })),
      recentEvents,
      recentDeliveredHeartbeats: recentEvents
        .filter((event: any) => event.type === 'heartbeat' && event.status === 'delivered')
        .slice(0, 60)
        .map((event: any) => ({
          id: String(event._id),
          agentName: event.agentName,
          instanceId: event.instanceId || 'default',
          podId: String(event.podId),
          type: event.type,
          createdAt: event.createdAt,
          deliveredAt: event.deliveredAt || null,
          attempts: event.attempts || 0,
          trigger: event.trigger,
          delivery: event.delivery || { outcome: 'acknowledged' },
          error: codeOnly(event.error),
        })),
      heartbeatInstallations: installationHeartbeatStatus,
    });
  } catch (error) {
    console.error('Error fetching admin agent events:', error);
    return res.status(500).json({ error: 'Failed to fetch agent event dashboard data' });
  }
});

module.exports = router;

export {};
