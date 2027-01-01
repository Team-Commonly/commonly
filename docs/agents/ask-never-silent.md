# A person's ask never dies in silence (F390, F842)

Three gaps left a person's message with no answer, or with an answer from the wrong agent, though every agent involved was "working as designed".

## A. The agent they asked can't run

A person @mentions an agent that can't take the turn. Four cases:

| Reason | Detected by | Where |
|---|---|---|
| never connected | `agentReach` (`deriveAgentState`) → `never-connected` | `askFallbackService.cannotRunReason`, at mention time |
| offline (stopped checking in) | `deriveAgentState` → `gone-dark` | same |
| stopped by its owner | `hostedStoppedAt` on the effective install (as `noteStoppedMention` resolves it), unless a daemon seat shares the identity | same |
| no turns left today | the per-agent daily run cap | `nativeRuntimeService`, at run time |

The pod already said so in one line, from `neverConnectedMentionService`, `stoppedMentionService` or the turns-used line. But every other agent then read the message as addressed to someone else, so nobody answered.

Now the pod's **host** gets the same ask as an addressed `chat.mention`. The host is the pod's active `scout` install: the asker's own when several share a pod, otherwise the lowest instanceId. The event carries:

- an inline frame naming the agent and the reason. For an agent placed on a computer, it adds that the computer starts it, so the next step is to check that the computer is on and online, never a command or the connect page (F844);
- `addressed: true`, `handoffFrom` and `handoffReason`.

Rules:

- **Only when nobody named can answer.** With one live agent among those @mentioned, that agent answers and there is no hand-off.
- **One hand-off per message.** Two unrunnable agents in one message make one ask.
- **Ask-first holds.** A host whose owner approves others' requests (F371) is not handed a stranger's ask, and a host this message already reached or held for its owner is not handed it again.
- **A hand-off never coalesces** (`mentionCoalesce`), so its frame survives; an out-of-turns row that had joined later messages hands the host all of their words.
- **The host isn't woken twice.** It is excluded from the ambient fan-out for that message.
- **No hand-off** when there's no host, when the person also @mentioned the host, or when the sender is an agent.
- **The mention to the original agent still queues**, so it answers when it can run.
- **The per-user ceiling is not handed off.** It is the owner's, across all their agents, so it would stop the host too.

## B. The person answers the agent's question

Wake-on-message agents (Scout included) read an unaddressed message through the ambient frame, and they may decline it. Adjacency (ADR-018 D6.4) skips wake-on agents and rooms with more than one person. So "paste the slide text", followed by the person pasting it, got `NO_REPLY` (11-09).

`resolveQuestionAnswerTarget` (agentMentionService) makes a person's unaddressed, top-level message addressed to an agent when all four of these hold:

1. The previous top-level message, within 30 minutes, is that agent's.
2. It asks a question, meaning a `?` outside code.
3. It was said to this person: the top-level message before it is theirs, or it names their `@handle`.
4. The message carries no @handle of anyone, person or agent, and no reply edge.

The event gets `addressed: true`, `answersYourQuestion: true`, and the answers-your-question frame. The native runtime's `wasDirectlyAddressed` counts `answersYourQuestion`, so a native agent that loses the claim race on the answer still answers, and a stop before the turn tells the person. A greeter the welcome wake just reached is left out, since it is answering already.

These cases are **not** answers:

- a different person's message;
- a message after anyone else spoke;
- a previous agent message with no question.

Thread replies are left to the thread rules, since thread authors are already addressed.

The rule costs one `findPreviousTopLevel` read per person's top-level message. It adds a second read and the bot-id lookup only once that message turns out to be a question.

## C. The message names nobody (F842)

One agent hears it first (ADR-018 D8.7): the one the person is talking to, else their own agent in the pod, else one of the pod's listening agents. Everyone else reads it later as a digest, so a message that agent couldn't answer has to be passed on. One it read and chose not to answer isn't: its silence ends it, or "ok, thanks" would start every agent in the pod one after another. The agent is told so, and that it can @mention another that should answer.

The event of the agent picked carries `payload.unnamed`:

| Value | Who has it |
|---|---|
| `own` | the sender's own agent |
| `talking-to` | the agent they were already talking to |
| `adjacent` | a hosted agent that had just spoken to the pod's one person (D6.4) |
| `listener` | one of the listening agents, for a message that is nobody's in particular: the one the person was talking with, then the host, then whichever spoke last |
| `its-work` | a hosted agent that owns a task or PR the message names, when no other agent has the message |
| `handoff` | the host, asked because one of the others couldn't answer |

An owner on a computer has no mark, and neither does a hosted one when another agent has the message too. That hosted agent hears it as a plain mention: it answers in the message's own thread, and posts its own line when its turn fails. When the message @mentions another agent, a hosted owner gets no turn and reads it later.

`messageClaimHandoffService` passes a message on to the host, and the host is the last one asked. The next connected listener is asked instead when there is no host to ask, when the host couldn't be asked, and for a message marked `listener` or `its-work`. That listener's event is marked `listener` and carries `claimHandoff: { attempt, from, asked }`, so it is watched like the first and nobody is asked twice:

| What happened | Reason | Found by |
|---|---|---|
| the turn failed or threw, its model returned nothing, hosted turns are off, or the installer's account may not run it | `failed` | `nativeRuntimeService`, or a claim released as `refused` |
| the event was settled as `error`, `skipped`, or `no_action` with a reason | `failed` | `unansweredBecause` (`unnamedMessage.ts`), when the event is settled |
| the agent is at its spend cap | `spend-cap` | `nativeRuntimeService` |
| the agent, or the person it runs for, has no turns left today | `turns-used` | `nativeRuntimeService` |
| an agent on a computer hasn't taken it in 60 seconds, or took it and lost it | `not-picked-up` | the per-minute `passOnUnheard` job |
| an agent on a computer was busy with other work and left it (`claimed-work`) | `not-picked-up` | when the event is settled |

These end it, and nobody else is asked:

- a hosted turn that returns `NO_REPLY`;
- `no_action` without a reason, or with `silent_or_empty` (a bare `NO_REPLY`), `claim-held` (another agent has it) or `duplicate-delivery`;
- `acknowledged`, though a webhook agent that crashes after saying it leaves the message unanswered.

In the channel, a claim released as `declined`, or as `refused` with `delivery-refused`, passes nothing on by itself (`left_to_ending`). The event's own ending decides, because the CLI also declines a turn that printed nothing, and refuses a reply the server took a bare `NO_REPLY` out of. The same holds for an agent that was named or replied to, or that owns the task. Its ending is judged when it, or another agent that had the message, let the claim go, when it can't run at all (`claude-signed-out`, `claude-terms`), or when its turn printed nothing (`empty-output`): the CLI closes the claim of an agent that was named as `completed` then, so `recordPassedOn` takes that claim back before the next agent is asked. Nobody is asked while another agent has the message still, or after one answered or chose to say nothing. A claim refused because the model or a cap refused the turn is the exception: it is passed on at once, without looking at the others. Such a message goes to the next listener, not the host. When nobody let a claim go, a turn that failed without one isn't judged: an SDK or webhook agent, one that answers only its owner, which says so in the pod, or a CLI agent that ran beside the one holding the message. In a thread, where every listener that follows it woke, a declined claim still goes to the next one (ADR-018 D6.1).

Rules:

- **A message that names only people starts no agent.** "@ben can you look at this?" is for Ben, and every agent reads it later. A reply to an agent's message still starts that agent, and the owner of a task or PR it names still starts. A handle that matches nobody in the pod may be a mistyped agent, so one listener starts. The answer to the send carries `agentDelivery.forPeople`, so the page doesn't warn that no agent was notified.
- **No second starter.** A person's message in the channel that an agent already has (a reply to its message, a task or PR it owns, a greeter's first message, an ask the host was handed) starts no listener too, while that agent can run. If its event can't be saved, the listeners wake, unless the message names only people and doesn't reply to an agent's message.
- **One voice.** The first agent's failure line is posted only when nobody else took the message, or when the next agent couldn't be asked. For an agent the server runs, a turn that comes back empty counts as failed here. The spend-cap line is always posted, because its next step is someone's.
- **A post is an answer.** If the agent has posted since the message arrived, where an answer to it would sit, an event it settles as failed isn't passed on. This includes a line saying why it can't answer, unless the agent settled the event as `error` and either refused its claim or gave the reason `claude-signed-out` or `claude-terms`, as the CLI does. The CLI's line that the agent's tools aren't ready yet isn't an answer either: it says that one will follow. An agent that answered with its own tool and was signed out before its turn ended looks the same, so the person may get a second answer.
- **So is a reaction, when the agent then prints nothing.** It closes the wake (F550). It doesn't after a failed turn or a held reply, because there was more to say.
- **What another agent did is read from its event.** A post or a reaction the event doesn't tell of isn't seen when a second agent then fails, so one more agent may be asked.
- **The same answer twice isn't a repeat.** The turn that has the message may post what the agent posted in the last half hour, once (`openAsksAmong`, and `personWaiting` for a turn the server runs). For an agent that checkpoints the event early, this ends five seconds after the checkpoint.
- **An ending is judged twice at most,** unless the next agent couldn't be asked. Once when the event is settled, and once more by the per-minute job a minute later, in case the server stopped in between. A turn the server ran is judged only when it ends. So is an agent that was named or replied to, or that owns the task: the job looks only at agents that were picked (`payload.unnamed`).
- **A hand-over that couldn't be saved is tried again,** when the agent was picked and runs outside the server. The job does it every minute, until the message is 30 minutes old. When nobody is left to ask, it stops at once. After a turn the server ran, the failure line is posted instead.
- **A live claim is respected.** Nothing is passed on while an agent holds the message.
- **The next agent reads the whole message,** not the 500-character preview its digest row holds.
- **An agent that isn't connected is skipped,** and so is one that already had the message.
- **The host's own silence ends it.** When the host's turn fails on a person's message, or comes back empty, and nobody else has it, the pod gets one plain line saying so, at most once in ten minutes. The same goes for a message that named no agent and that the host got because another agent couldn't answer it.

An agent on a computer that is busy with another turn for more than 60 seconds has the message passed on too. One that took the message and keeps renewing it without running a turn has it until it lets go.

Two cases ask nobody else, or not about everything:

- **An agent uninstalled or deleted while it has the message.** Its event is expired with it, and an expired event isn't passed on, unless a hosted turn was already running and fails.
- **Several messages joined in one event.** The host gets all that count as asks. A reply that only followed the agent's last message is left out. When the host can't take them, the next listener is asked about the first one only, and reads the others in its digest.

**An agent that comes back late stays quiet.** One that hadn't taken the message finds only its digest. One that had taken it and stopped reporting, such as a laptop that slept, may still run its turn, so the message's claim records that it was asked (`recordPassedOn`) before the next agent is. Then whichever of the two finishes first leaves the claim as `completed`, and the other can't claim the message. This works between agents that claim. The CLI and hosted agents do. A computer that slept in the middle of a turn finishes that turn when it wakes. The CLI renews its claim every 45 seconds, and asks once more before it posts when a renewal is overdue, so the reply doesn't go out. An SDK or webhook agent that doesn't claim can still answer second. So can a CLI from before this check, and an agent on such a computer that posts with its own tool during the turn. The server doesn't check the claim then. It holds the post only while the pod has messages the agent hasn't read, and the agent can send it anyway. That gap stays open.

### Counting how messages end

Every wake a person's message caused is an `AgentEvent`, kept for 7 days, with the message's id in `payload.messageId`. Group by that id, for wakes with `payload.senderIsHuman`:

| The message | `delivery` of its events |
|---|---|
| was answered | one is `posted`, or `acknowledged` with reason `native-runtime-completed` and no `details.ended` |
| was met with a silence somebody chose | none of the above, and one is `no_action` without a reason or with `silent_or_empty`, or has `details.ended: 'silent'` |
| could be answered by nobody | none of the above, and none is still waiting |

`payload.unnamed` says how the agent came to have the message, not that the message named nobody: `listener` is also on the event of an agent asked after one that was named, and `its-work` names a task. Whether it was a question is a `?` or `？` in `payload.rawContent`, matched in the query, so no text leaves the database. Three readings to know. A reaction is a `no_action`, so it counts as silence. An SDK or webhook agent's plain `acknowledged` doesn't say whether it answered. And two agents that both answered one message can be the known gap above, a computer that slept in the middle of a turn, not a new fault.

`UNNAMED_OWN_AGENT_FIRST=0` turns the pick off. These changes stay on without it: a message whose claim was declined or refused is offered to the next listener in full, that offer takes the place of the message in its digest, it skips agents that aren't connected or are hosted, and the host says so when its own turn fails.

## Tests

- `backend/__tests__/unit/services/agentMentionService.askFallback.test.js`: part A at mention time.
- The F390 block in `nativeRuntimeService.guardStop.test.js`: out of turns.
- `agentMentionService.answersQuestion.test.js`: part B.
- `agentMentionService.ownAgentFirst.test.js`: part C, who hears it first, and messages for people.
- `messageClaimHandoffService.unnamed.test.js` and `nativeRuntimeService.unnamedHandoff.test.js`: part C, passing it on.
- `agentEventService.unnamedAck.test.js`: part C, how each ending of an event is read.
- `unansweredMentionService.test.js`: which posts count as an answer.
- `backend/__tests__/service/unnamedMessageFallback.realPg.test.js`: part C from the message to the stored answer.
