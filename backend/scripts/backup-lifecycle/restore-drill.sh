#!/usr/bin/env bash
# Local Restore drill for the production image (#2113).
#
# 1. Creates a Backup on a source backend whose database is changed during the dump: a controlled logo reference
#    change and a controlled e-mail change are committed after the snapshot is exported and before pg_dump reads
#    those tables. The Backup is written to disposable local Backup storage.
# 2. Stops the source backend (the writer), then copies the Backup's two files, as an operator would.
# 3. Restores with the runbook's own commands: every bash block under "## Restore commands" in
#    docs/deployment/BACKUP_RESTORE_RUNBOOK.md is extracted and run, unchanged, against a fresh PostgreSQL 19 cluster
#    and an empty uploads directory. The new cluster has its own random password, enforces it on every TCP
#    connection, and logs every statement; the restore and the boot never get the source password (#2167).
#    Only PATH adapters are added: `pg_restore` and `psql` run from the PostgreSQL 19 client image.
# 4. Boots a second backend from the restored data with the runbook's "## Boot the recovery environment" block,
#    filled from this drill's values and given an empty directory for its own Backup storage. It checks the snapshot,
#    records, roles, backup_settings, logos, a login and a business read, and shows that the hold stops Backups.
#    It then allows scheduling and checks that it resumes. Each runbook block prints "runbook block N exit S" when it
#    ends with status S.
#
# Required: IMAGE, NET, PG_HOST, PG_PASSWORD, REDIS_HOST, PG_CLIENT_IMAGE, RESTORE_PG_HOST, RESTORE_PG_PORT (the fresh
#   cluster, reachable from NET).
# Optional: DRILL_* container names (prefix them locally).
# TLS restore (#2106): DRILL_RESTORE_TLS_DIR holds ca.crt, server.crt and server.key for the restore cluster, which then
#   restores with PGSSLMODE=verify-full. DRILL_RESTORE_TRUST=system leaves PGSSLROOTCERT=system, and SSL_CERT_FILE stands in for the OS store.
#   DRILL_RESTORE_ROOT_CERT names another client root certificate, and DRILL_EXPECT_TLS_REFUSAL=1 expects the restore
#   to stop at its connection check, with the target unchanged.
# DRILL_UNRELEASED=1 drills an unreleased Backup: the source has no version, and the restore sets
#   RESTORE_ALLOW_UNRELEASED=1 (#2113).
# DRILL_BOOT_TLS=ca or system runs the runbook's TLS boot alternative (boot-block-variant.sh). The scheduling
#   restart runs the same rendered block with the allow flag added (#2106, #2113).
# Never prints a credential or a key.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

require_env IMAGE NET PG_HOST PG_PASSWORD REDIS_HOST PG_CLIENT_IMAGE RESTORE_PG_HOST RESTORE_PG_PORT
if [ -n "${DRILL_RESTORE_TLS_DIR:-}" ]; then
  [ -r "$DRILL_RESTORE_TLS_DIR/ca.crt" ] && [ -r "$DRILL_RESTORE_TLS_DIR/server.crt" ] && [ -r "$DRILL_RESTORE_TLS_DIR/server.key" ] \
    || fail "DRILL_RESTORE_TLS_DIR must hold ca.crt, server.crt and server.key"
fi
case "${DRILL_BOOT_TLS:-}" in
  ""|ca|system) ;;
  *) fail "DRILL_BOOT_TLS must be ca or system" ;;
esac
if [ -n "${DRILL_BOOT_TLS:-}" ] && [ -z "${DRILL_RESTORE_TLS_DIR:-}" ]; then
  fail "DRILL_BOOT_TLS needs DRILL_RESTORE_TLS_DIR, which holds the CA and server certificate"
fi

PG_USER="${PG_USER:-erp_ci}"
PG_DATABASE="erp_drill_source"
SOURCE="${DRILL_SOURCE:-erp_ci_drill_source}"
RESTORED="${DRILL_RESTORED:-erp_ci_drill_restored}"
LOCKER="${DRILL_LOCKER:-erp_ci_drill_locker}"
RESTORE_PG="${DRILL_RESTORE_PG:-erp_ci_drill_restore_pg}"
JWT_SECRET="$(openssl rand -hex 48)"
ADMIN_PASSWORD="DrillAdmin-$(openssl rand -hex 8)!1"
# The restore cluster's own password. It must differ from the source's, or a restore that applies the source's
# password to the new server still passes (#2167).
RECOVERY_PG_PASSWORD="Recovery-$(openssl rand -hex 24)"
OTHER_ROLE_VERIFIER="SCRAM-SHA-256\$4096:$(openssl rand -base64 16)\$$(openssl rand -base64 32):$(openssl rand -base64 32)"
VIEWER_USERNAME="drill-viewer"
VIEWER_EMAIL="drill-viewer@example.com"
VIEWER_PASSWORD="DrillViewer-$(openssl rand -hex 6)!1"
CHANGED_EMAIL="changed-after-snapshot@example.com"
RESTORE_ROLE="erp_drill_reader"
BACKEND="$SOURCE"
export PG_PASSWORD PG_DATABASE PG_USER

WORK="$(mktemp -d)"
chmod 0755 "$WORK"
SHIMS="$WORK/shims"
RESTORE_DIR="$WORK/restore"
UPLOADS_DIR="$WORK/restored-uploads"
RESTORE_STORAGE="$WORK/restore-storage"
RESTORED_STORAGE="$WORK/restored-storage"
mkdir -m 0700 "$RESTORE_DIR"
mkdir -m 0755 "$UPLOADS_DIR" "$RESTORE_STORAGE"
mkdir -m 0700 "$RESTORED_STORAGE"
docker run --rm --user 0 -v "$RESTORED_STORAGE:/storage" --entrypoint chown "$IMAGE" 1001:1001 /storage
mkdir -m 0755 "$SHIMS"
export ADMIN_TOKEN=""

cleanup() {
  local status=$?
  # The logs are printed here, before the containers are removed, so a failed run shows them in its own step output.
  if [ "$status" -ne 0 ]; then
    for c in "$SOURCE" "$RESTORED"; do
      if docker inspect "$c" >/dev/null 2>&1; then
        printf '[backup-lifecycle] last log lines of %s:\n' "$c" >&2
        docker logs --tail 60 "$c" 2>&1 | tail -n 60 >&2 || true
      fi
    done
    # The new cluster logs every statement, role password verifiers included, so only its error lines are printed.
    if docker inspect "$RESTORE_PG" >/dev/null 2>&1; then
      printf '[backup-lifecycle] last error lines of %s (statements are not printed):\n' "$RESTORE_PG" >&2
      server_error_lines "$RESTORE_PG" "$PG_PASSWORD" "$RECOVERY_PG_PASSWORD" >&2
    fi
  fi
  docker rm -f "$SOURCE" "$RESTORED" "$LOCKER" "$RESTORE_PG" >/dev/null 2>&1 || true
  remove_work_dir "$WORK"
}
trap cleanup EXIT

# ---- Source database, storage and backend -----------------------------------------
log "creating the source database on the CI PostgreSQL server"
PGPASSWORD="$PG_PASSWORD" docker run --rm --network "$NET" -e PGPASSWORD "$PG_CLIENT_IMAGE" \
  psql -h "$PG_HOST" -U "$PG_USER" -d postgres -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS ${PG_DATABASE} WITH (FORCE)" -c "CREATE DATABASE ${PG_DATABASE}" \
  >/dev/null || fail "could not create the source database"


start_backend() { # NAME STORAGE_DIR DB_HOST DB_PORT DB UPLOADS [extra -e flags...]: the production image
  local name=$1 storage=$2 db_host=$3 db_port=$4 db=$5 uploads=$6
  shift 6
  DB_PASSWORD="$PG_PASSWORD" docker run -d --name "$name" --network "$NET" \
    -v "$storage:/var/lib/erp-backups" -v "$uploads:/app/uploads" \
    -e NODE_ENV=development -e DB_SSL=false \
    -e DB_HOST="$db_host" -e DB_PORT="$db_port" -e DB_USERNAME="$PG_USER" -e DB_PASSWORD \
    -e DB_DATABASE="$db" -e DB_SYNCHRONIZE=false \
    -e REDIS_HOST="$REDIS_HOST" -e REDIS_PORT=6379 \
    -e JWT_SECRET="$JWT_SECRET" -e PORT="$API_PORT" -e ADMIN_PASSWORD="$ADMIN_PASSWORD" \
    "$@" "$IMAGE" >/dev/null
}

mkdir -m 0700 "$WORK/source-storage"
docker run --rm --user 0 -v "$WORK/source-storage:/storage" --entrypoint chown "$IMAGE" 1001:1001 /storage
mkdir -m 0777 "$WORK/source-uploads"
# DRILL_UNRELEASED=1 makes the source a build without a version (APP_VERSION empty), so its Backup is
# "unreleased". The restore then needs RESTORE_ALLOW_UNRELEASED=1, as the runbook describes (#2113).
EXPECTED_RELEASE=1.0.0
SOURCE_VERSION_FLAGS=()
if [ "${DRILL_UNRELEASED:-}" = 1 ]; then
  EXPECTED_RELEASE=unreleased
  SOURCE_VERSION_FLAGS=(-e APP_VERSION=)
fi
start_backend "$SOURCE" "$WORK/source-storage" "$PG_HOST" 5432 "$PG_DATABASE" "$WORK/source-uploads" \
  -e BACKUP_RECOVERY_ENVIRONMENT=false ${SOURCE_VERSION_FLAGS[@]+"${SOURCE_VERSION_FLAGS[@]}"}
wait_for_backend

# ---- Seeded state before the Backup ----------------------------------------------
log "seeding the source: an administrator, a user, a role, a logo and non-default settings"
api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
expect_code 200 "admin login on the source"
ADMIN_TOKEN="$(jq_body .accessToken)"
export ADMIN_TOKEN

api POST /users "$ADMIN_TOKEN" "$(jq -nc --arg u "$VIEWER_USERNAME" --arg e "$VIEWER_EMAIL" --arg p "$VIEWER_PASSWORD" '{username:$u,email:$e,password:$p,role:"sales_staff"}')"
expect_code 201 "create the drill user"

psql_ci "DROP ROLE IF EXISTS ${RESTORE_ROLE}" >/dev/null
# A password verifier, not a password: PostgreSQL stores it as given, so the restored value can be compared exactly.
psql_ci "CREATE ROLE ${RESTORE_ROLE} NOLOGIN PASSWORD '${OTHER_ROLE_VERIFIER}'" >/dev/null
docker exec "$SOURCE" sh -c 'mkdir -p /app/uploads/logos && head -c 4096 /dev/urandom > /app/uploads/logos/logo-a.png && head -c 4096 /dev/urandom > /app/uploads/logos/logo-b.png'
# The first read creates the default company settings row. psql prints "UPDATE n" for an
# UPDATE, so the row count is checked directly rather than the command's output.
api GET /settings/company "$ADMIN_TOKEN"; expect_code 200 "load company settings on the source"
[ "$(psql_ci 'SELECT count(*) FROM "company_settings"')" -ge 1 ] \
  || fail "no company settings row to hold the logo reference"
psql_ci "UPDATE \"company_settings\" SET \"logoUrl\" = '/uploads/logos/logo-a.png'" >/dev/null
[ "$(psql_ci "SELECT \"logoUrl\" FROM \"company_settings\" LIMIT 1")" = "/uploads/logos/logo-a.png" ] \
  || fail "the logo reference was not set on the source"

api PUT /backups/settings "$ADMIN_TOKEN" '{"backupTime":"19:30","retentionDailyCount":9,"retentionWeeklyCount":4,"retentionMonthlyCount":3}'
expect_code 200 "save non-default Backup settings on the source"

PRE_EMAIL="$VIEWER_EMAIL"
PRE_LOGO="/uploads/logos/logo-a.png"

# ---- The Backup, with controlled changes committed during its dump ---------------
# The locker holds ACCESS EXCLUSIVE on company_settings before the Backup starts. The
# Backup exports its snapshot first, then reads upload references from company_settings,
# and blocks there. The locker commits the changes only once it sees that block. Those
# commits happen after the snapshot, so the dump cannot see them.
log "holding company_settings, then starting a Backup that must block on it"
cat > "$WORK/locker.sql" <<SQL
BEGIN;
LOCK TABLE "company_settings" IN ACCESS EXCLUSIVE MODE;
DO \$\$
DECLARE i int := 0;
BEGIN
  LOOP
    -- A reader blocked on company_settings waits for a lock. pg_locks is read live, unlike
    -- pg_stat_activity, which is cached for the life of this transaction.
    EXIT WHEN EXISTS (
      SELECT 1 FROM pg_locks WHERE relation = 'company_settings'::regclass AND NOT granted
    );
    i := i + 1;
    IF i > 900 THEN RAISE EXCEPTION 'no Backup reached company_settings'; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
END \$\$;
UPDATE "company_settings" SET "logoUrl" = '/uploads/logos/logo-b.png';
UPDATE "users" SET "email" = '${CHANGED_EMAIL}' WHERE "username" = '${VIEWER_USERNAME}';
COMMIT;
SQL
PGPASSWORD="$PG_PASSWORD" docker run -d --name "$LOCKER" --network "$NET" -e PGPASSWORD \
  -v "$WORK/locker.sql:/locker.sql:ro" "$PG_CLIENT_IMAGE" \
  psql -h "$PG_HOST" -U "$PG_USER" -d "$PG_DATABASE" -v ON_ERROR_STOP=1 -q -f /locker.sql >/dev/null

for i in $(seq 1 60); do
  if [ "$(psql_ci "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'company_settings' AND l.mode = 'AccessExclusiveLock' AND l.granted")" -ge 1 ]; then
    break
  fi
  sleep 1
done
[ "$(psql_ci "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'company_settings' AND l.mode = 'AccessExclusiveLock' AND l.granted")" -ge 1 ] \
  || fail "the locker did not take company_settings"

api POST /backups "$ADMIN_TOKEN"
[ "$HTTP_CODE" = "202" ] || fail "the drill Backup did not start (HTTP ${HTTP_CODE}: ${HTTP_BODY}); a scheduled Backup overlapped the drill, so re-run it"
lock_status=0
timeout 240 docker wait "$LOCKER" >"$WORK/locker.exit" || lock_status=$?
if ! { [ "$lock_status" = 0 ] && [ "$(cat "$WORK/locker.exit")" = 0 ]; }; then
  log "diagnostics: the Backup status and the database sessions at the point the locker gave up"
  api GET /backups/status "$ADMIN_TOKEN" || true
  printf '%s\n' "$HTTP_BODY" >&2
  psql_ci "SELECT datname, usename, application_name, state, wait_event_type, wait_event, left(regexp_replace(query, '[[:space:]]+', ' ', 'g'), 200) FROM pg_stat_activity ORDER BY backend_start" >&2 || true
  docker logs --tail 30 "$SOURCE" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -v 'Interceptor' | tail -n 15 >&2 || true
  fail "the locker did not commit the changes during the Backup: $(docker logs "$LOCKER" 2>&1 | tail -n 5)"
fi
docker rm -f "$LOCKER" >/dev/null
log "ok: the changes were committed while the Backup was blocked on company_settings"

wait_until_idle 300
[ "$(jq_body .lastAttempt.result)" = "succeeded" ] || fail "the drill Backup did not succeed: $HTTP_BODY"
# The Recovery point is the snapshot's time, known only once the attempt has run (#2106).
RP_DRILL="$(jq_body .lastAttempt.recoveryPoint)"
[[ "$RP_DRILL" =~ ^[0-9]{8}T[0-9]{9}Z$ ]] || fail "the Backup status records no Recovery point: $HTTP_BODY"
[ "$(psql_ci "SELECT \"logoUrl\" FROM \"company_settings\" LIMIT 1")" = "/uploads/logos/logo-b.png" ] \
  || fail "the source does not hold the post-snapshot logo reference"
log "ok: Backup ${RP_DRILL} succeeded; the source now holds the post-snapshot values"

# ---- Copy the Backup's two files, as an operator would, then stop the writer ------
# The files are read as the backend's user, because the directory is private to it.
mkdir -m 0755 "$RESTORE_STORAGE/$RP_DRILL"
for file in backup.tar manifest.json; do
  docker exec "$SOURCE" cat "/var/lib/erp-backups/${RP_DRILL}/${file}" > "$RESTORE_STORAGE/$RP_DRILL/$file"
done
# The drill must exercise the path it claims: the Backup's own Release is the one the restore expects.
[ "$(jq -r .release "$RESTORE_STORAGE/$RP_DRILL/manifest.json")" = "$EXPECTED_RELEASE" ] \
  || fail "the drill Backup is not from a ${EXPECTED_RELEASE} build: $(jq -r .release "$RESTORE_STORAGE/$RP_DRILL/manifest.json")"
# What the restore must reproduce on the new cluster. Verifiers are compared, never printed.
ROLE_ATTRIBUTES_SQL="SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit, rolvaliduntil FROM pg_roles WHERE rolname = '${PG_USER}'"
OTHER_ROLE_SQL="SELECT rolcanlogin, rolsuper, rolpassword FROM pg_authid WHERE rolname = '${RESTORE_ROLE}'"
SOURCE_ATTRIBUTES="$(psql_ci "$ROLE_ATTRIBUTES_SQL")"
SOURCE_OTHER_ROLE="$(psql_ci "$OTHER_ROLE_SQL")"
[ -n "$SOURCE_ATTRIBUTES" ] && [ -n "$SOURCE_OTHER_ROLE" ] || fail "the source roles could not be read"
log "stopping the source backend, the only writer"
docker rm -f "$SOURCE" >/dev/null
if [ "$(docker ps -q --filter "name=^${SOURCE}$" | wc -l)" != 0 ]; then fail "the source backend is still running"; fi

# ---- Restore, with the runbook's own commands ---------------------------------------
# DRILL_RESTORE_TLS_DIR makes the restore cluster serve TLS, and the restore then runs with verify-full.
# Without it the cluster is plaintext and the restore runs with PGSSLMODE=disable.
RESTORE_PGSSLMODE=disable
RESTORE_TLS_MOUNT=()
RESTORE_TLS_FLAGS=()
RESTORE_ROOT_CERT=""
if [ -n "${DRILL_RESTORE_TLS_DIR:-}" ]; then
  mkdir -m 0755 "$WORK/tls"
  cp "$DRILL_RESTORE_TLS_DIR/ca.crt" "$DRILL_RESTORE_TLS_DIR/server.crt" "$WORK/tls/"
  cp "$DRILL_RESTORE_TLS_DIR/server.key" "$WORK/tls/server.key"
  # The server reads its key as the postgres user, and refuses a key that other users can read.
  docker run --rm --user 0 -v "$WORK/tls:/tls" "$PG_CLIENT_IMAGE" \
    sh -c 'chown postgres:postgres /tls/server.key && chmod 0600 /tls/server.key' >/dev/null
  RESTORE_PGSSLMODE=verify-full
  RESTORE_TLS_MOUNT=(-v "$WORK/tls:/tls:ro")
  RESTORE_TLS_FLAGS=(-c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tls/server.key)
  # The client's root certificate: the CA that signed the server, unless a test names another file.
  cp "${DRILL_RESTORE_ROOT_CERT:-$DRILL_RESTORE_TLS_DIR/ca.crt}" "$WORK/root.crt"
  RESTORE_ROOT_CERT="$WORK/root.crt"
  # DRILL_RESTORE_TRUST=system uses PGSSLROOTCERT=system; SSL_CERT_FILE below stands in for the operating system's store.
  if [ "${DRILL_RESTORE_TRUST:-ca}" = system ]; then RESTORE_ROOT_CERT=system; fi
fi
log "starting a fresh PostgreSQL 19 cluster for the restore (TLS: $([ "$RESTORE_PGSSLMODE" = verify-full ] && echo yes || echo no))"
# --auth-host: the image otherwise trusts loopback connections, and with NET=host every connection is one.
POSTGRES_PASSWORD="$RECOVERY_PG_PASSWORD" docker run -d --name "$RESTORE_PG" --network "$NET" "${RESTORE_TLS_MOUNT[@]}" \
  -e POSTGRES_USER="$PG_USER" -e POSTGRES_PASSWORD -e POSTGRES_DB=postgres \
  -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
  "$PG_CLIENT_IMAGE" postgres -p "$RESTORE_PG_PORT" -c log_statement=all "${RESTORE_TLS_FLAGS[@]}" >/dev/null
for i in $(seq 1 90); do
  if docker run --rm --network "$NET" "$PG_CLIENT_IMAGE" pg_isready -q -h "$RESTORE_PG_HOST" -p "$RESTORE_PG_PORT" -U "$PG_USER"; then
    break
  fi
  sleep 1
done
docker run --rm --network "$NET" "$PG_CLIENT_IMAGE" pg_isready -q -h "$RESTORE_PG_HOST" -p "$RESTORE_PG_PORT" -U "$PG_USER" \
  || fail "the fresh PostgreSQL 19 cluster never became ready"

# psql_restore SQL [DATABASE [PASSWORD]] : one statement on the new cluster over TCP, by default in the restored database
# with the cluster's own password, which goes by name and not in argv. Plaintext is stated explicitly: these are probes
# of a disposable cluster, and the restore's own connection is the one under test.
psql_restore() {
  PGPASSWORD="${3:-$RECOVERY_PG_PASSWORD}" docker run --rm --network "$NET" -e PGPASSWORD -e PGSSLMODE=disable "$PG_CLIENT_IMAGE" \
    psql -h "$RESTORE_PG_HOST" -p "$RESTORE_PG_PORT" -U "$PG_USER" -d "${2:-$PG_DATABASE}" -v ON_ERROR_STOP=1 -tAc "$1"
}
# source_password_rejected LABEL : the new cluster must refuse the source password for that reason, and no other.
source_password_rejected() {
  local out
  if out="$(psql_restore 'SELECT 1' postgres "$PG_PASSWORD" 2>&1)"; then
    fail "$1: the new cluster accepts the source password"
  fi
  grep -q 'password authentication failed' <<<"$out" || fail "$1: the source password probe failed for another reason: $out"
}
[ "$(psql_restore 'SELECT 1' postgres)" = 1 ] || fail "the new cluster refuses its own password"
source_password_rejected "before the restore"
log "ok: the new cluster enforces its own password, which differs from the source's"

# Adapters: the same binary names the runbook calls, run from the matching image.
cat > "$SHIMS/psql" <<SHIM
#!/usr/bin/env bash
exec docker run --rm -i --network "$NET" -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGSSLMODE -e PGSSLROOTCERT -e PGSSLCERT -e PGSSLKEY -e SSL_CERT_FILE -v "$WORK:$WORK" -w "\$PWD" "$PG_CLIENT_IMAGE" psql "\$@"
SHIM
cat > "$SHIMS/pg_restore" <<SHIM
#!/usr/bin/env bash
exec docker run --rm -i --network "$NET" -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGSSLMODE -e PGSSLROOTCERT -e PGSSLCERT -e PGSSLKEY -e SSL_CERT_FILE -v "$WORK:$WORK" -w "\$PWD" "$PG_CLIENT_IMAGE" pg_restore "\$@"
SHIM
chmod 0755 "$SHIMS"/*

# The runbook's own commands, extracted unchanged from the runbook at this commit.
node "$HERE/runbook-blocks.cjs" "$REPO/docs/deployment/BACKUP_RESTORE_RUNBOOK.md" "## Restore commands" --markers > "$WORK/restore-commands.sh" \
  || fail "the runbook's restore commands could not be extracted"

log "restore commands: extracted section sha256 $(sha256sum "$WORK/restore-commands.sh" | cut -d' ' -f1)"
log "running the runbook's restore commands: fetch, check, unpack, confirm, globals, database, uploads"
log "restore connection: PGSSLMODE=$RESTORE_PGSSLMODE${RESTORE_ROOT_CERT:+, PGSSLROOTCERT=$([ "$RESTORE_ROOT_CERT" = system ] && echo system || echo CA-file)}"
# The restore runs in a subshell so its exports stay local to it; the boot block below re-exports the same names on purpose.
restore_status=0
# shellcheck disable=SC2030
(
  cd "$WORK"
  export PATH="$SHIMS:$PATH"
  export RESTORE_DIR RESTORE_RECOVERY_POINT="$RP_DRILL" RESTORE_STORAGE_DIR="$RESTORE_STORAGE"
  export RESTORE_RELEASE=1.0.0 RESTORE_UPLOADS_DIR="$UPLOADS_DIR"
  export PGHOST="$RESTORE_PG_HOST" PGPORT="$RESTORE_PG_PORT" PGUSER="$PG_USER" PGPASSWORD="$RECOVERY_PG_PASSWORD" PGSSLMODE="$RESTORE_PGSSLMODE"
  # The restore must not depend on the source password.
  unset PG_PASSWORD
  if [ "$RESTORE_PGSSLMODE" = verify-full ]; then
    export PGSSLROOTCERT="$RESTORE_ROOT_CERT"
    # With system trust, SSL_CERT_FILE names the fixture bundle that holds the test CA, the drill's stand-in for the OS store.
    if [ "$RESTORE_ROOT_CERT" = system ]; then export SSL_CERT_FILE="$WORK/root.crt"; fi
  fi
  unset RESTORE_CONFIRM RESTORE_ALLOW_UNRELEASED
  if [ "${DRILL_UNRELEASED:-}" = 1 ]; then export RESTORE_ALLOW_UNRELEASED=1; fi
  bash "$WORK/restore-commands.sh"
) >"$WORK/restore.out" 2>"$WORK/restore.err" || restore_status=$?
cat "$WORK/restore.out"
cat "$WORK/restore.err" >&2
if [ "${DRILL_EXPECT_TLS_REFUSAL:-}" = 1 ]; then
  # A wrong root certificate must stop the restore at its connection check, before the target changes.
  [ "$restore_status" != 0 ] || fail "the restore commands ran over a connection that should have been refused"
  grep -q 'could not connect to the target with PGSSLMODE=verify-full' "$WORK/restore.err" \
    || fail "the restore stopped for another reason"
  # Plaintext, stated explicitly. The query counts databases on the disposable target and needs no verification, so
  # it must not depend on the trust store that the case under test checks: verify-full would fail here in the
  # wrong-root case, and the drill would then report a failed probe instead of the target's state. prefer would also
  # skip verification, but it would pick the transport silently. The restore's own connection is the verified one.
  # If the target required TLS, this query would fail and the drill would stop.
  user_databases="$(psql_restore "SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1')" postgres)"
  [ "$user_databases" = 0 ] || fail "the refused restore changed the target"
  log "ok: the restore stopped at its connection check; the target holds no user database"
  exit 0
fi
[ "$restore_status" = 0 ] || fail "the runbook's restore commands failed"
log "ok: the runbook's restore commands completed"

# ---- Boot the recovery environment --------------------------------------------------
# The runbook's documented boot block runs as written, with its placeholders filled from this drill's
# values. Nothing else in the block changes. A leftover <placeholder> fails the drill.
log "booting a second backend from the restored data, with the runbook's boot block"
node "$HERE/runbook-blocks.cjs" "$REPO/docs/deployment/BACKUP_RESTORE_RUNBOOK.md" "## Boot the recovery environment" --markers > "$WORK/boot-block.raw.sh" \
  || fail "the runbook's boot block could not be extracted"
# The sed program writes shell text (for example $RESTORED) that the boot block expands when it runs.
# shellcheck disable=SC2016
sed \
  -e 's|erp-recovery|$RESTORED|' \
  -e 's|--network <recovery-network>|--network "$NET"|' \
  -e 's|<restored-server>|$RESTORE_PG_HOST|' \
  -e 's|<restored-server-port>|$RESTORE_PG_PORT|' \
  -e 's|<database-from-the-backup>|$PG_DATABASE|' \
  -e 's|<redis>|$REDIS_HOST|' \
  -e 's|<host-directory-for-the-recovery-storage>|$RESTORED_STORAGE|' \
  -e 's|erp-backend:<release-version>|"$IMAGE"|' \
  "$WORK/boot-block.raw.sh" > "$WORK/boot-block.rendered.sh" || fail "the runbook's boot block could not be filled"
log "boot block: extracted section sha256 $(sha256sum "$WORK/boot-block.raw.sh" | cut -d' ' -f1); rendered sha256 $(sha256sum "$WORK/boot-block.rendered.sh" | cut -d' ' -f1)"
if grep -Eq '<[a-z][a-z-]*>' "$WORK/boot-block.rendered.sh"; then
  fail "the boot block still has an unfilled placeholder: $(grep -Eo '<[a-z][a-z-]*>' "$WORK/boot-block.rendered.sh" | sort -u | tr '\n' ' ')"
fi
# The runbook's TLS alternative for a restore that used verify-full: DB_SSL=true in place of DB_SSL=false, with
# DB_SSL_CA set to the CA's PEM content for a private CA, or unset for a certificate that Node trusts by default (#2106).
# DRILL_BOOT_TLS=ca applies the runbook's private-CA line. DRILL_BOOT_TLS=system applies DB_SSL=true without DB_SSL_CA,
# and adds NODE_EXTRA_CA_CERTS: a stand-in, because the drill has no certificate that Node trusts by default. The
# variant script asserts each change.
BOOT_VARIANT="${DRILL_BOOT_TLS:-plain}"
if [ "$BOOT_VARIANT" = ca ]; then
  DB_SSL_CA_VALUE="$(cat "$WORK/tls/ca.crt")"
  export DB_SSL_CA_VALUE
fi
if [ "$BOOT_VARIANT" = system ]; then
  BOOT_TLS_DIR="$WORK/tls"
  export BOOT_TLS_DIR
fi
bash "$HERE/boot-block-variant.sh" "$BOOT_VARIANT" "$WORK/boot-block.rendered.sh" "$WORK/boot-block.sh" \
  || fail "the boot block variant ${BOOT_VARIANT} could not be made"
if [ "$BOOT_VARIANT" != plain ]; then
  log "boot block variant ${BOOT_VARIANT}: sha256 $(sha256sum "$WORK/boot-block.sh" | cut -d' ' -f1)"
fi
# The recovery environment gets a new JWT secret, exported as the runbook directs; the boot block passes it by name.
JWT_SECRET="$(openssl rand -hex 48)"
# shellcheck disable=SC2031
export NET RESTORED IMAGE PG_DATABASE JWT_SECRET REDIS_HOST RESTORED_STORAGE
# shellcheck disable=SC2031
export RESTORE_PG_HOST RESTORE_PG_PORT RESTORE_UPLOADS_DIR="$UPLOADS_DIR"
# shellcheck disable=SC2031
export PGUSER="$PG_USER" PGPASSWORD="$RECOVERY_PG_PASSWORD"
# The block must not inherit an activation setting from this shell. Set the release flag here, as an operator's
# shell might. The checks after the boot block show that it does not reach the container.
export BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true
env -u PG_PASSWORD bash "$WORK/boot-block.sh" || fail "the runbook's boot block failed"
BACKEND="$RESTORED"
wait_for_backend

log "checking the new cluster's roles and passwords"
source_password_rejected "after the restore"
[ "$(psql_restore "$ROLE_ATTRIBUTES_SQL")" = "$SOURCE_ATTRIBUTES" ] || fail "the bootstrap role's attributes differ from the source's"
[ "$(psql_restore "$OTHER_ROLE_SQL")" = "$SOURCE_OTHER_ROLE" ] || fail "the role ${RESTORE_ROLE} or its password verifier differs from the source's"
log "ok: the bootstrap role keeps its own password and has the source's attributes; the other role's verifier is unchanged"

log "checking the restored ERP2 against the snapshot"
api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
expect_code 200 "admin login on the restored ERP2"
ADMIN_TOKEN="$(jq_body .accessToken)"
api POST /auth/login "" "$(jq -nc --arg u "$VIEWER_USERNAME" --arg p "$VIEWER_PASSWORD" '{username:$u,password:$p}')"
expect_code 200 "drill user login on the restored ERP2"

[ "$(psql_restore "SELECT email FROM users WHERE username = '${VIEWER_USERNAME}'")" = "$PRE_EMAIL" ] \
  || fail "the restored user e-mail is not the snapshot value"
[ "$(psql_restore "SELECT count(*) FROM users WHERE email = '${CHANGED_EMAIL}'")" = 0 ] \
  || fail "a post-snapshot e-mail change is in the restore"
log "ok: the user's e-mail is the snapshot value; the post-snapshot change is absent"

[ "$(psql_restore 'SELECT "logoUrl" FROM "company_settings" LIMIT 1')" = "$PRE_LOGO" ] \
  || fail "the restored logo reference is not the snapshot value"
log "ok: the logo reference is the snapshot value"

[ "$(psql_restore "SELECT role FROM users WHERE username = '${VIEWER_USERNAME}'")" = "sales_staff" ] \
  || fail "the restored user's ERP2 role is not the snapshot value"
log "ok: the user's ERP2 role is the snapshot value"

[ "$(psql_restore "SELECT count(*) FROM pg_roles WHERE rolname = '${RESTORE_ROLE}'")" = 1 ] \
  || fail "the role ${RESTORE_ROLE} is missing from the restore"
[ "$(psql_restore "SELECT count(*) FROM pg_roles WHERE rolname = '${PG_USER}' AND rolsuper")" = 1 ] \
  || fail "the application role is missing or not a superuser"
log "ok: roles restored from globals"

api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "restored backup settings"
[ "$(jq_body .state)" = "valid" ] || fail "restored backup settings are not valid: $HTTP_BODY"
[ "$(jq_body .settings.backupTime)" = "19:30" ] || fail "restored backup_settings does not hold the saved Backup time: $HTTP_BODY"
[ "$(jq_body .settings.retentionDailyCount)" = "9" ] || fail "restored backup_settings does not hold the saved value: $HTTP_BODY"

# Every upload reference in the restored database must resolve.
refs="$(psql_restore 'SELECT "logoUrl" FROM "company_settings" WHERE "logoUrl" IS NOT NULL UNION ALL SELECT "logoUrl" FROM "print_settings" WHERE "logoUrl" IS NOT NULL')"
[ -n "$refs" ] || fail "the restored database holds no logo reference to check"
while IFS= read -r ref; do
  [ -n "$ref" ] || continue
  code="$(docker exec "$RESTORED" curl -s -o /dev/null -w '%{http_code}' "http://localhost:${API_PORT}${ref}")"
  [ "$code" = 200 ] || fail "the restored reference ${ref} does not resolve (HTTP ${code})"
done <<< "$refs"
log "ok: every restored upload reference resolves"

api GET /customers "$ADMIN_TOKEN"; expect_code 200 "representative business read"

api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status in the recovery environment"
[ "$(jq_body .scheduling.state)" = "unavailable" ] || fail "scheduling is not held in the recovery environment: $HTTP_BODY"
printf '%s' "$HTTP_BODY" | grep -q 'recovery environment' || fail "the hold reason is missing: $HTTP_BODY"
[ "$(jq_body '.running == null')" = "true" ] || fail "a Backup is running in the recovery environment"
log "ok: scheduling is held, and the reason is shown"

# ---- The hold against the boot block's own container -----------------------------------------------
env_list="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$RESTORED")"
grep -qx 'BACKUP_RECOVERY_ENVIRONMENT=true' <<<"$env_list" || fail "the boot block does not set BACKUP_RECOVERY_ENVIRONMENT=true"
if grep -q '^BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=' <<<"$env_list"; then
  fail "the boot block passed the allow flag to the container"
fi
log "ok: the boot block sets the marker and inherits no allow flag"

api POST /backups "$ADMIN_TOKEN"; expect_code 503 "manual Backup refused in the recovery environment"
printf '%s' "$HTTP_BODY" | grep -q 'recovery environment' || fail "the refusal does not name the recovery environment: $HTTP_BODY"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after the refused manual Backup"
[ "$(jq_body .noAttemptSinceRestart)" = "true" ] || fail "an attempt started in the recovery environment: $HTTP_BODY"
[ "$(jq_body '.running == null')" = "true" ] || fail "a Backup is running in the recovery environment"
[ "$(jq_body '.lastRetention == null')" = "true" ] || fail "retention ran in the recovery environment"
log "ok: manual Backup refused, no attempt and no retention"

# ---- Allow scheduling and retention, as the runbook describes --------------------
log "allowing scheduling and retention, then checking that scheduling resumes"
docker logs "$RESTORED" > "$WORK/restored-backend.log" 2>&1 || fail "the recovery backend's log could not be read"
docker rm -f "$RESTORED" >/dev/null
# The runbook's boot block again, with the allow flag added to its docker run and nothing else changed. It carries the
# same TLS choice as the first boot, because it is the same rendered block.
bash "$HERE/boot-block-variant.sh" allow "$WORK/boot-block.sh" "$WORK/boot-block-allow.sh" \
  || fail "the allow flag could not be added to the boot block"
env -u PG_PASSWORD bash "$WORK/boot-block-allow.sh" || fail "the boot block with the allow flag failed"
wait_for_backend
api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
ADMIN_TOKEN="$(jq_body .accessToken)"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after the operator allows scheduling"
[ "$(jq_body .scheduling.state)" = "scheduled" ] || fail "scheduling did not resume after the operator allowed it: $HTTP_BODY"

# ---- The new cluster's log, which holds every statement it was sent ----------------
docker logs "$RESTORE_PG" > "$WORK/restore-pg.log" 2>&1 || fail "the new cluster's log could not be read"
# Positive control: the restore's own role statements are in the log, so a missing password is real evidence.
grep -q 'statement:.*ALTER ROLE' "$WORK/restore-pg.log" || fail "the new cluster's log does not hold the restore's statements"
assert_absent "$WORK/restore-pg.log" "$PG_PASSWORD" "$RECOVERY_PG_PASSWORD" "$ADMIN_PASSWORD" "$VIEWER_PASSWORD"
log "ok: no plaintext password in the new cluster's log ($(grep -c 'statement:' "$WORK/restore-pg.log") statement lines logged)"
docker logs "$RESTORED" >> "$WORK/restored-backend.log" 2>&1 || fail "the recovery backend's log could not be read"
for file in "$WORK/restored-backend.log" "$WORK/restore.out" "$WORK/restore.err"; do
  assert_absent "$file" "$PG_PASSWORD" "$RECOVERY_PG_PASSWORD"
done
log "ok: neither database password is in the recovery backend's logs or the restore commands' output"

log "all restore drill checks passed"
