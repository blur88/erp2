# Backup & Restore runbook

This is the only procedure for restoring ERP2 from a Backup. It needs the Backup
bucket, the `age` private key and standard tools. It does not need ERP2 to be
running, and it does not use the ERP2 interface. Terms such as Backup, Local
copy, Verified Backup and Restore drill are defined in [GLOSSARY.md](../../GLOSSARY.md).
The design is in [ADR-0004](../adr/0004-integrated-backup-and-independent-restore.md).

Read the whole runbook before you start. Do not run a restore on a host where
the existing data is the only copy you have until the pre-restore Backup in
[Keep the existing data](#keep-the-existing-data) is confirmed.

## Before you start

Keep these off the production machine. Retrieve them only for the restore, and
remove the local copies afterwards.

- **The `age` private key** that matches `BACKUP_AGE_RECIPIENT`. The production
  machine holds only the public recipient. Store the key in a password manager
  or offline store that you can reach without this host.
- **Amazon S3 credentials** with read access to the Backup bucket for the restore.
  The production credential can create delete markers but cannot purge versions
  or change bucket protection. Keep the restore credential separate from it.
- **Healthchecks.io access.** You do not need it to restore, but the heartbeat
  alerts stay silent unless someone can read them after the restore.
- **Standard tools** on the restore host: `aws` (AWS CLI v2 or later), `age`
  1.x, `jq`, `sha256sum`, `tar`, and the PostgreSQL 19 client (`psql` and
  `pg_restore`). The PostgreSQL client must be major version 19, the same major
  as the server it restores into. Use the matching client from the
  `postgres:19` image if your host has none.
- **The Release image** the Backup came from, or the released image you are
  restoring with. Its version must match the Backup's manifest. See
  [Restoring unreleased Backups](#restoring-unreleased-backups) for the exception.

The restore host must be a clean PostgreSQL 19 server with no application
databases (only `postgres`, `template0` and `template1`). The restore commands
refuse to run into a server that holds other databases unless you confirm
(see [Confirm before overwriting](#confirm-before-overwriting)).

## Recovery environments

A copy of ERP2 booted from a restored database inherits the production Backup
settings and, usually, the production Backup bucket. Retention deletes objects,
and production heartbeat URLs signal production health. Such a copy must not
touch the bucket or signal production until an operator decides it may.

The activation marker is explicit, and nothing is inferred from its absence:

| Variable | Value | Effect |
|---|---|---|
| `BACKUP_RECOVERY_ENVIRONMENT` | `false` | A production host. Backups, scheduling, retention and heartbeat pings run. |
| `BACKUP_RECOVERY_ENVIRONMENT` | `true` | A recovery environment. Holds Backups (manual and scheduled) and retention until the allow flag is set. Heartbeat pings are never sent from it. |
| `BACKUP_RECOVERY_ENVIRONMENT` | unset, empty or any other value | Not a production host. Holds everything, and the allow flag cannot release it. Production Compose refuses to start when the marker is unset or empty. |
| `BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION` | `true` | Releases the hold on scheduling, manual Backups and retention in a `true` environment. Set it only after [Check ERP2 and the restored settings](#check-erp2-and-the-restored-settings). Only the exact value `true` releases it. |

`docker-compose.prod.yml` requires the marker: `docker compose up` stops with a message
naming it when it is unset or empty. On a production host, set
`BACKUP_RECOVERY_ENVIRONMENT=false` in `.env` before the first start. The development file
`docker-compose.yml` defaults to `true`, so a development stack holds Backups unless you set
`false`. A backend whose marker is not exactly `false` or `true` shows the hold and its reason on the
Backup & Restore page. Compose reads the marker for every command on the production file, so a host
whose `.env` lacks it cannot run `docker compose -f docker-compose.prod.yml stop backend` either. Set
the marker first.

A production host installed before this requirement has a `.env` that `setup.sh` does not rewrite.
Add `BACKUP_RECOVERY_ENVIRONMENT=false` and `BACKUP_LOCAL_COPY_HOST_DIR=<a directory owned by uid 1001>`
to `.env` before the next Compose command. Until you do, Compose refuses to run.

While the hold applies, a manual Backup is refused with HTTP `503` and the
reason. No Backup starts. `GET /api/backups/status` shows the reason in
`recoveryHold`, reports scheduling as `unavailable` with the same reason, and
records the last retention pass as `skipped`.

Recovery environments use read-only credentials. The application cannot tell a
read credential from a write credential, so the protection is the hold on every
path that writes or deletes, together with a restore credential that you can
revoke after the drill. Do not give a recovery environment the production
write credential, and do not copy production heartbeat URLs into it.

## Stop writers and scheduled jobs

Before you restore anything, stop every process that can write to the database,
uploads or the Backup bucket:

```bash
docker compose -f docker-compose.prod.yml stop backend
```

Stop any other ERP2 backend that shares the database or the bucket, and confirm
that no Backup is running on the source host. A running Backup is visible at
`GET /api/backups/status` as `running` (not `null`) until it finishes.

## Keep the existing data

Do this before you stop the writers in [Stop writers and scheduled jobs](#stop-writers-and-scheduled-jobs).
Take a Backup of the existing data on the production host, while the host and its
database are still reachable. Only a production host can take a Backup: the recovery
hold refuses Backups in a recovery environment, and that is deliberate.

1. On the production host, confirm `BACKUP_RECOVERY_ENVIRONMENT=false` and that the
   Backup & Restore page shows no recovery hold.
2. Start a Backup from the Backup page, or with `POST /api/backups`. Wait until
   `GET /api/backups` lists it as complete, and note its recovery point.
3. Keep that recovery point with the restore notes.

If the production host is gone, or its database cannot be reached, record that the
pre-restore Backup could not be taken. Keep the host's PostgreSQL data directory and
uploads directory as they are, and copy them aside before you overwrite them.

## Restore commands

Each block below runs in one shell, in order. The Restore drill in CI runs
exactly these blocks against a clean PostgreSQL 19 cluster, so keep them
self-contained. Set the variables first:

| Variable | Meaning |
|---|---|
| `RESTORE_DIR` | An empty directory for the downloaded files, with mode `0700`. |
| `RESTORE_RECOVERY_POINT` | The Backup's recovery point, for example `20261128T100000000Z`. |
| `RESTORE_SOURCE` | `local` to copy from the Local copy directory, or `cloud` to copy from the bucket. |
| `RESTORE_LOCAL_COPY_DIR` | The Local copy directory (`BACKUP_LOCAL_COPY_DIR`), for `local` only. |
| `RESTORE_BUCKET` | The Backup bucket, for `cloud` only. |
| `RESTORE_RELEASE` | The version of the Release you are restoring with, for example `1.4.2`. |
| `RESTORE_ALLOW_UNRELEASED` | Set to `1` only for an unreleased Backup. |
| `AGE_IDENTITY_FILE` | The `age` private key file, copied from off the machine. Delete it afterwards. |
| `RESTORE_UPLOADS_DIR` | The empty uploads directory the restored ERP2 will mount. |
| `RESTORE_CONFIRM` | The recovery point, typed by the operator, when the target holds data. |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` | The clean PostgreSQL 19 server. `PGUSER` is its bootstrap superuser. |
| `PGSSLMODE` | Required, and exported. `verify-full` or `disable`, and no other value. There is no default, because the client's default (`prefer`) falls back to an unencrypted connection that carries `PGPASSWORD`. |
| `PGSSLROOTCERT` | Required with `verify-full`, and exported: the CA certificate file that signed the server's certificate, or `system` for a certificate that the operating system trusts. |

The restore commands support three configurations. Pick one and export its variables:

- **Plaintext:** `PGSSLMODE=disable`. Only for a server on a network you control, because `PGPASSWORD` crosses the network unencrypted.
- **System-trusted CA:** `PGSSLMODE=verify-full` and `PGSSLROOTCERT=system`.
- **Private CA:** `PGSSLMODE=verify-full` and `PGSSLROOTCERT=/path/to/ca.pem`.

`verify-full` checks the certificate chain and the host name. A connection that fails that check stops
the restore before anything on the target changes. The commands never retry without verification.

### Fetch the Backup

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
for name in RESTORE_DIR RESTORE_RECOVERY_POINT RESTORE_SOURCE RESTORE_RELEASE AGE_IDENTITY_FILE \
  RESTORE_UPLOADS_DIR PGHOST PGPORT PGUSER PGPASSWORD PGSSLMODE; do
  [ -n "${!name:-}" ] || fail "$name is not set"
done
for name in PGHOST PGPORT PGUSER PGPASSWORD PGSSLMODE; do
  printenv "$name" >/dev/null 2>&1 || fail "$name must be exported (export $name): psql and pg_restore read it from the environment"
done
case "$PGSSLMODE" in
  verify-full)
    [ -n "${PGSSLROOTCERT:-}" ] || fail "PGSSLROOTCERT is required with verify-full: a CA certificate file, or system"
    printenv PGSSLROOTCERT >/dev/null 2>&1 || fail "PGSSLROOTCERT must be exported (export PGSSLROOTCERT)"
    if [ "$PGSSLROOTCERT" != system ]; then [ -r "$PGSSLROOTCERT" ] || fail "PGSSLROOTCERT is not a readable file"; fi
    ;;
  disable) ;;
  *) fail "PGSSLMODE must be verify-full (TLS server) or disable (plaintext server you control)" ;;
esac
printf '%s' "$RESTORE_RECOVERY_POINT" | grep -Eq '^[0-9]{8}T[0-9]{9}Z$' || fail "RESTORE_RECOVERY_POINT is not a recovery point"
[ -d "$RESTORE_DIR" ] && [ -z "$(ls -A "$RESTORE_DIR")" ] || fail "RESTORE_DIR must be an empty directory"
case "$RESTORE_SOURCE" in
  local)
    [ -n "${RESTORE_LOCAL_COPY_DIR:-}" ] || fail "RESTORE_LOCAL_COPY_DIR is not set"
    cp "$RESTORE_LOCAL_COPY_DIR/$RESTORE_RECOVERY_POINT/manifest.json" "$RESTORE_DIR/manifest.json"
    cp "$RESTORE_LOCAL_COPY_DIR/$RESTORE_RECOVERY_POINT/backup.tar.age" "$RESTORE_DIR/backup.tar.age"
    ;;
  cloud)
    [ -n "${RESTORE_BUCKET:-}" ] || fail "RESTORE_BUCKET is not set"
    aws s3 cp "s3://$RESTORE_BUCKET/backups/$RESTORE_RECOVERY_POINT/manifest.json" "$RESTORE_DIR/manifest.json"
    aws s3 cp "s3://$RESTORE_BUCKET/backups/$RESTORE_RECOVERY_POINT/backup.tar.age" "$RESTORE_DIR/backup.tar.age"
    ;;
  *) fail "RESTORE_SOURCE must be local or cloud" ;;
esac
```

### Check the manifest, checksum and Release

Do this before anything touches the target. Every check must pass.

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
manifest="$RESTORE_DIR/manifest.json"
archive="$RESTORE_DIR/backup.tar.age"
jq -e --arg rp "$RESTORE_RECOVERY_POINT" '
  .format_version == 1
  and .recovery_point == $rp
  and .archive.name == "backup.tar.age"
  and .postgres.server_major == 19
  and .postgres.client_major == 19
  and .checks.uploads_references == "passed"
  and .checks.dump_readable == "passed"
  and .checks.application_role_in_globals == "passed"' "$manifest" >/dev/null \
  || fail "the manifest does not describe this Backup, or its checks did not pass"
want_sha="$(jq -r .archive.sha256 "$manifest")"
want_size="$(jq -r .archive.size "$manifest")"
got_sha="$(sha256sum "$archive" | cut -d' ' -f1)"
got_size="$(stat -c %s "$archive")"
[ "$got_sha" = "$want_sha" ] && [ "$got_size" = "$want_size" ] \
  || fail "the archive does not match the manifest checksum or size"
release="$(jq -r .release "$manifest")"
if [ "$release" = unreleased ]; then
  [ "${RESTORE_ALLOW_UNRELEASED:-}" = 1 ] \
    || fail "this Backup is unreleased; read 'Restoring unreleased Backups' before setting RESTORE_ALLOW_UNRELEASED=1"
  printf 'restore: unreleased Backup accepted by RESTORE_ALLOW_UNRELEASED\n'
else
  [ "$release" = "$RESTORE_RELEASE" ] \
    || fail "the Backup is from Release $release, but this restore uses Release $RESTORE_RELEASE"
fi
printf 'restore: manifest, checksum and Release (%s) checked\n' "$release"
```

### Decrypt and unpack

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
age -d -i "$AGE_IDENTITY_FILE" -o "$RESTORE_DIR/backup.tar" "$RESTORE_DIR/backup.tar.age"
members="$(tar -tf "$RESTORE_DIR/backup.tar" | sort | tr '\n' ' ')"
[ "$members" = "erp_db.dump globals.sql uploads.tar " ] || fail "unexpected archive members: $members"
mkdir -m 0700 "$RESTORE_DIR/parts"
tar -xf "$RESTORE_DIR/backup.tar" -C "$RESTORE_DIR/parts"
pg_restore --exit-on-error --file=/dev/null "$RESTORE_DIR/parts/erp_db.dump" || fail "the database dump cannot be read"
rm -f "$RESTORE_DIR/backup.tar"
printf 'restore: archive decrypted and unpacked\n'
```

### Confirm before overwriting

The target must be a clean PostgreSQL 19 server. If it already holds a database
other than the maintenance ones, or the uploads directory is not empty, the
restore needs the recovery point typed again as `RESTORE_CONFIRM`. Take the
pre-restore Backup first (see [Keep the existing data](#keep-the-existing-data)).

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
server_major="$(psql -d postgres -Atc 'SHOW server_version_num')" \
  || fail "could not connect to the target with PGSSLMODE=$PGSSLMODE (check the server certificate, its host name and PGSSLROOTCERT)"
[ "$((server_major / 10000))" -eq 19 ] || fail "the target server must be PostgreSQL 19"
if [ "$PGSSLMODE" = verify-full ]; then
  tls_on="$(psql -d postgres -Atc 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')"
  [ "$tls_on" = t ] || fail "PGSSLMODE=verify-full, but this connection is not encrypted"
fi
user_databases="$(psql -d postgres -Atc "SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1')")"
uploads_used=""
if [ -n "$(ls -A "$RESTORE_UPLOADS_DIR" 2>/dev/null || true)" ]; then uploads_used=1; fi
if [ "$user_databases" != "0" ] || [ -n "$uploads_used" ]; then
  [ "${RESTORE_CONFIRM:-}" = "$RESTORE_RECOVERY_POINT" ] \
    || fail "the target holds data; type the recovery point ($RESTORE_RECOVERY_POINT) as RESTORE_CONFIRM to overwrite it"
  printf 'restore: overwrite confirmed for %s\n' "$RESTORE_RECOVERY_POINT"
fi
```

### Restore globals, then the database, then uploads

Globals hold the roles. The bootstrap superuser already exists on the new
server, so its `CREATE ROLE` line is removed. That line must appear exactly once,
or the restore stops.

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
parts="$RESTORE_DIR/parts"
# pg_dumpall writes a role name unquoted when it is a plain identifier, and quoted otherwise.
quoted="CREATE ROLE \"$PGUSER\";"
plain="CREATE ROLE $PGUSER;"
bootstrap_count="$(grep -cxF -e "$quoted" -e "$plain" "$parts/globals.sql" || true)"
[ "$bootstrap_count" = 1 ] || fail "expected exactly one CREATE ROLE for the bootstrap role, found $bootstrap_count"
awk -v quoted="$quoted" -v plain="$plain" '$0 != quoted && $0 != plain' "$parts/globals.sql" > "$parts/globals.filtered.sql"
psql -d postgres -v ON_ERROR_STOP=1 --single-transaction -f "$parts/globals.filtered.sql" >/dev/null
pg_restore --exit-on-error --create -d postgres "$parts/erp_db.dump"
printf 'restore: globals and database restored\n'
```

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
mkdir -p "$RESTORE_UPLOADS_DIR"
[ -z "$(ls -A "$RESTORE_UPLOADS_DIR")" ] || fail "RESTORE_UPLOADS_DIR is not empty; the confirmation step should have stopped this"
tar -xf "$RESTORE_DIR/parts/uploads.tar" -C "$RESTORE_UPLOADS_DIR"
printf 'restore: uploads restored to %s\n' "$RESTORE_UPLOADS_DIR"
```

## Boot the recovery environment

Prefer the block below to a copy of the production `.env`. A copy carries the production
write key, the production heartbeat URLs and the production activation settings. If you
copy it anyway, change these lines in the copy before the backend starts:

- `BACKUP_RECOVERY_ENVIRONMENT=true`.
- `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY`: the restore read key, never the production key.
- `BACKUP_HEARTBEAT_URL_PRIMARY` and `BACKUP_HEARTBEAT_URL_SECONDARY`: empty.
- `BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION`: unset.

Then open the Backup & Restore page and check that it shows the recovery hold with its reason.
ERP2 treats a copy that still says `false` as a production host, and nothing stops it. This check
is the only guard, and it catches such a copy only if you look. While the allow flag is unset, the hold
blocks every write and delete from a copy that says `true`. The application cannot tell a read key from
a write key, so replacing the key is the protection that matters once the allow flag is set. See the
residual risk in [Residual risks](#residual-risks).

Start ERP2 from the Release you chose, with the restored database and uploads,
the Backup settings it inherits, and the recovery marker. On a Compose host, make the
changes listed above in the copy of `.env`, set `BACKUP_RECOVERY_ENVIRONMENT=true`, and
start the stack with the restored data; `docker-compose.prod.yml` passes the marker to the
backend. The example below does the same with `docker run`. Keep
`BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION` unset for now.

```bash
docker run -d --name erp-recovery --network <recovery-network> \
  -v "$RESTORE_UPLOADS_DIR:/app/uploads" \
  -e BACKUP_RECOVERY_ENVIRONMENT=true \
  -v "<host-directory-for-the-local-copy>:/var/lib/erp-backups" \
  -e DB_HOST=<restored-server> -e DB_PORT=5432 -e DB_USERNAME="$PGUSER" \
  -e DB_PASSWORD="$PGPASSWORD" -e DB_DATABASE=<database-from-the-backup> \
  -e DB_SSL=false -e DB_SYNCHRONIZE=false \
  -e JWT_SECRET=<new-jwt-secret> -e REDIS_HOST=<redis> \
  -e BACKUP_LOCAL_COPY_DIR=/var/lib/erp-backups \
  -e BACKUP_S3_BUCKET="$RESTORE_BUCKET" -e BACKUP_S3_REGION=<region> \
  -e BACKUP_S3_ENDPOINT="${RESTORE_S3_ENDPOINT:-}" -e BACKUP_S3_FORCE_PATH_STYLE="${RESTORE_S3_FORCE_PATH_STYLE:-false}" \
  -e BACKUP_S3_ACCESS_KEY_ID=<restore-read-key-id> -e BACKUP_S3_SECRET_ACCESS_KEY=<restore-read-secret> \
  -e BACKUP_AGE_RECIPIENT=<age-public-recipient> \
  erp-backend:<release-version>
```

Leave `RESTORE_S3_ENDPOINT` empty for AWS. For S3-compatible storage, set it to the endpoint and `RESTORE_S3_FORCE_PATH_STYLE=true`. Give the recovery environment a storage credential you can revoke. Mount a host directory you choose for the Local copy, as the production Compose file does, so the copy is not written into the container. The block sends `DB_PASSWORD` with `DB_SSL=false`, which is plaintext. Use the same TLS choice as the restore: if the restore used `PGSSLMODE=verify-full`, set `DB_SSL=true` in place of `DB_SSL=false`, and for a private CA set `DB_SSL_CA` to the CA certificate's PEM content. Leave `DB_SSL_CA` unset for a system-trusted certificate. The application and the Backup tools read those settings the same way. Keep `DB_SSL=false` only where the restore used `PGSSLMODE=disable`. Leave the `BACKUP_HEARTBEAT_*` variables unset here. A recovery environment never
sends a heartbeat, even after the allow flag is set, so the Healthchecks.io checks are not
touched by a copy of ERP2 that is only being checked. The status reports the unset heartbeat
variables as a configuration warning, which is expected in this environment. Production heartbeat
URLs belong only on the production host, which runs with `BACKUP_RECOVERY_ENVIRONMENT=false`.

## Check ERP2 and the restored settings

Before scheduling and retention resume, confirm the restored system is what you
expect. Sign in as an administrator and check each item:

1. `GET /api/health` returns `200`.
2. The Backup settings are the ones you expect: `GET /api/backups/settings` returns
   `"state": "valid"` with the intended interval and retention values. If the
   state is `invalid` or `missing`, correct them with `PUT /api/backups/settings`
   before you allow scheduling. Scheduling stays off until the settings are valid.
3. `GET /api/backups/status` reports `scheduling.state` as `unavailable` with the
   recovery-environment reason. Nothing has been scheduled yet.
4. The business data and the logo are the ones from the Recovery point. Check a
   known record and the company logo on the Settings page.
5. A login as a user you know works.

Only then allow scheduling and retention. Set
`BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true` on the recovery environment,
restart it, and confirm `GET /api/backups/status` reports `scheduling.state` as
`scheduled`. From this point the environment writes to the bucket, so only do this
on the production host, or on a recovery host whose Backup bucket you intend to
use.

## Restoring unreleased Backups

A Backup made from an image without a release version has `"release": "unreleased"`
in its manifest. Such a Backup is not Verified and does not count towards the
RPO. You can still restore it, but only deliberately:

1. Use the image the Backup was made with, if you still have it. Otherwise use
   the newest Release whose migrations include every migration the Backup's
   database had applied. Forward migrations run on start, so a newer image can
   open an older database, but never an older image a newer one.
2. Set `RESTORE_ALLOW_UNRELEASED=1` for the fetch and check blocks. Without it,
   the check stops.
3. Record in the restore notes which image you used. The manifest does not say
   which commit the Backup came from.

## Bucket access, credentials and history

ERP2 does not manage AWS. Everything in this section is done by the operator in
AWS, and none of it is exercised by the CI gate. The spec's operational
verification (a dedicated test bucket, outside CI) is what shows these controls
work. Until that verification is recorded, treat each procedure as unverified.

### Credential tiers

Three credential tiers protect the bucket. Keep them separate.

- **Root account.** MFA on, no access keys.
- **Admin identity.** MFA-protected and kept off the production machine. It is the
  only identity that recovers hidden versions.
- **Production IAM user.** No console access. Its access key is the only Backup
  credential in `.env`.

### IAM policy for the production user

The production user may only read, write and delete objects under the Backup
prefix, and list that prefix. Every action that could destroy history is denied
explicitly. Replace `<bucket>` with the bucket name. This is the policy the spec
describes, written as a starting point for the operator to review in AWS:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BackupObjects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::<bucket>/backups/*"
    },
    {
      "Sid": "BackupList",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<bucket>",
      "Condition": { "StringLike": { "s3:prefix": ["backups/*", "backups"] } }
    },
    {
      "Sid": "DenyHistoryAndProtectionChanges",
      "Effect": "Deny",
      "Action": [
        "s3:DeleteObjectVersion",
        "s3:BypassGovernanceRetention",
        "s3:PutObjectRetention",
        "s3:PutBucketObjectLockConfiguration",
        "s3:PutBucketVersioning",
        "s3:PutLifecycleConfiguration",
        "s3:PutBucketPolicy",
        "s3:DeleteBucketPolicy",
        "s3:PutBucketAcl",
        "s3:PutObjectAcl",
        "iam:*"
      ],
      "Resource": "*"
    }
  ]
}
```

Status: **not implemented in ERP2**; the operator applies it in AWS. The bucket
is also expected to have public access blocked, versioning on, and Object Lock in
compliance mode with a 14-day default retention. Its lifecycle rules permanently
delete noncurrent versions 45 days after they become noncurrent, remove expired
delete markers, and abort incomplete multipart uploads after one day. There is
no expiry of current objects and no storage-class transition.

### Rotating and revoking the production key

Rotation and revocation are manual. ERP2 does not rotate keys, read Secrets
Manager or use IAM Roles Anywhere (out of scope in the spec).

To rotate:

1. In IAM, create a second access key for the production user.
2. Set `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY` in `.env` to the new key, and restart the backend.
3. Check `GET /api/backups/status` shows `configured: true`, and `GET /api/backups` returns `"state": "ok"`.
4. In IAM, deactivate and then delete the old key.

To revoke after a suspected compromise, deactivate the key in IAM first, then
rotate as above. Revocation stops new writes and deletes by that key. It does not
remove objects it already wrote.

The restore credential is a separate, read-only key. Create it for the restore
and revoke it afterwards.

### Recovering a hidden version

Retention and an attacker's delete both add a delete marker over a Backup's objects.
The earlier versions stay in the bucket, and a listing no longer shows them. Recovery
reads the versions by `VersionId` and checks them before anything else changes, so the
bucket is not written until the Backup has passed its checks. The admin identity does
this, because the production user cannot list or read versions.

A publish writes the archive first and the manifest last. Choose the versions of one
Recovery point in that order:

1. List the versions of the Backup's prefix:
   `aws s3api list-object-versions --bucket <bucket> --prefix backups/<recovery-point>/ --output json > versions.json`
2. Choose the manifest version: the newest entry in `Versions` for `backups/<recovery-point>/manifest.json`.
   Note its `VersionId` and `LastModified`. Delete markers are in `DeleteMarkers` and are not versions to restore.
3. Choose the archive version: the newest entry in `Versions` for `backups/<recovery-point>/backup.tar.age`
   whose `LastModified` is not later than the manifest version's. Note its `VersionId`.
4. Fetch both versions into a new empty directory outside the restore target. Use the
   `RESTORE_DIR` the commands below use:
   `aws s3api get-object --bucket <bucket> --key backups/<recovery-point>/manifest.json --version-id <manifest-version-id> "$RESTORE_DIR/manifest.json"`
   `aws s3api get-object --bucket <bucket> --key backups/<recovery-point>/backup.tar.age --version-id <archive-version-id> "$RESTORE_DIR/backup.tar.age"`
5. Run [Check the manifest, checksum and Release](#check-the-manifest-checksum-and-release) on
   these two files, with `RESTORE_RECOVERY_POINT=<recovery-point>`. The manifest must describe
   that Recovery point, and its checksum and size must match the archive version. Continue
   with [Decrypt and unpack](#decrypt-and-unpack) only if every check passes. Nothing in the
   bucket has changed so far.
6. Optional, after the restore is checked: to list the Backup in ERP2 again, remove the delete
   marker of each object, archive first and manifest last, the order a publish uses:
   `aws s3api delete-object --bucket <bucket> --key backups/<recovery-point>/backup.tar.age --version-id <marker-version-id>`
   then the same for `manifest.json`. Remove only a marker for the versions you verified.
   Removing a marker is a write, so it comes last.

Status: **operator procedure, not verified in AWS**. The spec lists it under the
operational verification that is kept out of CI, tracked in #2116. The S3-compatible
server in CI is only a partial stand-in for AWS. A version protected by Object Lock
cannot be deleted before its retention ends, so this recovers a delete marker and never
removes a locked version.

### Retained-history review

Review the history with each monthly Restore drill (spec: "a monthly Restore
drill that also reviews the retained history"). The review is manual. The
application keeps no history table, and the bucket is the only record of which
Backups exist.

1. In `GET /api/backups/settings`, note the tiers: every Backup in the window,
   then the newest per day, week and month up to the configured counts.
2. In `GET /api/backups`, check that the listed recovery points match those
   tiers, and that the newest Verified Backup is present. Unreleased Backups are
   listed as not Verified.
3. In `aws s3api list-object-versions`, check for delete markers that no
   retention pass explains. A retention pass deletes a Backup's manifest first and
   then its archive. So a manifest with a delete marker and an archive still
   current is an interrupted deletion, which a later retention pass finishes. The
   retention pass removes an archive with no manifest once it is more than 24 hours
   old. Any other delete marker is unexplained.

### Residual risks

These are the limits the spec and ADR-0004 state. None is mitigated by ERP2.

- **Expired lock.** Object Lock guarantees only the last 14 days. Older Backups
  depend on the restricted production credential and the 45-day lifecycle grace
  period. A compromise that goes unnoticed for longer can destroy older history.
- **Compromised admin credentials.** The admin identity can change IAM and
  lifecycle configuration, which Object Lock does not protect. Monitor for those
  changes.
- **AWS account closure.** A closed account removes every copy in it. The age
  private key and the Healthchecks.io access must stay outside the account and
  outside the machine.
- **Heartbeat.** The heartbeat trusts the backend's confirmed ping and does not
  inspect the bucket, so its alert thresholds are approximate (ADR-0004).
- **A copied production `.env` that still says `false`.** The copy is a production host to
  ERP2: its Backups, retention and heartbeat pings run with the production key and URLs. ERP2
  cannot tell the copy from production, and records no host identity to detect it. The
  [copy steps](#boot-the-recovery-environment) and the manual check are the only protection.
  Scheduling and retention run as they do on production, with no allow flag needed, and write to
  the production bucket with the production key. This departs from the literal wording of #2113 and is an
  accepted residual risk.

## Restore drill

A Restore drill proves ERP2 works from an off-host Backup. Run it before the first
production deployment, and then monthly, using the Backup & Restore runbook:

1. Choose a Verified Backup from the bucket, not the Local copy.
2. Start a clean PostgreSQL 19 server and a clean uploads directory.
3. Time the procedure from the first fetch to a successful login and business read.
4. Record the start and end times, the Backup's recovery point and Release, the
   image used, and the checks in [Check ERP2 and the restored settings](#check-erp2-and-the-restored-settings).
5. Keep the record with the release notes or the operations log.

The first production deployment is blocked until a Restore drill has passed,
as described in [the README](../../README.md#deployment) and
[the rehearsal evidence rules](../../CODING_STANDARDS.md#runbook-rehearsal-evidence).
