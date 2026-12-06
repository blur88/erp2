---
status: accepted and implemented; supersedes ADR-0003
---

# Backups run inside ERP2 and stay in the ERP2 VM; restore never needs ERP2

The ERP2 backend creates every Backup itself. It runs the PostgreSQL 19 client tools, copied into its image from the same official `postgres` image the database runs. The backend's existing NestJS scheduler takes one Backup a day, at a time administrators set in Asia/Kuala_Lumpur (02:00 by default), plus one catch-up after a missed occurrence, and administrators can take one at any time. A single in-process lock stops two from running at once. Each Backup is one unencrypted local `backup.tar` archive with a v2 manifest. Backups are written to Backup storage, a persistent directory inside the ERP2 VM, verified from there and published by writing their manifest last. That directory is the only record of which Backups exist. Restoring is an operator procedure in [the Backup & Restore runbook](../deployment/BACKUP_RESTORE_RUNBOOK.md) that needs only a Backup's files and standard tools. A timed Restore drill must pass before ERP2's first production deployment.

This supersedes and reverses the direction of [ADR-0003](0003-remove-app-managed-backups.md), which moved backups out of the app because its Alpine image had no PostgreSQL 19 client. Copying the binaries from the matching `postgres` image fixes that without a new service. The owner needs to manage Backups from inside ERP2. The decisions behind this ADR were settled while designing #2067 and revised in #2106.

**Implementation status.** Implemented. Backups inside ERP2 first shipped in Release v4.1.0, and the 2026-12-02 revision (unencrypted local Backups) in v4.3.0. Implementation is not production verification: the timed Restore drill required before the first production deployment is a separate gate, tracked in #2118 and stated in [the README](../../README.md#first-production-deployment).

**Revision (2026-11-29).** This ADR was first accepted with Backups sent every 30 minutes to a dedicated Amazon S3 bucket with versioning and compliance-mode Object Lock, a short-lived Local copy on the machine, and a Healthchecks.io heartbeat raising the overdue alert. ERP2 is used part-time, so the owner judged that cloud infrastructure, external monitoring and a one-hour RPO were disproportionate. The S3 and heartbeat decisions are **deferred, not rejected**. Their rationale stays below and in the [backup tooling research](../research/postgres-19-backup-tooling.md), and they can be reconsidered when there is a demonstrated requirement. A dedicated TrueNAS mount for Backup storage was considered next and dropped, because every ERP2 VM is already backed up to TrueNAS by the existing infrastructure. The Backup time and the retention counts then became administrator settings, with 02:00 and 7 daily, 4 weekly and 3 monthly as defaults; the frequency stays once daily and the timezone fixed.

**Revision (2026-12-02, #2143).** Backups remain local and are unencrypted. The owner accepts that anyone who obtains a Backup, including through an owner-managed external VM backup, can read business data and password hashes. ERP2 neither manages nor verifies external VM backups and claims no recovery point or off-host protection from them. Restore remains independent of a running ERP2 and needs only the Backup files and standard tools. Removing encryption avoids additional key setup and custody; it does not improve protection against disk loss, theft, fire or ransomware.

## Considered Options

- **age encryption (originally accepted)**: dropped on 2026-12-02. The owner accepted the confidentiality risk to remove key setup and custody; no encrypted Backup needs to stay recoverable.

- **Operator-run tools or a backup sidecar (the ADR-0003 direction)**: rejected. In-app management was a real requirement, and a sidecar would have needed a second service and a way for the backend to send it commands, without improving correctness.
- **pgBackRest, WAL-G or Barman, with WAL archiving and PITR**: rejected for now. None states support for PostgreSQL 19.0 final. A daily logical dump meets the 24-hour RPO target, and WAL archiving adds an outage risk: PostgreSQL shuts down hard if the WAL disk fills.
- **Amazon S3 with versioning and compliance-mode Object Lock, with a restricted production credential (originally accepted)**: deferred. It was chosen because TrueNAS runs on the same physical machine and so is not off-host. Backblaze B2, Wasabi and Cloudflare R2 were rejected because B2's documentation doesn't confirm that a credential can be limited to hiding versions without purging them, Wasabi has minimum charges and enables Object Lock only when a bucket is created, and R2 has no versioning. Governance mode was rejected because a stolen admin credential could bypass it.
- **A hosted Healthchecks.io heartbeat (originally accepted)**: deferred. It alerted even when ERP2 or the machine was down, which in-app status cannot do.
- **A dedicated TrueNAS mount for Backup storage**: dropped. The infrastructure already backs up the whole VM to TrueNAS, so a mount would add host setup and a new failure mode, a missing mount that silently sends Backups to another disk, without giving protection the VM backup doesn't already give.
- **Relying on the VM backup alone**: rejected. It is managed outside ERP2, which can't show, check or restore it, and a copy of a running VM is not an application-consistent, checked Backup.
- **Restoring from the ERP2 UI**: rejected for now. A restore replaces the database the running app depends on, so a single runbook path, rehearsed every three months, is more reliable than two.

## Consequences

- The backend image's PostgreSQL client and the database image must stay on the same version. An alignment test and a version check at startup enforce this.
- Backup storage shares the VM's storage with the live data, so losing the VM's disk loses both. Recovery from that depends on the infrastructure VM backup, which ERP2 neither manages nor verifies. ERP2 claims no protection from external VM backups against losing the machine, theft, fire or ransomware. The owner has accepted this risk for the first production deployment (#2067).
- A VM backup is not a Backup. ERP2 makes no claim about its frequency, consistency, retention, restorability or location. Backup status, the RPO and the Restore drill are based only on Backups.
- Nothing alerts when ERP2 or the host is down. The Backup page is the only monitoring, and a daily schedule does not guarantee a 24-hour RPO.
