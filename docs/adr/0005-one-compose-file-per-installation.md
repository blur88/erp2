# ADR 0005: One Compose file per installation

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Development and Production need different operational safeguards, but separate Compose files and templates duplicated service configuration and made it easy for their settings to drift. Production installations run matched published Releases; the Development VM builds source locally.

## Decision

Use one `docker-compose.yml` and one `.env.example` for both installations. The Development VM and Production VM must be separate machines, keeping their data, credentials, encryption keys, and Docker image tags isolated.

Both VMs use `blur88/erp2:latest-backend`, `blur88/erp2:latest-frontend`, and `blur88/erp2:latest-nginx`. On the Development VM, `docker compose up -d --build` updates these local tags from source. This matches the image names in the shared Compose file. The risk is that `latest-*` on the Development VM means the locally built images, not a published Release; the VM boundary keeps those tags and data away from Production.

Configuration is production-safe by default: `NODE_ENV` defaults to `production`, and database schema synchronization is fixed off with `DB_SYNCHRONIZE=false`. Development opts in by setting `NODE_ENV=development`. The Docker rebuild in `maintain.sh` checks the effective `NODE_ENV` and runs only on the Development VM. `setup.sh` is the Production VM's only installer and service-management entry point; Install and Update check that `NODE_ENV` is `production` and `BACKUP_RECOVERY_ENVIRONMENT` is `false`.

`setup.sh` installs from one published Release. It downloads that Release's Compose file and `.env.example`, then uses the matching versioned application images. The single `.env.example` is the only configuration template; `setup.sh` creates the Production VM's `.env` from the matched Release template.

## Rejected alternatives

- **Compose profiles and override files:** retain multiple paths through the runtime configuration and can produce different effective settings.
- **`ERP2_VERSION`:** adds a second version selector when `setup.sh` already fixes one target Release and keeps its files and images matched.
- **A separate Development script:** duplicates the shared Compose workflow and its environment checks; `maintain.sh` already owns Development VM maintenance.

## Operational guidance

See the [Backup & Restore runbook](../deployment/BACKUP_RESTORE_RUNBOOK.md) and [PostgreSQL 19 major-upgrade runbook](../deployment/POSTGRES_19_MAJOR_UPGRADE_RUNBOOK.md) for recovery and upgrade procedures. See [README deployment instructions](../../README.md) for Development VM startup and Production VM installation.
