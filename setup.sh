#!/usr/bin/env bash
# Install and manage one published ERP2 Release on the Production VM (#2134).
set -euo pipefail
umask 077

print_status() { printf '[INFO] %s\n' "$1"; }
print_success() { printf '[SUCCESS] %s\n' "$1"; }
print_warning() { printf '[WARNING] %s\n' "$1" >&2; }
print_error() { printf '[ERROR] %s\n' "$1" >&2; }
fail() { print_error "$1"; exit 1; }

COMPOSE_FILE=docker-compose.yml
RELEASE_API=https://api.github.com/repos/blur88/erp2/releases
SOURCE_URL=https://raw.githubusercontent.com/blur88/erp2

valid_tag() { [[ $1 =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; }
script_checksum() {
    local checksum
    checksum=$(sha256sum -- "$1")
    printf '%s' "${checksum%% *}"
}
image_version() {
    docker image inspect --format '{{json .Config.Env}}' "$1" 2>/dev/null |
        jq -er '[.[] | select(startswith("APP_VERSION=")) | ltrimstr("APP_VERSION=")] | select(length == 1) | .[0]'
}
installed_release() {
    local image version
    image=$(docker container inspect --format '{{.Image}}' erp_backend 2>/dev/null) || return 0
    version=$(image_version "$image") || return 0
    valid_tag "v$version" && printf 'v%s' "$version"
    return 0
}
fetch() {
    curl -fsSL --connect-timeout 5 --max-time 30 -- "$1"
}
release_screen() {
    local requested=${1:-} json
    if ! command -v jq >/dev/null; then
        INSTALLED=
        RELEASE=Unknown
        RELEASE_ERROR='jq is required for Install and Update Release checks. Install jq and retry.'
        printf 'Installed Release: Unknown\nLatest Release: Unknown\nSetup script: Update status unknown\n%s\n' "$RELEASE_ERROR"
        return
    fi
    INSTALLED=$(installed_release)
    printf 'Installed Release: %s\n' "${INSTALLED:-Unknown}"
    RELEASE=Unknown
    RELEASE_ERROR='Release check failed (network, HTTP error or rate limit).'
    if [[ -n $requested ]] && ! valid_tag "$requested"; then
        RELEASE_ERROR='Invalid target Release; use vX.Y.Z.'
    else
        local endpoint=latest
        [[ -z $requested ]] || endpoint="tags/$requested"
        if json=$(fetch "$RELEASE_API/$endpoint" 2> "$STAGE/release-error") &&
            RELEASE=$(jq -er 'select(.draft == false and .prerelease == false and .published_at != null) | .tag_name' <<< "$json" 2>/dev/null) &&
            valid_tag "$RELEASE" && [[ -z $requested || $RELEASE == "$requested" ]] &&
            fetch "$SOURCE_URL/$RELEASE/setup.sh" > "$STAGE/setup.sh" 2> "$STAGE/release-error"; then
            printf 'Latest Release: %s\n' "$RELEASE"
            if [[ $(script_checksum "$SCRIPT") == "$(script_checksum "$STAGE/setup.sh")" ]]; then
                printf 'Setup script: Up to date\n'
            else
                printf 'Setup script: Update available\n'
            fi
            RELEASE_ERROR=
            return
        fi
    fi
    if [[ -s $STAGE/release-error ]]; then
        RELEASE_ERROR="Release check failed: $(cat "$STAGE/release-error")"
    elif [[ -n $requested ]] && valid_tag "$requested"; then
        RELEASE_ERROR='Target is not an available published Release, or its setup.sh cannot be checked.'
    fi
    RELEASE=Unknown
    printf 'Latest Release: Unknown\nSetup script: Update status unknown\n%s\n' "$RELEASE_ERROR"
}

refuse_existing_installation() {
    local containers directory contents
    [[ ! -e .env && ! -L .env ]] || fail 'Existing installation found; use Update.'
    containers=$(docker ps -a --format '{{.Names}}') || fail 'Cannot inspect existing containers.'
    [[ ! $containers =~ (^|$'\n')erp_ ]] || fail 'Existing installation found; use Update.'
    [[ ! -L data ]] || fail 'Existing installation or symlink found; use Update and resolve the path.'
    if [[ -e data ]]; then
        [[ -d data ]] || fail 'Existing persistent path is not a directory: data. Resolve it before Install; use Update for an existing installation.'
        [[ -r data && -x data ]] || fail 'Cannot safely inspect data. Resolve parent directory access before retrying Install; do not remove existing data.'
    fi
    for directory in data/postgres uploads data/backup-storage; do
        [[ ! -L data && ! -L $directory ]] || fail 'Existing installation or symlink found; use Update and resolve the path.'
        if [[ -e $directory ]]; then
            [[ -d $directory ]] || fail "Existing persistent path is not a directory: $directory. Resolve it before Install; use Update for an existing installation."
            if [[ -r $directory && -x $directory ]]; then
                contents=$(find "$directory" -mindepth 1 -maxdepth 1 -print -quit) ||
                    fail "Cannot safely inspect $directory. Resolve directory access or inspection errors before retrying Install; do not remove existing data."
            else
                command -v sudo >/dev/null || fail "Cannot safely inspect $directory; sudo is unavailable. Provide read-only privileged inspection before retrying Install; do not remove existing data."
                contents=$(sudo find "$directory" -mindepth 1 -maxdepth 1 -print -quit) ||
                    fail "Cannot safely inspect $directory. Resolve privileged directory inspection errors before retrying Install; do not remove existing data."
            fi
            [[ -z $contents ]] || fail 'Existing installation found; use Update.'
        fi
    done
}

# Preserve assignments verbatim: dotenv is data and is never sourced or evaluated.
read_existing_environment() {
    local line name value quote tail char escaped index closed
    while IFS= read -r -u 3 line || [[ -n $line ]]; do
        line=${line%$'\r'}
        [[ -z $line || $line =~ ^[[:space:]]*# ]] && continue
        if [[ ! $line =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]]; then
            fail 'Malformed existing dotenv assignment (values withheld).'
        fi
        name=${BASH_REMATCH[2]}
        value=${BASH_REMATCH[3]}
        [[ ! -v EXISTING[$name] ]] || fail "Duplicate setting: $name."
        # Quoted values may span lines. Find the closing unescaped quote.
        value="${value#"${value%%[![:space:]]*}"}"
        quote=${value:0:1}
        if [[ $quote == "'" || $quote == '"' ]]; then
            tail=${value:1}
            escaped=false
            closed=false
            while [[ $closed == false ]]; do
                for ((index=0; index<${#tail}; index++)); do
                    char=${tail:index:1}
                    if [[ $escaped == true ]]; then escaped=false; continue; fi
                    if [[ $char == \\ ]]; then escaped=true; continue; fi
                    if [[ $char == "$quote" ]]; then
                        tail=${tail:index+1}
                        [[ $tail =~ ^[[:space:]]*(#.*)?$ ]] || fail "Incompatible dotenv syntax for $name."
                        closed=true
                        break
                    fi
                done
                if [[ $closed == false ]]; then
                    IFS= read -r -u 3 tail || fail "Unterminated quoted setting: $name."
                    line+=$'\n'"$tail"
                    escaped=false
                fi
            done
        fi
        EXISTING[$name]=$line
        EXISTING_NAMES+=("$name")
    done 3< .env
}

confirm() {
    local answer
    printf '%s' "$1"
    read -r answer || return 1
    [[ $answer == y || $answer == Y || $answer == yes || $answer == YES ]]
}

check_env_permissions() {
    local mode
    mode=$(stat -c '%a' .env) || fail 'Cannot inspect .env permissions.'
    FINAL_ENV_MODE=$mode
    if (( (8#$mode & 077) != 0 )); then
        print_warning ".env current mode is $mode; recommended mode is 600."
        if confirm 'Set .env mode to 600 if this Update is confirmed? [y/N]: '; then
            FINAL_ENV_MODE=600
            print_status 'The mode change will take effect only after the Backup confirmation.'
        else
            print_warning 'Keeping existing .env permissions as requested.'
        fi
    fi
}

check_postgres_major() {
    local server image major
    server=$(docker exec erp_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atqc "SHOW server_version_num"') || server=
    image=$(jq -r '.services.postgres.image' "$STAGE/config.json")
    [[ $server =~ ^[0-9]{6}$ && $image =~ ^postgres:([0-9]+)\. ]] ||
        fail 'Cannot determine Postgres major version. Follow docs/deployment/POSTGRES_19_MAJOR_UPGRADE_RUNBOOK.md.'
    major=${BASH_REMATCH[1]}
    [[ $((10#$server / 10000)) == "$major" ]] ||
        fail 'Postgres major version changes require docs/deployment/POSTGRES_19_MAJOR_UPGRADE_RUNBOOK.md.'
}

check_backup_storage() {
    local directory=data/backup-storage metadata
    [[ ! -L data && ! -L $directory && -d $directory ]] || fail 'Backup storage must be a real directory; symlinks are refused.'
    metadata=$(stat -c '%u:%g %a' "$directory") || fail 'Cannot inspect Backup storage.'
    [[ $metadata == '1001:1001 700' ]] || fail 'Backup storage requires owner 1001:1001 and mode 0700. Correct it before Update.'
}

cleanup() {
    local status=$? file service current restored=true
    trap - EXIT
    if (( status != 0 )); then
        if [[ $UP_STARTED == true ]]; then
            print_error 'Deployment failed after up began. No automatic rollback. Keep the .previous files and follow docs/deployment/BACKUP_RESTORE_RUNBOOK.md.'
        elif [[ $APPLY_STARTED == true ]]; then
            for service in backend frontend nginx; do
                if [[ -n ${OLD_IMAGES[$service]} ]]; then
                    docker tag "${OLD_IMAGES[$service]}" "blur88/erp2:latest-$service" || restored=false
                else
                    if current=$(docker image ls --quiet --no-trunc "blur88/erp2:latest-$service"); then
                        [[ -z $current ]] || docker image rm "blur88/erp2:latest-$service" >/dev/null 2>&1 || restored=false
                    else
                        restored=false
                    fi
                fi
            done
            for file in docker-compose.yml .env.example .env; do
                if [[ -f $STAGE/original-$file ]]; then
                    mv -f -- "$STAGE/original-$file" "$file" || restored=false
                    chmod "${ORIGINAL_MODES[$file]}" "$file" || restored=false
                else
                    rm -f -- "$file" || restored=false
                fi
            done
            if [[ $restored == true ]]; then
                print_warning 'Preparation failed; active files and local image tags restored. Running containers were untouched.'
            else
                print_error "Restoration failed. Recovery files retained at $STAGE. Do not start services; follow docs/deployment/BACKUP_RESTORE_RUNBOOK.md."
                exit 1
            fi
        fi
    fi
    rm -rf -- "$STAGE"
    exit "$status"
}

# Explicit paths keep candidate checks and startup in the same project directory.
compose() {
    docker compose --project-directory "$PWD" -f "$CONFIG_PATH" --env-file "$ENV_PATH" "$@"
}

build_environment() {
    local line marker='' name value answer
    local -A template_names=()
    local -a removed=()
    if [[ $ACTION == update ]]; then read_existing_environment; fi
    : > "$STAGE/.env"
    while IFS= read -r -u 3 line || [[ -n $line ]]; do
        line=${line%$'\r'}
        if [[ $line == '# setup: generate' || $line == '# setup: ask' ]]; then
            [[ -z $marker ]] || fail 'Malformed setup marker in Release template.'
            marker=${line##* }
            continue
        fi
        if [[ $line =~ ^[[:space:]]*#[[:space:]]*setup ]]; then
            fail 'Unknown setup marker in Release template.'
        fi
        if [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
            name=${BASH_REMATCH[1]}
            value=${BASH_REMATCH[2]}
            [[ ! -v template_names[$name] ]] || fail "Duplicate template setting: $name."
            template_names[$name]=1
            if [[ -v EXISTING[$name] ]]; then
                printf '%s\n' "${EXISTING[$name]}" >> "$STAGE/.env"
                marker=
                continue
            fi
            case "$name" in
                BACKUP_RECOVERY_ENVIRONMENT)
                    [[ $ACTION != install ]] || value=false
                    ;;
                *)
                    case "$marker" in
                        generate) value=$(openssl rand -hex 64) ;;
                        ask)
                            if [[ $name == BACKUP_AGE_RECIPIENT ]]; then
                                print_status 'Generate the age key pair off this machine. Enter only the public recipient; keep the private key in your password manager and offline.'
                            fi
                            read -rp "$name (ENTER uses the template default): " answer || answer=
                            value=${answer:-$value}
                            [[ $name != BACKUP_AGE_RECIPIENT || -n $value ]] || print_warning 'Backups are unconfigured until BACKUP_AGE_RECIPIENT is set.'
                            # Literal single-quoted dotenv protects dollars and shell characters.
                            value="'${value//\'/\\\'}'"
                            ;;
                    esac
                    ;;
            esac
            printf '%s=%s\n' "$name" "$value" >> "$STAGE/.env"
            marker=
        else
            [[ -z $marker ]] || fail 'Setup marker must be directly above a setting.'
            [[ -z $line || $line =~ ^[[:space:]]*# ]] || fail 'Malformed Release template setting.'
            printf '%s\n' "$line" >> "$STAGE/.env"
        fi
    done 3< "$STAGE/.env.example"
    [[ -z $marker ]] || fail 'Setup marker must be directly above a setting.'
    for name in "${EXISTING_NAMES[@]}"; do
        [[ -v template_names[$name] ]] || removed+=("$name")
    done
    if (( ${#removed[@]} )); then
        printf 'Settings not present in the Release template:\n'
        printf '  %s\n' "${removed[@]}"
        if ! confirm 'Remove all listed settings? [y/N]: '; then
            for name in "${removed[@]}"; do printf '%s\n' "${EXISTING[$name]}" >> "$STAGE/.env"; done
        fi
    fi
}

check_candidate() {
    local config
    if ! compose config -q >/dev/null 2> "$STAGE/config-error"; then
        local diagnostic name line invalid=''
        diagnostic=$(cat "$STAGE/config-error")
        # Compose errors can contain credentials. Report only recognized names.
        while IFS= read -r line; do
            if [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]]; then
                name=${BASH_REMATCH[1]}
                [[ $diagnostic != *"$name"* ]] || invalid+="${invalid:+, }$name"
            fi
        done < "$STAGE/.env.example"
        case "$diagnostic" in
            *containerPort*|*hostPort*|*invalid*port*|*services.*.ports*) invalid="${invalid:+$invalid, }PORT" ;;
        esac
        [[ -z $invalid ]] || fail "Incompatible setting(s): $invalid (values withheld)."
        fail 'Candidate configuration is incompatible; check setting names in the Release template (values withheld).'
    fi
    config=$(compose config --format json 2>/dev/null) || fail 'Cannot resolve candidate configuration (values withheld).'
    [[ $(jq -r '.services.backend.environment.NODE_ENV' <<< "$config") == production ]] ||
        fail 'NODE_ENV must be exactly production. Correct .env or the exported shell variable; use maintain.sh on Development VMs.'
    [[ $(jq -r '.services.backend.environment.BACKUP_RECOVERY_ENVIRONMENT' <<< "$config") == false ]] ||
        fail 'BACKUP_RECOVERY_ENVIRONMENT must be exactly false. Correct .env or the exported shell variable.'
    local invalid
    invalid=$(jq -r '
        .services.backend.environment as $e |
        [
          (["DATABASE_LOGGING", "DB_LOGGING"], ["DATABASE_SSL", "DB_SSL"], ["CSP_REPORT_ONLY", "CSP_REPORT_ONLY"])
          | select($e[.[1]] != "true" and $e[.[1]] != "false") | .[0]
        ] + [
          (["PORT", "PORT"], ["DATABASE_PORT", "DB_PORT"], ["REDIS_PORT", "REDIS_PORT"])
          | select(($e[.[1]] | tostring | test("^[0-9]+$")) | not) | .[0]
        ] | .[]' <<< "$config")
    [[ -z $invalid ]] || fail "Incompatible setting(s): $invalid. Correct the setting explicitly before retrying (values withheld)."
    printf '%s\n' "$config" > "$STAGE/config.json"
}

pull_release_images() {
    local service image version
    for service in backend frontend nginx; do
        image="blur88/erp2:$RELEASE-$service"
        docker pull "$image" || fail "Missing Release image: $service."
        CHECKED_IMAGES[$service]=$(docker image inspect --format '{{.Id}}' "$image") || fail "Cannot inspect Release image: $service."
    done
    version=$(image_version "${CHECKED_IMAGES[backend]}") || fail 'Cannot read backend APP_VERSION.'
    [[ $version == "${RELEASE#v}" ]] || fail 'Backend APP_VERSION does not match the target Release.'
    for service in postgres redis; do
        image=$(jq -er --arg service "$service" '.services[$service].image' "$STAGE/config.json") || fail "Missing $service image in candidate Compose."
        docker pull "$image" || fail "Cannot pull $service."
    done
}

match_release_script() {
    if [[ $(script_checksum "$SCRIPT") == "$(script_checksum "$STAGE/setup.sh")" ]]; then return; fi
    if [[ ${_ERP2_SETUP_REEXEC:-} == "$RELEASE" || ( $ACTION == update && -n $TARGET_ARGUMENT ) ]]; then
        fail 'Setup script checksum does not match the target Release. Download its setup.sh and retry; refusing another replacement.'
    fi
    bash -n "$STAGE/setup.sh" || fail 'Target setup.sh failed bash -n.'
    mv -f -- "$STAGE/setup.sh" "$SCRIPT"
    chmod 700 "$SCRIPT"
    print_status "Setup script replaced; restarting $ACTION pinned to $RELEASE."
    export _ERP2_SETUP_REEXEC=$RELEASE
    rm -rf -- "$STAGE"
    trap - EXIT
    exec "$SCRIPT" "$ACTION" "$RELEASE"
}

prepare_application_storage() {
    local directory metadata
    for directory in uploads logs; do
        [[ ! -L $directory ]] || fail "Refusing symlink: $directory."
        [[ ! -e $directory || -d $directory ]] || fail "Not a directory: $directory."
        if [[ ! -d $directory ]]; then
            mkdir -m 0755 -- "$directory" || fail "Cannot create $directory."
        fi
        metadata=$(stat -c '%u:%g %a' "$directory") || fail "Cannot inspect $directory."
        if [[ $metadata != '1001:1001 755' ]]; then
            command -v sudo >/dev/null || fail "Set owner 1001:1001 and mode 0755 on $directory; sudo is unavailable."
            sudo chown 1001:1001 "$directory" || fail "Cannot set $directory owner."
            sudo chmod 0755 "$directory" || fail "Cannot set $directory mode."
        fi
        metadata=$(stat -c '%u:%g %a' "$directory") || fail "Cannot inspect prepared $directory."
        [[ $metadata == '1001:1001 755' ]] || fail "Invalid owner or mode on prepared $directory."
    done
}

deploy_release() {
    fetch "$SOURCE_URL/$RELEASE/docker-compose.yml" > "$STAGE/docker-compose.yml" || fail 'Cannot download Release Compose file.'
    fetch "$SOURCE_URL/$RELEASE/.env.example" > "$STAGE/.env.example" || fail 'Cannot download Release template.'
    build_environment
    CONFIG_PATH="$STAGE/docker-compose.yml"
    ENV_PATH="$STAGE/.env"
    check_candidate
    match_release_script
    [[ $ACTION != update ]] || check_env_permissions
    if [[ $ACTION == update ]]; then
        check_postgres_major
        check_backup_storage
    fi
    pull_release_images
    if [[ $ACTION == update ]]; then
        print_status 'Stop business transactions. Take a fresh Backup on the Backup & Restore page and confirm that it shows as Verified. This script cannot check the Backup itself.'
        confirm 'Has a fresh Verified Backup completed? [y/N]: ' || fail 'Update cancelled; active configuration and containers are unchanged.'
    else
        prepare_backup_storage
        check_backup_storage
        prepare_application_storage
        mkdir -p data/postgres
        # PG19 drops to postgres after creating PGDATA; its mount parent must be traversable.
        chmod 0755 data/postgres || fail 'Cannot prepare Postgres parent directory permissions.'
    fi
    local service file
    for service in backend frontend nginx; do
        OLD_IMAGES[$service]=$(docker image ls --quiet --no-trunc "blur88/erp2:latest-$service") || fail "Cannot record current image: $service."
    done
    for file in docker-compose.yml .env.example .env; do
        if [[ -e $file || -L $file ]]; then
            [[ -f $file && ! -L $file ]] || fail "Refusing non-regular active file: $file."
            ORIGINAL_MODES[$file]=$(stat -c '%a' "$file")
            cp -- "$file" "$STAGE/original-$file"
            chmod 600 "$STAGE/original-$file"
        fi
    done
    if [[ $ACTION == update ]]; then
        for file in docker-compose.yml .env.example .env; do
            cp -- "$file" "$STAGE/$file.previous"
            chmod 600 "$STAGE/$file.previous"
            mv -f -- "$STAGE/$file.previous" "$file.previous"
        done
    fi
    APPLY_STARTED=true
    for service in backend frontend nginx; do
        docker tag "${CHECKED_IMAGES[$service]}" "blur88/erp2:latest-$service"
    done
    for file in docker-compose.yml .env.example .env; do
        mv -f -- "$STAGE/$file" "$file"
    done
    [[ $ACTION != update ]] || chmod "$FINAL_ENV_MODE" .env
    CONFIG_PATH=docker-compose.yml
    ENV_PATH=.env
    UP_STARTED=true
    compose up -d --no-build --pull never
    check_backend_health
    print_success 'ERP System deployed successfully!'
}

# Prepare fixed Backup storage without following a symlink (#2130).
prepare_backup_storage() {
    local directory=data/backup-storage metadata owner mode
    local manual="sudo chown 1001:1001 $directory; sudo chmod 00700 $directory"
    if [ -L data ] || [ -L "$directory" ]; then
        print_warning "Backup storage or its parent is a symlink; refusing to follow it to avoid changing the target owner or permissions. Host-side symlinks are unsupported: Docker may follow the symlink and Backup storage may appear available. Resolve the invalid host path before enabling or continuing Backup operations; otherwise Backup and retention may operate against an unintended directory."
        return 0
    fi
    if ! mkdir -p "$directory"; then
        print_warning "Cannot create Backup storage. Run: mkdir -p $directory; $manual"
        return 0
    fi
    if ! metadata=$(stat -c '%u:%g %a' "$directory"); then
        print_warning "Cannot inspect Backup storage. Run: $manual"
        return 0
    fi
    read -r owner mode <<< "$metadata"
    if [ "$owner" = 1001:1001 ] && [ "$mode" = 700 ]; then
        return 0
    fi
    if ! command -v sudo >/dev/null; then
        print_warning "sudo is unavailable. Run: $manual"
        return 0
    fi
    if [ "$owner" != 1001:1001 ]; then
        if ! sudo chown 1001:1001 "$directory"; then
            print_warning "Cannot set Backup storage owner. Run: $manual"
        fi
    fi
    if [ "$mode" != 700 ]; then
        if ! sudo chmod 00700 "$directory"; then
            print_warning "Cannot set Backup storage mode. Run: $manual"
        fi
    fi
}

# jq replaces invalid UTF-8 on raw input. Check that the response survives
# a round trip before handing it to the JSON parser.
validate_health_encoding() {
    local response utf8
    if IFS= read -r -d '' response; then
        print_error "Invalid health JSON: unexpected NUL byte." >&2
        return 1
    fi
    utf8=$(printf '%s' "$response" | jq -Rjs '.') || return 1
    if [[ $utf8 != "$response" ]]; then
        print_error "Invalid health JSON: response must use UTF-8." >&2
        return 1
    fi
    printf '%s' "$response"
}

# Operational health semantics:
# docs/deployment/REDIS_MEMORY_PRESSURE_RUNBOOK.md#interpreting-the-pressure-state
check_backend_health() {
    local url=${1:-http://localhost:3001/api/health}
    local deadline=$((SECONDS + 600))
    local remaining request_timeout result
    local -a request=(curl)

    if (( $# > 1 )); then
        if [[ -z $2 ]]; then
            print_error "An explicit backend container ID is required." >&2
            return 1
        fi
        request=(docker exec "$2" curl)
    fi

    if ! command -v jq >/dev/null; then
        print_error "jq is required for the operational health check." >&2
        return 1
    fi

    while (( (remaining = deadline - SECONDS) > 0 )); do
        request_timeout=$((remaining < 5 ? remaining : 5))
        if ! result=$(
            set -o pipefail
            "${request[@]}" -sS --max-time "$request_timeout" --write-out '\n%{http_code}' -- "$url" |
                validate_health_encoding |
                jq -Rers '
                    # fromjson accepts nonstandard numbers such as NaN and 01.
                    # Exclude quoted strings before checking bare JSON tokens.
                    def valid_bare_tokens:
                        gsub("\"([^\"\\\\]|\\\\.)*\""; "\"\"")
                        | all(scan("[^{}\\[\\]:,\" \t\r\n]+");
                            test("^(true|false|null|-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?)$"));
                    rindex("\n") as $boundary
                    | .[$boundary + 1:] as $http
                    | if $boundary == null or ($http | test("^2[0-9]{2}$") | not)
                      then error("Health request failed (HTTP \($http))")
                      else .[:$boundary]
                        | if valid_bare_tokens then try fromjson catch error("Invalid health JSON")
                          else error("Invalid health JSON: invalid token")
                          end
                      end
                    | if type != "object" then error("Invalid health JSON: expected one health object") else . end
                    | (.services.backend.status == "healthy" and .services.database.status == "healthy") as $core
                    | if $core and .status == "healthy" and .services.redis.status == "healthy"
                      then "healthy"
                      elif $core and .status == "degraded" and .services.redis.status == "degraded"
                        and (.services.redis.pressure.reason == "insufficient-samples"
                          or (.services.redis.pressure.reason == null and .services.redis.pressure.state == "insufficient-samples"))
                      then "warmup"
                      else [
                        "status=\(.status // "missing")",
                        "backend=\(.services.backend.status // "missing")",
                        "database=\(.services.database.status // "missing")",
                        "redis=\(.services.redis.status // "missing")"
                      ] | join(", ")
                      end
                '
        ); then
            return 1
        fi

        case "$result" in
            healthy)
                print_success "Backend, database and Redis are healthy"
                return 0
                ;;
            warmup)
                print_status "Waiting for Redis pressure samples (insufficient-samples)..." >&2
                remaining=$((deadline - SECONDS))
                if (( remaining <= 0 )); then
                    break
                fi
                sleep "$((remaining < 30 ? remaining : 30))"
                ;;
            *)
                print_error "Operational health check failed ($result)." >&2
                return 1
                ;;
        esac
    done

    print_error "Redis warm-up timed out before operational health could be confirmed." >&2
    return 1
}

if [[ ${1:-} == check-health ]]; then
    check_backend_health "${@:2}"
    exit
fi

SCRIPT=$(readlink -f -- "${BASH_SOURCE[0]}")
STAGE=$(mktemp -d ./.erp2-setup.XXXXXX)
APPLY_STARTED=false
UP_STARTED=false
declare -A OLD_IMAGES=() ORIGINAL_MODES=()
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
TARGET_ARGUMENT=${2:-}
release_screen "$TARGET_ARGUMENT"
if (( $# == 0 )); then
    printf '%s\n' '1 Install' '2 Update' '3 Start' '4 Stop' '5 Restart' '6 Status' '7 Logs' '8 Health' '0 Exit'
    read -rp 'Choice: ' choice || exit 0
    case "$choice" in
        0) exit 0 ;;
        1) set -- install ;;
        2) set -- update ;;
        3) set -- start ;;
        4) set -- stop ;;
        5) set -- restart ;;
        6) set -- status ;;
        7) set -- logs ;;
        8) set -- health ;;
        *) fail 'Invalid choice' ;;
    esac
fi
case "$1" in
    install|update)
        [[ -z $RELEASE_ERROR ]] || fail "$RELEASE_ERROR Install and Update require a published Release."
        [[ $1 != install ]] || refuse_existing_installation
        ACTION=$1
        for file in docker-compose.yml .env.example .env; do
            if [[ -e $file || -L $file ]]; then
                [[ -f $file && ! -L $file ]] || fail "Refusing non-regular active file: $file."
            fi
        done
        declare -A CHECKED_IMAGES=() EXISTING=()
        declare -a EXISTING_NAMES=()
        if [[ $ACTION == update ]]; then
            [[ -f .env && ! -L .env && -n $INSTALLED ]] || fail 'Update requires a regular .env and a known installed Release.'
            if [[ $RELEASE == "$INSTALLED" ]]; then print_status 'Already up to date.'; exit 0; fi
            [[ $(printf '%s\n' "$INSTALLED" "$RELEASE" | sort -V | tail -n 1) == "$RELEASE" ]] || fail 'Downgrade refused.'
        fi
        deploy_release
        ;;
    start) prepare_backup_storage; docker compose -f "$COMPOSE_FILE" up -d --no-build --pull never ;;
    stop) docker compose -f "$COMPOSE_FILE" down ;;
    restart) docker compose -f "$COMPOSE_FILE" restart ;;
    status) docker compose -f "$COMPOSE_FILE" ps ;;
    logs) docker compose -f "$COMPOSE_FILE" logs -f ;;
    health) check_backend_health ;;
    *) fail 'Usage: ./setup.sh [install|update [vX.Y.Z]|start|stop|restart|status|logs|health]' ;;
esac
