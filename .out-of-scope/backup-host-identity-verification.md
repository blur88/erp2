# Backup host-identity verification

ERP2 does not check a host's identity before it runs production Backup behaviour: manual, scheduled and catch-up Backups, startup cleanup and retention. Whether a backend acts as a production host is decided only by the explicit `BACKUP_RECOVERY_ENVIRONMENT` activation marker and the recovery hold described in the Backup & Restore runbook.

This is a deferral tied to the storage design, not a permanent rejection. See [When to reconsider](#when-to-reconsider).

## Why this is out of scope

The check was proposed (#2121) against an earlier design, in which Backup storage was shared and off the host: first Amazon S3, then a dedicated TrueNAS mount. With shared storage, a second machine started from a copy of the production `.env` (marker `false`) would have run retention against the same storage as production and could have deleted production's Backups.

Under the approved Local Backup architecture (ADR-0004), Backup storage is a persistent directory inside the ERP2 VM. A separate recovery VM has its own, isolated Backup storage. Copying the production `.env` to it does not give it access to production's Backups: its Backups and retention can only write to its own disk. So the failure the check was meant to prevent cannot happen in this design.

A reliable host identity would also be hard to get here. The container `HOSTNAME` is the container ID and changes every time the container is recreated, and a cloned VM keeps the original's machine-id unless someone regenerates it. An unreliable check would block legitimate production restarts or let clones through, while adding configuration for no protection the current design needs.

## Safeguards that stay in place

Deferring the check does not loosen anything that already exists:

- The activation marker is exact. Only `false` is a production host and only `true` is a recovery environment. Anything else holds every Backup operation, and `docker-compose.prod.yml` refuses to start when the marker is unset or empty.
- A recovery environment starts only from the runbook's boot block. It sets the marker to `true` and passes no allow flag, so Backups, cleanup and retention stay held until an operator releases them.
- **The operator must never mount production Backup storage into a recovery environment.** The boot block mounts only an empty directory created for that environment. This is the one condition under which a copy could reach production's Backups, and it stays an operator responsibility documented in the runbook.

No runtime or configuration change came with this decision.

## When to reconsider

Revisit host-identity verification, or another guard that stops a copied configuration from acting as production, when:

- off-host or shared Backup storage is introduced, for example under #2116 (Amazon S3 with Object Lock, deferred);
- a demonstrated operational risk justifies it, such as an incident where a copy acted as production against Backups it should not have reached.

## Prior requests

- #2121: "Verify host identity before enabling production Backup behaviour"
