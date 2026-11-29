#!/usr/bin/env bats
# Tests for the startup catch-up waits the production-image gate uses after each restart (#2112). The gate waits for
# the backend's own decision line, so a check that expects no catch-up cannot pass before the decision is made.

setup() {
  lib="$BATS_TEST_DIRNAME/../backup-lifecycle/lib.sh"
  stub="$BATS_TEST_TMPDIR/stub"
  mkdir -p "$stub"
  export BACKEND=erp_ci_test_backend
  export CATCH_UP_WAIT_SECONDS=3
  export DECISIONS_FILE="$BATS_TEST_TMPDIR/decisions"
  : > "$DECISIONS_FILE"
  # A docker stub: `docker logs` prints the decision file, and every other call succeeds without output.
  printf '#!/usr/bin/env bash\ncase "$1" in\n  logs) cat "%s" ;;\n  *) exit 0 ;;\nesac\n' "$DECISIONS_FILE" > "$stub/docker"
  chmod +x "$stub/docker"
  export PATH="$stub:$PATH"
}

@test "counts only the startup catch-up decisions in the backend log" {
  printf '%s\n' \
    'Catch-up Backup started for 2026-11-28T18:00:00.000Z' \
    'Some unrelated line' \
    'Catch-up not needed: a complete Backup exists since 2026-11-28T18:00:00.000Z' \
    'Catch-up Backup for 2026-11-28T18:00:00.000Z skipped: a Backup is already running' > "$DECISIONS_FILE"
  source "$lib"
  run catch_up_decisions
  [ "$status" -eq 0 ]
  [ "$output" = "3" ]
}

@test "reports zero decisions for an empty log, so a restart with no decision is not mistaken for one" {
  source "$lib"
  run catch_up_decisions
  [ "$status" -eq 0 ]
  [ "$output" = "0" ]
}

@test "waits until a new decision appears after a restart" {
  printf '%s\n' 'Catch-up not needed: a complete Backup exists since 2026-11-28T18:00:00.000Z' > "$DECISIONS_FILE"
  source "$lib"
  before="$(catch_up_decisions)"
  # The restart's decision is logged while the wait runs.
  ( sleep 1; printf '%s\n' 'Catch-up not needed: a complete Backup exists since 2026-11-29T18:00:00.000Z' >> "$DECISIONS_FILE" ) &
  run wait_for_catch_up_decision "$before"
  wait
  [ "$status" -eq 0 ]
}

@test "fails, with the log tail, when no decision comes after a restart" {
  printf '%s\n' 'an unrelated line' > "$DECISIONS_FILE"
  source "$lib"
  run wait_for_catch_up_decision 0
  [ "$status" -ne 0 ]
  [[ "$output" == *"no startup catch-up decision"* ]]
  [[ "$output" == *"an unrelated line"* ]]
}
