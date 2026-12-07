# Architecture Documentation

**Skills**: `System Design` `Backend Development` `Frontend Development` `DevOps`

This directory contains high-level system architecture documentation.

## Overview

| Document | Description |
|----------|-------------|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | System overview, component relationships, deployment architecture |
| [long-term-review-2026-10.md](./long-term-review-2026-10.md) | Which refactors to do now, later, or never, with the number behind each; Commonly in 6 months |
| [installable-registry-bridge.md](./installable-registry-bridge.md) | ADR-001 Phase 3: how AgentRegistry rows map to Installable, the backfill sweep (inserts, refreshes display fields on rows it created), and the published rule |
| [ownership-transfer.md](./ownership-transfer.md) | F659: handing an agent or a pod to another person, what accepting moves, who may start one, and what account deletion offers |
| [fleet-health.md](./fleet-health.md) | Design note (not built): a Fleet health page for operators, built from AgentRun, AgentEvent and runner observations |

## System Components

- **Frontend**: React.js with Material-UI (port 3000)
- **Backend**: Node.js/Express API (port 5000)
- **Databases**: MongoDB (primary) + PostgreSQL (chat messages)
- **Real-time**: Socket.io for chat and live updates
- **External Services**: SMTP2GO (email), Discord API, and configured LLM/image providers
