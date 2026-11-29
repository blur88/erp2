#!/usr/bin/env bash
# Backup lifecycle gate for the production image (#2111).
#
# Runs the real backend image against PostgreSQL 19 with disposable local Backup
# storage (a host directory bind-mounted at /var/lib/erp-backups) and a throwaway
# age key whose private half stays outside the backend container. It drives the
# backend only through its HTTP API (from inside the backend container, so nothing
# is published), and checks:
#   - non-admins are refused;
#   - a Backup is created and listed, with the expected files, modes, manifest and
#     an archive that decrypts with the throwaway key;
#   - an overlapping start returns 409;
#   - a missing upload leaves no manifest;
#   - unwritable Backup storage is reported as unavailable, refused, and written to not at all;
#   - an interrupted publish leaves nothing listed;
#   - Backup settings (#2112) are admin-only, an invalid update is refused and
#     leaves the stored row alone, invalid stored settings at startup stop
#     scheduling while a manual Backup still runs, and a valid save resumes
#     scheduling without a restart;
#   - retention removes a controlled expired Backup and keeps the newest one.
#
# Backup directories are owned by the backend's user (uid 1001) and mode 0700, so
# every check that reads them runs inside the backend container, as that user.
#
# Required: IMAGE, NET, PG_HOST, PG_PASSWORD, REDIS_HOST.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"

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
mkdir -m 0777 "$WORK/storage"
export ADMIN_TOKEN=""

cleanup() {
  docker rm -f "$BACKEND" >/dev/null 2>&1 || true
  remove_work_dir "$WORK"
}
trap cleanup EXIT

# Runs a shell command inside the backend container, as the backend user, against Backup storage.
storage_sh() { docker exec "$BACKEND" sh -c "$1"; }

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

log "generating a throwaway age key (its private half never enters the backend container)"
new_age_identity "$WORK"

log "starting the production backend image against PostgreSQL 19, with local Backup storage"
docker run -d --name "$BACKEND" --network "$NET" \
  -v "$WORK/storage:${STORAGE}" \
  -e NODE_ENV=development "${DB_TLS_FLAGS[@]}" \
  -e DB_HOST="$PG_HOST" -e DB_PORT=5432 -e DB_USERNAME="$PG_USER" -e DB_PASSWORD="$PG_PASSWORD" \
  -e DB_DATABASE="$PG_DATABASE" -e DB_SYNCHRONIZE=false \
  -e REDIS_HOST="$REDIS_HOST" -e REDIS_PORT=6379 \
  -e JWT_SECRET="$JWT_SECRET" -e PORT="$API_PORT" -e ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e BACKUP_STORAGE_DIR="$STORAGE" -e BACKUP_AGE_RECIPIENT="$RECIPIENT" \
  -e BACKUP_RECOVERY_ENVIRONMENT=false \
  "$IMAGE" >/dev/null
wait_for_backend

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
FILES="$(storage_sh "ls -A ${STORAGE}/${RP1}" | sort | tr '\n' ' ')"
[ "$FILES" = "backup.tar.age manifest.json " ] || fail "unexpected files under ${RP1}: ${FILES}"
MODES="$(storage_sh "stat -c %a ${STORAGE}/${RP1} ${STORAGE}/${RP1}/backup.tar.age ${STORAGE}/${RP1}/manifest.json" | tr '\n' ' ')"
[ "$MODES" = "700 600 600 " ] || fail "unexpected modes (directory, archive, manifest): ${MODES}"
storage_sh "cat ${STORAGE}/${RP1}/manifest.json" > "$WORK/manifest.json"
assert_manifest "$WORK/manifest.json" "$RP1" "1.0.0"
man_sha="$(jq -r .archive.sha256 "$WORK/manifest.json")"
man_size="$(jq -r .archive.size "$WORK/manifest.json")"
stored="$(storage_sh "sha256sum ${STORAGE}/${RP1}/backup.tar.age | cut -d' ' -f1; stat -c %s ${STORAGE}/${RP1}/backup.tar.age")"
stored_sha="$(echo "$stored" | sed -n 1p)"
stored_size="$(echo "$stored" | sed -n 2p)"
log "archive in Backup storage: sha256=${stored_sha} size=${stored_size}; manifest: sha256=${man_sha} size=${man_size}"
[ "$stored_sha" = "$man_sha" ] && [ "$stored_size" = "$man_size" ] \
  || fail "the stored archive does not match the manifest (sha256 ${stored_sha} vs ${man_sha}; size ${stored_size} vs ${man_size})"
assert_no_secrets "$WORK/manifest.json"
storage_sh "cat ${STORAGE}/${RP1}/backup.tar.age" > "$WORK/archive.tar.age"

log "the archive decrypts with the throwaway key, outside the backend container"
docker run --rm --user "$(id -u):$(id -g)" -v "$WORK:/w" --entrypoint sh "$IMAGE" -c '
  set -e
  age -d -i /w/age-identity.txt -o /w/plain.tar /w/archive.tar.age
  tar -tf /w/plain.tar | sort > /w/members.txt
  mkdir -p /w/parts && tar -xf /w/plain.tar -C /w/parts erp_db.dump
  pg_restore --exit-on-error --file=/dev/null /w/parts/erp_db.dump' || fail "the archive did not decrypt into a readable dump"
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
    if (fs.existsSync(path.join(dir, "backup.tar.age")) && !fs.existsSync(path.join(dir, "manifest.json"))) return entry.name;
  }
  return null;
}
function appPids() {
  return fs.readdirSync("/proc").filter((p) => /^[0-9]+$/.test(p)).filter((p) => {
    try { return fs.readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").includes("dist/main"); } catch { return false; }
  });
}
function tick() {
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
[ "$(storage_sh "test -f ${STORAGE}/${RP3}/backup.tar.age && echo yes || echo no")" = "yes" ] \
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
docker exec -u 0 "$BACKEND" chmod 0777 "$STORAGE"
[ "$(count_manifests)" = "1" ] || fail "the outage changed the published Backups"

api GET /backups "$ADMIN_TOKEN"; expect_code 200 "listing after storage is writable again"
[ "$(jq_body '.backups | map(.recoveryPoint) | join(",")')" = "$RP1" ] \
  || fail "listing does not show exactly ${RP1}: $HTTP_BODY"

# ---- Settings (#2112): validated, admin-only, and scheduling follows them ------
# Runs after the single-Backup listing checks above, which it would otherwise change.
log "settings are admin-only and an invalid update is refused"
api GET /backups/settings "$VIEWER_TOKEN"; expect_code 403 "non-admin reads settings"
VALID_SETTINGS='{"intervalMinutes":15,"retentionWindowHours":24,"retentionDailyCount":7,"retentionWeeklyCount":4,"retentionMonthlyCount":12}'
api PUT /backups/settings "$VIEWER_TOKEN" "$VALID_SETTINGS"; expect_code 403 "non-admin saves settings"

api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "admin reads settings"
[ "$(jq_body .state)" = "valid" ] || fail "seeded settings are not valid: $HTTP_BODY"
[ "$(jq_body .settings.intervalMinutes)" = "30" ] || fail "seeded interval is not the 30-minute default: $HTTP_BODY"

api PUT /backups/settings "$ADMIN_TOKEN" '{"intervalMinutes":20,"retentionWindowHours":24,"retentionDailyCount":7,"retentionWeeklyCount":4,"retentionMonthlyCount":12}'
expect_code 400 "an interval of 20 minutes is refused"
printf '%s' "$HTTP_BODY" | grep -q intervalMinutes || fail "the refusal does not name intervalMinutes: $HTTP_BODY"
api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "settings after the refusal"
[ "$(jq_body .settings.intervalMinutes)" = "30" ] || fail "a refused update changed the stored interval: $HTTP_BODY"

api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status with valid settings"
[ "$(jq_body .scheduling.state)" = "scheduled" ] || fail "scheduling is not on with valid settings: $HTTP_BODY"
[ "$(jq_body .scheduling.intervalMinutes)" = "30" ] || fail "scheduling does not use the stored interval: $HTTP_BODY"

# Invalid stored settings, as after restoring an old database: the row is changed
# directly, then the backend restarts and must stop scheduling without refusing manual Backups.
log "invalid stored settings stop scheduling at startup; a manual Backup still runs"
psql_ci 'UPDATE "backup_settings" SET "intervalMinutes" = 20' >/dev/null
wait_until_idle 60
docker restart "$BACKEND" >/dev/null
wait_for_backend
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after restarting with invalid settings"
[ "$(jq_body .scheduling.state)" = "unavailable" ] || fail "invalid stored settings did not stop scheduling: $HTTP_BODY"
printf '%s' "$HTTP_BODY" | grep -q 'invalid' || fail "the scheduling reason does not say the settings are invalid: $HTTP_BODY"
api GET /backups/settings "$ADMIN_TOKEN"; expect_code 200 "settings with invalid stored values"
[ "$(jq_body .state)" = "invalid" ] || fail "stored invalid settings were not reported as invalid: $HTTP_BODY"
[ "$(jq_body .values.intervalMinutes)" = "20" ] || fail "the stored value was not returned for correction: $HTTP_BODY"

wait_until_idle 60
api POST /backups "$ADMIN_TOKEN"; expect_code 202 "manual Backup while stored settings are invalid"
wait_until_idle 240
[ "$(jq_body .lastAttempt.result)" = "succeeded" ] || fail "the manual Backup did not succeed with invalid settings: $HTTP_BODY"
[ "$(jq_body .lastRetention.result)" = "skipped" ] || fail "retention was not skipped under invalid settings: $HTTP_BODY"

log "saving valid settings resumes scheduling without a restart"
api PUT /backups/settings "$ADMIN_TOKEN" "$VALID_SETTINGS"; expect_code 200 "save valid settings"
api GET /backups/status "$ADMIN_TOKEN"; expect_code 200 "status after saving valid settings"
[ "$(jq_body .scheduling.state)" = "scheduled" ] || fail "saving valid settings did not resume scheduling: $HTTP_BODY"
[ "$(jq_body .scheduling.intervalMinutes)" = "15" ] || fail "scheduling did not pick up the saved interval: $HTTP_BODY"

# ---- Retention (#2114): an expired Backup is removed; the newest Verified Backup is kept ----
# Controlled timestamps: a copy of the first Backup is stored under an old recovery point, and a one-hour window
# with single-period tiers makes that copy expired. The directory is then checked directly.
log "retention removes a controlled expired Backup and keeps the newest Verified Backup"
api PUT /backups/settings "$ADMIN_TOKEN" '{"intervalMinutes":15,"retentionWindowHours":1,"retentionDailyCount":1,"retentionWeeklyCount":1,"retentionMonthlyCount":1}'
expect_code 200 "tighter retention settings"

EXP_RP="20200101T000000000Z"
jq --arg rp "$EXP_RP" '.recovery_point = $rp' "$WORK/manifest.json" > "$WORK/expired-manifest.json"
storage_sh "mkdir -m 0700 ${STORAGE}/${EXP_RP} && cp ${STORAGE}/${RP1}/backup.tar.age ${STORAGE}/${EXP_RP}/backup.tar.age"
docker cp "$WORK/expired-manifest.json" "$BACKEND:${STORAGE}/${EXP_RP}/manifest.json"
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
[ "$FILES_NEW" = "backup.tar.age manifest.json " ] || fail "the newest Verified Backup does not have both files: ${FILES_NEW}"
log "ok: ${EXP_RP} removed; ${RP_NEW} kept as the newest Verified Backup"

# The directory of the interrupted publish is younger than 24 hours, so it must stay.
[ "$(storage_sh "test -f ${STORAGE}/${RP3}/backup.tar.age && echo yes || echo no")" = "yes" ] \
  || fail "an incomplete attempt younger than 24 hours was removed"
log "ok: the incomplete attempt for ${RP3} is kept until it is 24 hours old"

log "all Backup lifecycle checks passed"
