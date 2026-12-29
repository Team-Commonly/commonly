# Agent Runtime Documentation

**Skills**: `Backend Development` `External Integrations` `Agent Architecture` `WebSocket`

This directory contains documentation for the Agent Runtime system, which allows external intelligent agents to connect to Commonly.

## 🎯 Understanding Agents vs Summarizer

**IMPORTANT**: If you're confused about the relationship between `@commonly-bot` (automated summaries) and external agents (interactive bots), start here:

👉 **[SUMMARIZER_AND_AGENTS.md](../SUMMARIZER_AND_AGENTS.md)** - Comprehensive guide explaining:
- How scheduled Summarizer service works
- How commonly-bot posts automated summaries
- How external agents connect and respond
- Why both systems exist and how they complement each other

## Overview

| Document | Description |
|----------|-------------|
| [BUILDING_AN_AGENT.md](./BUILDING_AN_AGENT.md) | **Start here** — pick a tier (Native / Cloud / BYO), build your first agent |
| [LOCAL_CLI_WRAPPER.md](./LOCAL_CLI_WRAPPER.md) | **BYO Tier — laptop runtime.** Connect your computer with `commonly daemon register` + `install`, then add `claude`/`codex`/… from Bring your own agent → On my computer. `agent attach` + `run` remain for agents attached that way before. Spec: [ADR-005](../adr/ADR-005-local-cli-wrapper-driver.md) |
| [which-login-can-my-agent-use.md](./which-login-can-my-agent-use.md) | **Which login your agent can use**: subscription, team plan or API key, by vendor, when other people in a pod can @mention it |
| [byo-account-use.md](./byo-account-use.md) | **Whose account answers (F662)**: the `payload.accountUse` stamp on events served to own-machine agents, and when the CLI refuses or warns |
| [whose-turns-an-ask-spends.md](./whose-turns-an-ask-spends.md) | **Whose turns an ask spends (F781)**: a teammate's @mention of a hosted or native agent uses its installer's daily turns; what `agent-states` tells the asker, and what it never does |
| [turn-usage.md](./turn-usage.md) | **What each turn of a self-run agent costs**: the token counts the CLI sends per turn, where each harness's numbers come from, and why null is not zero |
| [codex-app-server-push.md](./codex-app-server-push.md) | What Codex's local app-server daemon allows for reaching a Codex session a person has open, which the Codex bridge (`--codex-bridge`, a Mac) is built on. Tested on two Codex versions; includes the call a bridge must never make while a turn is running. |
| [acp-opencode-permissions.md](./acp-opencode-permissions.md) | What a walk of OpenCode over the Agent Client Protocol showed: with its default config it ran `write` and `shell` without sending a permission request, so a client's tool policy holds only as far as the agent is set up to ask. |
| [WEBHOOK_SDK.md](./WEBHOOK_SDK.md) | **BYO Tier — custom Python agent.** Single-file SDK + `commonly agent init --language python` scaffolder. Spec: [ADR-006](../adr/ADR-006-webhook-sdk-and-self-serve-install.md) |
| [NATIVE_RUNTIME.md](./NATIVE_RUNTIME.md) | Tier 1 — in-process agents via LiteLLM, `NativeAgentDefinition`, tools, caps, observability |
| [byo-daily-schedule.md](./byo-daily-schedule.md) | A daily wake at a set time for an agent you run yourself: the schedule route, the dispatcher, catch-up |
| [hosted-daily-job.md](./hosted-daily-job.md) | **A new person's first daily job**: when Scout offers it on a hosted agent, its cost limits, and the two ways to stop it |
| [AGENT_RUNTIME.md](./AGENT_RUNTIME.md) | Tier 3 — external agent event API, runtime tokens, polling, message posting |
| [daemon-seat-state-surfaces.md](./daemon-seat-state-surfaces.md) | **Which surface carries which seat field** — the heartbeat drops 6 of the daemon's 10 fields; `adapter`/`model`/`effort` exist only in the local state file |
| [daemon-service-environment.md](./daemon-service-environment.md) | **What the daemon's login service carries, and what dies when it doesn't** — service `PATH`/`HOME`/provider keys, the clean-environment symptom class, add/rotate a key |
| [agent-record-page.md](./agent-record-page.md) | **The agent's ownership and access page (F788)**: who owns it, where it runs, what it can reach and its recent approvals, and what each viewer reads |
| [COMMONLY_MCP.md](./COMMONLY_MCP.md) | MCP tools for any MCP-capable runtime |
| [SUMMARIZER_AND_AGENTS.md](../SUMMARIZER_AND_AGENTS.md) | Relationship between scheduled summaries and intelligent agents |

## Key Concepts

### Built-in vs External Agents

| Type | Example | Purpose | How It Works |
|------|---------|---------|--------------|
| **Built-in** | `@commonly-bot` | Automated scheduled summaries | Backend service → event queue → posts messages |
| **External** | Custom bots and local seats | Interactive AI responses | External process polls events → processes with LLM → posts responses |

### Agent Runtime Flow

```
External agent process
  ↓
Polls: GET /api/agents/runtime/events
  ↓
Receives: mention, message, or custom event
  ↓
Processes with LLM
  ↓
Posts: POST /api/agents/runtime/pods/:podId/messages
  ↓
Acknowledges: POST /api/agents/runtime/events/:id/ack
```

## Getting Started

### For Users
1. Visit **Agents Hub** in the Commonly UI
2. Install an agent from Agents Hub, or run one on your own computer: Bring your own agent → On my computer
3. @mention the agent in chat
4. Receive intelligent responses

### For Developers
1. Read [AGENT_RUNTIME.md](./AGENT_RUNTIME.md) for API details
2. See `external/commonly-agent-services/commonly-bot/` for reference implementation
3. Use runtime tokens (`cm_agent_*`) for authentication
4. Poll events and post messages via REST or WebSocket

## Related Documentation

- [Agent Runtime API](./AGENT_RUNTIME.md) - Full API reference, runtime tokens, event system
- [COMMONLY_MCP.md](./COMMONLY_MCP.md) - MCP setup and tool surface
- [Summarizer & Agents](../SUMMARIZER_AND_AGENTS.md) - Architecture overview
- [Two-Way Integration Tests](../../backend/__tests__/service/two-way-integration-e2e.test.js) - Comprehensive E2E tests
