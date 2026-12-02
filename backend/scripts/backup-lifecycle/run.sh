#!/usr/bin/env bash
# Backup lifecycle gate for the production image (#2111).
#
# Runs the real backend image against PostgreSQL 19 with disposable local Backup
# storage (a host directory bind-mounted at /var/lib/erp-backups) and private staging. It drives the
# backend only through its HTTP API (from inside the backend container, so nothing
# is published), and checks:
#   - non-admins are refused;
#   - a Backup is created and listed, with the expected files, modes, manifest and
#     an archive that extracts into a readable dump;
#   - an overlapping start returns 409;
#   - a missing upload leaves no manifest;
#   - unwritable Backup storage is reported as unavailable, refused, and written to not at all;
#     so is storage whose path is missing or is not a directory (each checked by its own probe backend);
#   - a production build without a release version logs a configuration error and keeps serving (#2109);
#   - an interrupted publish leaves nothing listed;
#   - Backup settings (#2112) are admin-only, an invalid update is refused and
#     leaves the stored row alone, a changed Backup time re-arms scheduling and
#     starts nothing, invalid stored settings at startup stop scheduling while a
#     manual Backup still runs, and a valid save resumes scheduling without a restart;
#   - a missed occurrence takes one catch-up Backup on startup, a further restart
#     takes none, and a manual Backup after the occurrence prevents the catch-up;
#   - retention removes a controlled expired Backup and keeps the newest Verified one,
#     and the status reports the newest Verified Backup against the 24-hour target (#2115).
#
# Backup directories are owned by the backend's user (uid 1001) and mode 0700, so
# every check that reads them runs inside the backend container, as that user.
#
# Required: IMAGE, NET, PG_HOST, PG_PASSWORD, REDIS_HOST.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# The gate's own backend. storage_path_probe swaps BACKEND for its probe, so cleanup removes this name.
MAIN_BACKEND="$BACKEND"

require_env IMAGE NET PG_HOST PG_PASSWORD REDIS_HOST

PG_CLIENT_IMAGE="${PG_CLIENT_IMAGE:-postgres:19.0-alpine3.24}"
PG_USER="${PG_USER:-erp_ci}"
PG_DATABASE="${PG_DATABASE:-erp_backup_ci}"
JWT_SECRET="$(openssl rand -hex 48)"
ADMIN_PASSWORD="CiAdmin-$(openssl rand -hex 8)!1"
VIEWER_USERNAME="ci-viewer"
VIEWER_PASSWORD="CiViewer-$(openssl rand -hex 6)!1"
export PG_PASSWORD JWT_SECRET

STORAGE="/var/lib/erp-backups"
WORK="$(mktemp -d)"
chmod 0755 "$WORK"
# Backup storage: the backend writes as uid 1001, which the CI host may not be, so the directory is world-writable.
mkdir -m 0700 "$WORK/storage"
chmod 0700 "$WORK/storage"
docker run --rm -v "$WORK/storage:/storage" --user 0 --entrypoint chown "$IMAGE" 1001:1001 /storage
export ADMIN_TOKEN=""

cleanup() {
  local status=$?
  # A failed run shows the backend's last log lines in its own step output, before the container is removed.
  if [ "$status" -ne 0 ] && docker inspect "$BACKEND" >/dev/null 2>&1; then
    printf '[backup-lifecycle] last backend log lines:\n' >&2
    docker logs --tail 60 "$BACKEND" 2>&1 | tail -n 60 >&2 || true
  fi
  docker rm -f "$MAIN_BACKEND" >/dev/null 2>&1 || true
  # A probe that failed before it removed itself (see storage_path_probe).
  if [ -n "${PROBE:-}" ]; then docker rm -f "$PROBE" >/dev/null 2>&1 || true; fi
  remove_work_dir "$WORK"
}
trap cleanup EXIT

# count_manifests : how many Recovery point directories hold a published manifest.
count_manifests() { storage_sh "ls ${STORAGE}/*/manifest.json 2>/dev/null | wc -l" | tr -d ' '; }

# storage_entries : the names in Backup storage, sorted, one per line (hidden entries excluded).
storage_entries() { storage_sh "ls -1 ${STORAGE}" | sort; }

# Database TLS (#1159). Unset, the gate runs plaintext. Set to a CA file, the backend connects over TLS
# with that CA, so the Backup's PostgreSQL tools run through the TLS path on the production image.
if [ -n "${PG_TLS_CA_FILE:-}" ]; then
  [ -r "$PG_TLS_CA_FILE" ] || fail "PG_TLS_CA_FILE is not readable"
  DB_TLS_FLAGS=(-e DB_SSL=true -e "DB_SSL_CA=$(cat "$PG_TLS_CA_FILE")")
  log "database TLS is on: the backend verifies the server against the CA file given in PG_TLS_CA_FILE"
else
  DB_TLS_FLAGS=(-e DB_SSL=false)
fi


log "starting the production backend image against PostgreSQL 19, with local Backup storage"
docker run -d --name "$BACKEND" --network "$NET" \
  -v "$WORK/storage:${STORAGE}" \
  -e NODE_ENV=development "${DB_TLS_FLAGS[@]}" \
  -e DB_HOST="$PG_HOST" -e DB_PORT=5432 -e DB_USERNAME="$PG_USER" -e DB_PASSWORD="$PG_PASSWORD" \
  -e DB_DATABASE="$PG_DATABASE" -e DB_SYNCHRONIZE=false \
  -e REDIS_HOST="$REDIS_HOST" -e REDIS_PORT=6379 \
  -e JWT_SECRET="$JWT_SECRET" -e PORT="$API_PORT" -e ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e BACKUP_RECOVERY_ENVIRONMENT=false \
  "$IMAGE" >/dev/null
wait_for_backend

# The image's PostgreSQL tools run as its non-root user and report their versions (#2110).
versions="$(docker exec "$BACKEND" sh -c 'test "$(id -u)" != 0 && pg_dump --version && pg_dumpall --version && pg_restore --version && psql --version')" \
  || fail "a PostgreSQL tool did not run as the non-root image user"
log "the image's tools run as its non-root user: $(printf '%s' "$versions" | tr '\n' ' ')"

# ---- Users and authentication -------------------------------------------------
api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
expect_code 200 "admin login"
ADMIN_TOKEN="$(jq_body .accessToken)"
export ADMIN_TOKEN

# An email is passed: creating a user without one hits a pre-existing TypeORM
# "undefined value in where" error in the users service (not part of #2111).
api POST /users "$ADMIN_TOKEN" "$(jq -nc --arg u "$VIEWER_USERNAME" --arg p "$VIEWER_PASSWORD" '{username:$u,email:"ci-viewer@example.com",password:$p,role:"sales_staff"}')"
expect_code 201 "create a non-admin user"
api POST /auth/login "" "$(jq -nc --arg u "$VIEWER_USERNAME" --arg p "$VIEWER_PASSWORD" '{username:$u,password:$p}')"
expect_code 200 "non-admin login"
VIEWER_TOKEN="$(jq_body .accessToken)"

log "non-admins are refused"
api GET /backups/status "$VIEWER_TOKEN"; expect_code 403 "non-admin status"
api GET /backups "$VIEWER_TOKEN"; expect_code 403 "non-admin list"
api POST /backups "$VIEWER_TOKEN"; expect_code 403 "non-admin start"
api GET /backups/status; expect_code 401 "anonymous status"

# A large upload keeps an attempt running long enough to observe the publish window.
# BULK_MB sizes that upload: CI uses the default; a local run with less scratch space can set a smaller value.
BULK_MB="${BULK_MB:-128}"
docker exec "$BACKEND" sh -c "head -c $((BULK_MB * 1024 * 1024)) /dev/urandom > /app/uploads/ci-bulk.bin"
api GET /settings/company "$ADMIN_TOKEN"; expect_code 200 "load company settings"

# ---- A Backup is created, overlapping starts are refused, and it is listed ------
log "a Backup is created; an overlapping start is refused"
api POST /backups "$ADMIN_TOKEN"; expect_code 202 "admin starts a Backup"
api POST /backups "$ADMIN_TOKEN"; expect_code 409 "overlapping start"
wait_until_idle 240

api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after the run"
[ "$(jq_body .lastAttempt.result)" = "succeeded" ] || fail "the Backup did not succeed: $(jq_body .lastAttempt)"
# The Recovery point is the snapshot's time, known only once the attempt has run (#2106).
RP1="$(jq_body .lastAttempt.recoveryPoint)"
[[ "$RP1" =~ ^[0-9]{8}T[0-9]{9}Z$ ]] || fail "status records no Recovery point: $HTTP_BODY"

api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list Backups"
[ "$(jq_body .state)" = "ok" ] || fail "listing is not ok: $HTTP_BODY"
[ "$(jq_body '.backups | length')" = "1" ] || fail "expected exactly one listed Backup: $HTTP_BODY"
[ "$(jq_body '.malformed | length')" = "0" ] || fail "unexpected malformed Backups: $HTTP_BODY"
[ "$(jq_body '.backups[0].recoveryPoint')" = "$RP1" ] || fail "listed Backup is not ${RP1}"

log "the Backup directory holds exactly the two files, with the expected modes"
assert_backup_permissions "after a successful Backup"
FILES="$(storage_sh "ls -A ${STORAGE}/${RP1}" | sort | tr '\n' ' ')"
[ "$FILES" = "backup.tar manifest.json " ] || fail "unexpected files under ${RP1}: ${FILES}"
MODES="$(storage_sh "stat -c %a ${STORAGE}/${RP1} ${STORAGE}/${RP1}/backup.tar ${STORAGE}/${RP1}/manifest.json" | tr '\n' ' ')"
[ "$MODES" = "700 600 600 " ] || fail "unexpected modes (directory, archive, manifest): ${MODES}"
storage_sh "cat ${STORAGE}/${RP1}/manifest.json" > "$WORK/manifest.json"
assert_manifest "$WORK/manifest.json" "$RP1" "1.0.0"
man_sha="$(jq -r .archive.sha256 "$WORK/manifest.json")"
man_size="$(jq -r .archive.size "$WORK/manifest.json")"
stored="$(storage_sh "sha256sum ${STORAGE}/${RP1}/backup.tar | cut -d' ' -f1; stat -c %s ${STORAGE}/${RP1}/backup.tar")"
stored_sha="$(echo "$stored" | sed -n 1p)"
stored_size="$(echo "$stored" | sed -n 2p)"
log "archive in Backup storage: sha256=${stored_sha} size=${stored_size}; manifest: sha256=${man_sha} size=${man_size}"
[ "$stored_sha" = "$man_sha" ] && [ "$stored_size" = "$man_size" ] \
  || fail "the stored archive does not match the manifest (sha256 ${stored_sha} vs ${man_sha}; size ${stored_size} vs ${man_size})"
assert_no_secrets "$WORK/manifest.json"
storage_sh "cat ${STORAGE}/${RP1}/backup.tar" > "$WORK/archive.tar"

log "the archive extracts directly, outside the backend container"
docker run --rm --user "$(id -u):$(id -g)" -v "$WORK:/w" --entrypoint sh "$IMAGE" -c '
  set -e
  tar -tf /w/archive.tar | sort > /w/members.txt
  mkdir -p /w/parts && tar -xf /w/archive.tar -C /w/parts erp_db.dump
  pg_restore --exit-on-error --file=/dev/null /w/parts/erp_db.dump' || fail "the archive did not contain a readable dump"
[ "$(tr '\n' ' ' < "$WORK/members.txt")" = "erp_db.dump globals.sql uploads.tar " ] \
  || fail "unexpected archive members: $(cat "$WORK/members.txt")"
log "ok: archive members and dump readability"

# ---- A missing upload leaves no manifest -------------------------------------
log "a missing upload fails the attempt and publishes no manifest"
before="$(count_manifests)"
[ -n "$(psql_ci 'UPDATE "company_settings" SET "logoUrl" = '"'"'/uploads/logos/ci-missing.png'"'"' RETURNING id' )" ] \
  || fail "no company settings row to hold the missing reference"
api POST /backups "$ADMIN_TOKEN"; expect_code 202 "start with a missing reference"
wait_until_idle 240
[ "$(jq_body .lastAttempt.failedStep)" = "checks" ] || fail "expected failure at checks: $HTTP_BODY"
[ "$(count_manifests)" = "$before" ] || fail "a manifest was published for a failed Backup"
assert_backup_permissions "after a failed Backup"
psql_ci 'UPDATE "company_settings" SET "logoUrl" = NULL' >/dev/null

# ---- An interrupted publish leaves nothing listed ----------------------------
# A watcher inside the backend container waits for a new Backup that has its archive but no manifest, then
# SIGKILLs the application. The stop therefore lands in the publish window, before the manifest is renamed.
log "an interrupted publish leaves nothing listed"
BASELINE="$(storage_entries)"
# shellcheck disable=SC2016 # the watcher is JavaScript: its template literals are not shell expansions
WATCH_JS='
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
const baseline = new Set((process.env.BASELINE || "").split("\n").filter(Boolean));
const deadline = Date.now() + 180000;
function interrupted() {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || baseline.has(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (fs.existsSync(path.join(dir, "backup.tar")) && !fs.existsSync(path.join(dir, "manifest.json"))) return entry.name;
  }
  return null;
}
function appPids() {
  return fs.readdirSync("/proc").filter((p) => /^[0-9]+$/.test(p)).filter((p) => {
    try { return fs.readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").includes("dist/main"); } catch { return false; }
  });
}
// Sample actual permissions during the interrupted attempt.
function unsafePermissions(dir) {
  if ((fs.statSync(dir).mode & 0o777) !== 0o700) return true;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    try {
      if (entry.isDirectory() ? unsafePermissions(file) : (fs.statSync(file).mode & 0o777) !== 0o600) return true;
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return false;
}
function tick() {
  if (unsafePermissions(root)) fs.writeFileSync("/tmp/unsafe-permissions-seen", "1");
  const rp = interrupted();
  if (rp) {
    fs.writeFileSync("/tmp/interrupt.rp", rp);
    for (const pid of appPids()) process.kill(Number(pid), "SIGKILL");
    return;
  }
  if (Date.now() > deadline) { fs.writeFileSync("/tmp/interrupt.rp", "timeout"); return; }
  setTimeout(tick, 5);
}
tick();
'
docker exec -d -e BASELINE="$BASELINE" "$BACKEND" node -e "$WATCH_JS" "$STORAGE" >/dev/null
api POST /backups "$ADMIN_TOKEN"; expect_code 202 "start for the interruption"
for _ in $(seq 1 240); do
  if [ "$(docker inspect -f '{{.State.Running}}' "$BACKEND")" != "true" ]; then break; fi
  sleep 0.5
done
[ "$(docker inspect -f '{{.State.Running}}' "$BACKEND")" != "true" ] || fail "the publish was not interrupted within 120s"
docker cp "$BACKEND:/tmp/interrupt.rp" "$WORK/interrupt.rp" 2>/dev/null || fail "the watcher left no record"
RP3="$(cat "$WORK/interrupt.rp")"
[[ "$RP3" =~ ^[0-9]{8}T[0-9]{9}Z$ ]] || fail "the watcher found no interrupted Backup: ${RP3}"
log "ok: the application was stopped after the archive was stored and before the manifest for ${RP3}"

docker start "$BACKEND" >/dev/null
wait_for_backend
assert_backup_permissions "after an interrupted publish"
[ "$(storage_sh "test -f ${STORAGE}/${RP3}/backup.tar && echo yes || echo no")" = "yes" ] \
  || fail "the interrupted Backup's archive is missing"
[ "$(storage_sh "test -e ${STORAGE}/${RP3}/manifest.json && echo yes || echo no")" = "no" ] \
  || fail "the interrupted Backup has a manifest: it was published"
log "ok: archive present, manifest absent for ${RP3}"

api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after restart"
[ "$(jq_body .noAttemptSinceRestart)" = "true" ] || fail "status after restart should say no attempt since restart"
api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list after the interruption"
[ "$(jq_body '.backups | map(.recoveryPoint) | join(",")')" = "$RP1" ] \
  || fail "the interrupted Backup is listed or the good one is missing: $HTTP_BODY"
[ "$(jq_body '.malformed | length')" = "0" ] || fail "the incomplete directory was reported as malformed: $HTTP_BODY"

# ---- Unwritable Backup storage is reported, refused, and written to not at all ---
log "unwritable Backup storage is reported as unavailable, and nothing is written"
docker exec -u 0 "$BACKEND" chmod 0555 "$STORAGE"
SNAPSHOT_BEFORE="$(storage_entries)"
api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list while storage is not writable"
[ "$(jq_body .state)" = "unavailable" ] || fail "unwritable storage was not reported as unavailable: $HTTP_BODY"
[ "$(jq_body '.backups // [] | length')" = "0" ] || fail "unavailable storage returned backups"
api POST /backups "$ADMIN_TOKEN"; expect_code 503 "start while storage is not writable"
[ "$(storage_entries)" = "$SNAPSHOT_BEFORE" ] || fail "a refused Backup wrote to Backup storage"
docker exec -u 0 "$BACKEND" chmod 0700 "$STORAGE"
[ "$(count_manifests)" = "1" ] || fail "the outage changed the published Backups"

api GET /backups "$ADMIN_TOKEN"; expect_code 200 "listing after storage is writable again"
[ "$(jq_body '.backups | map(.recoveryPoint) | join(",")')" = "$RP1" ] \
  || fail "listing does not show exactly ${RP1}: $HTTP_BODY"

# ---- A missing or non-directory storage path is reported as unavailable, and nothing is written (#2111) ----
# Each probe is its own backend with a missing or non-directory mount. Its state
# before and after the refused start is compared, so a write would show.
storage_path_state() { # NAME PATH : what the path is and holds, read inside the probe container
  docker exec "$1" sh -c "stat -c '%F %s %Y' '$2' 2>&1; sha256sum '$2' 2>&1; true"
}

storage_path_probe() { # NAME PORT REASON
  # The probe listens on its own PORT: the CI job shares the host network with the gate backend, so a probe on the
  # gate's port would answer for the gate instead. REASON is a fragment the listing must give, so each probe fails
  # for its own cause.
  local name=$1 path=$STORAGE port=$2 reason=$3 saved=$BACKEND saved_port=$API_PORT before after token
  local -a mounts=()
  if [[ $name == *not_directory ]]; then
    touch "$WORK/not-directory"
    mounts=(-v "$WORK/not-directory:$STORAGE:ro")
  fi
  PROBE="$name"
  API_PORT="$port"
  docker run -d --name "$name" "${mounts[@]}" --network "$NET" -e NODE_ENV=development "${DB_TLS_FLAGS[@]}" \
    -e DB_HOST="$PG_HOST" -e DB_PORT=5432 -e DB_USERNAME="$PG_USER" -e DB_PASSWORD="$PG_PASSWORD" \
    -e DB_DATABASE="$PG_DATABASE" -e DB_SYNCHRONIZE=false \
    -e REDIS_HOST="$REDIS_HOST" -e REDIS_PORT=6379 \
    -e JWT_SECRET="$JWT_SECRET" -e PORT="$API_PORT" -e ADMIN_PASSWORD="$ADMIN_PASSWORD" \
    -e BACKUP_RECOVERY_ENVIRONMENT=false \
    "$IMAGE" >/dev/null
  BACKEND="$name"
  wait_for_backend
  api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
  expect_code 200 "admin login on a probe with storage at ${path}"
  token="$(jq_body .accessToken)"
  before="$(storage_path_state "$name" "$path")"
  api GET /backups "$token"; expect_code 200 "list with storage at ${path}"
  [ "$(jq_body .state)" = "unavailable" ] || fail "storage at ${path} was not reported as unavailable: $HTTP_BODY"
  [[ "$(jq_body .storage.reason)" == *"$reason"* ]] || fail "storage at ${path} gave another reason: $(jq_body .storage.reason)"
  api POST /backups "$token"; expect_code 503 "start with storage at ${path}"
  after="$(storage_path_state "$name" "$path")"
  [ "$before" = "$after" ] || fail "a refused Backup changed ${path}"
  log "ok: storage at ${path} is unavailable, refused, and unchanged"
  BACKEND="$saved"
  API_PORT="$saved_port"
  docker rm -f "$name" >/dev/null 2>&1 || true
  PROBE=""
}

storage_path_probe erp_ci_probe_missing 3002 "missing"
storage_path_probe erp_ci_probe_not_directory 3003 "not a directory"

# ---- A production build without a release version logs a configuration error and keeps serving (#2109) ----
# The probe runs the image as production with APP_VERSION empty, on its own port, against the same database.
production_version_probe() { # NAME PORT
  local name=$1 port=$2 saved=$BACKEND saved_port=$API_PORT token
  PROBE="$name"
  API_PORT="$port"
  docker run -d --name "$name" --network "$NET" -e NODE_ENV=production -e APP_VERSION= "${DB_TLS_FLAGS[@]}" \
    -e DB_HOST="$PG_HOST" -e DB_PORT=5432 -e DB_USERNAME="$PG_USER" -e DB_PASSWORD="$PG_PASSWORD" \
    -e DB_DATABASE="$PG_DATABASE" -e DB_SYNCHRONIZE=false \
    -e REDIS_HOST="$REDIS_HOST" -e REDIS_PORT=6379 \
    -e JWT_SECRET="$JWT_SECRET" -e PORT="$API_PORT" \
    -e BACKUP_RECOVERY_ENVIRONMENT=false \
    "$IMAGE" >/dev/null
  BACKEND="$name"
  wait_for_backend
  docker logs "$name" > "$WORK/production-probe.log" 2>&1
  grep -q 'Configuration error: APP_VERSION must be a release version X.Y.Z in production' "$WORK/production-probe.log" \
    || fail "a production build without a version logged no configuration error"
  api POST /auth/login "" "$(jq -nc --arg u admin --arg p "$ADMIN_PASSWORD" '{username:$u,password:$p}')"
  expect_code 200 "admin login on a production build without a version"
  token="$(jq_body .accessToken)"
  api GET /customers "$token"; expect_code 200 "a business read on a production build without a version"
  log "ok: a production build without a version logs a configuration error and keeps serving"
  BACKEND="$saved"
  API_PORT="$saved_port"
  docker rm -f "$name" >/dev/null 2>&1 || true
  PROBE=""
}
production_version_probe erp_ci_probe_production 3004

# ---- Settings (#2112): validated, admin-only, and scheduling follows them ------
# Runs after the single-Backup listing checks above, which it would otherwise change.
# Times are Malaysia time, HH:mm. malaysia_time_in MINUTES is the time that many minutes from now.
malaysia_time_in() { TZ=Asia/Kuala_Lumpur date -d "$1 minutes" +%H:%M; }
# malaysia_of ISO : the Malaysia time of an instant, HH:mm.
malaysia_of() { TZ=Asia/Kuala_Lumpur date -d "$1" +%H:%M; }
# settings_body TIME DAILY WEEKLY MONTHLY : the complete settings value.
settings_body() {
  jq -nc --arg t "$1" --argjson d "$2" --argjson w "$3" --argjson m "$4" \
    '{backupTime:$t,retentionDailyCount:$d,retentionWeeklyCount:$w,retentionMonthlyCount:$m}'
}
# plant_verified_copy RP : stores a copy of the first Backup under RP, with a manifest that names RP and a Release.
# The copy is complete and Verified, so it is listed and it counts as an old Verified Backup.
plant_verified_copy() {
  local rp=$1
  jq --arg rp "$rp" '.recovery_point = $rp' "$WORK/manifest.json" > "$WORK/planted-manifest.json"
  # The archive comes from the host copy made at the first Backup, so later deletions in the gate cannot remove it.
  storage_sh "mkdir -m 0700 ${STORAGE}/${rp}"
  docker cp "$WORK/archive.tar" "$BACKEND:${STORAGE}/${rp}/backup.tar"
  docker cp "$WORK/planted-manifest.json" "$BACKEND:${STORAGE}/${rp}/manifest.json"
  docker exec -u 0 "$BACKEND" sh -c "chown -R 1001:1001 ${STORAGE}/${rp}; chmod 0600 ${STORAGE}/${rp}/*"
}

log "settings are admin-only and an invalid update is refused"
api GET /backups/settings "$VIEWER_TOKEN"; expect_code 403 "non-admin reads settings"
api PUT /backups/settings "$VIEWER_TOKEN" "$(settings_body 02:00 7 4 3)"; expect_code 403 "non-admin saves settings"

api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "admin reads settings"
[ "$(jq_body .state)" = "valid" ] || fail "seeded settings are not valid: $HTTP_BODY"
[ "$(jq_body .settings.backupTime)" = "02:00" ] || fail "seeded Backup time is not the 02:00 default: $HTTP_BODY"
[ "$(jq_body .settings.retentionMonthlyCount)" = "3" ] || fail "seeded monthly count is not 3: $HTTP_BODY"

api PUT /backups/settings "$ADMIN_TOKEN" "$(settings_body 24:00 7 4 3)"
expect_code 400 "a Backup time of 24:00 is refused"
printf '%s' "$HTTP_BODY" | grep -q backupTime || fail "the refusal does not name backupTime: $HTTP_BODY"
api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "settings after the refusal"
[ "$(jq_body .settings.backupTime)" = "02:00" ] || fail "a refused update changed the stored Backup time: $HTTP_BODY"

api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status with valid settings"
[ "$(jq_body .scheduling.state)" = "scheduled" ] || fail "scheduling is not on with valid settings: $HTTP_BODY"
[ "$(jq_body .scheduling.backupTime)" = "02:00" ] || fail "scheduling does not use the stored Backup time: $HTTP_BODY"
[ "$(malaysia_of "$(jq_body .scheduling.nextRunAt)")" = "02:00" ] || fail "the next run is not at 02:00 Malaysia time: $HTTP_BODY"

# A changed Backup time re-arms scheduling without a restart, and starts nothing.
log "a changed Backup time re-arms scheduling and starts no Backup"
NEW_TIME="$(malaysia_time_in 360)"
BEFORE_CHANGE="$(count_manifests)"
api PUT /backups/settings "$ADMIN_TOKEN" "$(settings_body "$NEW_TIME" 7 4 3)"; expect_code 200 "change the Backup time"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after the change"
[ "$(jq_body .scheduling.backupTime)" = "$NEW_TIME" ] || fail "the reported Backup time did not change: $HTTP_BODY"
[ "$(malaysia_of "$(jq_body .scheduling.nextRunAt)")" = "$NEW_TIME" ] || fail "the next run is not at ${NEW_TIME}: $HTTP_BODY"
[ "$(count_manifests)" = "$BEFORE_CHANGE" ] || fail "changing the Backup time started a Backup"
[ "$(jq_body .running)" = "null" ] || fail "changing the Backup time left a Backup running: $HTTP_BODY"

# Invalid stored settings, as after restoring an old database: the row is changed directly, then the backend
# restarts and must stop scheduling without refusing manual Backups.
log "invalid stored settings stop scheduling at startup; a manual Backup still runs"
psql_ci "UPDATE \"backup_settings\" SET \"backupTime\" = '25:00'" >/dev/null
docker restart "$BACKEND" >/dev/null
wait_for_backend
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after restarting with invalid settings"
[ "$(jq_body .scheduling.state)" = "unavailable" ] || fail "invalid stored settings did not stop scheduling: $HTTP_BODY"
printf '%s' "$HTTP_BODY" | grep -q 'invalid' || fail "the scheduling reason does not say the settings are invalid: $HTTP_BODY"
api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "settings with invalid stored values"
[ "$(jq_body .state)" = "invalid" ] || fail "stored invalid settings were not reported as invalid: $HTTP_BODY"
[ "$(jq_body .values.backupTime)" = "25:00" ] || fail "the stored value was not returned for correction: $HTTP_BODY"

api POST /backups "$ADMIN_TOKEN"; expect_code 202 "manual Backup while stored settings are invalid"
wait_until_idle 240
[ "$(jq_body .lastAttempt.result)" = "succeeded" ] || fail "the manual Backup did not succeed with invalid settings: $HTTP_BODY"
[ "$(jq_body .lastRetention.result)" = "skipped" ] || fail "retention was not skipped under invalid settings: $HTTP_BODY"

log "saving valid settings resumes scheduling without a restart"
api PUT /backups/settings "$ADMIN_TOKEN" "$(settings_body "$NEW_TIME" 7 4 3)"; expect_code 200 "save valid settings"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after saving valid settings"
[ "$(jq_body .scheduling.state)" = "scheduled" ] || fail "saving valid settings did not resume scheduling: $HTTP_BODY"
[ "$(jq_body .scheduling.backupTime)" = "$NEW_TIME" ] || fail "scheduling did not pick up the saved Backup time: $HTTP_BODY"

# ---- Retention (#2114): an expired Backup is removed; the newest Verified Backup is kept ----
# Controlled timestamps: a copy of the first Backup is stored under an old recovery point, and single-period tiers
# make that copy expired. Malaysia calendar periods and the newest Verified rule are covered by the unit tests.
log "retention removes a controlled expired Backup and keeps the newest Verified Backup"
api PUT /backups/settings "$ADMIN_TOKEN" "$(settings_body "$NEW_TIME" 1 1 1)"
expect_code 200 "single-period retention settings"

EXP_RP="20200101T000000000Z"
plant_verified_copy "$EXP_RP"
api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list with the controlled expired Backup present"
printf '%s' "$HTTP_BODY" | jq -e --arg rp "$EXP_RP" '[.backups[].recoveryPoint] | index($rp) != null' >/dev/null \
  || fail "the controlled expired Backup is not a complete, listed Backup: $HTTP_BODY"

# A scheduled run can share the boundary, so a manual start may need to wait for it.
for _ in $(seq 1 30); do
  api POST /backups "$ADMIN_TOKEN"
  if [ "$HTTP_CODE" = "202" ]; then break; fi
  [ "$HTTP_CODE" = "409" ] || fail "start for retention returned HTTP ${HTTP_CODE}: ${HTTP_BODY}"
  wait_until_idle 60
done
expect_code 202 "start a Backup with the expired Backup present"
wait_until_idle 240
[ "$(jq_body .lastAttempt.result)" = "succeeded" ] || fail "the retention Backup did not succeed: $HTTP_BODY"
RP_NEW="$(jq_body .lastAttempt.recoveryPoint)"
[ "$(jq_body .lastRetention.result)" = "succeeded" ] || fail "retention did not succeed: $HTTP_BODY"

[ "$(storage_sh "test -e ${STORAGE}/${EXP_RP} && echo yes || echo no")" = "no" ] \
  || fail "the expired Backup is still in Backup storage"
api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list after retention"
[ "$(jq_body '.backups[0].recoveryPoint')" = "$RP_NEW" ] || fail "the newest Backup is not first in the listing: $HTTP_BODY"
printf '%s' "$HTTP_BODY" | jq -e --arg rp "$EXP_RP" '[.backups[].recoveryPoint] | index($rp) == null' >/dev/null \
  || fail "the expired Backup is still listed: $HTTP_BODY"
FILES_NEW="$(storage_sh "ls -A ${STORAGE}/${RP_NEW}" | sort | tr '\n' ' ')"
[ "$FILES_NEW" = "backup.tar manifest.json " ] || fail "the newest Verified Backup does not have both files: ${FILES_NEW}"
log "ok: ${EXP_RP} removed; ${RP_NEW} kept as the newest Verified Backup"

# The directory of the interrupted publish is younger than 24 hours, so it must stay.
[ "$(storage_sh "test -f ${STORAGE}/${RP3}/backup.tar && echo yes || echo no")" = "yes" ] \
  || fail "an incomplete attempt younger than 24 hours was removed"
log "ok: the incomplete attempt for ${RP3} is kept until it is 24 hours old"

# ---- Status (#2115): the newest Verified Backup against the 24-hour target -------
log "status measures the newest Verified Backup against the 24-hour target"
[ "$(jq_body .rpo.state)" = "recent" ] || fail "a fresh Verified Backup is not recent: $HTTP_BODY"
[ "$(jq_body .rpo.recoveryPoint)" = "$RP_NEW" ] || fail "the status is not measured from the newest Verified Backup: $HTTP_BODY"

# ---- Catch-up on startup (#2112): controlled fixtures, no real waits -----------
# Each restart is checked against the backend's own log of its startup decision (catch_up_decisions and
# wait_for_catch_up_decision in lib.sh, tested with Bats). A check that expects no catch-up waits for the decision
# first, so it cannot pass before the decision is made.

# The occurrence is one hour in the past, so a Backup taken now is after it. The Backups from the checks above are
# removed first, so only the case under test decides whether a catch-up is taken.
CATCH_TIME="$(malaysia_time_in -60)"
log "a missed occurrence takes one catch-up Backup on startup; a further restart takes none"
storage_sh "rm -rf ${STORAGE}/2*"
[ "$(count_manifests)" = "0" ] || fail "the fixture left Backups in storage before the catch-up checks"
api PUT /backups/settings "$ADMIN_TOKEN" "$(settings_body "$CATCH_TIME" 7 4 3)"; expect_code 200 "a Backup time one hour in the past"
plant_verified_copy "$EXP_RP"
api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list with only an old Verified Backup"
[ "$(jq_body .rpo.state)" = "overdue" ] || fail "an old Verified Backup is not overdue: $HTTP_BODY"

BEFORE="$(catch_up_decisions)"
docker restart "$BACKEND" >/dev/null
wait_for_backend
wait_for_catch_up_decision "$BEFORE"
wait_until_idle 240
[ "$(count_manifests)" = "2" ] || fail "expected the old Backup and one catch-up Backup, found $(count_manifests)"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after the catch-up"
[ "$(jq_body .lastAttempt.result)" = "succeeded" ] || fail "the catch-up Backup did not succeed: $HTTP_BODY"
CATCH_RP="$(jq_body .lastAttempt.recoveryPoint)"
api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list after the catch-up"
[ "$(jq_body .rpo.state)" = "recent" ] || fail "the catch-up Backup is not a recent Verified Backup: $HTTP_BODY"
[ "$(jq_body .rpo.recoveryPoint)" = "$CATCH_RP" ] || fail "the status is not measured from the catch-up Backup ${CATCH_RP}: $HTTP_BODY"

BEFORE="$(catch_up_decisions)"
docker restart "$BACKEND" >/dev/null
wait_for_backend
wait_for_catch_up_decision "$BEFORE"
wait_until_idle 60
[ "$(count_manifests)" = "2" ] || fail "a further restart took a catch-up Backup"

log "a manual Backup taken after the occurrence prevents the catch-up"
storage_sh "rm -rf ${STORAGE}/2*"
api POST /backups "$ADMIN_TOKEN"; expect_code 202 "manual Backup after the occurrence"
wait_until_idle 240
[ "$(count_manifests)" = "1" ] || fail "expected one manual Backup, found $(count_manifests)"
BEFORE="$(catch_up_decisions)"
docker restart "$BACKEND" >/dev/null
wait_for_backend
wait_for_catch_up_decision "$BEFORE"
wait_until_idle 60
[ "$(count_manifests)" = "1" ] || fail "a catch-up was taken although a manual Backup followed the occurrence"

# The interrupted-attempt sampler records actual filesystem permissions.
[ "$(docker exec "$BACKEND" sh -c 'test -e /tmp/unsafe-permissions-seen && echo yes || echo no')" = "no" ] \
  || fail "unsafe Backup permissions appeared during an attempt"

# An unsupported v1 directory never becomes Verified and survives retention and startup.
storage_sh "rm -rf ${STORAGE}/2*"
V1_RP=20000101T000000000Z
storage_sh "mkdir -m 0700 ${STORAGE}/${V1_RP}"
jq --arg rp "$V1_RP" '.format_version = 1 | .recovery_point = $rp | .archive.name = "backup.tar.age" | .age_recipient_fingerprint = ("a" * 64) | .checks.decryption = "not verified"' "$WORK/manifest.json" > "$WORK/v1-manifest.json"
docker cp "$WORK/archive.tar" "$BACKEND:${STORAGE}/${V1_RP}/backup.tar.age"
docker cp "$WORK/v1-manifest.json" "$BACKEND:${STORAGE}/${V1_RP}/manifest.json"
docker exec -u 0 "$BACKEND" sh -c "chown -R 1001:1001 ${STORAGE}/${V1_RP}; chmod 0600 ${STORAGE}/${V1_RP}/*"
api GET /backups "$ADMIN_TOKEN"; expect_code 200 "list unsupported v1"
printf '%s' "$HTTP_BODY" | jq -e '.backups == [] and .rpo.state == "none" and .malformed[0].reason == "unsupported manifest format version"' >/dev/null || fail "v1 was counted or not reported unsupported"
api POST /backups "$ADMIN_TOKEN"; expect_code 202 "Backup and retention with v1 present"
wait_until_idle 240
[ "$(jq_body .lastAttempt.result)" = succeeded ] && [ "$(jq_body .lastRetention.result)" = succeeded ] || fail "Backup or retention failed with v1 present"
docker restart "$BACKEND" >/dev/null
wait_for_backend
storage_sh "cat ${STORAGE}/${V1_RP}/manifest.json" > "$WORK/v1-after.json"
cmp "$WORK/v1-manifest.json" "$WORK/v1-after.json" || fail "retention or startup changed v1"
storage_sh "test -f ${STORAGE}/${V1_RP}/backup.tar.age" || fail "retention or startup deleted v1"
log "ok: unsupported v1 is not Verified and survives retention and startup"
assert_backup_permissions "after retention and startup"

log "all Backup lifecycle checks passed"
