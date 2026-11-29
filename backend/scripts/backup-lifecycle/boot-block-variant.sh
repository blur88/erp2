#!/usr/bin/env bash
# Writes one variant of the runbook's boot block, for the Restore drill (#2113, #2106). The drill runs the rendered
# block. Each variant changes one line, and asserts the change. The system variant also adds a mount and
# NODE_EXTRA_CA_CERTS, which the runbook does not contain: they are the drill's stand-in, and the report records them.
#
#   plain   the block as written (DB_SSL=false). Copied unchanged.
#   ca      DB_SSL=true, and DB_SSL_CA set to the CA's PEM content. Needs DB_SSL_CA_VALUE. The runbook's
#           private-CA alternative.
#   system  DB_SSL=true, and DB_SSL_CA unset. The drill's CA reaches the application through NODE_EXTRA_CA_CERTS,
#           a stand-in for a certificate Node trusts by default. Needs BOOT_TLS_DIR, which holds ca.crt.
#   allow   the block with BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true added to its docker run. The
#           runbook's scheduling step.
#
# Usage: boot-block-variant.sh MODE INPUT OUTPUT
# Each substitution is asserted, so a changed runbook fails here instead of running the wrong block.
set -euo pipefail

fail() { printf 'boot-block-variant: %s\n' "$*" >&2; exit 1; }

[ "$#" -eq 3 ] || { echo "usage: boot-block-variant.sh MODE INPUT OUTPUT" >&2; exit 2; }
mode=$1 input=$2 output=$3
[ -r "$input" ] || fail "cannot read $input"

# substitute FROM TO ASSERT : replaces FROM with TO, then fails unless ASSERT (a fixed string) is in the output.
substitute() {
  local from=$1 to=$2 assert=$3
  sed -e "s|${from}|${to}|" "$input" > "$output"
  grep -qF -- "$assert" "$output" || fail "the boot block has no '${from}' to change for mode ${mode}"
}

case "$mode" in
  plain)
    cp "$input" "$output"
    ;;
  ca)
    : "${DB_SSL_CA_VALUE:?DB_SSL_CA_VALUE must hold the CA certificate PEM}"
    # shellcheck disable=SC2016 # the sed program writes shell text that the boot block expands when it runs
    substitute '-e DB_SSL=false' '-e DB_SSL=true -e "DB_SSL_CA=$DB_SSL_CA_VALUE"' '-e DB_SSL=true -e "DB_SSL_CA=$DB_SSL_CA_VALUE"'
    ;;
  system)
    : "${BOOT_TLS_DIR:?BOOT_TLS_DIR must hold ca.crt}"
    # shellcheck disable=SC2016 # the sed program writes shell text that the boot block expands when it runs
    substitute '-e DB_SSL=false' '-e DB_SSL=true -v "$BOOT_TLS_DIR:/tls:ro" -e NODE_EXTRA_CA_CERTS=/tls/ca.crt' '-e NODE_EXTRA_CA_CERTS=/tls/ca.crt'
    ;;
  allow)
    substitute '-e BACKUP_RECOVERY_ENVIRONMENT=true' '-e BACKUP_RECOVERY_ENVIRONMENT=true -e BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true' '-e BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION=true'
    ;;
  *)
    fail "unknown mode '${mode}': use plain, ca, system or allow"
    ;;
esac
