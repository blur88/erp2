# Replace a pre-go-live test installation with a clean installation

Before go-live, the Production VM may run ERP2 with representative test data for the pre-go-live
verification that [#2118](https://github.com/blur88/erp2/issues/2118) and the README's
[First production deployment](../../README.md#first-production-deployment) gate require. This procedure
replaces that test installation with a clean one before live business use begins. It stops the test
installation, archives its directory without deleting anything, and installs again with the unchanged
`setup.sh` Install. A rollback returns to the archived installation.

Use it only while the installation holds no real business data. It is not an Update, a Restore or a way
to remove data after go-live. It needs the owner's explicit authorization. Deleting the archive later
needs a separate authorization (see [Keep, then delete, the archive](#keep-then-delete-the-archive)).

## Why the containers are removed and the directory is moved

`setup.sh` has no uninstall, and Install refuses an existing installation. It stops with
"Existing installation found; use Update." when any of these exists in the installation directory or on
the host:

- `.env`;
- any container whose name starts with `erp_`, running or stopped;
- a non-empty `data/postgres`, `uploads` or `data/backup-storage`.

`docker-compose.yml` fixes the container names (`erp_postgres`, `erp_redis`, `erp_backend`,
`erp_frontend`, `erp_nginx`), so two installations cannot exist on one Docker host. Its mounts are
relative to the installation directory, and its network belongs to the Compose project, which is named
after the directory. Redis has no host volume.

So the containers are removed, not only stopped, with `docker compose down`. That also removes the
project network and leaves every bind-mounted directory on disk. The directory is then renamed on the
same filesystem. A rename copies nothing, needs no extra space and keeps every owner and mode inside it.

## Before you start

- The owner has authorized this reinstall.
- The pre-go-live evidence has been copied, sanitized, with its checksums, to a private location outside
  the installation directory. The drill Backup stays in the archive's `data/backup-storage` until every
  verification and review that depends on it is complete.
- Business use is stopped. On the Backup & Restore page, no Backup is running, and none is scheduled to
  start before the archive step.
- You know which Release to install. Normally it is the Release the pre-go-live verification ran on. A
  different Release is a material difference (see [Carry forward earlier evidence](#carry-forward-earlier-evidence)).
- The procedure does not cover an installation directory that is itself a mount point, or one whose
  `data`, `data/postgres`, `uploads` or `data/backup-storage` is a separate mount or a symlink. The first
  block stops in that case.

Run each block as a Bash script, for example `bash block.sh`. Never paste one into an interactive shell:
an `exit` guard closes the terminal. Export these variables first:

| Variable | Meaning |
|---|---|
| `INSTALL_DIR` | The absolute path of the installation directory, the one holding `setup.sh`, `.env` and `data/`. |
| `REINSTALL_RECORD` | A private directory outside `INSTALL_DIR` for this procedure's records. It is created with mode `0700`. |
| `REINSTALL_RELEASE` | The Release to install, for example `v4.3.10`. |

The blocks call `sudo` to read directories owned by the backend (UID 1001) and by PostgreSQL.

### Record the current installation

```bash
set -euo pipefail
fail() { printf 'reinstall: %s\n' "$*" >&2; exit 1; }
for name in INSTALL_DIR REINSTALL_RECORD REINSTALL_RELEASE; do
  [ -n "${!name:-}" ] || fail "$name is not set"
done
case "$INSTALL_DIR" in /*) ;; *) fail "INSTALL_DIR must be an absolute path" ;; esac
[ "$(realpath -e -- "$INSTALL_DIR")" = "$INSTALL_DIR" ] || fail "INSTALL_DIR must be the directory's canonical path, without a trailing slash, .. or a symlink"
case "$REINSTALL_RECORD/" in "$INSTALL_DIR"/*) fail "REINSTALL_RECORD must be outside INSTALL_DIR" ;; esac
printf '%s' "$REINSTALL_RELEASE" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || fail "REINSTALL_RELEASE is not vX.Y.Z"
cd "$INSTALL_DIR"
[ -f .env ] && [ -f docker-compose.yml ] && [ -f setup.sh ] || fail "INSTALL_DIR is not an ERP2 installation directory"
! mountpoint -q "$INSTALL_DIR" || fail "INSTALL_DIR is a mount point; this procedure does not cover it"
for path in data data/postgres uploads data/backup-storage; do
  [ ! -L "$path" ] || fail "$path is a symlink; this procedure does not cover it"
done
if findmnt -rn -o TARGET | grep -F -- "$INSTALL_DIR/"; then
  fail "a mount exists inside INSTALL_DIR; this procedure does not cover it"
fi
mkdir -p -m 0700 "$REINSTALL_RECORD"
[ ! -e "$REINSTALL_RECORD/before.txt" ] || fail "REINSTALL_RECORD already holds a record; use a new directory"
{
  printf 'recorded: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'install directory: %s (%s)\n' "$INSTALL_DIR" "$(stat -c '%U:%G %a' "$INSTALL_DIR")"
  printf 'filesystem: %s\n' "$(df -P "$INSTALL_DIR" | tail -n 1)"
  printf 'installation size (KiB): %s\n' "$(sudo du -sk "$INSTALL_DIR" | cut -f1)"
  for container in erp_postgres erp_redis erp_backend erp_frontend erp_nginx; do
    printf 'container %s: image %s\n' "$container" "$(docker container inspect --format '{{.Image}}' "$container")"
  done
  docker container inspect --format '{{.Name}} {{range .Config.Env}}{{if eq (index (split . "=") 0) "APP_VERSION"}}{{.}}{{end}}{{end}}' erp_backend
  for service in backend frontend nginx; do
    printf 'tag blur88/erp2:latest-%s: %s\n' "$service" "$(docker image inspect --format '{{.Id}}' "blur88/erp2:latest-$service")"
  done
  docker container inspect --format '{{range .Mounts}}mount {{.Source}} -> {{.Destination}} ({{.Type}}, rw={{.RW}}){{println}}{{end}}' erp_backend erp_postgres
  sudo stat -c 'storage %n: %u:%g %a' data/backup-storage
  printf 'setting names in .env:\n'
  cut -d= -f1 .env | grep -Ev '^[[:space:]]*(#|$)' | sort
} > "$REINSTALL_RECORD/before.txt"
chmod 0600 "$REINSTALL_RECORD/before.txt"
cat "$REINSTALL_RECORD/before.txt"
```

The record holds no secret values: it lists the `.env` setting names, not their values. Check that the
free space shown is at least the installation size, so the new installation has room to grow to the same
size. Installing a different Release also needs room for its images.

### Stop and remove the containers

```bash
set -euo pipefail
fail() { printf 'reinstall: %s\n' "$*" >&2; exit 1; }
[ -f "${REINSTALL_RECORD:?}/before.txt" ] || fail "record the current installation first"
cd "${INSTALL_DIR:?}"
docker compose down
remaining=$(docker ps -a --format '{{.Names}}' | grep '^erp_' || true)
[ -z "$remaining" ] || fail "containers named erp_* remain: $remaining"
printf 'containers removed; data directories are unchanged\n'
```

`docker compose down` is used without `-v`. Never add `-v` here.

### Archive the installation directory

```bash
set -euo pipefail
fail() { printf 'reinstall: %s\n' "$*" >&2; exit 1; }
[ -f "${REINSTALL_RECORD:?}/before.txt" ] || fail "record the current installation first"
[ ! -e "$REINSTALL_RECORD/archive-dir" ] || fail "an archive is already recorded: $(cat "$REINSTALL_RECORD/archive-dir")"
[ -d "${INSTALL_DIR:?}" ] && [ ! -L "$INSTALL_DIR" ] || fail "INSTALL_DIR is not a directory"
[ "$(realpath -e -- "$INSTALL_DIR")" = "$INSTALL_DIR" ] || fail "INSTALL_DIR is not a canonical path"
[ -z "$(docker ps -a --format '{{.Names}}' | grep '^erp_' || true)" ] || fail "remove the containers first"
archive="$INSTALL_DIR.pre-golive-$(date -u +%Y%m%dT%H%M%SZ)"
[ ! -e "$archive" ] || fail "$archive already exists"
printf '%s\n' "$archive" > "$REINSTALL_RECORD/archive-dir"
stat -c '%a' "$INSTALL_DIR" > "$REINSTALL_RECORD/install-dir-mode"
stat -c '%u:%g' "$INSTALL_DIR" > "$REINSTALL_RECORD/install-dir-owner"
sudo mv -T -- "$INSTALL_DIR" "$archive"
sudo chmod 0700 "$archive"
printf 'archived to %s (mode 0700)\n' "$archive"
```

The archive holds the test installation's `.env` secrets, its database and its Backups, including the
drill Backup. Never start it while another installation exists on the host: the container names would
collide. If the clean installation fails, use [Roll back](#roll-back).

### Install the clean installation

```bash
set -euo pipefail
fail() { printf 'reinstall: %s\n' "$*" >&2; exit 1; }
[ -f "${REINSTALL_RECORD:?}/archive-dir" ] || fail "archive the installation first"
[ ! -e "${INSTALL_DIR:?}" ] || fail "INSTALL_DIR already exists"
owner=$(cat "$REINSTALL_RECORD/install-dir-owner")
sudo install -d -m "$(cat "$REINSTALL_RECORD/install-dir-mode")" -o "${owner%%:*}" -g "${owner##*:}" -- "$INSTALL_DIR"
printf 'created empty %s\n' "$INSTALL_DIR"
```

Then, in the new empty directory, download `setup.sh` as the README's
[Production VM](../../README.md#production-vm) section describes, and run Install for the chosen Release:

```bash
./setup.sh install "$REINSTALL_RELEASE"
```

Install asks for `ALLOWED_ORIGINS` and `FRONTEND_URL`. Enter the production values: they are in the
archived `.env`. Install generates new secrets. Any other setting that was changed by hand in the test
installation is not carried over. Compare the setting names, then reapply only the settings that the
production installation needs, by hand:

```bash
set -euo pipefail
cd "${INSTALL_DIR:?}"
archive=$(cat "${REINSTALL_RECORD:?}/archive-dir")
diff <(sudo cut -d= -f1 "$archive/.env" | grep -Ev '^[[:space:]]*(#|$)' | sort) \
  <(cut -d= -f1 .env | grep -Ev '^[[:space:]]*(#|$)' | sort) || true
```

The comparison prints setting names only, never values.

The new database starts with only the bootstrap administrator, whose password must be changed at first
sign-in. Sign in, change it, and create the production users.

### Verify the final installation

```bash
set -euo pipefail
fail() { printf 'reinstall: %s\n' "$*" >&2; exit 1; }
cd "${INSTALL_DIR:?}"
[ -f "${REINSTALL_RECORD:?}/before.txt" ] || fail "the record of the earlier installation is missing"
[ ! -e "$REINSTALL_RECORD/after.txt" ] || fail "the final installation is already recorded"
grep -qx 'BACKUP_RECOVERY_ENVIRONMENT=false' .env || fail "BACKUP_RECOVERY_ENVIRONMENT is not false"
[ "$(stat -c '%a' .env)" = 600 ] || fail ".env is not mode 0600"
[ "$(sudo stat -c '%u:%g %a' data/backup-storage)" = '1001:1001 700' ] || fail "Backup storage is not 1001:1001 0700"
storage_mount=$(docker container inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/erp-backups"}}{{.Source}} {{.Type}} rw={{.RW}}{{end}}{{end}}' erp_backend)
[ "$storage_mount" = "$INSTALL_DIR/data/backup-storage bind rw=true" ] || fail "unexpected Backup storage mount: $storage_mount"
./setup.sh health
{
  printf 'recorded: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for container in erp_postgres erp_redis erp_backend erp_frontend erp_nginx; do
    printf 'container %s: image %s\n' "$container" "$(docker container inspect --format '{{.Image}}' "$container")"
  done
  docker container inspect --format '{{.Name}} {{range .Config.Env}}{{if eq (index (split . "=") 0) "APP_VERSION"}}{{.}}{{end}}{{end}}' erp_backend
  docker container inspect --format '{{range .Mounts}}mount {{.Source}} -> {{.Destination}} ({{.Type}}, rw={{.RW}}){{println}}{{end}}' erp_backend erp_postgres
  sudo stat -c 'storage %n: %u:%g %a' data/backup-storage
} > "$REINSTALL_RECORD/after.txt"
chmod 0600 "$REINSTALL_RECORD/after.txt"
diff <(grep -E '^(container|/erp_backend APP_VERSION)' "$REINSTALL_RECORD/before.txt") \
  <(grep -E '^(container|/erp_backend APP_VERSION)' "$REINSTALL_RECORD/after.txt") \
  && printf 'Release and image identities match the earlier installation\n' \
  || printf 'Release or image identities differ from the earlier installation: assess the differences before carrying evidence forward\n'
```

Then, in the clean installation:

1. Take a Backup on the Backup & Restore page and confirm that it shows as Verified. Check its files:
   `sudo find data/backup-storage -type f -printf '%m %u:%g %p\n'` lists mode `600` and owner
   `1001:1001` for each.
2. Upload the production logos, then run the [logo reference check](LOGO_REFERENCE_CHECK.md). Record its
   result.

Record the results with the two record files.

## Carry forward earlier evidence

Reverify the final installation's configuration, Release and image identities, Backup storage path,
mount, ownership and permissions, service health, a successful Verified Backup and the logo check, as
above. Carry forward earlier drill, timing and storage-behaviour evidence only where its applicability to
the final installation is demonstrated and recorded, for example by the identity comparison and the
storage checks above. A matching Release, VM and storage path alone does not establish that. Repeat
affected verification where a material difference invalidates the earlier evidence. Do not repeat the
full timed Restore drill unless such a difference requires it.

## Roll back

Use this if the clean installation fails before go-live. It removes the clean installation's containers,
keeps its directory as a second archive, and restarts the archived test installation.

```bash
set -euo pipefail
fail() { printf 'reinstall: %s\n' "$*" >&2; exit 1; }
archive=$(cat "${REINSTALL_RECORD:?}/archive-dir")
[ -d "$archive" ] || fail "the archive $archive is missing"
for service in backend frontend nginx; do
  recorded=$(sed -n "s/^tag blur88\/erp2:latest-$service: //p" "$REINSTALL_RECORD/before.txt")
  [ -n "$recorded" ] || fail "no recorded image for $service"
  docker image inspect "$recorded" >/dev/null || fail "the recorded $service image $recorded is no longer present"
done
if [ -e "${INSTALL_DIR:?}" ]; then
  if [ -f "$INSTALL_DIR/docker-compose.yml" ]; then (cd "$INSTALL_DIR" && docker compose down); fi
  failed="$INSTALL_DIR.failed-$(date -u +%Y%m%dT%H%M%SZ)"
  sudo mv -T -- "$INSTALL_DIR" "$failed"
  sudo chmod 0700 "$failed"
  printf 'kept the failed installation as %s (mode 0700)\n' "$failed"
fi
[ -z "$(docker ps -a --format '{{.Names}}' | grep '^erp_' || true)" ] || fail "containers named erp_* remain"
for service in backend frontend nginx; do
  docker tag "$(sed -n "s/^tag blur88\/erp2:latest-$service: //p" "$REINSTALL_RECORD/before.txt")" "blur88/erp2:latest-$service"
done
sudo mv -T -- "$archive" "$INSTALL_DIR"
sudo chmod "$(cat "$REINSTALL_RECORD/install-dir-mode")" "$INSTALL_DIR"
rm -f -- "$REINSTALL_RECORD/archive-dir"
cd "$INSTALL_DIR"
./setup.sh start
./setup.sh health
```

The rollback checks that every recorded image is still present before it changes anything. It restores
those images' `latest` tags before it starts the archived installation, because Install tags the Release
it installs as `latest`. It changes only the `blur88/erp2:latest-backend`, `latest-frontend` and
`latest-nginx` tags. After a rollback, start this procedure again from
[Record the current installation](#record-the-current-installation) with a new `REINSTALL_RECORD`.

## Keep, then delete, the archive

Keep the archive, any failed installation kept by a rollback, and the drill Backup inside the archive,
private and unchanged, until every verification and evidence review that depends on them is complete.
They hold test data, the test installation's secrets and its users' password hashes. Then delete them,
but only with the owner's explicit operational authorization, and only after the sanitized evidence and
its checksums are preserved outside them:

```bash
set -euo pipefail
fail() { printf 'reinstall: %s\n' "$*" >&2; exit 1; }
target=${DELETE_ARCHIVE:?set DELETE_ARCHIVE to the archive path printed by the archive or rollback step}
case "$target" in "${INSTALL_DIR:?}".pre-golive-*|"$INSTALL_DIR".failed-*) ;; *) fail "not an archive of INSTALL_DIR: $target" ;; esac
[ "${target%/*}" = "${INSTALL_DIR%/*}" ] || fail "not an archive beside INSTALL_DIR: $target"
[ -d "$target" ] && [ ! -L "$target" ] || fail "$target is not a directory"
sudo rm -rf --one-file-system -- "$target"
printf 'deleted %s\n' "$target"
```
