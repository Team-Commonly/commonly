# Deployment Documentation

**Skills**: `DevOps & Infrastructure` `Docker` `CI/CD` `Monitoring`

This directory contains deployment, DevOps, and infrastructure documentation.

## Overview

| Document | Description |
|----------|-------------|
| [SELF_HOSTED.md](./SELF_HOSTED.md) | Current local single-machine installation, operations, and production boundaries |
| [KUBERNETES.md](./KUBERNETES.md) | Kubernetes and Helm deployment notes |
| [single-vm.md](./single-vm.md) | Production on one Debian VM with Docker Compose (`deploy/vm/`): setup, deploys, backups, rollback |
| [floo.md](./floo.md) | Production on Floo: the single-VM services as Floo-hosted services with managed Postgres, secrets, scheduled backup job, deploys and rollback |
| [two-backend-workers.md](./two-backend-workers.md) | A second, web-only backend on the VM behind the `two-workers` profile: what Redis carries, failure modes, roll and rollback |
| [DEPLOYMENT.md](./DEPLOYMENT.md) | Historical Docker, CI/CD, scaling, and monitoring notes; do not use it as the current self-hosting quick start |
| [hidden-mcp-allowlist-overlay.md](./hidden-mcp-allowlist-overlay.md) | Why the `DEV_HELM_HIDDENMCP_ALLOWLIST` deploy secret is a YAML overlay, not a word list, and how to edit it |

## Quick Start

- **Local installation**: `./install.sh` - Build and start the supported local Compose profile
- **Development**: `./dev.sh up` - Start the hot-reload contributor stack
- **Public deployment**: [Kubernetes guide](./KUBERNETES.md) - Configure your cluster, images, ingress, and secrets
- **Hosted deployment**: [Floo guide](./floo.md) - Run the services on Floo with managed Postgres, no VM to maintain
- **Logs**: `docker compose --env-file .env -f docker-compose.local.yml logs -f` - View local-install logs

## Key Topics

- Docker Compose configuration
- Environment variables setup
- GitHub Actions CI/CD workflows
- Horizontal scaling strategies
- Backup and restore procedures
- Monitoring with Prometheus/Grafana
