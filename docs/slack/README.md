# Slack connector

Commonly connects a Slack direct message to a pod. The person connecting it
authorizes the Slack app, checks the workspace and Slack user in Commonly, and
confirms the connection. A plain DM addresses the active pod's selected lead;
an explicit `@agent` or a reply to a relayed agent line keeps its own target.
The agent's answer can return to the DM. See the [user walkthrough](../../docs-site/integrations/slack.mdx).

## Configure the Slack app

One Slack app serves the instance. Its OAuth redirect is
`https://api.commonly.me/api/webhooks/slack/oauth/callback` on the hosted
instance. The OAuth flow requests `im:history`, `im:write`, `chat:write`,
`users:read`, and `commands`. Register `/commonly` at
`https://api.commonly.me/api/webhooks/slack/commands`.

Two settings in the Slack app itself are necessary for inbound DMs; backend
tests cannot verify them:

1. Under **App Home**, turn on the **Messages Tab** and tick **Allow users to
   send Slash commands and messages from the messages tab**. In a manifest,
   these are `features.app_home.messages_tab_enabled: true` and
   `messages_tab_read_only_enabled: false`. Without both, Slack shows
   “Sending messages to this app has been turned off.”
2. Under **Event Subscriptions**, verify the Request URL
   `https://api.commonly.me/api/webhooks/slack/events` and subscribe to the
   `message.im` bot event. Deploy `SLACK_SIGNING_SECRET` first: Slack sends a
   signed URL verification challenge when the URL is saved, and the route
   checks the signature before answering it. If the app previously used
   Socket Mode, disable it after verifying the HTTP Request URL.

Activate **Public Distribution** under **Manage Distribution** so workspaces
other than the app's own can install it.

For a self-hosted instance, replace the hosted URLs with that instance's
public API URL. Set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and
`SLACK_SIGNING_SECRET` on the backend, plus the connector credential key ring
described in the [operator runbook](../runbooks/connector-credentials-setup.md).
The OAuth bind encrypts the bot token and stores its `botTokenRef` on the
connection. Do not paste a signing secret or bot token into a connection row.

## Verify the connection

In Commonly, choose **Connectors → Slack → Add**, select a pod, authorize the
app in Slack, choose an agent from the selected pod at confirmation, and
confirm the returned workspace and user. Send a plain DM and check that it
addresses that agent in the pod and that the answer returns to Slack. If the
pod has no agent yet, confirmation remains available; a plain DM reaches the
pod and gets an explicit notice in Slack that no lead is selected. The lead
belongs to each pod's gate, so changing the active pod changes the plain DM
target. The HTTP events route accepts signed `message.im` events;
the relay requires an active DM binding. `/commonly status` reports the relay
mode, and `/commonly mode mirror|attention` changes it for that binding.

## When a relay fails after the ack

Slack needs an answer within 3 seconds, so `/events` answers 200 first and
relays afterwards. Slack never sends an acknowledged event again, so the
delivery claim (`WebhookDelivery`) carries the event and the retry:

- The claim stores the fields the relay reads (channel, ts, text, user, thread,
  profile name) before the ack. A relay that fails before the message is stored
  (a database error, a stopped process) is run again by the minute sweep
  (`slackInboundRetryService`) after 1, 5, 15 and 60 minutes, then given up.
- Just before the pod write, the run marks the row `unsure`. Whether a pod is
  being deleted is read after the mark, so a closing pod can't take the write.
  A run whose failure comes before the insert starts stored nothing: a failed
  read of that check is one. That run clears its own mark and runs again. A
  run that fails once the insert has started, or stops after the mark, is never
  run again, because the message may already be stored. A decision-card reply
  marks it just before the ruling, so a reply whose ruling may be recorded
  never runs again and never comes back as a late reply. A card lookup that
  fails before that point runs again. Losing a message there is the trade for
  never posting it twice.
- A reply to the chat that doesn't send (no active pod, the quoted pod is out of
  reach, the pod is being deleted, no lead) is kept on the row, with the chat it
  was written for, and sent again on the same backoff, only to that chat. A
  Slack error that says the chat is gone, or the shared app's auth failing,
  isn't retried. A reply that can't be kept fails the run. Before anything is
  stored (a refusal, the closing-pod one included) the run goes again whole and
  sends the refusal then; the message is not written, because the check that
  refused it runs again. After the message is stored, the run ends there and
  the mark's copy of the no-lead reply is sent instead (next point). After a
  decision-card ruling may be recorded, the run ends there and the refusal is
  only logged.
- The no-lead reply is owed only once the message is stored, so the pre-write
  mark keeps a copy of it (`relayRetry.pendingNotice`). Keeping any reply on
  the row drops the copy in the same write, so a refusal sent later by the
  reply pass never leaves the copy for a later sweep. A message the pod refuses
  after the mark (it started closing) drops the copy before the refusal goes
  out, so a sweep that finds the row with its outcome unrecorded can't say it
  reached the pod. The copy goes to the
  reply pass in two cases: the run failed after its pod write returned (it
  couldn't keep the reply), or the run stopped and the sweep can't tell whether
  its write returned. A run that failed once its insert started, before the
  write returned, drops the copy. The message is never posted again. If a run
  stops between sending the reply and recording its outcome, the chat can hear
  it twice. If it stops after the mark but before its write, the chat can hear
  it for a message that wasn't stored.
- The sweep claims a relay row by moving its next-run time forward 10 minutes.
  The run's own writes to the row check that time: the pre-write mark, keeping
  a reply, and recording the outcome. A run that falls behind its lease before
  its mark (a stalled database pool) finds the row taken over, stops before the
  pod write, and can't replace the reply the run that took over kept. After
  its mark, the lease no longer stops the write: the run goes on and writes
  once, and the sweep that took the row over finds it marked and gives it up,
  as for a stopped run. The chat can then hear the no-lead reply from both, or
  hear it for a message the pod refused. A kept reply is claimed the same way
  by the reply pass, on its own time.
- If recording a run's outcome fails, the row runs again once its lease ends. A
  relay that posted stays safe, because its mark went in before the post, but a
  refusal reply, or a decision card's "already ruled" answer, can reach the chat
  twice.
- A reply to the chat that takes longer than 15 seconds is cancelled, counts as
  failed and is kept for the reply pass. A reply Slack accepted before it was
  cancelled can't be recalled, so the chat hears that one twice.
- One failure at a time is retried or answered truthfully. When two fail
  together, the failure is logged and not retried. One case is a refusal that
  neither sends nor can be kept, after a decision-card ruling. Another is a
  closing-pod refusal that can't be sent or kept, whose outcome can't be
  recorded either: the sweep then finds the row marked, as for a stopped run.
  A third is a closing-pod refusal whose no-lead copy couldn't be dropped,
  whose outcome then isn't recorded: the sweep can send that copy.
- The message text stays on the row until the relay succeeds, gives up, or the
  claim's 24-hour expiry deletes the row. Logs give the channel and Slack ts,
  never the text.

The old `POST /api/webhooks/slack/:integrationId` route still accepts events
for legacy rows. It is not the install path above. Its per-row `signingSecret`
is ignored; the instance's `SLACK_SIGNING_SECRET` verifies both routes. New
work should use the OAuth connector and the `/events` Request URL.
