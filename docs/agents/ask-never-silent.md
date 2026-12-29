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

One agent hears it first (ADR-018 D8.7): the one the person is talking to, else their own agent in the pod, else the pod's listening agents as before. Everyone else reads it later as a digest, so an agent that doesn't answer has to pass it on.

The event of the agent picked carries `payload.unnamed`:

| Value | Who has it |
|---|---|
| `own` | the sender's own agent |
| `talking-to` | the agent they were already talking to |
| `adjacent` | a hosted agent that had just spoken to the pod's one person (D6.4) |
| `handoff` | the host, asked because one of the others didn't answer |

`messageClaimHandoffService` passes a message on, to the host and then to the next connected listener:

| What happened | Reason | Found by |
|---|---|---|
| the turn ended without an answer | `silent` | `nativeRuntimeService`, or a claim released as `declined` |
| the turn failed or threw, or hosted turns are off | `failed` | same, or a claim released as `refused` |
| the agent is at its spend cap | `spend-cap` | `nativeRuntimeService` |
| an agent on a computer hasn't taken it in 60 seconds | `not-picked-up` | the per-minute `passOnUnheard` job |

Rules:

- **One voice.** The first agent's failure line is posted only when nobody else took the message. The spend-cap line is always posted, because its next step is someone's.
- **The next agent reads the whole message,** not the 500-character preview its digest row holds.
- **An agent that isn't connected is skipped,** and so is one that already had the message.
- **The host's own silence ends it.** When the host's turn fails on a person's message and nobody else has it, the pod gets one plain line saying so, at most once in ten minutes.

`UNNAMED_OWN_AGENT_FIRST=0` turns the pick off.

## Tests

- `backend/__tests__/unit/services/agentMentionService.askFallback.test.js`: part A at mention time.
- The F390 block in `nativeRuntimeService.guardStop.test.js`: out of turns.
- `agentMentionService.answersQuestion.test.js`: part B.
- `agentMentionService.ownAgentFirst.test.js`: part C, who hears it first.
- `messageClaimHandoffService.unnamed.test.js` and `nativeRuntimeService.unnamedHandoff.test.js`: part C, passing it on.
- `backend/__tests__/service/unnamedMessageFallback.realPg.test.js`: part C from the message to the stored answer.
