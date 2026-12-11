# ERP System

A full-stack Enterprise Resource Planning (ERP) system for small-to-medium businesses,
covering inventory, sales, purchasing, accounting, and reporting with JWT authentication
and role-based access control.

## Tech Stack

- **Frontend**: React 19 + TypeScript 6 + Material-UI v9 + Redux Toolkit + Vite
- **Backend**: NestJS 11 + TypeORM + PostgreSQL + Redis 8
- **Infrastructure**: Docker + NGINX + Node.js 24

## Features

- JWT authentication with refresh token rotation and account lockout
- Role-based access control (Admin, Manager, Sales, Inventory, Procurement)
- Inventory management with soft-delete and stock tracking
- Sales orders, invoices, and payment processing
- Purchasing with supplier and goods-received management
- Double-entry accounting with bank reconciliation and financial reports
- Price list management with effective dates and bulk operations
- Dashboard analytics over HTTP; realtime updates are not implemented
- Audit logging for all operations
- Excel and PDF report exports

## Prerequisites

- [Docker](https://www.docker.com/) and Docker Compose
- Node.js 24+ (for local development without Docker)

## Quick Start

```bash
# Clone the repository
git clone <repository-url>
cd erp2

# Copy and configure .env from .env.example first. For a Development VM, set
# NODE_ENV=development and BACKUP_RECOVERY_ENVIRONMENT=false in .env.
# Build and start all services from the one Compose file.
BUILDX_GIT_LABELS=1 BUILDX_GIT_CHECK_DIRTY=1 docker compose up -d --build

# Access the application
# Frontend:     http://localhost:3000
# Backend API:  http://localhost:3000/api
# API Docs:     http://localhost:3000/api/docs
```

**Default credentials** — change immediately after first login:
- Username: `admin`
- Password: `Admin@123!`

## Configuration

Copy `.env.example` to `.env` and set the following:

```env
# Database
DATABASE_HOST=postgres
DATABASE_PORT=5432
DATABASE_NAME=erp_db
DATABASE_USER=erp_user
DATABASE_PASSWORD=your_secure_password

# Redis
REDIS_HOST=redis
REDIS_PORT=6379
REDIS_PASSWORD=

# JWT — generate with: node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
JWT_SECRET=your_secret_min_128_chars
JWT_ACCESS_TOKEN_EXPIRY=15m
JWT_REFRESH_TOKEN_EXPIRY=7d
```

The frontend uses the fixed same-origin API (`/api`) path through the NGINX Ingress in both Development and Production. Endpoint configuration is not required.

## Development

```bash
# Backend
cd backend
npm install
npm run start:dev       # hot reload
npm run test            # unit tests
npm run test:e2e        # end-to-end tests
npm run test:cov        # coverage report

# Frontend
cd frontend
npm install
npm run dev             # Vite dev server
npm run test            # Vitest unit tests
npm run type-check      # TypeScript check

# Database migrations
cd backend
npm run migration:generate --name=DescriptiveName
npm run migration:run
npm run migration:revert
```

Backend source changes in Docker require a [targeted rebuild](#development-vm).

The backend E2E suite boots the application with Redis and exercises memory monitoring. See the [Redis operator runbook](docs/deployment/REDIS_MEMORY_PRESSURE_RUNBOOK.md).

## API Reference

All endpoints require `Authorization: Bearer <token>` except `/api/auth/login` and `/api/auth/register`.

Interactive API documentation is available at `http://localhost:3000/api/docs`.

Key endpoint groups:
- `POST /api/auth/login` — obtain access + refresh tokens
- `/api/inventory/products` — product CRUD
- `/api/sales-orders` — sales order management
- `/api/purchasing/purchase-orders` — purchase order management
- `/api/accounting/journal-entries` — double-entry accounting
- `/api/price-lists` — pricing management

## Deployment

ERP2 uses one `docker-compose.yml` and one `.env.example` on separate Development and Production VMs.

### Development VM

Set `NODE_ENV=development` and `BACKUP_RECOVERY_ENVIRONMENT=false` in the Development VM's `.env`. Start or rebuild the local source with:

```bash
BUILDX_GIT_LABELS=1 BUILDX_GIT_CHECK_DIRTY=1 docker compose up -d --build
```

To build the images without starting containers, run:

```bash
BUILDX_GIT_LABELS=1 BUILDX_GIT_CHECK_DIRTY=1 docker compose build
```

To rebuild and restart a single service, pass its name to both commands. For example:

```bash
BUILDX_GIT_LABELS=1 BUILDX_GIT_CHECK_DIRTY=1 docker compose build backend &&
  docker compose up -d backend
```

Pass both Buildx settings in the command environment as shown above. Compose's `.env` supplies interpolation values, while Buildx reads its settings from the process environment. Both settings are supplied automatically by the `./maintain.sh` Docker rebuild menu after it checks that the effective `NODE_ENV` is `development`.

Buildx sets the `org.opencontainers.image.revision` label on the backend, frontend and nginx images. From any directory on the Development VM, inspect a local image by tag:

```bash
docker image inspect blur88/erp2:latest-backend --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}'
```

The label contains the full Git HEAD SHA. Buildx appends `-dirty` for repository-wide changes, including modified tracked files, untracked files and Git-ignored files such as the root `.env`. The SHA identifies the base commit and the suffix indicates additional checkout state. Application versions continue to follow [ADR-0002](docs/adr/0002-tags-only-releases.md).

### Production VM

In the Production VM's empty installation directory, download `setup.sh` from the latest GitHub Release and make it executable only after the download succeeds:

```bash
set -o pipefail &&
  release_tag="$(curl -fsSL https://api.github.com/repos/blur88/erp2/releases/latest |
    sed -nE 's/^[[:space:]]*"tag_name":[[:space:]]*"([^"]+)".*/\1/p')" &&
  test -n "$release_tag" &&
  curl -fL "https://raw.githubusercontent.com/blur88/erp2/${release_tag}/setup.sh" -o setup.sh &&
  chmod +x setup.sh
```

Then run `./setup.sh` and choose **Install**. Use `setup.sh` only on the Production VM.

### Credential exposure in earlier Releases

Every Release up to and including `v4.3.11` is affected by plaintext credential logging ([#2184](https://github.com/blur88/erp2/issues/2184)). Treat source builds made before this fix as affected too. A new password set through change-password may be in backend logs, including the bootstrap administrator's first password. The confirmation password sent to register may also be logged; no ERP2 screen uses register, so this affects direct API calls only.

Upgrade to a Release containing this fix **before changing any potentially exposed password**, starting with the bootstrap administrator's. Changing a password before upgrading logs it again.

Backend container logs retain up to five rotated files of 50 MB and survive container restarts. Removing or recreating a container discards that container's own log, but copies may remain in exported `docker logs` output, owner-managed VM backups or snapshots that include Docker's data, externally shipped logs, and saved evidence or support files. ERP2 Backups (`backup.tar`) contain the database dump, globals and uploads, not container logs.

Handle remaining copies under the owner's access and retention policy. No single action can be assumed to remove every historical copy.

### First production deployment

Backups are local, unencrypted `backup.tar` archives with v2 manifests. Anyone obtaining one, including through an owner-managed external VM backup, can read business data and password hashes; the owner accepts this risk. ERP2 does not manage or verify external VM backups. Restore uses the Backup files and standard tools independently of a running ERP2. Keep Backup storage private (0700 directories and 0600 files).

The first production deployment is blocked until a successful, timed Local Restore drill has passed. The drill restores a Backup from Backup storage into a clean, isolated recovery environment, separate from the installation that took the Backup, as described in [the Backup & Restore runbook](docs/deployment/BACKUP_RESTORE_RUNBOOK.md), which is also the procedure for every later restore. Record the drill as described in [runbook rehearsal evidence](CODING_STANDARDS.md#runbook-rehearsal-evidence). The runbook and its Restore drill are the only Backup and Restore gate for the first production deployment. Other production-readiness blockers are tracked as GitHub issues.

For this gate, "first production deployment" means commencing live business use. ERP2 may be installed and operated on the Production VM solely for pre-go-live verification, including Backup storage checks and taking the Backup for the timed Local Restore drill, which restores it into the isolated recovery environment. Live business use remains prohibited until the gate is satisfied and all applicable production-readiness blockers are resolved.

## Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Write tests for new functionality
4. Ensure all tests pass (`npm run test`)
5. Submit a pull request

## License

Copyright (c) 2026 MF Global Network. All rights reserved.

This software is proprietary. Personal and internal business use is permitted.
Commercial use, resale, or redistribution is not permitted without written permission.

See [LICENSE](LICENSE) for full terms.
