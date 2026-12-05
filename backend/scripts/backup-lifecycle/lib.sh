#!/usr/bin/env bash
# Shared helpers for the Backup lifecycle CI job (#2111). Sourced by run.sh and
# by the Bats tests. Nothing here prints a credential or a key.

BACKEND="${BACKEND:-erp_ci_backend}"
API_PORT="${API_PORT:-3001}"

log() { printf '[backup-lifecycle] %s\n' "$*"; }

# The EXIT trap of each script prints the container logs on a failed run, so fail() only names the failure.
fail() {
  printf '::error::%s\n' "$*" >&2
  exit 1
}

# require_env NAME... : fails listing every unset name, never the values.
require_env() {
  local name missing=()
  for name in "$@"; do
    if [ -z "${!name:-}" ]; then missing+=("$name"); fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    fail "missing required environment: ${missing[*]}"
  fi
}

# api METHOD PATH [TOKEN] [JSON] : calls the API from inside the backend
# container, so no port is published. Sets HTTP_CODE and HTTP_BODY.
api() {
  local method=$1 path=$2 token=${3:-} body=${4:-}
  local args=(-s -w $'\n%{http_code}' -X "$method" "http://localhost:${API_PORT}/api${path}")
  if [ -n "$token" ]; then args+=(-H "Authorization: Bearer ${token}"); fi
  if [ -n "$body" ]; then args+=(-H 'Content-Type: application/json' --data "$body"); fi
  local out
  out=$(docker exec "$BACKEND" curl "${args[@]}") || out=$'\n000'
  HTTP_CODE=$(printf '%s' "$out" | tail -n 1)
  HTTP_BODY=$(printf '%s' "$out" | sed '$d')
}

# expect_code EXPECTED LABEL : checks HTTP_CODE from the last api call.
expect_code() {
  local expected=$1 label=$2
  if [ "$HTTP_CODE" != "$expected" ]; then
    fail "${label}: expected HTTP ${expected}, got ${HTTP_CODE}: ${HTTP_BODY}"
  fi
  log "ok: ${label} (HTTP ${expected})"
}

# jq_body FILTER : evaluates a filter against HTTP_BODY.
jq_body() { printf '%s' "$HTTP_BODY" | jq -r "$1"; }

# catch_up_decisions : how many startup catch-up decisions the backend has logged (#2112). The scheduler logs one
# whenever it can decide: settings valid, storage available and no hold. Otherwise it logs why it cannot.
catch_up_decisions() { docker logs "$BACKEND" 2>&1 | grep -c 'Catch-up Backup started\|Catch-up not needed\|Catch-up Backup for .* skipped' || true; }

# wait_for_catch_up_decision BEFORE : waits, bounded, until the count exceeds BEFORE, which is a restart's decision.
wait_for_catch_up_decision() {
  local i limit="${CATCH_UP_WAIT_SECONDS:-90}"
  for i in $(seq 1 "$limit"); do
    [ "$(catch_up_decisions)" -gt "$1" ] && return 0
    sleep 1
  done
  docker logs "$BACKEND" 2>&1 | tail -n 20 >&2 || true
  fail "the backend logged no startup catch-up decision after a restart (scheduling may be unavailable; the log tail is above)"
}

# wait_for_backend : waits for /api/health from inside the container.
wait_for_backend() {
  local i
  for i in $(seq 1 90); do
    if [ "$(docker exec "$BACKEND" curl -s -o /dev/null -w '%{http_code}' "http://localhost:${API_PORT}/api/health" || true)" = "200" ]; then
      log "backend healthy after ${i}s"
      return 0
    fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$BACKEND" 2>/dev/null)" != "true" ]; then
      docker logs "$BACKEND" 2>&1 | tail -n 80 >&2 || true
      fail "backend container stopped before becoming healthy"
    fi
    sleep 1
  done
  docker logs "$BACKEND" 2>&1 | tail -n 80 >&2 || true
  fail "backend never became healthy"
}

# wait_until_idle TIMEOUT_SECONDS : polls in-memory status (never storage) until no attempt runs.
wait_until_idle() {
  local timeout=$1 i
  for i in $(seq 1 "$timeout"); do
    api GET /backups/status "$ADMIN_TOKEN"
    [ "$HTTP_CODE" = "200" ] || fail "status poll returned HTTP ${HTTP_CODE}"
    if [ "$(jq_body '.running == null')" = "true" ]; then return 0; fi
    sleep 1
  done
  fail "a Backup was still running after ${timeout}s"
}

# psql_ci SQL : runs one statement against the CI database, with the image's own psql.
psql_ci() {
  PGPASSWORD="$PG_PASSWORD" docker run --rm --network "$NET" -e PGPASSWORD "$PG_CLIENT_IMAGE" \
    psql -h "$PG_HOST" -U "$PG_USER" -d "$PG_DATABASE" -v ON_ERROR_STOP=1 -tAc "$1"
}

# assert_manifest FILE RECOVERY_POINT RELEASE : the published shape and values, per the spec.
assert_manifest() {
  local file=$1 rp=$2 release=$3
  jq -e --arg rp "$rp" --arg rel "$release" '
    (keys | sort) == ["archive","checks","format_version","postgres","recovery_point","release"]
    and .format_version == 2
    and .recovery_point == $rp
    and .release == $rel
    and .postgres.server_major == 19
    and .postgres.client_major == 19
    and .archive.name == "backup.tar"
    and (.archive.size | type == "number")
    and (.archive.sha256 | test("^[0-9a-f]{64}$"))
    and .checks.uploads_references == "passed"
    and .checks.dump_readable == "passed"
    and .checks.application_role_in_globals == "passed"' "$file" >/dev/null \
    || fail "manifest does not match the published shape: $(cat "$file")"
  log "ok: manifest shape and values for ${rp}"
}

# assert_no_secrets FILE... : no database password, JWT secret, or JWT secret.
assert_no_secrets() {
  local file pattern
  for file in "$@"; do
    for pattern in "$PG_PASSWORD" "$JWT_SECRET"; do
      if [ -n "$pattern" ] && grep -qF -- "$pattern" "$file"; then
        fail "a secret value appeared in ${file}"
      fi
    done
  done
  log "ok: no secret values in the checked files"
}

# server_error_lines CONTAINER SECRET... : the last error lines of a PostgreSQL server that logs every statement, for
# a failed run's diagnostics (#2167). Statements are left out, because they hold role password verifiers. A verifier or
# a given secret inside an error line is redacted.
server_error_lines() {
  local container=$1 line secret
  shift
  { docker logs "$container" 2>&1 || true; } \
    | { grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2} [^[]*\[[0-9]+\] (ERROR|FATAL|PANIC):' || true; } | tail -n 30 \
    | while IFS= read -r line; do
      for secret in "$@"; do
        if [ -n "$secret" ]; then line=${line//"$secret"/<redacted>}; fi
      done
      printf '%s\n' "$line"
    done \
    | sed -E "s/(SCRAM-SHA-256\\\$|md5[0-9a-f]{8})[^' \"]*/<redacted>/g; s/PASSWORD +'[^']*'/PASSWORD '<redacted>'/g"
}

# assert_absent FILE SECRET... : no secret is in the file. The pattern comes from a file descriptor, so a secret is not
# in grep's arguments, and the failure does not print it.
assert_absent() {
  local file=$1 secret
  shift
  [ -r "$file" ] || fail "cannot read ${file} to check it for passwords"
  for secret in "$@"; do
    if grep -qF -f <(printf '%s\n' "$secret") "$file"; then fail "a plaintext password is in ${file##*/}"; fi
  done
}

# remove_work_dir DIR : removes a scratch directory. The backend writes as its own user, which the
# host may not be able to remove, so the image removes whatever the host cannot.
remove_work_dir() {
  local dir=$1
  rm -rf "$dir" 2>/dev/null || docker run --rm -v "$dir:$dir" --entrypoint sh "$IMAGE" -c "rm -rf '$dir'" >/dev/null 2>&1 || true
  rm -rf "$dir" 2>/dev/null || true
}

# storage_sh COMMAND : runs COMMAND inside the backend container, as the backend user, against Backup storage.
storage_sh() { docker exec "$BACKEND" sh -c "$1"; }

# assert_backup_permissions LABEL : storage files are 0600, directories 0700, and staging is empty.
assert_backup_permissions() {
  # The backend's staging parent inside the container: /tmp, which is os.tmpdir() there, because the image sets no TMPDIR.
  # Keep this equal to defaultStagingParent() in backend/src/modules/backup/backup-storage.ts.
  local staging=/tmp/erp-backup-staging found control
  control="$staging/.gate-control"
  # A failed search fails the gate: an empty result is never taken from a command that could not run.
  found="$(storage_sh "find ${STORAGE} \( -type f ! -perm 0600 \) -o \( -type d ! -perm 0700 \)")" || fail "$1: could not search Backup storage"
  [ -z "$found" ] || fail "$1: Backup storage has unsafe permissions"
  # Positive control: the staging search must see a file planted for it, so an empty result is real evidence.
  storage_sh "mkdir -p -m 0700 $staging && touch $control" || fail "$1: could not plant the staging control"
  found="$(storage_sh "find $staging -type f")" || fail "$1: could not search the staging area"
  printf '%s\n' "$found" | grep -qx "${control}" || fail "$1: the staging search does not see a planted file, so its result is not evidence"
  storage_sh "rm -f ${control}" || fail "$1: could not remove the staging control"
  found="$(storage_sh "find $staging -type f")" || fail "$1: could not search the staging area"
  [ -z "$found" ] || fail "$1: plaintext is left in the staging area after the attempt ended"
  log "ok: Backup permissions and staging cleanup verified ($1)"
}
