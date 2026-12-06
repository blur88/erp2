# Backup & Restore runbook

This is the only procedure for restoring ERP2 from a Backup. It needs the Backup's
two files from Backup storage and standard tools. It does
not need ERP2 to be running, and it does not use the ERP2 interface. Terms such as
Backup, Verified Backup, Recovery point and Restore drill are defined in
[GLOSSARY.md](../../GLOSSARY.md). The design is in
[ADR-0004](../adr/0004-integrated-backup-and-independent-restore.md).

Read the whole runbook before you start. Do not run a restore on a host where
the existing data is the only copy you have until the pre-restore Backup in
[Keep the existing data](#keep-the-existing-data) is confirmed.

This runbook restores Backups only. Restoring a VM backup is an infrastructure
procedure outside it. No recovery point objective or off-host protection is claimed
from VM backups. See [Residual risks](#residual-risks).

## Before you start

- **The Backup's two files**: `backup.tar` and `manifest.json`, from the
  Backup's directory in Backup storage (`./data/backup-storage` in the ERP2
  install directory on the production host, shown as `/var/lib/erp-backups` inside the backend). Use a
  copy taken while no Backup is being published. Copy the Backup's directory
  as it is; do not change or rename its files. See
  [Copy from private Backup storage](#copy-from-private-backup-storage).
- **Standard tools** on the restore host: `jq`, `sha256sum`, `tar`,
  and the PostgreSQL 19 client (`psql` and `pg_restore`). The PostgreSQL client
  must be major version 19, the same major as the server it restores into. Use the
  matching client from the `postgres:19` image if your host has none.
- **The Release image** the Backup came from, or the released image you are
  restoring with. Its version must match the Backup's manifest. See
  [Restoring unreleased Backups](#restoring-unreleased-backups) for the exception.

The restore host must be a clean PostgreSQL 19 server with no application
databases (only `postgres`, `template0` and `template1`). The restore commands
refuse to run into a server that holds other databases unless you confirm
(see [Confirm before overwriting](#confirm-before-overwriting)).

## Recovery environments

A Restore drill restores into a clean, isolated recovery environment, separate
from the installation that took the Backup. Follow this section and
[Boot the recovery environment](#boot-the-recovery-environment) for its configuration.

A copy of ERP2 booted from a restored database inherits the production Backup
settings, and its scheduled Backups and retention would write to Backup storage.
Such a copy must not write to Backup storage until an operator decides it may.

The activation marker is explicit, and nothing is inferred from its absence:

| Variable | Value | Effect |
|---|---|---|
| `BACKUP_RECOVERY_ENVIRONMENT` | `false` | A normal installation, not a recovery environment. Manual, scheduled and catch-up Backups, startup cleanup and retention run. |
| `BACKUP_RECOVERY_ENVIRONMENT` | `true` | A recovery environment. Holds manual, scheduled and catch-up Backups, startup cleanup and retention until the allow flag is set. |
| `BACKUP_RECOVERY_ENVIRONMENT` | unset, empty or any other value | Not a production host. Holds everything, and the allow flag cannot release it. Compose refuses to start when the marker is unset or empty. |
| `BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION` | `true` | Releases the hold on scheduling, manual Backups and retention in a `true` environment. Set it only after [Check ERP2 and the restored settings](#check-erp2-and-the-restored-settings). Only the exact value `true` releases it. It is passed only on the recovery environment's `docker run`, as the release step describes; the Compose file does not pass it. |

The shared `docker-compose.yml` requires the marker: Compose refuses every command with a message
naming it when it is unset or empty. Set `BACKUP_RECOVERY_ENVIRONMENT=false` in `.env` on the
Production VM and Development VM before the first start. A recovery environment sets it to `true`
in the runbook boot block. A backend whose marker is not exactly `false` or `true` shows the hold
and its reason on the Backup & Restore page. Compose reads the marker for every command, including
`stop` and `restart`, so set it before running any Compose command.

An older installation may not have `BACKUP_RECOVERY_ENVIRONMENT` in `.env`. Update merges the
Release template into `.env`, preserving settings that already exist; it does not infer that a
missing recovery marker means a normal Production host. Configure
`BACKUP_RECOVERY_ENVIRONMENT=false` explicitly in `.env` before Update so later standalone Compose
commands retain that setting. An exported shell value takes precedence for that process only and
Update does not write it back to `.env`. Without a valid effective value, Update's candidate Compose
check and Compose itself refuse to run.

Backup storage is fixed at `./data/backup-storage` in the ERP2 install directory.
`BACKUP_STORAGE_HOST_DIR` is removed; Compose ignores a leftover line. A host that
used a different path must move that directory's contents to `./data/backup-storage`
before updating, keeping owner `1001:1001`, directories `0700` and files `0600`,
or its Backups won't be listed. The leftover line may then be deleted.

The install directory is trusted and operator-controlled. Backup storage and its
parent must be real host directories; host-side symlinks are unsupported. The
installer skips their preparation, but Docker may follow a host symlink when
bind-mounting it. The backend then sees an ordinary directory and may report
storage available; its container-visible storage availability checks cannot detect
the host symlink. Resolve the invalid host path before enabling or continuing
Backup operations. Otherwise Backup and retention may operate against an
unintended mounted directory. Before production approval, #2118 still requires
host-side real-directory verification, plus the production
verification and timed Restore drill.

Preparation uses non-recursive `sudo chmod 00700 data/backup-storage` to clear
special permission bits as well as setting owner-only access.

While the hold applies, a manual Backup is refused with HTTP `503` and the
reason. No Backup starts, and no catch-up Backup is taken at startup. `GET /api/backups/status`
shows the reason in `recoveryHold`, reports scheduling as `unavailable` with the same reason,
and records the last retention pass as `skipped`.

A recovery environment is held from Backup operations. Its boot block mounts an
empty host directory that you create for it, never the production Backup storage. That is the
only storage it can reach, and the hold keeps it from writing even there.

## Stop writers and scheduled jobs

Before you restore anything, stop every process that can write to the database,
uploads or Backup storage:

```bash
docker compose stop backend
```

Stop any other ERP2 backend that shares the database or Backup storage, and confirm
that no Backup is running on the source host. A running Backup is visible at
`GET /api/backups/status` as `running` (not `null`) until it finishes.

## A Backup that could not be confirmed

The Backup & Restore page and `GET /api/backups/status` show an `unresolvedWarning` when a Backup's outcome could not be
settled before the backend went on. Backups are then refused with a message about an unconfirmed manifest or an unknown publication, and retention
stays refused too. There are two cases:

- **Unconfirmed withdrawal.** A failed Backup's manifest could not be confirmed removed. Its directory keeps its
  publishing marker, so it is not listed.
- **Unknown publication.** The commit's marker removal was rejected and the marker could not be read. Nothing was
  withdrawn. The Backup is not listed for now.

Check Backup storage first: it must be mounted, writable, not full, and its files must be readable. Then restart:

```bash
docker compose restart backend
```

At startup each directory is judged from the disk, not from memory:

- A directory whose publishing marker is still present was never committed. Its manifest is withdrawn and its marker is removed, which leaves an incomplete attempt that is never listed.
- A directory whose marker is gone and whose manifest is present was committed. It is listed only if it passes the normal Backup check. A directory with no marker and no manifest is an incomplete attempt, and it is never listed.
- If the marker of any directory cannot be read, startup fails. `startup` shows `failed`, and Backups stay refused until
  storage can be read and the backend restarts.

Do not delete a Backup's directory by hand without checking that it is not a Verified Backup you need.

A `durabilityWarning` (also shown on the Backup & Restore page) means the most recent Backup is published and listed, but
the storage did not confirm that its directory was flushed to disk. A power loss before the disk does could leave that Backup unlisted. Check the storage, and
take a new Backup if the Backup is not listed after a restart.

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

## Copy from private Backup storage

On the source host, while no Backup is being published or removed, select a
published Backup and run this block as the operator. Keep publication and retention
stopped until comparison finishes. Docker access and the local `alpine:3` image
are required. Set `BACKUP_SOURCE_DIR` to the absolute path of the installation's
`data/backup-storage` real directory, and `RESTORE_RECOVERY_POINT` to the selected
recovery point. No source credentials are needed. The container has no network,
runs as `1001:1001`, and mounts only Backup storage, read-only; ownership and modes
of the source stay unchanged.

```bash
set -euo pipefail
: "${BACKUP_SOURCE_DIR:?set the absolute Backup storage path}"
: "${RESTORE_RECOVERY_POINT:?set the published recovery point}"
[[ "$BACKUP_SOURCE_DIR" = /* && -d "$BACKUP_SOURCE_DIR" && ! -L "$BACKUP_SOURCE_DIR" ]]
printf '%s' "$RESTORE_RECOVERY_POINT" | grep -Eq '^[0-9]{8}T[0-9]{9}Z$'
umask 077
RESTORE_STORAGE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/erp-backup-copy.XXXXXXXX")
export RESTORE_STORAGE_DIR
mkdir "$RESTORE_STORAGE_DIR/$RESTORE_RECOVERY_POINT"
read_backup_file() {
  docker run --rm --network none --read-only --user 1001:1001 \
    --mount "type=bind,src=$BACKUP_SOURCE_DIR,dst=/source,readonly" \
    alpine:3 cat "/source/$RESTORE_RECOVERY_POINT/$1"
}
for file in manifest.json backup.tar; do
  read_backup_file "$file" > "$RESTORE_STORAGE_DIR/$RESTORE_RECOVERY_POINT/$file"
done
for file in manifest.json backup.tar; do
  # A regular temporary file preserves the reader's exit status as well as cmp's.
  read_backup_file "$file" > "$RESTORE_STORAGE_DIR/compare.tmp"
  cmp "$RESTORE_STORAGE_DIR/compare.tmp" "$RESTORE_STORAGE_DIR/$RESTORE_RECOVERY_POINT/$file"
done
rm "$RESTORE_STORAGE_DIR/compare.tmp"
printf 'Verified private copy: %s\n' "$RESTORE_STORAGE_DIR"
```

Stop on any failure; do not use a partial or unverified copy. Keep the copy private:
it holds unencrypted data. Use the printed `RESTORE_STORAGE_DIR` in
[Restore commands](#restore-commands), retaining the recovery-point subdirectory.
If transferring it to a separate recovery host, use an authenticated private
transfer, preserve `0700` directories and `0600` files, and compare both transferred
files byte for byte with this verified copy before use. Keep the source unchanged.

## Restore commands

Each block below runs in one shell, in order. The Restore drill in CI runs
exactly these blocks against a clean PostgreSQL 19 cluster, so keep them
self-contained. Set the variables first:

| Variable | Meaning |
|---|---|
| `RESTORE_DIR` | An empty directory for the copied files, with mode `0700`. |
| `RESTORE_RECOVERY_POINT` | The Backup's recovery point, for example `20261128T100000000Z`. |
| `RESTORE_STORAGE_DIR` | The Backup storage root, or a directory that holds a copy of the Backup's directory as `<recovery point>/`. Read only. |
| `RESTORE_RELEASE` | The version of the Release you are restoring with, for example `1.4.2`. |
| `RESTORE_ALLOW_UNRELEASED` | Set to `1` only for an unreleased Backup. |
| `RESTORE_UPLOADS_DIR` | The empty uploads directory the restored ERP2 will mount. |
| `RESTORE_CONFIRM` | The recovery point, typed by the operator, when the target holds data. |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` | The clean PostgreSQL 19 server. `PGUSER` is its bootstrap superuser, and must be the [Backup's bootstrap role](#identify-the-database-and-bootstrap-role). `PGPASSWORD` is this server's own password: any password you choose. |
| `PGSSLMODE` | Required, and exported. `verify-full` or `disable`, and no other value. There is no default, because the client's default (`prefer`) falls back to an unencrypted connection that carries `PGPASSWORD`. |
| `PGSSLROOTCERT` | Required with `verify-full`, and exported: the CA certificate file that signed the server's certificate, or `system` for a certificate that the operating system trusts. |

The restore commands support three configurations. Pick one and export its variables:

- **Plaintext:** `PGSSLMODE=disable`. Only for a server on a network you control, because `PGPASSWORD` crosses the network unencrypted.
- **System-trusted CA:** `PGSSLMODE=verify-full` and `PGSSLROOTCERT=system`.
- **Private CA:** `PGSSLMODE=verify-full` and `PGSSLROOTCERT=/path/to/ca.pem`.

`verify-full` checks the certificate chain and the host name. A connection that fails that check stops
the restore before anything on the target changes. The commands never retry without verification.

### Restoring without the source `.env`

The Restore needs nothing from the source installation: not its database password, not its `.env`.
The recovery server has its own password, and keeps it. The original `JWT_SECRET` and `REDIS_PASSWORD`
are not needed either. The recovered ERP2 still needs secrets of its own:

- a new `JWT_SECRET`, which you export before the [boot block](#boot-the-recovery-environment). Existing
  sessions end.
- the recovery environment's own Redis password, exported as `REDIS_PASSWORD` before the boot block.
  Configure Redis as described in [Boot the recovery environment](#boot-the-recovery-environment).
  If it uses another port, export `REDIS_PORT` and add `-e REDIS_PORT` to the block's `docker run`,
  by name and without a value.

The Backup itself holds the two names you need, the database and the bootstrap role. If you do not know
them:

1. Export the variables above with the values you plan to use. A provisional `PGUSER` is enough for now:
   the first four blocks contact no server.
2. Run the blocks from [Fetch the Backup](#fetch-the-backup) to
   [Identify the database and bootstrap role](#identify-the-database-and-bootstrap-role).
3. Create the recovery server with the printed role as its bootstrap superuser, a new password, and no
   application database. With the `postgres:19` image: `POSTGRES_USER=<bootstrap role>`,
   `POSTGRES_PASSWORD=<new password>`, `POSTGRES_DB=postgres`. The Restore creates the database.
4. In the same shell, export `PGUSER` as the printed role and `PGPASSWORD` as the new password, and
   continue with [Confirm before overwriting](#confirm-before-overwriting). Use the printed database name
   in the boot block.

If the identification block stops, the server has not been changed, and the message says why. If the
dump's table of contents cannot be read, check that `pg_restore` is the PostgreSQL 19 client. Any other
stop means the Backup does not name a single database and bootstrap role that these commands can restore
safely. Do not guess a name and do not edit the Backup: keep it unchanged. Another Verified Backup helps
only if the source's roles or database differed when it was taken. If none passes, these commands cannot
restore the installation, and the cause needs investigation before any Restore.

If you open a new shell, export the variables again and run the identification block again before the
globals block.

### After a failed attempt

A recovery server that a failed or partial Restore has touched is not clean. Do not repair it. Remove it
with its data, create a new one, empty the uploads directory and `RESTORE_DIR`, and start again from
[Fetch the Backup](#fetch-the-backup). This includes a server whose password stopped working because an
earlier version of these commands applied the source's password to it.

### Fetch the Backup

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
for name in RESTORE_DIR RESTORE_RECOVERY_POINT RESTORE_STORAGE_DIR RESTORE_RELEASE \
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
[ -f "$RESTORE_STORAGE_DIR/$RESTORE_RECOVERY_POINT/manifest.json" ] \
  && [ -f "$RESTORE_STORAGE_DIR/$RESTORE_RECOVERY_POINT/backup.tar" ] \
  || fail "the Backup's two files are not in RESTORE_STORAGE_DIR for ${RESTORE_RECOVERY_POINT}"
cp "$RESTORE_STORAGE_DIR/$RESTORE_RECOVERY_POINT/manifest.json" "$RESTORE_DIR/manifest.json"
cp "$RESTORE_STORAGE_DIR/$RESTORE_RECOVERY_POINT/backup.tar" "$RESTORE_DIR/backup.tar"
```

### Check the manifest, checksum and Release

Do this before anything touches the target. Every check must pass.

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
manifest="$RESTORE_DIR/manifest.json"
archive="$RESTORE_DIR/backup.tar"
jq -e --arg rp "$RESTORE_RECOVERY_POINT" '
  .format_version == 2
  and .recovery_point == $rp
  and .archive.name == "backup.tar"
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

### Unpack the archive

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
members="$(tar -tf "$RESTORE_DIR/backup.tar" | sort | tr '\n' ' ')"
[ "$members" = "erp_db.dump globals.sql uploads.tar " ] || fail "unexpected archive members: $members"
mkdir -m 0700 "$RESTORE_DIR/parts"
tar -xf "$RESTORE_DIR/backup.tar" -C "$RESTORE_DIR/parts"
pg_restore --exit-on-error --file=/dev/null "$RESTORE_DIR/parts/erp_db.dump" || fail "the database dump cannot be read"
rm -f "$RESTORE_DIR/backup.tar"
printf 'restore: archive unpacked\n'
```

### Identify the database and bootstrap role

This block reads only the unpacked Backup. It contacts no server. The database is the one the dump names,
and the bootstrap role is the database's owner. The globals must hold exactly one `CREATE ROLE` and one
`ALTER ROLE ... WITH` for that role, and the role must be a superuser that can log in. Other `ALTER ROLE`
lines for it may only be role settings (`SET`, or `IN DATABASE ... SET`). Anything else stops the restore.

**Limitation: password expiry.** A Backup whose bootstrap role has a password expiry date (`VALID UNTIL`
anything but `infinity`) cannot be restored with these commands, even when the date is in the future.
Applying an expired date could lock the server out part way through, and the commands remove no clause but
`PASSWORD`. The block stops before the server changes, and says that the role has a password expiry date.
ERP2 sets no expiry, and neither does the `postgres` image for its bootstrap role.

The block writes the globals that the restore applies. It removes two things only: the bootstrap role's
`CREATE ROLE` line, because the new server already has that role, and the `PASSWORD` clause of its
`ALTER ROLE` line, so that the server keeps its own password. The role's other attributes, and every
other role with its password, are applied as the Backup holds them. The block prints the bootstrap role
statement it will apply, never a password hash.

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
unset restore_bootstrap_role
parts="$RESTORE_DIR/parts"
toc="$(pg_restore --create -l "$parts/erp_db.dump")" || fail "the dump's table of contents cannot be read"
database="$(sed -n 's/^;[[:space:]]*dbname: //p' <<<"$toc")"
[ -n "$database" ] && [ "$(wc -l <<<"$database")" -eq 1 ] || fail "the dump does not name exactly one database"
entry="$(sed -nE 's/^[0-9]+; [0-9]+ [0-9]+ DATABASE - //p' <<<"$toc")"
[ -n "$entry" ] && [ "$(wc -l <<<"$entry")" -eq 1 ] || fail "the dump does not hold exactly one database entry, so its owner is unknown"
role="${entry#"$database "}"
[ "$role" != "$entry" ] && [ -n "$role" ] || fail "the dump's database entry does not match its database name $database"
# pg_dumpall writes a role name unquoted when it is a plain identifier, and quoted otherwise.
quoted="CREATE ROLE \"$role\";"
plain="CREATE ROLE $role;"
create_count="$(grep -cxF -e "$quoted" -e "$plain" "$parts/globals.sql" || true)"
[ "$create_count" = 1 ] || fail "expected exactly one CREATE ROLE for the bootstrap role $role, found $create_count"
create_line="$(grep -xF -e "$quoted" -e "$plain" "$parts/globals.sql")"
token="${create_line#CREATE ROLE }"
token="${token%;}"
# These lines can hold password hashes, so no failure message prints them.
role_lines="$(awk -v a="ALTER ROLE $role " -v b="ALTER ROLE \"$role\" " 'index($0, a) == 1 || index($0, b) == 1' "$parts/globals.sql")"
with_count=0
with_line=""
setting='^(IN DATABASE ("([^"]|"")+"|[^ "]+) )?SET [^ ]'
while IFS= read -r line; do
  [ -n "$line" ] || continue
  rest="${line#"ALTER ROLE $token "}"
  if [[ $rest =~ $setting ]]; then continue; fi
  case "$rest" in
    "WITH "*) with_count=$((with_count + 1)); with_line="$line" ;;
    *) fail "the globals hold an unexpected ALTER ROLE statement for the bootstrap role $role" ;;
  esac
done <<<"$role_lines"
[ "$with_count" -eq 1 ] || fail "expected exactly one ALTER ROLE ... WITH for the bootstrap role $role, found $with_count"
# The whole statement must match. The groups are what stays (1 and 9) and the PASSWORD clause that goes (8).
form="^(WITH SUPERUSER (NO)?INHERIT (NO)?CREATEROLE (NO)?CREATEDB LOGIN (NO)?REPLICATION (NO)?BYPASSRLS( CONNECTION LIMIT -?[0-9]+)?)( PASSWORD '[^'\\]*')?(( VALID UNTIL 'infinity')?;)\$"
attributes="${with_line#"ALTER ROLE $token "}"
case "$attributes" in
  *" VALID UNTIL 'infinity';") ;;
  *" VALID UNTIL "*) fail "the bootstrap role $role has a password expiry date, which these commands do not support: applying it could lock the server out, and they remove only the PASSWORD clause" ;;
esac
[[ $attributes =~ $form ]] \
  || fail "the ALTER ROLE statement of the bootstrap role $role is in a form these commands cannot safely change: it must be a superuser that can log in, with at most one PASSWORD clause"
applied="ALTER ROLE $token ${BASH_REMATCH[1]}${BASH_REMATCH[9]}"
removed="${BASH_REMATCH[8]}"
CREATE_LINE="$create_line" WITH_LINE="$with_line" APPLIED="$applied" awk '
  $0 == ENVIRON["CREATE_LINE"] { next }
  $0 == ENVIRON["WITH_LINE"] { print ENVIRON["APPLIED"]; next }
  { print }' "$parts/globals.sql" > "$parts/globals.filtered.sql"
printf 'restore: this Backup holds database %s, and its bootstrap role is %s\n' "$database" "$role"
if [ -n "$removed" ]; then
  printf 'restore: removed only the PASSWORD clause from the bootstrap role statement\n'
else
  printf 'restore: the bootstrap role statement holds no PASSWORD clause\n'
fi
printf 'restore: bootstrap role statement to apply: %s\n' "$applied"
restore_bootstrap_role="$role"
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

Globals hold the roles. This block applies the globals that
[Identify the database and bootstrap role](#identify-the-database-and-bootstrap-role) wrote, in the same
shell. It stops before changing the server if that block has not run, or if `PGUSER` is not the Backup's
bootstrap role. The server keeps its own password, so `PGPASSWORD` works throughout.

```bash
set -euo pipefail
fail() { printf 'restore: %s\n' "$*" >&2; exit 1; }
parts="$RESTORE_DIR/parts"
[ -n "${restore_bootstrap_role:-}" ] || fail "run 'Identify the database and bootstrap role' first, in this shell"
[ "$PGUSER" = "$restore_bootstrap_role" ] \
  || fail "PGUSER is $PGUSER, but this Backup's bootstrap role is $restore_bootstrap_role: create the recovery server with that bootstrap superuser, and export PGUSER to match"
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

Start the recovery environment with the block below. It is the only supported recovery startup.
The block runs `docker run` with explicit values, so it reads no `.env` file and passes nothing from the
shell except what it names. It sets `BACKUP_RECOVERY_ENVIRONMENT=true` and passes no allow flag. It mounts
only an empty host directory for Backup storage, which you create for this environment, and never the
production Backup storage. Fill in the placeholders, then check the hold with `GET /api/backups/status`,
as described in [Check ERP2 and the restored settings](#check-erp2-and-the-restored-settings).

Do not start a recovery environment from a copy of the production `.env`, and do not use
`docker compose` for one. A copy carries the production activation settings, and Compose reads them from
`.env` and from the shell. Booting a copy that way bypasses this procedure. That is the accepted residual
risk in [Residual risks](#residual-risks).

Before the block, generate a new JWT secret for this environment and export it:
`export JWT_SECRET="$(openssl rand -hex 48)"`. The block stops if `JWT_SECRET` is not exported. It passes
`JWT_SECRET`, `DB_PASSWORD` and `REDIS_PASSWORD` to Docker by name, without secret values as command arguments.
Export the recovery environment's own Redis password as `REDIS_PASSWORD` before running it.

The recovery Redis must use the same settings as the `redis` service in the recovery Release's
[`docker-compose.yml`](../../docker-compose.yml), which is authoritative: image `redis:8.6.8-alpine3.23`,
`--maxmemory 256mb`, `--maxmemory-policy noeviction`, and persistence off (`--save ""`, `--appendonly no`).
Enable `--requirepass` with this recovery environment's own password, never the source installation's.
Provision it through private configuration; do not put the password value on a command line.

The first command gives the restored uploads to the backend image's user (UID/GID 1001).
It touches only the restored uploads directory, and a failure stops startup.

```bash
set -euo pipefail
[ -n "$(printenv JWT_SECRET || true)" ] || { echo 'recovery boot: export a new JWT_SECRET first' >&2; exit 1; }
docker run --rm --user 0 -v "$RESTORE_UPLOADS_DIR:/recovered-uploads" \
  --entrypoint chown erp-backend:<release-version> -R 1001:1001 /recovered-uploads
DB_PASSWORD="$PGPASSWORD" docker run -d --name erp-recovery --network <recovery-network> \
  -v "$RESTORE_UPLOADS_DIR:/app/uploads" \
  -v "<host-directory-for-the-recovery-storage>:/var/lib/erp-backups" \
  -e BACKUP_RECOVERY_ENVIRONMENT=true \
  -e DB_HOST=<restored-server> -e DB_PORT=<restored-server-port> -e DB_USERNAME="$PGUSER" \
  -e DB_PASSWORD -e DB_DATABASE=<database-from-the-backup> \
  -e DB_SSL=false -e DB_SYNCHRONIZE=false \
  -e JWT_SECRET -e REDIS_PASSWORD -e REDIS_HOST=<redis> \
  erp-backend:<release-version>
```

`DB_PASSWORD` is the recovery server's own password.

The block sends `DB_PASSWORD` with `DB_SSL=false`, which is plaintext. Use the same TLS choice as the restore:
if the restore used `PGSSLMODE=verify-full`, set `DB_SSL=true` in place of `DB_SSL=false`, and for a private CA
set `DB_SSL_CA` to the CA certificate's PEM content. Leave `DB_SSL_CA` unset only for a certificate that chains to a
public root, which the application trusts by default. The application does not read the operating system's trust
store by default, but the restore tools do when `PGSSLROOTCERT=system`. So a private CA that only the operating system trusts
passes the restore and must still be given to the boot block as `DB_SSL_CA`.
The application reads `DB_SSL` and `DB_SSL_CA`, and the Backup tools read the verify-full settings above. Keep
`DB_SSL=false` only where the restore used `PGSSLMODE=disable`.

The empty directory is the recovery environment's own Backup storage. It holds nothing from production, and
the hold keeps any Backup, cleanup or retention from writing to it until the operator allows them.

## Check ERP2 and the restored settings

Before scheduling and retention resume, confirm the restored system is what you
expect. Keep the recovery hold active throughout these checks and any retries. Run the first check
without an admin token; sign in as an administrator for the remaining checks.

1. Use `setup.sh` from the same Release as the recovery image. Once the backend answers, run the
   existing operational health gate in container-ID mode (no published port is needed):

   ```bash
   bash ./setup.sh check-health http://localhost:3001/api/health erp-recovery
   ```

   Use the recovery container's name or ID if it differs. See the Redis runbook's
   [Interpreting the pressure state](REDIS_MEMORY_PRESSURE_RUNBOOK.md#interpreting-the-pressure-state)
   for the definition of operational health. HTTP success alone establishes liveness.

   The Redis sampler takes a sample at backend startup, then one each minute. It needs 10 consecutive
   valid samples (`REDIS_PRESSURE_WINDOW_SAMPLES`), roughly nine minutes after backend start. Until
   then Redis reports `degraded` with `insufficient-samples`. Restored monitoring history does not
   shorten this warm-up: the pressure streak lives in memory and rebuilds after every start.
   The gate polls every 30 seconds during warm-up, for up to ten minutes (600 seconds) from the gate's
   own start. Start it only after the backend answers: a refused connection fails immediately.
   Starting later adds margin; rerunning after a timeout starts a new ten-minute window.
   The gate needs no admin token and changes nothing.
2. The Backup settings are the ones you expect: `GET /api/backups/settings` returns
   `"state": "valid"` with the intended Backup time and retention counts. If the
   state is `invalid` or `missing`, correct them with `PUT /api/backups/settings`
   before you allow scheduling. Scheduling stays off until the settings are valid.
3. `GET /api/backups/status` reports `scheduling.state` as `unavailable` with the
   recovery-environment reason. Nothing has been scheduled yet.
4. The records, roles and uploads are the ones from the Recovery point. Check a
   known user's e-mail and role, and the company logo: the logo must load on the
   Settings page, which shows that its upload file was restored.
5. A representative business read works: list customers.
6. A login as a user you know works.

Release the recovery hold only after the gate exits 0 and every other check has passed.
Any non-zero gate exit, including a timeout, means stop: leave the hold in place, correct the cause,
and run the gate again. This includes an unhealthy service, Redis degraded for a reason other than
warm-up, invalid health JSON, or a refused connection.

Only then allow scheduling and retention. Remove the recovery container with
`docker rm -f erp-recovery`, then run the boot block again with
`-e BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true` added to its `docker run`. A restart keeps the
environment the container was created with, so it does not release the hold. Confirm that
`GET /api/backups/status` reports `scheduling.state` as `scheduled`. From this point the environment
writes to its Backup storage, so only do this on the production host, or on a recovery host whose Backup
storage you intend to use. If you changed the container name in the block, use that name.

The start that allows scheduling is a start like any other, so the schedule may take one catch-up Backup at it, when
no complete Backup exists since the last Backup time. That Backup goes to the recovery environment's own Backup
storage, as this section says, and no other.

## Restoring unreleased Backups

A Backup made from an image without a release version has `"release": "unreleased"`
in its manifest. Such a Backup is listed and restorable, but it is not Verified and
does not count towards the recovery point objective. You can still restore it, but
only deliberately:

1. Use the image the Backup was made with, if you still have it. Otherwise use
   the newest Release whose migrations include every migration the Backup's
   database had applied. Forward migrations run on start, so a newer image can
   open an older database, but never an older image a newer one.
2. Set `RESTORE_ALLOW_UNRELEASED=1` for the fetch and check blocks. Without it,
   the check stops.
3. Record in the restore notes which image you used. The manifest does not say
   which commit the Backup came from.

## Residual risks

These are the limits of Local Backup. None is mitigated by ERP2.

- **Same VM and physical machine.** Backup storage lives inside the ERP2 VM, on the
  same physical machine as the database. Losing the disk, the VM or the machine loses
  the Backups with it. There is no off-host recovery.
- **VM backups are outside this runbook.** A VM backup is an infrastructure procedure
  and is not a Backup. This runbook does not restore a VM backup, and no recovery point
  objective or off-host protection is claimed from one.
- **Backups are unencrypted.** Anyone who obtains a Backup, including through an external VM backup,
  can read business data and password hashes. The owner accepts this confidentiality risk.
  Private staging, 0700 directories, 0600 files and application and host access controls remain essential.
  An interrupted attempt can leave staging files until the next start clears them.
- **Booting a copy of the production configuration outside the boot block.** A copy of
  the production `.env` that still says `false` is a production host to ERP2: its Backups
  and retention run against the Backup storage it mounts. ERP2 cannot tell the copy from
  production and records no host identity to detect it. This is bypassing the supported
  procedure, which is the boot block alone. The boot block cannot activate production
  operations: it sets the marker to `true` and passes no allow flag, and the production
  Compose file passes no allow flag either.

## Restore drill

A Restore drill proves that ERP2 restores from a Backup in Backup storage. It is a
timed Local Restore drill. A first production deployment is blocked until one has passed,
as described in [the README](../../README.md#deployment) and
[the rehearsal evidence rules](../../CODING_STANDARDS.md#runbook-rehearsal-evidence).
Repeat the drill every three months, and after a material change to recovery behaviour:
Backups, retention, the recovery hold, database TLS, or this runbook.

1. Choose a Verified Backup from Backup storage, not an unreleased one, and copy its two files.
2. Start a clean PostgreSQL 19 server and a clean uploads directory.
3. Time the procedure from the first fetch to a successful login and business read.
4. Record the start and end times, the Backup's recovery point and Release, the
   image used, and the checks in [Check ERP2 and the restored settings](#check-erp2-and-the-restored-settings).
   Record the operational gate's duration and exit status separately from the fetch-to-login-and-business-read
   time. Record that the recovery hold remained active through the gate and retries, and release it only
   after the gate exits 0 and all other checks pass.
5. Review the retained Backups: list them, and confirm that the newest Verified Backup is
   present and that the retention result matches the configured counts.
6. Keep the record with the release notes or the operations log.
