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
  run env -i PATH="$BATS_TEST_TMPDIR/stub:$PATH" HOME="$HOME" IMAGE=erp-backend:ci S3_IMAGE=erp-s3:ci NET=erp-net PG_HOST=pg PG_PASSWORD=pg-secret-value-0002 \
    REDIS_HOST=redis S3_HOST=s3 PG_CLIENT_IMAGE=postgres:19 RESTORE_PG_HOST=restore RESTORE_PG_PORT=5432 \
    DRILL_RESTORE_TLS_DIR="$BATS_TEST_TMPDIR/no-such-tls-dir" bash "$drill"
  [ "$status" -eq 1 ]
  [[ "$output" == *"DRILL_RESTORE_TLS_DIR must hold ca.crt, server.crt and server.key"* ]]
  [[ "$output" != *"pg-secret-value-0002"* ]]
  ! grep -Eq '^(run|create|pull|build|network|volume) ' "$BATS_TEST_TMPDIR/docker.calls" 2>/dev/null
}
