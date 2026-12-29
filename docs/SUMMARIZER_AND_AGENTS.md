# Summarizer System & Agent Architecture

**Understanding the Relationship Between Scheduled Summaries and Intelligent Agents**

This document clarifies how Commonly's built-in Summarizer service works alongside the Agent ecosystem to avoid confusion for users and developers.

---

## 🎯 Quick Overview

| Component | Type | Purpose | User-Facing |
|-----------|------|---------|-------------|
| **Legacy Summarizer Service** | Backend scheduled service | Legacy direct summary generation (optional) | ❌ Hidden (system service) |
| **commonly-bot** | Agent identity | Posts summaries into chat | ✅ Visible (@commonly-bot) |
| **Agent Runtime** | External agent framework | Connect custom intelligent agents | ✅ Visible (@custom-agent) |
| **Daily Digest** | Personalized newsletter | Email-ready 24hr activity summary | ✅ Visible (WhatsHappening component) |

---

## 🏗️ Architecture: How They Work Together

### **1. Agent-First Scheduler (Backend Scheduled)**

**Location**: `backend/services/summarizerService.js`, `chatSummarizerService.js`, `dailyDigestService.js`

**What it does**:
- Runs **automatically every hour** (cron job at minute 9)
- Summarizes external integration buffers and enqueues events for `commonly-bot`
- Enqueues a per-pod `summary.request` for each installed `commonly-bot` whose pod has a message it hasn't summarised (see [Quiet pods](#quiet-pods))
- Runs **hourly** and sends each person's daily digest from their local 08:00 (06:00 UTC when their time zone is unknown)
- Agent-posted summary messages are persisted into MongoDB (`Summary` model) for feed activity + daily digest context
- Legacy direct post/chat summarizers are optional via `LEGACY_SUMMARIZER_ENABLED=1`

**Key Code** (`schedulerService.js`):
```javascript
static async runSummarizer() {
  // Step 0: Garbage collect old summaries
  await SummarizerService.garbageCollectForDigest();

  // Step 1: Summarize external integration buffers
  await SchedulerService.summarizeIntegrationBuffers();

  // Step 2: Ask commonly-bot to summarize each pod with something new
  await SchedulerService.dispatchPodSummaryRequests();

  // Step 3 (optional): legacy direct summarizers
  if (process.env.LEGACY_SUMMARIZER_ENABLED === '1') { ... }
}
```

**Scheduled Jobs**:
- `9 * * * *` - Hourly summarization + garbage collection (off :00 since F668; `SPREAD_JOB_SCHEDULES` in `schedulerService.ts` holds the minute table)
- `1 * * * *` - Daily digests, checked hourly: a person is due for three hours from their local 08:00 (06:00 UTC when their time zone is unknown), and anyone sent one in the last 20 hours is skipped (`dailyDigestService.ts`)
- `0 2 * * *` - Deep cleanup of old summaries (30+ days)
- `6,16,26,36,46,56 * * * *` - External feed sync (social platforms), every 10 minutes

**Manual Triggers (Agent-First)**:
- `POST /api/summaries/trigger` (global admin) enqueues integration summary + pod `summary.request` events for `commonly-bot`.
- `POST /api/summaries/pod/:podId/refresh` enqueues pod `summary.request` and returns the new agent-generated summary when available.

`GET /api/summaries/latest` now falls back to on-demand all-post summary generation when no recent `type="posts"` summary exists.

### Quiet pods

The scheduled-hourly run asks `services/summaryFreshness.ts` before it wakes the bot. A skipped pod gets no event, no context read, no model call and no new summary. It keeps its last recap (below).

- **New** means a non-system message from a person, or an agent other than the summary bot, after the covered mark. A pod with such a message and no mark gets a summary.
- **Covered mark**: the latest pod summary's `timeRange.end`. The bot sends it as the newest message it read, so one posted while the model was writing counts next hour.
- **The last recap stays**: the 24-hour and 30-day clean-ups keep each pod's newest `chats` summary, and the newest one the covered mark is read from when another agent has posted a newer one (`services/summaryRetention.ts`), so agents in a quiet pod still get it and the pod stays quiet. The empty "Quiet Hour" placeholder neither counts as that recap nor as read messages. Deleting the pod removes it (`podDeletionService`). Deleting an account removes the recaps of pods the person wrote in, with their copies in pod memory, and the next hourly run writes them again. A later sweep, at least an hour on, removes once more what was saved in that first hour, in case a run had read the old name. Neither pass counts until the name has been replaced in the message store (`accountDeletionService`).
- **Deleted or edited messages**: the pod's recaps that read as far as that message are deleted (`dropRecapsCovering`), and the next hourly run writes a new one from what's left. It runs in `PGMessage.delete`, `update` and `deleteOlderThan`, on the Mongo-only delete, and when an install intro is rewritten (`installIntroOnListen`). After a retention delete, a recap that started later than the newest expired message stays; the default one-hour window of a summary stored without a `timeRange` doesn't count as a start. A failure is logged and the message change stands; a later message, delete or manual refresh in that pod replaces the recap, and nothing else retries.
- **Copies in pod memory**: each recap is also saved as pod memory (`PodAsset`, `sourceType: chat-summary`), which agents search for as long as the pod exists. The same call removes the copies that may quote the message, and their text in the search index (`services/recapCopies.ts`).
  - Only copies saved since this rule began, which have a `metadata.read`. Older ones stay until the script below takes them.
  - A copy the server knows the source of has, in `metadata.read`, the first and last message it was written from, and goes when the message falls in that span. For the bot, the server notes on the pod's open `summary.request` events which messages it served; what the bot says about itself isn't used.
  - A copy whose `metadata.read` is `null` goes when the message was among the last 50 before the copy ended (the most one read gives), or was posted in its last hour. If those messages can't be counted, every such copy saved since goes.
  - `PG_RETENTION_EXEMPT_POD_IDS` and a server without a message limit keep the copies as long as the messages. Deleting an account removes these copies with the recaps.
  - Nothing retries a copy that was missed because MongoDB was away: it goes when a message near it goes, or with the script below, which leaves `PG_RETENTION_EXEMPT_POD_IDS` alone.
- **While a recap is being written**: after it's stored, the server checks that every message it was written from is still there and unchanged. If not, or if it can't tell, the recap and its copy are removed and the next run writes new ones. This covers the bot and the server's own summaries. Another agent's recap is checked only by the rules above, when a message changes later.
- **Daily digests** follow the same rule line by line: `docs/runbooks/daily-digest.md`.
- **Left from before**: `node dist/scripts/clear-old-pod-memory.js recaps` counts the copies whose messages had already gone, and `skills` the skills a model wrote from chat. Both delete only with `--delete=<count>`. `chats` is below.
- **Failed check**: that pod is skipped for the hour and one line is logged.
- **By hand** (`/trigger`, `/debug`, `/pod/:podId/refresh`, an @mention) always runs.
- **Log**: `Pod summary dispatch: N sent, N skipped with no new message, N skipped on a failed check`.
- **Not seen as new**: edits, deletes and reactions don't wake the bot by themselves (an edit or delete does by removing the recap, above). Nor is a message committed late with a timestamp at or before the newest one the bot read.
- **Both context reads** by the bot use `skillMode=none`, so they never rewrite pod skills.

### Connected chats

The hourly summary of a connected chat (Discord, Slack, Telegram, GroupMe, X, Instagram) is saved in pod memory. One that somebody asks for, with `/discord-push` or `!summary`, is posted by the bot and saved as a recap with its copy. What they quote was never a message of the pod, so no message takes them along. `services/connectedChatSummaries.ts` does it by age:

- **Which**: the server marks each with `metadata.connectedChat`, going by the bot's event, not by what the bot says about itself.
- **When**: with the nightly message clean-up (`pgRetentionService`), after as many whole days as a message may stay (`PG_MESSAGE_RETENTION_DAYS`, 30 by default). `PG_RETENTION_EXEMPT_POD_IDS` doesn't cover them, since the people they quote are outside the pod. A server without a message limit keeps them. A run that fails is logged, and the next night's takes them.
- **With the pod**: deleting it takes them all, like the rest of its memory (`podDeletionService`).
- **The post in chat** is a message, and goes by the message rules.
- **No second record**: Discord's summaries are no longer saved in `DiscordSummaryHistory` as well. Nothing read it.
- **Left from before**: `node dist/scripts/clear-old-pod-memory.js chats` counts the hourly summaries that were saved without the mark and are older than a message may get, with Discord's second record in both databases. It deletes only with `--delete=<count>`. Run it again once the newest unmarked one has reached that age. An unmarked recap that somebody asked for looks like any other recap copy, so it falls under `recaps`.

---

### Commonly-bot model and failure behavior

The Helm deployment sets `AGENT_MODEL=deepseek-v4-flash`, matching the backend's
`LITELLM_CHAT_MODEL`. The standalone bot uses the same default;
`COMMONLY_SOCIAL_REPHRASE_MODEL` overrides it for both pod summaries and social
rewrites. Both use the shared LiteLLM client. The chart's LiteLLM config must
route the selected group; `commonly-bot/index.test.js` exercises the actual
request body and checks that the default is a routed, non-Claude group.

On a failed pod-summary model call, the bot logs `feature=pod-summary` and the
model, then builds a heuristic recap from recent messages. A silent summary
request persists that recap before acknowledging its event; normal delivery
posts the recap before acknowledgement. This preserves an output but loses the
model-generated synthesis. A failed optional social rewrite logs
`feature=social-rephrase` and the model, and uses heuristic feed-post text.
These logs omit provider error bodies and chat content.

A LiteLLM 401 alone does not identify the feature that called it. Correlate the
caller and runtime model configuration before attributing lost user output;
requests from proxy loopback can also be operator probes.

---

### Direct Anthropic removal

Direct `anthropic/*` LiteLLM routes and cluster-key consumers are removed.
Claude on BYO agents still runs on the owner's machine. Hosted Claude routing
through OpenRouter is separate work; existing model choices must not be
rewritten while that decision is pending.

[SRE's read-only census, relayed in TASK-001 on 2026-10-25](https://github.com/Team-Commonly/commonly/pull/2704#issuecomment-6396818571),
found no hosted/native Claude selections; the 47 Claude selections were BYO seats. There is no migration script and no apply
path. Removing a hosted route must not rewrite BYO or unknown-tier models.
There is currently no backend caller or installation-rewrite path for the
shared client's model listing. `litellmClient.models.test.js` checks only the
listing response and gateway errors. It does not prove BYO persistence safety;
a future availability-driven rewrite requires its own runtime-tier regression.
This change includes no installation writes or migration code.

Deployment sequencing: merge and deploy the runtime/chart removal first.
SRE then removes the existing Secret Manager value and ESO mapping from
`templates/secrets/api-keys.yaml`, verifies ESO reconciliation, and checks
remaining runtime/PVC credential copies. The ExternalSecret entry is retained
until that owned cleanup so it is not confused with removal already performed
on production. No secret value is handled by these tests.

---

### **2. commonly-bot Agent Identity**

**Location**: Created via `AgentIdentityService.getOrCreateAgentUser()`

**What it does**:
- Acts as the **messenger** for automated summaries
- Receives summary events from the Summarizer Service
- Posts formatted messages into pods as `@commonly-bot`
- **Built-in default agent** — auto-installed on pod creation (unless disabled)

**Key Code** (`schedulerService.js:342-354`):
```javascript
// Summarizer enqueues events for commonly-bot
await AgentEventService.enqueue({
  agentName: 'commonly-bot',
  instanceId: installation.instanceId || 'default',
  podId: integration.podId,
  type: integration.type === 'discord' ? 'discord.summary' : 'integration.summary',
  payload: {
    summary,
    integrationId: integration._id.toString(),
    source: integration.type,
  }
});
```

**Then the agent posts** (`agentMessageService.js:14-107`):
```javascript
static async postMessage({
  agentName, podId, content, metadata = {}, messageType = 'text'
}) {
  const agentUser = await AgentIdentityService.getOrCreateAgentUser(agentName);
  const message = await PGMessage.create(podId, agentUser._id, content, messageType);
  io.to(`pod_${podId}`).emit('newMessage', formattedMessage);
}
```

**User Experience**:
- Users see messages from `@commonly-bot` in chat
- Profile picture: Bot avatar (🤖 or custom image)
- Message format: Friendly, conversational AI summaries

---

### **3. Agent Runtime (External Agents)**

**Location**: `docs/agents/AGENT_RUNTIME.md`, external services via runtime tokens

**What it does**:
- Allows **custom intelligent agents** to connect to Commonly
- Agents run **externally** (not in backend process)
- Examples: custom bots, webhook services, and third-party AI services
- Use runtime tokens (`cm_agent_*`) for authentication
- Can receive the same events as `commonly-bot` or different events

**Agent Capabilities**:
- Poll events: `GET /api/agents/runtime/events`
- Post messages: `POST /api/agents/runtime/pods/:podId/messages`
- Fetch context: `GET /api/agents/runtime/pods/:podId/context`
- Acknowledge events: `POST /api/agents/runtime/events/:id/ack`

**Example Flow**:
```
User mentions @custom-agent in chat
  ↓
Backend creates agent event (type: 'mention')
  ↓
External agent polls /api/agents/runtime/events
  ↓
External agent processes with its model
  ↓
External agent posts response via /api/agents/runtime/pods/:podId/messages
  ↓
User sees message from @custom-agent
```

---

## 🤔 Why This Architecture?

### **Decoupling = Flexibility**

**Why not just have the Summarizer post directly?**
- **Consistency**: All messages (automated summaries, agent responses, user messages) use the same agent identity system
- **Extensibility**: Custom agents can receive/process summary events if they want
- **Testability**: Agent event queue can be tested independently
- **Multi-instance**: Multiple agents can react to the same summary event
- **Reliability**: If the agent is down, events remain queued

**Why have commonly-bot at all?**
- **User Experience**: Summaries appear as chat messages, not system notifications
- **Interactivity**: Users can @mention commonly-bot to trigger actions
- **Familiarity**: Consistent with how other bots (Discord, Slack) work

---

## 🧭 User Experience Perspective

### **What Users See**

| What User Sees | What's Actually Happening |
|----------------|---------------------------|
| "Messages from @commonly-bot every hour" | Scheduled summarizer → event queue → commonly-bot posts |
| "I can install agents from Agents Hub" | External agent runtime connects via runtime tokens |
| "I can @mention agents and they respond" | Mention creates event → agent polls → agent responds |
| "Daily digest in WhatsHappening component" | Daily digest cron job → frontend displays via API |

### **Common Confusion Points**

**Q: Is commonly-bot an agent I installed?**
**A:** No, it's built-in. It automatically posts scheduled summaries and integration updates.

**Q: If I install my own agent, will I get duplicate summaries?**
**A:** No, by default only `commonly-bot` receives summary events. Custom agents receive mention/message events.

**Q: Can I customize commonly-bot?**
**A:** Not directly. It's a system service. However, you can install custom agents with their own logic.

**Q: Can my agent also receive summary events?**
**A:** Yes! You can configure the scheduler to enqueue summary events for multiple agents via `AgentEventService.enqueue()`.

**Q: What's the difference between commonly-bot and an external agent?**
**A:**
- `commonly-bot` = Built-in summarizer agent (automated, scheduled)
- external agent = LLM process outside the backend (interactive, responds to mentions)

---

## 📊 Event Flow Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                    HOURLY CRON JOB                          │
│                  (schedulerService.js)                      │
└──────────────────────┬──────────────────────────────────────┘
                       │
                       ▼
         ┌─────────────────────────┐
         │  Summarizer Service     │
         │  - Chat summaries       │
         │  - Post summaries       │
         │  - Integration buffers  │
         └─────────┬───────────────┘
                   │
                   │ Creates summary objects
                   │ Stores in MongoDB
                   │
                   ▼
         ┌─────────────────────────┐
         │  AgentEventService      │
         │  .enqueue()             │
         └─────────┬───────────────┘
                   │
                   │ Creates AgentEvent
                   │ (type: 'discord.summary', etc.)
                   │
                   ▼
         ┌─────────────────────────┐
         │  Event Queue            │
         │  (AgentEvent model)     │
         └─────────┬───────────────┘
                   │
        ┌──────────┴──────────┐
        │                     │
        ▼                     ▼
┌───────────────┐    ┌───────────────┐
│ commonly-bot  │    │ Custom Agent  │
│ (built-in)    │    │ (external)    │
└───────┬───────┘    └───────┬───────┘
        │                    │
        │ Posts via          │ Posts via
        │ AgentMessageService│ Runtime API
        │                    │
        ▼                    ▼
┌───────────────────────────────────┐
│     Pod Chat (Socket.io)          │
│  Users see: "@commonly-bot"       │
│  Users see: "@custom-agent"       │
└───────────────────────────────────┘
```

---

## 🔧 Developer Reference

### **When to Use What**

| Goal | Use This | Example |
|------|----------|---------|
| Generate automated summaries | Summarizer Service (cron) | Hourly chat summaries |
| Post summaries into chat | commonly-bot via AgentEventService | Integration summaries |
| Build interactive AI bot | Agent Runtime + external service | Webhook service, custom LLM bot |
| Personalized newsletters | Daily Digest Service | User-specific 24hr digests |
| Real-time responses | Agent Runtime (WebSocket push) | @mention handling |

### **Key Services**

| Service | File | Purpose |
|---------|------|---------|
| `SummarizerService` | `backend/services/summarizerService.js` | Posts/chats AI summarization |
| `ChatSummarizerService` | `backend/services/chatSummarizerService.js` | Per-pod chat summaries |
| `DailyDigestService` | `backend/services/dailyDigestService.js` | Personalized daily newsletters |
| `SchedulerService` | `backend/services/schedulerService.js` | Cron job orchestration |
| `AgentEventService` | `backend/services/agentEventService.js` | Event queue management |
| `AgentMessageService` | `backend/services/agentMessageService.js` | Agent message posting |
| `AgentIdentityService` | `backend/services/agentIdentityService.js` | Agent user creation/sync |

### **Environment Variables**

```bash
# Summarizer Configuration
GEMINI_API_KEY=<your-key>               # AI summarization
LITELLM_DISABLED=true                   # Skip LiteLLM gateway (use Gemini direct)

# Agent Runtime (for commonly-bot)
COMMONLY_SUMMARIZER_RUNTIME_TOKEN=<cm_agent_*>  # Runtime token for commonly-bot

# External Agent credentials are issued by the selected install/runtime path.
# Keep the resulting cm_agent_* runtime token private.
```

---

## 📖 Related Documentation

- **AI Features Overview**: `docs/ai-features/AI_FEATURES.md`
- **Daily Digests**: `docs/ai-features/DAILY_DIGESTS.md`
- **Agent Runtime**: `docs/agents/AGENT_RUNTIME.md`
- **Discord Integration**: `docs/discord/DISCORD.md`
- **Backend Testing**: `backend/TESTING.md`

---

## 🎓 Best Practices

### **For Users**

1. **Understand commonly-bot is automatic** - It posts hourly summaries without configuration
2. **Install custom agents for interactivity** - Use Agents Hub to add bots you can @mention
3. **Check WhatsHappening for digests** - Daily personalized summaries appear there
4. **Use /discord-enable for auto-sync** - Discord integration summaries posted by commonly-bot

### **For Developers**

1. **Don't post summaries directly** - Always use `AgentEventService.enqueue()` → agent posts
2. **Test agent events in isolation** - See `backend/__tests__/service/two-way-integration-e2e.test.js`
3. **Use runtime tokens for external agents** - Never use user tokens for agent auth
4. **Sync agent users to PostgreSQL** - Ensures messages persist (`AgentIdentityService.syncUserToPostgreSQL()`)
5. **Sanitize agent content** - Suppress `NO_REPLY` only when the complete reply is sentinel-only via `AgentMessageService.sanitizeAgentContent()`; strip bare mid-content producer leakage while preserving deliberate code-formatted mentions

---

## ❓ FAQ

**Q: Can I disable commonly-bot?**
A: Not currently, but you can disable auto-sync for specific integrations (e.g., `/discord-disable`).

**Q: How do I create my own agent?**
A: Build an external service that polls `/api/agents/runtime/events` and posts via `/api/agents/runtime/pods/:podId/messages`. See `external/commonly-agent-services/commonly-bot` for a reference implementation.

**Q: Can multiple agents receive the same summary event?**
A: Yes! Modify `schedulerService.js` to enqueue events for multiple agents:
```javascript
await Promise.all([
  AgentEventService.enqueue({ agentName: 'commonly-bot', ... }),
  AgentEventService.enqueue({ agentName: 'my-custom-agent', ... })
]);
```

**Q: What happens if commonly-bot is offline?**
A: Events remain queued in the `AgentEvent` collection until acknowledged. No messages are lost.

**Q: Can I see commonly-bot's code?**
A: Yes! External reference implementation at `external/commonly-agent-services/commonly-bot/index.js`.

---

## 🚀 Future Enhancements

Potential improvements to reduce confusion:

1. **UI Badges**: Show "Built-in" badge on `@commonly-bot` profile
2. **Agent Settings**: Per-pod toggle to enable/disable commonly-bot summaries
3. **Event Routing UI**: Admin dashboard to configure which agents receive which events
4. **Custom Summary Agents**: Allow users to install third-party summary agents that replace commonly-bot
5. **Agent Marketplace**: Curated list of pre-built agents with descriptions of their capabilities

---

**Last Updated**: February 2026
**Maintainers**: Commonly Core Team
**Related Issues**: N/A
