#!/usr/bin/env bats
# Tests for the Backup lifecycle gate's helpers and entry guard (#2111). The
# full run needs Docker and runs in the production-image CI job; these tests
# cover the logic that decides pass or fail.

setup() {
  lib="$BATS_TEST_DIRNAME/../backup-lifecycle/lib.sh"
  run_sh="$BATS_TEST_DIRNAME/../backup-lifecycle/run.sh"
  export PG_PASSWORD="pg-secret-value-0001"
  export JWT_SECRET="jwt-secret-value-0003"
}

write_manifest() {
  local file="$1" rp="$2" extra="${3:-}"
  cat > "$file" <<JSON
{
  "format_version": 2,
  "recovery_point": "${rp}",
  "release": "1.0.0",
  "postgres": { "server_major": 19, "client_major": 19 },
  "archive": { "name": "backup.tar", "size": 4096, "sha256": "$(printf 'a%.0s' {1..64})" },
  "checks": {
    "uploads_references": "passed",
    "dump_readable": "passed",
    "application_role_in_globals": "passed"
  }${extra}
}
JSON
}

@test "require_env names every missing variable and never prints values" {
  run bash -c "source '$lib'; unset ALPHA BETA; ALPHA=secret-alpha; require_env ALPHA BETA GAMMA"
  [ "$status" -eq 1 ]
  [[ "$output" == *"BETA GAMMA"* ]]
  [[ "$output" != *"secret-alpha"* ]]
}

@test "assert_manifest accepts the published shape" {
  write_manifest "$BATS_TEST_TMPDIR/m.json" "20261128T101500123Z"
  run bash -c "source '$lib'; assert_manifest '$BATS_TEST_TMPDIR/m.json' 20261128T101500123Z 1.0.0"
  [ "$status" -eq 0 ]
  [[ "$output" == *"manifest shape and values"* ]]
}

@test "assert_manifest rejects an unexpected extra field" {
  write_manifest "$BATS_TEST_TMPDIR/m.json" "20261128T101500123Z" ',"password_hash": "x"'
  run bash -c "source '$lib'; assert_manifest '$BATS_TEST_TMPDIR/m.json' 20261128T101500123Z 1.0.0"
  [ "$status" -eq 1 ]
  [[ "$output" == *"does not match the published shape"* ]]
}

@test "assert_manifest rejects a wrong recovery point" {
  write_manifest "$BATS_TEST_TMPDIR/m.json" "20261128T101500123Z"
  run bash -c "source '$lib'; assert_manifest '$BATS_TEST_TMPDIR/m.json' 20261129T000000000Z 1.0.0"
  [ "$status" -eq 1 ]
}

@test "assert_manifest rejects an unsupported v1 manifest" {
  write_manifest "$BATS_TEST_TMPDIR/m.json" "20261128T101500123Z"
  sed -i 's/"format_version": 2/"format_version": 1/' "$BATS_TEST_TMPDIR/m.json"
  run bash -c "source '$lib'; assert_manifest '$BATS_TEST_TMPDIR/m.json' 20261128T101500123Z 1.0.0"
  [ "$status" -eq 1 ]
}

@test "assert_no_secrets fails when a configured secret appears in a checked file" {
  printf 'the database password is %s\n' "$PG_PASSWORD" > "$BATS_TEST_TMPDIR/leak.txt"
  run bash -c "source '$lib'; assert_no_secrets '$BATS_TEST_TMPDIR/leak.txt'"
  [ "$status" -eq 1 ]
  [[ "$output" == *"a secret value appeared"* ]]
}

@test "assert_no_secrets fails on a JWT secret and passes on clean output" {
  printf '%s\n' "$JWT_SECRET" > "$BATS_TEST_TMPDIR/key.txt"
  run bash -c "source '$lib'; assert_no_secrets '$BATS_TEST_TMPDIR/key.txt'"
  [ "$status" -eq 1 ]

  printf '{"state":"ok"}\n' > "$BATS_TEST_TMPDIR/clean.json"
  run bash -c "source '$lib'; assert_no_secrets '$BATS_TEST_TMPDIR/clean.json'"
  [ "$status" -eq 0 ]
}

@test "expect_code fails and shows the response body" {
  run bash -c "source '$lib'; HTTP_CODE=409; HTTP_BODY='{\"message\":\"busy\"}'; expect_code 202 'start'"
  [ "$status" -eq 1 ]
  [[ "$output" == *"expected HTTP 202, got 409"* ]]
  [[ "$output" == *"busy"* ]]
}

@test "wait_until_idle returns once status reports no running attempt" {
  run bash -c "source '$lib'; api() { HTTP_CODE=200; HTTP_BODY='{\"running\":null}'; }; wait_until_idle 3"
  [ "$status" -eq 0 ]
}

@test "wait_until_idle fails when an attempt never finishes" {
  run bash -c "source '$lib'; api() { HTTP_CODE=200; HTTP_BODY='{\"running\":{\"attemptId\":\"x\"}}'; }; wait_until_idle 2"
  [ "$status" -eq 1 ]
  [[ "$output" == *"still running after 2s"* ]]
}

# A refusal check must not pass when the request never reached the backend: the gate fails closed (#2111).
@test "a refusal check fails when the request never reaches the backend" {
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  printf '#!/usr/bin/env bash\nexit 7\n' > "$BATS_TEST_TMPDIR/bin/docker"
  chmod +x "$BATS_TEST_TMPDIR/bin/docker"
  run env PATH="$BATS_TEST_TMPDIR/bin:$PATH" bash -c "source '$lib'; api GET /customers; expect_code 403 'non-admin refused'"
  [ "$status" -eq 1 ]
  [[ "$output" == *"expected HTTP 403, got 000"* ]]
}

# The backend stopping during startup must fail the gate at once, with the log tail, rather than wait out the health bound.
@test "wait_for_backend fails at once when the backend container stops, and shows its log" {
  mkdir -p "$BATS_TEST_TMPDIR/bin"
  cat > "$BATS_TEST_TMPDIR/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  exec) exit 7 ;;
  inspect) echo false ;;
  logs) echo 'Configuration error: APP_VERSION must be a release version' ;;
esac
STUB
  chmod +x "$BATS_TEST_TMPDIR/bin/docker"
  run env PATH="$BATS_TEST_TMPDIR/bin:$PATH" bash -c "source '$lib'; wait_for_backend"
  [ "$status" -eq 1 ]
  [[ "$output" == *"backend container stopped before becoming healthy"* ]]
  [[ "$output" == *"APP_VERSION must be a release version"* ]]
}

@test "run.sh refuses to start without its required environment" {
  run env -i PATH="$PATH" bash "$run_sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"missing required environment: IMAGE NET PG_HOST PG_PASSWORD REDIS_HOST"* ]]
}

# assert_backup_permissions (#2111, #2106). A docker stub runs the container's commands on this host, with the container
# paths mapped to a temporary storage directory and a temporary staging directory, so the function is exercised as
# written. Each case is an outcome the gate must reach: pass only when the result is evidence, fail otherwise.
plaintext_setup() {
  mkdir -p "$BATS_TEST_TMPDIR/bin" "$BATS_TEST_TMPDIR/storage" "$BATS_TEST_TMPDIR/staging"
  cat > "$BATS_TEST_TMPDIR/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -o pipefail
# Only `docker exec <container> sh -c <command>` is supported. inspect and logs report nothing, as for a stopped container.
if [ "$1" != exec ]; then exit 1; fi
cmd=$5
cmd=$(printf '%s' "$cmd" | sed "s|/tmp/erp-backup-staging|$BATS_TEST_TMPDIR/staging|g; s|/var/lib/erp-backups|$BATS_TEST_TMPDIR/storage|g")
if [ "${STUB_FAIL_FIND:-}" = 1 ] && printf '%s' "$cmd" | grep -q '^find'; then exit 1; fi
out=$(sh -c "$cmd" | sed "s|$BATS_TEST_TMPDIR/staging|/tmp/erp-backup-staging|g; s|$BATS_TEST_TMPDIR/storage|/var/lib/erp-backups|g"); rc=$?
if [ "${STUB_HIDE_CONTROL:-}" = 1 ]; then out=$(printf '%s\n' "$out" | grep -v gate-control); fi
[ -n "$out" ] && printf '%s\n' "$out"
exit $rc
STUB
  chmod +x "$BATS_TEST_TMPDIR/bin/docker"
  chmod 0700 "$BATS_TEST_TMPDIR/storage" "$BATS_TEST_TMPDIR/staging"
}

plaintext_check() {
  run env -i PATH="$BATS_TEST_TMPDIR/bin:$PATH" HOME="$HOME" BATS_TEST_TMPDIR="$BATS_TEST_TMPDIR" BACKEND=erp_ci_backend \
    STUB_FAIL_FIND="${STUB_FAIL_FIND:-}" STUB_HIDE_CONTROL="${STUB_HIDE_CONTROL:-}" \
    bash -c "STORAGE=/var/lib/erp-backups; source '$lib'; assert_backup_permissions 'case'"
}

@test "assert_backup_permissions passes on empty storage and staging, having seen its planted control" {
  plaintext_setup
  plaintext_check
  [ "$status" -eq 0 ]
  [[ "$output" == *"Backup permissions and staging cleanup verified"* ]]
}

@test "assert_backup_permissions passes when the archive has mode 0600 is in Backup storage" {
  plaintext_setup
  mkdir -p "$BATS_TEST_TMPDIR/storage/20261128T100000000Z"
  chmod 0700 "$BATS_TEST_TMPDIR/storage/20261128T100000000Z"
  touch "$BATS_TEST_TMPDIR/storage/20261128T100000000Z/backup.tar"
  chmod 0600 "$BATS_TEST_TMPDIR/storage/20261128T100000000Z/backup.tar"
  plaintext_check
  [ "$status" -eq 0 ]
}

@test "assert_backup_permissions fails on a directory with unsafe permissions under .tmp in Backup storage" {
  plaintext_setup
  mkdir -p "$BATS_TEST_TMPDIR/storage/.tmp/attempt"
  touch "$BATS_TEST_TMPDIR/storage/.tmp/attempt/backup.tar"
  chmod 0700 "$BATS_TEST_TMPDIR/storage/.tmp" "$BATS_TEST_TMPDIR/storage/.tmp/attempt"
  chmod 0600 "$BATS_TEST_TMPDIR/storage/.tmp/attempt/backup.tar"
  plaintext_check
  [ "$status" -eq 0 ]

  # Only the per-attempt directory is unsafe; the root, .tmp and archive remain private.
  chmod 0755 "$BATS_TEST_TMPDIR/storage/.tmp/attempt"
  plaintext_check
  [ "$status" -ne 0 ]
  [[ "$output" == *"Backup storage has unsafe permissions"* ]]

  chmod 0700 "$BATS_TEST_TMPDIR/storage/.tmp/attempt"
  plaintext_check
  [ "$status" -eq 0 ]
}

@test "assert_backup_permissions fails on a file with unsafe permissions in Backup storage" {
  plaintext_setup
  touch "$BATS_TEST_TMPDIR/storage/client-key.pem"
  chmod 0644 "$BATS_TEST_TMPDIR/storage/client-key.pem"
  plaintext_check
  [ "$status" -ne 0 ]
  [[ "$output" == *"Backup storage has unsafe permissions"* ]]
}

@test "assert_backup_permissions fails when plaintext is left in the staging area" {
  plaintext_setup
  mkdir -p "$BATS_TEST_TMPDIR/staging/key/attempt"
  touch "$BATS_TEST_TMPDIR/staging/key/attempt/backup.tar"
  plaintext_check
  [ "$status" -ne 0 ]
  [[ "$output" == *"plaintext is left in the staging area"* ]]
}

@test "assert_backup_permissions fails, rather than passing, when the storage search cannot run" {
  plaintext_setup
  STUB_FAIL_FIND=1 plaintext_check
  [ "$status" -ne 0 ]
  [[ "$output" == *"could not search Backup storage"* ]]
}

@test "assert_backup_permissions fails when the staging search cannot see the file it planted" {
  plaintext_setup
  STUB_HIDE_CONTROL=1 plaintext_check
  [ "$status" -ne 0 ]
  [[ "$output" == *"does not see a planted file"* ]]
}
