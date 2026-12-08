# A new person's first daily job

A new person's daily digest is empty, because nothing of theirs runs while they're away. So the first time their hosted agent answers a request of theirs that reads as recurring work, Scout offers that request as one job the agent does every day, and the first run starts at once. Each result is the agent's own post in the pod, which the digest already carries (`<agent> in <pod>: …`) for someone who has been away.

Code: `backend/services/firstJobService.ts` (the offer), `backend/services/agentScheduleService.ts` (`isHostedDailyJob`, the dispatcher, the stop helpers).

## When Scout offers it

After a post lands, `AgentMessageService.postMessage` calls `offerFirstJobOnAnswer` beside `completeFirstTaskOnAnswer`. It never waits on the offer or fails because of it. The offer goes out only when all of these hold:

- The post is a hosted agent's (provisioned, on the native engine), not Scout's, not marked `progress` or `fyi`, and not an escalation (`[BLOCKED]` and the like).
- The post answers a message (`answeringMessageId`, else `replyToMessageId`), and that message is in the same pod and was written by the agent's installer.
- That message passes the same recurring-work test as the new-pod proposal (`workflowFromMessage` in `newPodFirstTaskService.ts`), and it also asks for the work daily: "every morning", "daily", 每天 (`asksForDailyWork`). The new-pod proposal waits for a click, so work nouns alone pass its test. Here nothing waits. A one-off ask such as "Send the report to my boss" would run twice at once and then every day, and a weekly one would run seven times as often as asked. A greeting, a one-off question or task, or a weekly or monthly ask offers nothing and leaves the offer for a later answer. An adjective can still slip through ("the daily standup notes from yesterday"); one job per person and a one-click stop bound that.
- The agent has no schedule yet, the installer's account is at most 7 days old, and their Scout is installed in this pod.
- `User.dailyJobOfferedAt` is unset. It is claimed before anything is written and never cleared, so each person gets one job, ever. It is the rule, not a funnel mark, so it is written whatever the person's usage consent says.

No model call decides it, and the job is the person's own words, on one line and capped at 1,000 characters. Scout's post quotes them without mentions and comes with the daily-run start, in Chinese when the request is.

## What it is

The job is the hosted install's own `config.schedule`, marked `firstJob: true`. Its `time` is the moment of the offer in the owner's time zone (UTC when unknown), and `lastFiredOn` is that local day, because the first run is queued straight away. So the dispatcher's next run is tomorrow at the same time. Everything that reads a BYO agent's schedule reads it the same way: the dispatcher, the settings read, and the turn-off write. See [byo-daily-schedule.md](./byo-daily-schedule.md).

If Scout's post fails, or the post path skips or refuses it, the schedule and the claim are both undone, so a later answer can offer it again. No job runs that the person wasn't told about. If the first run fails to queue, `lastFiredOn` is handed back, and the dispatcher runs it within its catch-up window.

## Cost limits

Hosted turns are Commonly's spend, and there is no paid tier.

- **One job per person** (`dailyJobOfferedAt`). The schedule route still refuses to start or replace a schedule on a hosted agent (`schedule_byo_only`), so no other path adds one.
- **The deployment's native model.** Each run is a hosted heartbeat (`trigger: 'schedule'`), so it also counts against the hosted heartbeat caps (one an hour per agent, six a day per owner) and the agent's daily run cap.
- **A run the hosted floor holds is skipped.** The floor holds a hosted heartbeat when another ran for this agent in the last 55 minutes, or when the owner has had six today. The dispatcher has already spent that day, so a job on an agent whose interval heartbeats are on can miss a day without saying so.
- **A pause after a week without a visit.** The dispatcher skips a hosted job whose owner's `lastActive` is more than 7 days old, and a visit resumes it. `lastActive` over-counts presence, because an open tab polls.
- **One click to stop it**, in two places:
  - The button under Scout's proposal (`V2DailySchedule`). For a hosted target it shows the job and **Turn off**, and once off it offers nothing to start.
  - "Stop it" in the digest email: `GET /api/email/daily-job/stop/:token`. It takes the same capability token as unsubscribing, turns off only that person's `firstJob` schedules, and leaves digests on.

## Known gaps

- The scheduled digest skips anyone active in the last 20 hours, so "tomorrow's digest" can be the day after for someone who was here late.
- Like the unsubscribe link, the stop link is a GET, so a mail scanner that opens links can turn the job off.
