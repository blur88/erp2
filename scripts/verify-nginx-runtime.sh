#!/usr/bin/env bash
# Verify production NGINX startup with the Compose filesystem restrictions (#2169, #2209, #2171).
# Images must already be built. No live services, host ports or data mounts are used.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
containers=()
cleanup() {
  local status=$? container
  trap - EXIT
  for container in "${containers[@]}"; do
    if (( status != 0 )); then
      docker inspect "$container" | jq '.[0] | {State, Path, Args, HostConfig: (.HostConfig | {ReadonlyRootfs, Tmpfs, SecurityOpt})}' >&2 || true
      docker logs --tail 100 "$container" >&2 || true
    fi
    if ! docker rm -f "$container" >/dev/null; then
      echo "::error::Could not remove disposable container $container" >&2
      status=1
    fi
  done
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --no-interpolate avoids requiring or reading production credentials.
config=$(docker compose --env-file /dev/null -f "$root/docker-compose.yml" config --no-interpolate --format json) || {
  echo '::error::Could not read checked-in Compose configuration; check docker compose config.' >&2
  exit 1
}
jq -e 'type == "object" and (.services | type == "object")' <<< "$config" >/dev/null 2>&1 || {
  echo '::error::Invalid Compose configuration JSON; expected a services object.' >&2
  exit 1
}
attempts=${NGINX_READINESS_ATTEMPTS-30}
[[ "$attempts" =~ ^[1-9][0-9]*$ ]] || { echo '::error::Readiness attempts must be a positive integer (NGINX_READINESS_ATTEMPTS).' >&2; exit 1; }
prefix="erp-nginx-check-$(date +%s)-$$-$RANDOM"

require_running() {
  inspection=$(docker inspect "$container") || {
    echo "::error::Could not inspect $service runtime container $container" >&2
    exit 1
  }
  if ! jq -e '.[0].State.Running == true' <<< "$inspection" >/dev/null; then
    echo "::error::$service exited during startup or readiness; inspect startup logs below." >&2
    exit 1
  fi
}

logging_status=0
for service in frontend nginx; do
  if ! is_read_only=$(jq -r --arg service "$service" '.services[$service].read_only' <<< "$config") || [[ "$is_read_only" != true ]]; then
    echo "::error::$service must retain the Compose read-only root" >&2
    exit 1
  fi
  echo "$service: Compose read-only root confirmed"
  jq -e --arg service "$service" '.services[$service].security_opt | index("no-new-privileges:true") != null' <<< "$config" >/dev/null 2>&1 || {
    echo "::error::$service must retain Compose security_opt no-new-privileges:true" >&2
    exit 1
  }
  args=(--read-only --security-opt no-new-privileges:true)
  mounts=$(jq -ec --arg service "$service" '.services[$service].tmpfs | select(type == "array" and length > 0 and all(.[]; type == "string" and startswith("/")))' <<< "$config") || {
    echo "::error::$service requires a nonempty Compose tmpfs list of absolute mount paths." >&2
    exit 1
  }
  while IFS= read -r mount; do
    args+=(--tmpfs "$mount")
  done < <(jq -r '.[]' <<< "$mounts")

  image=${FRONTEND_IMAGE:-erp-frontend:ci}
  health=(curl -f --connect-timeout 2 --max-time 2 http://localhost:80/)
  if [[ "$service" == nginx ]]; then
    image=${NGINX_IMAGE:-erp-nginx:ci}
    health=(wget --no-verbose --tries=1 --spider --timeout=2 http://localhost:8080/health)
  fi
  container="$prefix-$service"
  containers+=("$container")
  # Health routes are local. Upstreams only need resolvable names for startup.
  # No command/entrypoint override: exercise the image's normal startup.
  docker run -d --name "$container" --network none \
    --add-host backend:127.0.0.1 --add-host frontend:127.0.0.1 \
    "${args[@]}" "$image"

  require_running
  jq -e --argjson expected "$mounts" '
    .[0] as $c |
    $c.HostConfig.ReadonlyRootfs == true and
    (any($c.HostConfig.SecurityOpt[]; . == "no-new-privileges" or . == "no-new-privileges:true")) and
    ($c.HostConfig.Tmpfs == ($expected | map(split(":") | {key: .[0], value: (.[1:] | join(":"))}) | from_entries))
  ' <<< "$inspection" >/dev/null || {
    echo "::error::$service effective filesystem restrictions differ from Compose" >&2
    exit 1
  }
  # Docker does not include --tmpfs mounts in inspect.Mounts on all engines.
  # Confirm the effective mount type and write access in the running namespace.
  while IFS= read -r mount; do
    mount_path=${mount%%:*}
    docker exec "$container" sh -c '
      path=$(readlink -f "$1")
      awk -v path="$path" "\$2 == path && \$3 == \"tmpfs\" && \$4 ~ /(^|,)rw(,|\$)/ { found=1 } END { exit !found }" /proc/mounts
    ' sh "$mount_path" || {
      require_running
      echo "::error::$service missing writable tmpfs at $mount_path" >&2
      exit 1
    }
  done < <(jq -r '.[]' <<< "$mounts")
  echo "$service: confirmed read-only root and tmpfs $mounts"

  ready=false
  for (( attempt=1; attempt<=attempts; attempt++ )); do
    require_running
    if docker exec "$container" "${health[@]}"; then
      ready=true
      break
    fi
    sleep 1
  done
  if [[ "$ready" != true ]]; then
    echo "::error::$service readiness timed out after $attempts attempts: ${health[*]}" >&2
    exit 1
  fi
  echo "$service: healthy using ${health[*]}"

  if [[ "$service" == frontend ]]; then
    client_status=$(docker exec "$container" curl -sS -o /dev/null -w '%{http_code}' \
      --connect-timeout 2 --max-time 3 \
      -H 'Referer: http://127.0.0.1/sales?search=NGINX2209_REFERER' \
      -H 'X-Forwarded-For: NGINX2209_FORWARDED' \
      'http://127.0.0.1/api/orders?search=NGINX2209_QUERY')
    if [[ "$client_status" != 502 ]]; then
      echo "::error::frontend API client status must be 502; got $client_status" >&2
      logging_status=1
    fi
  fi

  # HTTP errors are expected with no upstream network. Bound each request and
  # use IPv4 explicitly (busybox wget resolves localhost to ::1).
  docker exec "$container" sh -ec '
    request() {
      wget -q -O /dev/null -T 3 --tries=1 \
        --header "Referer: http://127.0.0.1/sales?search=NGINX2209_REFERER" \
        --header "X-Forwarded-For: NGINX2209_FORWARDED" \
        "$@" 2>/dev/null || true
    }
    if [ "$1" = nginx ]; then
      request "http://127.0.0.1/api/products?search=NGINX2209_QUERY"
      head -c 65536 /dev/zero | tr "\\000" a > /var/cache/nginx/probe-body
      request --post-file /var/cache/nginx/probe-body "http://127.0.0.1/api/items?search=NGINX2209_QUERY"
      for i in 1 2 3 4 5 6; do
        request "http://127.0.0.1/api/auth/login?search=NGINX2209_QUERY"
      done
    else
      request "http://127.0.0.1/purchasing/orders?search=NGINX2209_QUERY"
      request "http://127.0.0.1/assets/nginx2209-missing.js?search=NGINX2209_QUERY"
    fi
  ' sh "$service"

  # A normal stop flushes the edge buffered access log. Read both streams only
  # after exit, so neither a buffered line nor a late error escapes the checks.
  docker exec "$container" nginx -s quit
  timeout 20 docker wait "$container" >/dev/null
  logs=$(docker logs "$container" 2>&1) || {
    echo "::error::Could not read $service logs" >&2
    exit 1
  }
  failed=false
  if grep -Eq 'NGINX2209_(QUERY|REFERER|FORWARDED)' <<< "$logs"; then
    echo "::error::$service logs contain a sensitive marker" >&2
    failed=true
  fi
  require_line() {
    if ! grep -Eq "$1" <<< "$logs"; then
      echo "::error::$service missing $2" >&2
      failed=true
    fi
  }
  # Native upstream values describe NGINX attempts, including generated 502s.
  if [[ "$service" == nginx ]]; then
    require_line '"GET /api/products HTTP/1\.1" 502 .*us="502"' 'path-only API GET with upstream status'
    require_line '"POST /api/items HTTP/1\.1" 502 .*us="502"' 'path-only buffered POST with upstream status'
    require_line '"GET /api/auth/login HTTP/1\.1" 429 ' 'path-only rate-limit rejection'
    if grep -Eq 'buffered to a temporary file|limiting requests' <<< "$logs"; then
      echo '::error::nginx logs contain suppressed request error wording' >&2
      failed=true
    fi
  else
    if grep -Eiq "read-only file system|can't create|can not modify" <<< "$logs"; then
      echo '::error::frontend startup write failure; inspect container logs below' >&2
      failed=true
    fi
    require_line '"GET /api/orders HTTP/1\.1" 502 .*us="502"' 'original frontend API path with upstream status'
    require_line '"GET /purchasing/orders HTTP/1\.1" 200 ' 'original SPA path'
    require_line '"GET /assets/nginx2209-missing\.js HTTP/1\.1" 404 ' 'original missing asset path'
    # Only controlled probes ran here; none requests /index.html directly.
    # Reject extra rewritten entries even when correct original paths coexist.
    if grep -Eq '"GET /index\.html HTTP/1\.1" (200|404) ' <<< "$logs"; then
      echo '::error::frontend logged unexpected index.html redirect path' >&2
      failed=true
    fi
  fi
  if [[ "$failed" == true ]]; then
    logging_status=1
  else
    echo "$service: path-only logging and request error threshold confirmed"
  fi
done
# This final assertion sets the gate exit status: success only if all logging checks passed.
(( logging_status == 0 ))
