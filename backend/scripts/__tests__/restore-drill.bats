#!/usr/bin/env bats
# Tests for the Restore drill's entry guard and for the runbook extraction it depends on (#2113).
# The full drill needs Docker and runs in the production-image CI job.

setup() {
  drill="$BATS_TEST_DIRNAME/../backup-lifecycle/restore-drill.sh"
  extract="$BATS_TEST_DIRNAME/../backup-lifecycle/runbook-blocks.cjs"
  runbook="$BATS_TEST_DIRNAME/../../../docs/deployment/BACKUP_RESTORE_RUNBOOK.md"
}

@test "the drill names every missing required variable and never prints values" {
  run env -i PATH="$PATH" HOME="$HOME" IMAGE=erp-backend:ci PG_PASSWORD=pg-secret-value-0001 \
    bash "$drill"
  [ "$status" -eq 1 ]
  [[ "$output" == *"missing required environment:"* ]]
  [[ "$output" == *"NET"* ]]
  [[ "$output" == *"RESTORE_PG_PORT"* ]]
  [[ "$output" != *"pg-secret-value-0001"* ]]
}

@test "the runbook's restore commands extract as one valid bash script" {
  run node "$extract" "$runbook" "## Restore commands"
  [ "$status" -eq 0 ]
  printf '%s\n' "$output" > "$BATS_TEST_TMPDIR/restore-commands.sh"
  run bash -n "$BATS_TEST_TMPDIR/restore-commands.sh"
  [ "$status" -eq 0 ]
}

@test "the extraction stops at the next top-level heading, so operator-only blocks never run in CI" {
  run node "$extract" "$runbook" "## Restore commands"
  [ "$status" -eq 0 ]
  [[ "$output" != *"docker run"* ]]
  [[ "$output" != *"docker compose"* ]]
}

@test "a TLS restore names the missing certificate files before any container starts, and never prints the password" {
  # A docker stub records each call. fail() only inspects and reads logs of the containers it names, so the
  # assertion is that the drill starts, creates, pulls or builds nothing.
  mkdir -p "$BATS_TEST_TMPDIR/stub"
  printf '#!/usr/bin/env bash\necho "$*" >> "%s/docker.calls"\nexit 0\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stub/docker"
  chmod +x "$BATS_TEST_TMPDIR/stub/docker"
  run env -i PATH="$BATS_TEST_TMPDIR/stub:$PATH" HOME="$HOME" IMAGE=erp-backend:ci NET=erp-net PG_HOST=pg PG_PASSWORD=pg-secret-value-0002 \
    REDIS_HOST=redis PG_CLIENT_IMAGE=postgres:19 RESTORE_PG_HOST=restore RESTORE_PG_PORT=5432 \
    DRILL_RESTORE_TLS_DIR="$BATS_TEST_TMPDIR/no-such-tls-dir" bash "$drill"
  [ "$status" -eq 1 ]
  [[ "$output" == *"DRILL_RESTORE_TLS_DIR must hold ca.crt, server.crt and server.key"* ]]
  [[ "$output" != *"pg-secret-value-0002"* ]]
  ! grep -Eq '^(run|create|pull|build|network|volume) ' "$BATS_TEST_TMPDIR/docker.calls" 2>/dev/null
}

@test "a failed run's server diagnostics hold error lines only, with verifiers and passwords redacted" {
  mkdir -p "$BATS_TEST_TMPDIR/stub"
  cat > "$BATS_TEST_TMPDIR/server.log" <<'LOG'
2026-12-05 05:00:00.000 UTC [70] LOG:  statement: ALTER ROLE other PASSWORD 'SCRAM-SHA-256$4096:statement-verifier';
	ALTER ROLE other PASSWORD 'SCRAM-SHA-256$4096:continuation-verifier';
2026-12-05 05:00:01.000 UTC [70] STATEMENT:  ALTER ROLE other PASSWORD 'md50123456789abcdef0123456789abcdef';
2026-12-05 05:00:02.000 UTC [71] ERROR:  syntax error at or near "SCRAM-SHA-256$4096:error-verifier"
2026-12-05 05:00:03.000 UTC [72] FATAL:  password authentication failed for user "erp_ci" pw-secret-value-0005
LOG
  printf '#!/usr/bin/env bash\ncat "%s"\n' "$BATS_TEST_TMPDIR/server.log" > "$BATS_TEST_TMPDIR/stub/docker"
  chmod +x "$BATS_TEST_TMPDIR/stub/docker"
  PATH="$BATS_TEST_TMPDIR/stub:$PATH"
  source "$BATS_TEST_DIRNAME/../backup-lifecycle/lib.sh"
  run server_error_lines any-container pw-secret-value-0005
  [ "$status" -eq 0 ]
  [ "${#lines[@]}" -eq 2 ]
  [[ "$output" == *"ERROR:  syntax error"* ]]
  [[ "$output" == *"password authentication failed"* ]]
  [[ "$output" != *"verifier"* ]]
  [[ "$output" != *"md50123"* ]]
  [[ "$output" != *"pw-secret-value-0005"* ]]
}

@test "the password check fails on a file that holds a password, without printing it" {
  printf 'a line with pw-secret-value-0006 inside\n' > "$BATS_TEST_TMPDIR/leak.log"
  source "$BATS_TEST_DIRNAME/../backup-lifecycle/lib.sh"
  run assert_absent "$BATS_TEST_TMPDIR/leak.log" other-value pw-secret-value-0006
  [ "$status" -eq 1 ]
  [[ "$output" == *"a plaintext password is in leak.log"* ]]
  [[ "$output" != *"pw-secret-value-0006"* ]]
  run assert_absent "$BATS_TEST_TMPDIR/leak.log" other-value
  [ "$status" -eq 0 ]
}

# Both TLS-boot refusals stop in the entry guard, before any container call (#2113, #2106).
@test "DRILL_BOOT_TLS names only ca or system, and starts no container" {
  mkdir -p "$BATS_TEST_TMPDIR/stub"
  printf '#!/usr/bin/env bash\necho "$*" >> "%s/docker.calls"\nexit 0\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stub/docker"
  chmod +x "$BATS_TEST_TMPDIR/stub/docker"
  run env -i PATH="$BATS_TEST_TMPDIR/stub:$PATH" HOME="$HOME" IMAGE=erp-backend:ci NET=erp-net PG_HOST=pg PG_PASSWORD=pg-secret-value-0003 \
    REDIS_HOST=redis PG_CLIENT_IMAGE=postgres:19 RESTORE_PG_HOST=restore RESTORE_PG_PORT=5432 DRILL_BOOT_TLS=bogus \
    bash "$drill"
  [ "$status" -eq 1 ]
  [[ "$output" == *"DRILL_BOOT_TLS must be ca or system"* ]]
  [ ! -e "$BATS_TEST_TMPDIR/docker.calls" ]
}

@test "DRILL_BOOT_TLS needs the TLS directory, and starts no container" {
  mkdir -p "$BATS_TEST_TMPDIR/stub"
  printf '#!/usr/bin/env bash\necho "$*" >> "%s/docker.calls"\nexit 0\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stub/docker"
  chmod +x "$BATS_TEST_TMPDIR/stub/docker"
  run env -i PATH="$BATS_TEST_TMPDIR/stub:$PATH" HOME="$HOME" IMAGE=erp-backend:ci NET=erp-net PG_HOST=pg PG_PASSWORD=pg-secret-value-0004 \
    REDIS_HOST=redis PG_CLIENT_IMAGE=postgres:19 RESTORE_PG_HOST=restore RESTORE_PG_PORT=5432 DRILL_BOOT_TLS=ca \
    bash "$drill"
  [ "$status" -eq 1 ]
  [[ "$output" == *"DRILL_BOOT_TLS needs DRILL_RESTORE_TLS_DIR"* ]]
  [ ! -e "$BATS_TEST_TMPDIR/docker.calls" ]
}
