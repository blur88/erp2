#!/usr/bin/env bash
# Verify production NGINX startup with the Compose filesystem restrictions (#2169).
# Images must already be built. No live services, host ports or data mounts are used.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
containers=()
cleanup() {
  local status=$? container
  trap - EXIT
  for container in "${containers[@]}"; do
    if (( status != 0 )); then
      docker inspect "$container" | jq '.[0] | {State, Path, Args, HostConfig: (.HostConfig | {ReadonlyRootfs, Tmpfs})}' >&2 || true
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
config=$(docker compose --env-file /dev/null -f "$root/docker-compose.yml" config --no-interpolate --format json)
attempts=${NGINX_READINESS_ATTEMPTS:-30}
[[ "$attempts" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid readiness attempt count' >&2; exit 1; }
prefix="erp-nginx-check-$(date +%s)-$$-$RANDOM"

for service in frontend nginx; do
  readonly=$(jq -er --arg service "$service" '.services[$service].read_only == true' <<< "$config") || {
    echo "::error::$service must retain the Compose read-only root" >&2
    exit 1
  }
  echo "$service: read_only=$readonly"
  args=(--read-only)
  mounts=$(jq -ec --arg service "$service" '.services[$service].tmpfs | select(type == "array" and length > 0)' <<< "$config")
  while IFS= read -r mount; do
    args+=(--tmpfs "$mount")
  done < <(jq -r '.[]' <<< "$mounts")

  image=${FRONTEND_IMAGE:-erp-frontend:ci}
  urls=(http://127.0.0.1:80/ http://127.0.0.1:80/health)
  if [[ "$service" == nginx ]]; then
    image=${NGINX_IMAGE:-erp-nginx:ci}
    urls=(http://127.0.0.1:8080/health)
  fi
  container="$prefix-$service"
  containers+=("$container")
  # Health routes are local. Upstreams only need resolvable names for startup.
  # No command/entrypoint override: exercise the image's normal startup.
  docker run -d --name "$container" --network none \
    --add-host backend:127.0.0.1 --add-host frontend:127.0.0.1 \
    "${args[@]}" "$image"

  inspection=$(docker inspect "$container")
  jq -e --argjson expected "$mounts" '
    .[0] as $c |
    $c.HostConfig.ReadonlyRootfs == true and
    ($c.HostConfig.Tmpfs == ($expected | map(split(":") | {key: .[0], value: (.[1:] | join(":"))}) | from_entries))
  ' <<< "$inspection" >/dev/null || {
    echo "::error::$service effective filesystem restrictions differ from Compose" >&2
    exit 1
  }
  # Docker does not include --tmpfs mounts in inspect.Mounts on all engines.
  # Confirm the effective mount type and write access in the running namespace.
  while IFS= read -r mount; do
    docker exec "$container" sh -c '
      path=$(readlink -f "$1")
      awk -v path="$path" "\$2 == path && \$3 == \"tmpfs\" && \$4 ~ /(^|,)rw(,|\$)/ { found=1 } END { exit !found }" /proc/mounts
    ' sh "${mount%%:*}" || {
      echo "::error::$service missing writable tmpfs at ${mount%%:*}" >&2
      exit 1
    }
  done < <(jq -r '.[]' <<< "$mounts")
  echo "$service: confirmed read-only root and tmpfs $mounts"

  for url in "${urls[@]}"; do
    ready=false
    for (( attempt=1; attempt<=attempts; attempt++ )); do
      inspection=$(docker inspect "$container")
      if ! jq -e '.[0].State.Running == true' <<< "$inspection" >/dev/null; then
        echo "::error::$service exited before readiness at $url" >&2
        exit 1
      fi
      if docker exec "$container" wget -T 2 -t 1 -O /dev/null "$url"; then
        ready=true
        break
      fi
      sleep 1
    done
    if [[ "$ready" != true ]]; then
      echo "::error::$service readiness timed out at $url after $attempts attempts" >&2
      exit 1
    fi
    echo "$service: healthy at $url"
  done
done
