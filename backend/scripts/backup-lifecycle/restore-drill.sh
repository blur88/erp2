#!/usr/bin/env bash
# Restore drill for the production image (#2113).
#
# 1. Creates a Backup on a source backend whose database is changed during the
#    dump: a controlled logo reference change and a controlled e-mail change are
#    committed after the snapshot is exported and before pg_dump reads those tables.
# 2. Stops the source backend (the writer).
# 3. Restores with the runbook's own commands: every bash block under
#    "## Restore commands" in docs/deployment/BACKUP_RESTORE_RUNBOOK.md is extracted
#    and run, unchanged, against a fresh PostgreSQL 19 cluster and an empty uploads
#    directory. Only PATH adapters are added: `age`, `pg_restore` and `psql` run from
#    the production image and PostgreSQL 19 client image. `aws` is the host AWS CLI
#    in CI. DRILL_AWS_SHIM=1 uses a local adapter, for hosts without one.
# 4. Boots a second backend from the restored data with the runbook's "## Boot the recovery
#    environment" block, filled from this drill's values, and checks the snapshot, records, roles,
#    backup_settings, logos, logins and a business read. It then allows scheduling and checks that it
#    resumes. Each runbook block prints "runbook block N exit S" when it ends with status S.
#
# Required: IMAGE, S3_IMAGE, NET, PG_HOST, PG_PASSWORD, REDIS_HOST, S3_HOST, PG_CLIENT_IMAGE,
#   RESTORE_PG_HOST, RESTORE_PG_PORT (the fresh cluster, reachable from NET).
# Optional: DRILL_* container names (prefix them locally), DRILL_AWS_SHIM=1.
# TLS restore (#2106): DRILL_RESTORE_TLS_DIR holds ca.crt, server.crt and server.key for the restore cluster, which then
#   restores with PGSSLMODE=verify-full. DRILL_RESTORE_TRUST=system trusts the CA through the OS store instead of PGSSLROOTCERT.
#   DRILL_RESTORE_ROOT_CERT names another client root certificate, and DRILL_EXPECT_TLS_REFUSAL=1 expects the restore
#   to stop at its connection check, with the target unchanged.
# Never prints a credential, key, or heartbeat URL.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

require_env IMAGE S3_IMAGE NET PG_HOST PG_PASSWORD REDIS_HOST S3_HOST PG_CLIENT_IMAGE RESTORE_PG_HOST RESTORE_PG_PORT
if [ -n "${DRILL_RESTORE_TLS_DIR:-}" ]; then
  [ -r "$DRILL_RESTORE_TLS_DIR/ca.crt" ] && [ -r "$DRILL_RESTORE_TLS_DIR/server.crt" ] && [ -r "$DRILL_RESTORE_TLS_DIR/server.key" ] \
    || fail "DRILL_RESTORE_TLS_DIR must hold ca.crt, server.crt and server.key"
fi

PG_USER="${PG_USER:-erp_ci}"
PG_DATABASE="erp_drill_source"
S3_BUCKET="erp-drill-backups"
S3_REGION="us-east-1"
S3_PORT=8333
S3_ENDPOINT="http://${S3_HOST}:${S3_PORT}"
S3_ENDPOINT_IN_CONTAINER="$S3_ENDPOINT"
S3C="${DRILL_S3:-erp_ci_drill_s3}"
SOURCE="${DRILL_SOURCE:-erp_ci_drill_source}"
RESTORED="${DRILL_RESTORED:-erp_ci_drill_restored}"
LOCKER="${DRILL_LOCKER:-erp_ci_drill_locker}"
RESTORE_PG="${DRILL_RESTORE_PG:-erp_ci_drill_restore_pg}"
S3_ACCESS_KEY_ID="drill$(openssl rand -hex 6)"
S3_SECRET_ACCESS_KEY="$(openssl rand -hex 24)"
JWT_SECRET="$(openssl rand -hex 48)"
ADMIN_PASSWORD="DrillAdmin-$(openssl rand -hex 8)!1"
VIEWER_USERNAME="drill-viewer"
VIEWER_EMAIL="drill-viewer@example.com"
VIEWER_PASSWORD="DrillViewer-$(openssl rand -hex 6)!1"
CHANGED_EMAIL="changed-after-snapshot@example.com"
RESTORE_ROLE="erp_drill_reader"
BACKEND="$SOURCE"
export PG_PASSWORD PG_DATABASE PG_USER S3_BUCKET S3_REGION S3_ENDPOINT_IN_CONTAINER S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY

WORK="$(mktemp -d)"
chmod 0755 "$WORK"
SHIMS="$WORK/shims"
RESTORE_DIR="$WORK/restore"
UPLOADS_DIR="$WORK/restored-uploads"
mkdir -m 0700 "$RESTORE_DIR"
mkdir -m 0755 "$UPLOADS_DIR"
mkdir -m 0777 "$WORK/source-local-copy" "$WORK/restored-local-copy"
mkdir -m 0755 "$SHIMS"
export ADMIN_TOKEN=""

cleanup() {
  docker rm -f "$SOURCE" "$RESTORED" "$S3C" "$LOCKER" "$RESTORE_PG" >/dev/null 2>&1 || true
  remove_work_dir "$WORK"
}
trap cleanup EXIT

# ---- Source database, storage and backend -----------------------------------------
log "creating the source database on the CI PostgreSQL server"
docker run --rm --network "$NET" -e PGPASSWORD="$PG_PASSWORD" "$PG_CLIENT_IMAGE" \
  psql -h "$PG_HOST" -U "$PG_USER" -d postgres -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS ${PG_DATABASE} WITH (FORCE)" -c "CREATE DATABASE ${PG_DATABASE}" \
  >/dev/null || fail "could not create the source database"

log "age key for this drill (the private half never enters a backend container)"
new_age_identity "$WORK"

log "starting the S3-compatible server (versioning and Object Lock enabled per bucket)"
start_s3_server "$S3C" "$NET" "$WORK"

start_backend() { # NAME [extra -e flags...]: the production image, reading the same storage
  local name=$1 local_copy=$2 db_host=$3 db_port=$4 db=$5 uploads=$6
  shift 6
  docker run -d --name "$name" --network "$NET" \
    -v "$local_copy:/var/lib/erp-backups" -v "$uploads:/app/uploads" \
    -e NODE_ENV=development -e DB_SSL=false \
    -e DB_HOST="$db_host" -e DB_PORT="$db_port" -e DB_USERNAME="$PG_USER" -e DB_PASSWORD="$PG_PASSWORD" \
    -e DB_DATABASE="$db" -e DB_SYNCHRONIZE=false \
    -e REDIS_HOST="$REDIS_HOST" -e REDIS_PORT=6379 \
    -e JWT_SECRET="$JWT_SECRET" -e PORT="$API_PORT" -e ADMIN_PASSWORD="$ADMIN_PASSWORD" \
    -e BACKUP_LOCAL_COPY_DIR=/var/lib/erp-backups \
    -e BACKUP_S3_ENDPOINT="$S3_ENDPOINT" -e BACKUP_S3_REGION="$S3_REGION" -e BACKUP_S3_BUCKET="$S3_BUCKET" \
    -e BACKUP_S3_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" -e BACKUP_S3_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \
    -e BACKUP_S3_FORCE_PATH_STYLE=true -e BACKUP_AGE_RECIPIENT="$RECIPIENT" \
    "$@" "$IMAGE" >/dev/null
}

mkdir -m 0777 "$WORK/source-uploads"
start_backend "$SOURCE" "$WORK/source-local-copy" "$PG_HOST" 5432 "$PG_DATABASE" "$WORK/source-uploads" \
  -e BACKUP_RECOVERY_ENVIRONMENT=false
docker cp "$HERE/s3-helper.cjs" "$SOURCE:/app/ci-s3-helper.cjs"
wait_for_backend

log "creating the versioned, Object Lock bucket (retried until the storage answers)"
create_bucket_when_ready

# ---- Seeded state before the Backup ----------------------------------------------
log "seeding the source: an administrator, a user, a role, a logo and non-default settings"
api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
expect_code 200 "admin login on the source"
ADMIN_TOKEN="$(jq_body .accessToken)"
export ADMIN_TOKEN

api POST /users "$ADMIN_TOKEN" "$(jq -nc --arg u "$VIEWER_USERNAME" --arg e "$VIEWER_EMAIL" --arg p "$VIEWER_PASSWORD" '{username:$u,email:$e,password:$p,role:"sales_staff"}')"
expect_code 201 "create the drill user"

psql_ci "DROP ROLE IF EXISTS ${RESTORE_ROLE}" >/dev/null
psql_ci "CREATE ROLE ${RESTORE_ROLE} NOLOGIN" >/dev/null
docker exec "$SOURCE" sh -c 'mkdir -p /app/uploads/logos && head -c 4096 /dev/urandom > /app/uploads/logos/logo-a.png && head -c 4096 /dev/urandom > /app/uploads/logos/logo-b.png'
# The first read creates the default company settings row. psql prints "UPDATE n" for an
# UPDATE, so the row count is checked directly rather than the command's output.
api GET /settings/company "$ADMIN_TOKEN"; expect_code 200 "load company settings on the source"
[ "$(psql_ci 'SELECT count(*) FROM "company_settings"')" -ge 1 ] \
  || fail "no company settings row to hold the logo reference"
psql_ci "UPDATE \"company_settings\" SET \"logoUrl\" = '/uploads/logos/logo-a.png'" >/dev/null
[ "$(psql_ci "SELECT \"logoUrl\" FROM \"company_settings\" LIMIT 1")" = "/uploads/logos/logo-a.png" ] \
  || fail "the logo reference was not set on the source"

api PUT /backups/settings "$ADMIN_TOKEN" '{"intervalMinutes":30,"retentionWindowHours":24,"retentionDailyCount":9,"retentionWeeklyCount":4,"retentionMonthlyCount":12}'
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
docker run -d --name "$LOCKER" --network "$NET" -e PGPASSWORD="$PG_PASSWORD" \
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

# ---- Stop the writer ----------------------------------------------------------------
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
  # DRILL_RESTORE_TRUST=system trusts that certificate through the operating system's store, not through PGSSLROOTCERT.
  if [ "${DRILL_RESTORE_TRUST:-ca}" = system ]; then RESTORE_ROOT_CERT=system; fi
fi
log "starting a fresh PostgreSQL 19 cluster for the restore (TLS: $([ "$RESTORE_PGSSLMODE" = verify-full ] && echo yes || echo no))"
docker run -d --name "$RESTORE_PG" --network "$NET" "${RESTORE_TLS_MOUNT[@]}" \
  -e POSTGRES_USER="$PG_USER" -e POSTGRES_PASSWORD="$PG_PASSWORD" -e POSTGRES_DB=postgres \
  "$PG_CLIENT_IMAGE" postgres -p "$RESTORE_PG_PORT" "${RESTORE_TLS_FLAGS[@]}" >/dev/null
for i in $(seq 1 90); do
  if docker run --rm --network "$NET" "$PG_CLIENT_IMAGE" pg_isready -q -h "$RESTORE_PG_HOST" -p "$RESTORE_PG_PORT" -U "$PG_USER"; then
    break
  fi
  sleep 1
done
docker run --rm --network "$NET" "$PG_CLIENT_IMAGE" pg_isready -q -h "$RESTORE_PG_HOST" -p "$RESTORE_PG_PORT" -U "$PG_USER" \
  || fail "the fresh PostgreSQL 19 cluster never became ready"

# Adapters: the same binary names the runbook calls, run from the matching image.
cat > "$SHIMS/psql" <<SHIM
#!/usr/bin/env bash
exec docker run --rm -i --network "$NET" -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGSSLMODE -e PGSSLROOTCERT -e PGSSLCERT -e PGSSLKEY -e SSL_CERT_FILE -v "$WORK:$WORK" -w "\$PWD" "$PG_CLIENT_IMAGE" psql "\$@"
SHIM
cat > "$SHIMS/pg_restore" <<SHIM
#!/usr/bin/env bash
exec docker run --rm -i --network "$NET" -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGSSLMODE -e PGSSLROOTCERT -e PGSSLCERT -e PGSSLKEY -e SSL_CERT_FILE -v "$WORK:$WORK" -w "\$PWD" "$PG_CLIENT_IMAGE" pg_restore "\$@"
SHIM
cat > "$SHIMS/age" <<SHIM
#!/usr/bin/env bash
exec docker run --rm --user "$(id -u):$(id -g)" -v "$WORK:$WORK" -w "\$PWD" --entrypoint age "$IMAGE" "\$@"
SHIM
if [ "${DRILL_AWS_SHIM:-}" = 1 ]; then
  # Local adapter for `aws s3 cp` only: the bucket is on the Docker network, with no published port.
  cat > "$SHIMS/aws" <<SHIM
#!/usr/bin/env bash
[ "\$1 \$2" = "s3 cp" ] || { echo "aws shim: only 's3 cp' is supported" >&2; exit 2; }
key="\${3#s3://${S3_BUCKET}/}"
exec docker run --rm --network "$NET" --user "$(id -u):$(id -g)" --entrypoint node -v "$WORK:$WORK" -v "$HERE/s3-helper.cjs:/app/ci-s3-helper.cjs:ro" \\
  -e S3_BUCKET="$S3_BUCKET" -e S3_REGION="$S3_REGION" -e S3_ENDPOINT="$S3_ENDPOINT_IN_CONTAINER" \\
  -e S3_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" -e S3_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \\
  "$IMAGE" /app/ci-s3-helper.cjs get "\$key" "\$4"
SHIM
else
  command -v aws >/dev/null || fail "the AWS CLI is required on the host"
  # Path-style addressing for the S3-compatible server; the endpoint is the only other setting.
  printf '[default]\ns3 =\n  addressing_style = path\n' > "$WORK/aws-config"
  export AWS_CONFIG_FILE="$WORK/aws-config" AWS_ENDPOINT_URL="$S3_ENDPOINT" AWS_EC2_METADATA_DISABLED=true
  export AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" AWS_REGION="$S3_REGION"
fi
chmod 0755 "$SHIMS"/*

# The runbook's own commands, extracted unchanged from the runbook at this commit.
node "$HERE/runbook-blocks.cjs" "$REPO/docs/deployment/BACKUP_RESTORE_RUNBOOK.md" "## Restore commands" --markers > "$WORK/restore-commands.sh" \
  || fail "the runbook's restore commands could not be extracted"

log "running the runbook's restore commands: fetch, check, decrypt, confirm, globals, database, uploads"
log "restore connection: PGSSLMODE=$RESTORE_PGSSLMODE${RESTORE_ROOT_CERT:+, PGSSLROOTCERT=$([ "$RESTORE_ROOT_CERT" = system ] && echo system || echo CA-file)}"
# The restore runs in a subshell so its exports stay local to it; the boot block below re-exports the same names on purpose.
restore_status=0
# shellcheck disable=SC2030
(
  cd "$WORK"
  export PATH="$SHIMS:$PATH"
  export RESTORE_DIR RESTORE_RECOVERY_POINT="$RP_DRILL" RESTORE_SOURCE=cloud RESTORE_BUCKET="$S3_BUCKET"
  export RESTORE_RELEASE=1.0.0 AGE_IDENTITY_FILE="$WORK/age-identity.txt" RESTORE_UPLOADS_DIR="$UPLOADS_DIR"
  export PGHOST="$RESTORE_PG_HOST" PGPORT="$RESTORE_PG_PORT" PGUSER="$PG_USER" PGPASSWORD="$PG_PASSWORD" PGSSLMODE="$RESTORE_PGSSLMODE"
  if [ "$RESTORE_PGSSLMODE" = verify-full ]; then
    export PGSSLROOTCERT="$RESTORE_ROOT_CERT"
    # With system trust, the operating system store is the fixture bundle that holds the test CA.
    if [ "$RESTORE_ROOT_CERT" = system ]; then export SSL_CERT_FILE="$WORK/root.crt"; fi
  fi
  unset RESTORE_CONFIRM RESTORE_ALLOW_UNRELEASED
  bash "$WORK/restore-commands.sh"
) 2>"$WORK/restore.err" || restore_status=$?
cat "$WORK/restore.err" >&2
rm -f "$WORK/age-identity.txt"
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
  user_databases="$(docker run --rm --network "$NET" -e PGPASSWORD="$PG_PASSWORD" -e PGSSLMODE=disable "$PG_CLIENT_IMAGE" \
    psql -h "$RESTORE_PG_HOST" -p "$RESTORE_PG_PORT" -U "$PG_USER" -d postgres -Atc \
    "SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1')")"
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
  -e 's|DB_PORT=5432|DB_PORT=$RESTORE_PG_PORT|' \
  -e 's|<database-from-the-backup>|$PG_DATABASE|' \
  -e 's|<new-jwt-secret>|$JWT_SECRET|' \
  -e 's|<redis>|$REDIS_HOST|' \
  -e 's|<region>|$S3_REGION|' \
  -e 's|<restore-read-key-id>|$S3_ACCESS_KEY_ID|' \
  -e 's|<restore-read-secret>|$S3_SECRET_ACCESS_KEY|' \
  -e 's|<host-directory-for-the-local-copy>|$WORK/restored-local-copy|' \
  -e 's|<age-public-recipient>|$RECIPIENT|' \
  -e 's|erp-backend:<release-version>|"$IMAGE"|' \
  "$WORK/boot-block.raw.sh" > "$WORK/boot-block.sh" || fail "the runbook's boot block could not be filled"
if grep -Eq '<[a-z][a-z-]*>' "$WORK/boot-block.sh"; then
  fail "the boot block still has an unfilled placeholder: $(grep -Eo '<[a-z][a-z-]*>' "$WORK/boot-block.sh" | sort -u | tr '\n' ' ')"
fi
# shellcheck disable=SC2031
export NET RESTORED IMAGE PG_DATABASE JWT_SECRET REDIS_HOST S3_REGION S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY RECIPIENT
# shellcheck disable=SC2031
export RESTORE_PG_HOST RESTORE_PG_PORT RESTORE_UPLOADS_DIR="$UPLOADS_DIR" RESTORE_BUCKET="$S3_BUCKET"
# shellcheck disable=SC2031
export RESTORE_S3_ENDPOINT="$S3_ENDPOINT" RESTORE_S3_FORCE_PATH_STYLE=true PGUSER="$PG_USER" PGPASSWORD="$PG_PASSWORD"
# The block must not inherit activation settings from this shell. Set a release flag and a heartbeat URL here, as an
# operator's shell might. The checks after the boot block show that neither reaches the container. The URL is a
# discard address, not a production one.
export BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true BACKUP_HEARTBEAT_URL_PRIMARY=http://127.0.0.1:9/not-production
bash "$WORK/boot-block.sh" || fail "the runbook's boot block failed"
BACKEND="$RESTORED"
wait_for_backend

psql_restore() { # SQL: one statement against the restored database, from the same client image
  docker run --rm --network "$NET" -e PGPASSWORD="$PG_PASSWORD" "$PG_CLIENT_IMAGE" \
    psql -h "$RESTORE_PG_HOST" -p "$RESTORE_PG_PORT" -U "$PG_USER" -d "$PG_DATABASE" -v ON_ERROR_STOP=1 -tAc "$1"
}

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

[ "$(psql_restore "SELECT count(*) FROM pg_roles WHERE rolname = '${RESTORE_ROLE}'")" = 1 ] \
  || fail "the role ${RESTORE_ROLE} is missing from the restore"
[ "$(psql_restore "SELECT count(*) FROM pg_roles WHERE rolname = '${PG_USER}' AND rolsuper")" = 1 ] \
  || fail "the application role is missing or not a superuser"
log "ok: roles restored from globals"

api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "restored backup settings"
[ "$(jq_body .state)" = "valid" ] || fail "restored backup settings are not valid: $HTTP_BODY"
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
if grep -Eq '^(BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION|BACKUP_HEARTBEAT_URL_)' <<<"$env_list"; then
  fail "the boot block passed an activation setting or a heartbeat URL to the container"
fi
log "ok: the boot block sets the marker and inherits no allow flag or heartbeat URL"

api POST /backups "$ADMIN_TOKEN"; expect_code 503 "manual Backup refused in the recovery environment"
printf '%s' "$HTTP_BODY" | grep -q 'recovery environment' || fail "the refusal does not name the recovery environment: $HTTP_BODY"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after the refused manual Backup"
[ "$(jq_body .noAttemptSinceRestart)" = "true" ] || fail "an attempt started in the recovery environment: $HTTP_BODY"
[ "$(jq_body '.running == null')" = "true" ] || fail "a Backup is running in the recovery environment"
[ "$(jq_body '.heartbeat.lastPing == null')" = "true" ] || fail "a heartbeat was sent from the recovery environment"
[ "$(jq_body '.lastRetention == null')" = "true" ] || fail "retention ran in the recovery environment"
log "ok: manual Backup refused, no attempt, no ping and no retention"

# ---- Allow scheduling and retention, as the runbook describes --------------------
log "allowing scheduling and retention, then checking that scheduling resumes"
docker rm -f "$RESTORED" >/dev/null
start_backend "$RESTORED" "$WORK/restored-local-copy" "$RESTORE_PG_HOST" "$RESTORE_PG_PORT" "$PG_DATABASE" "$UPLOADS_DIR" \
  -e BACKUP_RECOVERY_ENVIRONMENT=true -e BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true
wait_for_backend
api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
ADMIN_TOKEN="$(jq_body .accessToken)"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after the operator allows scheduling"
[ "$(jq_body .scheduling.state)" = "scheduled" ] || fail "scheduling did not resume after the operator allowed it: $HTTP_BODY"

log "all restore drill checks passed"
