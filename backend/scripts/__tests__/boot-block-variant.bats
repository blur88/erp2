#!/usr/bin/env bats
# Tests for the boot-block variants the Restore drill runs (#2113, #2106). Each variant changes only the line the
# runbook says to change, and refuses to run when that line is absent.

setup() {
  variant="$BATS_TEST_DIRNAME/../backup-lifecycle/boot-block-variant.sh"
  extract="$BATS_TEST_DIRNAME/../backup-lifecycle/runbook-blocks.cjs"
  runbook="$BATS_TEST_DIRNAME/../../../docs/deployment/BACKUP_RESTORE_RUNBOOK.md"
  block="$BATS_TEST_TMPDIR/boot.sh"
  out="$BATS_TEST_TMPDIR/out.sh"
  node "$extract" "$runbook" "## Boot the recovery environment" > "$block"
}

# changed_lines FILE : how many lines differ from the runbook's block (a diff counts each changed line twice).
changed_lines() { diff "$block" "$1" | grep -c '^[<>]' || true; }

@test "the plain variant is the runbook's boot block, unchanged" {
  run bash "$variant" plain "$block" "$out"
  [ "$status" -eq 0 ]
  cmp "$block" "$out"
}

@test "the ca variant sets DB_SSL=true with the CA content, and changes no other line" {
  run env DB_SSL_CA_VALUE=PEM-CONTENT bash "$variant" ca "$block" "$out"
  [ "$status" -eq 0 ]
  grep -qF -- '-e DB_SSL=true -e "DB_SSL_CA=$DB_SSL_CA_VALUE"' "$out"
  ! grep -qF -- '-e DB_SSL=false' "$out"
  [ "$(changed_lines "$out")" -eq 2 ]
}

@test "the system variant sets DB_SSL=true, mounts the CA for Node, and sets no DB_SSL_CA" {
  run env BOOT_TLS_DIR=/tmp/tls bash "$variant" system "$block" "$out"
  [ "$status" -eq 0 ]
  grep -qF -- '-e DB_SSL=true -v "$BOOT_TLS_DIR:/tls:ro" -e NODE_EXTRA_CA_CERTS=/tls/ca.crt' "$out"
  ! grep -qF -- 'DB_SSL_CA=' "$out"
  [ "$(changed_lines "$out")" -eq 2 ]
}

@test "the allow variant adds the scheduling flag to the docker run, and changes no other line" {
  run bash "$variant" allow "$block" "$out"
  [ "$status" -eq 0 ]
  grep -qF -- '-e BACKUP_RECOVERY_ENVIRONMENT=true -e BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true' "$out"
  [ "$(changed_lines "$out")" -eq 2 ]
}

@test "the ca variant refuses to run without the CA content, and writes no block" {
  run bash "$variant" ca "$block" "$out"
  [ "$status" -ne 0 ]
  [[ "$output" == *"DB_SSL_CA_VALUE"* ]]
  [ ! -e "$out" ]
}

@test "a variant fails when the runbook no longer has the line it changes" {
  sed -e 's|-e DB_SSL=false||' "$block" > "$BATS_TEST_TMPDIR/changed-runbook.sh"
  run env DB_SSL_CA_VALUE=PEM-CONTENT bash "$variant" ca "$BATS_TEST_TMPDIR/changed-runbook.sh" "$out"
  [ "$status" -ne 0 ]
  [[ "$output" == *"no '-e DB_SSL=false' to change for mode ca"* ]]
}

@test "an unknown mode is refused" {
  run bash "$variant" bogus "$block" "$out"
  [ "$status" -ne 0 ]
  [[ "$output" == *"unknown mode 'bogus'"* ]]
}
