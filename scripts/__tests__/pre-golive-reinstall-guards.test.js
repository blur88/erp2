// Guard tests for docs/deployment/PRE_GO_LIVE_REINSTALL.md (#2188). Each block is extracted from the document and
// run as a Bash script against stub docker, sudo, mountpoint and findmnt commands. Every independently blocking
// condition gets its own test, which asserts the guard's message and that the protected directories, records
// and Docker state are unchanged.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const repo = resolve(__dirname, '../..');
const doc = fs.readFileSync(join(repo, 'docs/deployment/PRE_GO_LIVE_REINSTALL.md'), 'utf8');

/** The n-th (1-based) bash block under a heading, up to the next heading of any level. */
function block(heading, n = 1) {
  const lines = doc.split('\n');
  const start = lines.findIndex((line) => line.trim() === heading);
  assert.ok(start >= 0, `heading not found: ${heading}`);
  const blocks = [];
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (current === null && /^#{1,6} /.test(line)) break;
    if (current === null && line.trim() === '```bash') current = [];
    else if (current !== null && line.trim() === '```') { blocks.push(current.join('\n')); current = null; }
    else if (current !== null) current.push(line);
  }
  assert.ok(blocks[n - 1], `no bash block #${n} under ${heading}`);
  return `${blocks[n - 1]}\n`;
}

const RECORD = block('### Record the current installation');
const STOP = block('### Stop and remove the containers');
const ARCHIVE = block('### Archive the installation directory');
const MKDIR = block('### Install the clean installation', 1);
const ROLLBACK = block('## Roll back');
const CHECK = block('### Check the restored images');
const DELETE = block('## Keep, then delete, the archive');

const id = (c) => `sha256:${c.repeat(64)}`;
const IMAGES = { erp_postgres: id('a'), erp_redis: id('b'), erp_backend: id('c'), erp_frontend: id('d'), erp_nginx: id('e') };
const SERVICES = { backend: IMAGES.erp_backend, frontend: IMAGES.erp_frontend, nginx: IMAGES.erp_nginx };
const REFERENCES = {
  erp_postgres: 'postgres:19.0-alpine3.24',
  erp_redis: 'redis:8.6.8-alpine3.23',
  erp_backend: 'blur88/erp2:latest-backend',
  erp_frontend: 'blur88/erp2:latest-frontend',
  erp_nginx: 'blur88/erp2:latest-nginx',
};
const BASE_TAGS = `${REFERENCES.erp_postgres}=${IMAGES.erp_postgres}\n${REFERENCES.erp_redis}=${IMAGES.erp_redis}\n`;

// setup.sh stub: start recreates the five containers from the images their references name now, like
// docker compose up. STUB_START_IMAGE=<container>=<image> makes one container start on another image.
const SETUP_STUB = String.raw`#!/bin/sh
echo "setup.sh $1"
[ "$1" = start ] || exit 0
: > "$STUB_STATE/container-images"
while IFS== read -r c ref; do
  image=$(sed -n "s|^$ref=||p" "$STUB_STATE/tags")
  case "$STUB_START_IMAGE" in "$c="*) image=${'$'}{STUB_START_IMAGE#*=} ;; esac
  echo "$c=$image" >> "$STUB_STATE/container-images"
  echo "$c $(pwd)" >> "$STUB_STATE/containers"
done < "$STUB_STATE/container-refs"
`;

const DOCKER_STUB = String.raw`#!/usr/bin/env bash
S=${'$'}{STUB_STATE:?}
printf 'docker %s\n' "$*" >> "$S/calls"
case "$1" in
  container)
    fmt=$4; shift 4
    for c in "$@"; do
      grep -q "^$c " "$S/containers" || { echo "Error: No such container: $c" >&2; exit 1; }
      case "$fmt" in
        '{{.Image}}') sed -n "s/^$c=//p" "$S/container-images" ;;
        '{{.Config.Image}}') sed -n "s/^$c=//p" "$S/container-refs" ;;
        *APP_VERSION*) echo "/$c APP_VERSION=4.3.10" ;;
        *Mounts*) echo "mount $(pwd)/data/backup-storage -> /var/lib/erp-backups (bind, rw=true)" ;;
      esac
    done ;;
  image)
    if [ "$3" = --format ]; then ref=$5; else ref=$3; fi
    image=$(sed -n "s|^$ref=||p" "$S/tags"); [ -n "$image" ] || image=$ref
    grep -qx -- "$image" "$S/images" || { echo "Error: No such image: $ref" >&2; exit 1; }
    [ "$3" != --format ] || echo "$image" ;;
  ps)
    if { [ -n "${'$'}{STUB_FAIL_PS:-}" ] || { [ -n "${'$'}{STUB_FAIL_PS_AFTER_DOWN:-}" ] && grep -q "^docker compose down$" "$S/calls"; }; } && [ "$3" = --format ]; then echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi
    # Each line of containers is "<name> <working_dir label>"; the label may contain spaces.
    case "$4" in
      label=com.docker.compose.project.working_dir=*)
        want=${'$'}{4#label=com.docker.compose.project.working_dir=}
        while IFS= read -r line; do [ "${'$'}{line#* }" != "$want" ] || echo "${'$'}{line%% *}"; done < "$S/containers" ;;
      *) cut -d' ' -f1 "$S/containers" ;;
    esac ;;
  compose)
    if [ -z "${'$'}{STUB_DOWN_LEAVES:-}" ]; then awk -v d="$(pwd)" '$2 != d' "$S/containers" > "$S/c.tmp"; mv "$S/c.tmp" "$S/containers"; fi ;;
  tag)
    grep -v "^$3=" "$S/tags" > "$S/t.tmp" || true; echo "$3=$2" >> "$S/t.tmp"; mv "$S/t.tmp" "$S/tags" ;;
esac
`;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'erp-reinstall-guard-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = { root, bin: join(root, 'bin'), state: join(root, 'state'), install: join(root, 'srv', 'erp2'), record: join(root, 'record') };
  for (const dir of [f.bin, f.state, join(f.install, 'data', 'postgres'), join(f.install, 'data', 'backup-storage', '20261206T000000000Z'), join(f.install, 'uploads', 'logos')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(join(f.install, '.env'), 'JWT_SECRET=test\nBACKUP_RECOVERY_ENVIRONMENT=false\n', { mode: 0o600 });
  fs.writeFileSync(join(f.install, 'docker-compose.yml'), 'services: {}\n');
  fs.writeFileSync(join(f.install, 'setup.sh'), SETUP_STUB, { mode: 0o755 });
  fs.writeFileSync(join(f.install, 'data', 'backup-storage', '20261206T000000000Z', 'backup.tar'), 'drill backup');
  fs.writeFileSync(join(f.install, 'uploads', 'logos', 'logo.png'), 'logo');
  fs.writeFileSync(join(f.install, 'data', 'postgres', 'PG_VERSION'), '19\n');
  fs.writeFileSync(join(f.bin, 'docker'), DOCKER_STUB, { mode: 0o755 });
  fs.writeFileSync(join(f.bin, 'sudo'), '#!/bin/sh\nif [ "$1" = mv ] && [ -n "$STUB_FAIL_MV" ]; then echo "mv: failed" >&2; exit 1; fi\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(join(f.bin, 'mountpoint'), '#!/bin/sh\n[ -n "$STUB_MOUNTPOINT" ] && [ "$2" = "$STUB_MOUNTPOINT" ]\n', { mode: 0o755 });
  fs.writeFileSync(join(f.bin, 'findmnt'), '#!/bin/sh\ncat "$STUB_STATE/mounts" 2>/dev/null\nexit 0\n', { mode: 0o755 });
  setContainers(f, Object.keys(IMAGES).map((name) => `${name} ${f.install}`));
  fs.writeFileSync(join(f.state, 'container-images'), Object.entries(IMAGES).map(([c, i]) => `${c}=${i}\n`).join(''));
  fs.writeFileSync(join(f.state, 'container-refs'), Object.entries(REFERENCES).map(([c, r]) => `${c}=${r}\n`).join(''));
  fs.writeFileSync(join(f.state, 'tags'), BASE_TAGS + Object.entries(SERVICES).map(([s, i]) => `blur88/erp2:latest-${s}=${i}\n`).join(''));
  fs.writeFileSync(join(f.state, 'images'), `${Object.values(IMAGES).join('\n')}\n`);
  fs.writeFileSync(join(f.state, 'calls'), '');
  return f;
}

function setContainers(f, lines) {
  fs.writeFileSync(join(f.state, 'containers'), lines.map((line) => `${line}\n`).join(''));
}

function run(f, script, env = {}, cwd = f.root) {
  return spawnSync('bash', ['-c', script], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${f.bin}:${process.env.PATH}`,
      HOME: f.root,
      STUB_STATE: f.state,
      INSTALL_DIR: f.install,
      REINSTALL_RECORD: f.record,
      REINSTALL_RELEASE: 'v4.3.10',
      ...env,
    },
  });
}

/** Every entry below the fixture root except the stub call log: type, mode and content hash. */
function snapshot(f) {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (path === join(f.state, 'calls')) continue;
      const st = fs.lstatSync(path);
      const rel = path.slice(f.root.length);
      if (st.isSymbolicLink()) out.push(`l ${rel} -> ${fs.readlinkSync(path)}`);
      else if (st.isDirectory()) { out.push(`d ${(st.mode & 0o7777).toString(8)} ${rel}`); walk(path); }
      else out.push(`f ${(st.mode & 0o7777).toString(8)} ${rel} ${createHash('sha256').update(fs.readFileSync(path)).digest('hex')}`);
    }
  };
  walk(f.root);
  return out;
}

/** Runs a block that must stop with `message` and leave everything it protects unchanged. */
function assertStops(f, script, message, env = {}, cwd = f.root) {
  const before = snapshot(f);
  const result = run(f, script, env, cwd);
  assert.notEqual(result.status, 0, `expected the block to stop:\n${result.stdout}`);
  assert.ok(result.stderr.includes(message), `expected "${message}", got:\n${result.stderr}`);
  assert.deepEqual(snapshot(f), before, 'protected files, records and Docker state changed');
  return result;
}

function recorded(t) {
  const f = fixture(t);
  const result = run(f, RECORD);
  assert.equal(result.status, 0, result.stderr);
  return f;
}

function archived(t) {
  const f = recorded(t);
  setContainers(f, []);
  const result = run(f, ARCHIVE);
  assert.equal(result.status, 0, result.stderr);
  f.archive = fs.readFileSync(join(f.record, 'archive-dir'), 'utf8').trim();
  return f;
}

// --- Record ---

test('Record writes a complete record of identities and setting names, without values', (t) => {
  const f = recorded(t);
  const record = fs.readFileSync(join(f.record, 'before.txt'), 'utf8');
  for (const [c, i] of Object.entries(IMAGES)) assert.ok(record.includes(`container ${c}: image ${i}`));
  for (const [s, i] of Object.entries(SERVICES)) assert.ok(record.includes(`tag blur88/erp2:latest-${s}: ${i}`));
  for (const [c, r] of Object.entries(REFERENCES)) assert.ok(record.includes(`reference ${c}: ${r}`));
  for (const c of Object.keys(IMAGES)) assert.match(record, new RegExp(`^repository digests ${c}: `, 'm'));
  assert.match(record, /^\/erp_backend APP_VERSION=4\.3\.10$/m);
  assert.match(record, /^JWT_SECRET$/m);
  assert.doesNotMatch(record, /=test/);
  assert.equal(fs.readFileSync(join(f.record, 'install-dir'), 'utf8'), `${f.install}\n`);
  assert.equal(fs.statSync(join(f.record, 'before.txt')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.record).mode & 0o777, 0o700);
});

for (const name of ['INSTALL_DIR', 'REINSTALL_RECORD', 'REINSTALL_RELEASE']) {
  test(`Record stops when ${name} is not set`, (t) => {
    const f = fixture(t);
    assertStops(f, RECORD, `${name} is not set`, { [name]: '' });
  });
}

const recordInputs = [
  ['a relative INSTALL_DIR', (f) => ({ INSTALL_DIR: 'srv/erp2' }), 'INSTALL_DIR must be an absolute path'],
  ['an INSTALL_DIR with a space', (f) => ({ INSTALL_DIR: `${f.root}/srv/erp 2` }), 'INSTALL_DIR must not contain spaces'],
  ['a trailing slash on INSTALL_DIR', (f) => ({ INSTALL_DIR: `${f.install}/` }), "INSTALL_DIR must be the directory's canonical path"],
  ['a relative REINSTALL_RECORD', () => ({ REINSTALL_RECORD: 'record' }), 'REINSTALL_RECORD must be an absolute path'],
  ['a REINSTALL_RECORD with ..', (f) => ({ REINSTALL_RECORD: `${f.install}/../erp2/record` }), 'REINSTALL_RECORD must be a canonical path'],
  ['a REINSTALL_RECORD inside INSTALL_DIR', (f) => ({ REINSTALL_RECORD: `${f.install}/record` }), 'REINSTALL_RECORD must be outside INSTALL_DIR'],
  ['a Release that is not vX.Y.Z', () => ({ REINSTALL_RELEASE: '4.3.10' }), 'REINSTALL_RELEASE is not vX.Y.Z'],
];
for (const [label, env, message] of recordInputs) {
  test(`Record stops on ${label}`, (t) => {
    const f = fixture(t);
    assertStops(f, RECORD, message, env(f));
  });
}

test('Record stops when REINSTALL_RECORD is reached through a symlink', (t) => {
  const f = fixture(t);
  fs.mkdirSync(join(f.root, 'real'));
  fs.symlinkSync(join(f.root, 'real'), join(f.root, 'link'));
  assertStops(f, RECORD, 'REINSTALL_RECORD must be a canonical path', { REINSTALL_RECORD: join(f.root, 'link', 'record') });
});

test('Record stops in a directory that is not an installation', (t) => {
  const f = fixture(t);
  fs.rmSync(join(f.install, 'setup.sh'));
  assertStops(f, RECORD, 'INSTALL_DIR is not an ERP2 installation directory');
});

test('Record stops on a mount point', (t) => {
  const f = fixture(t);
  assertStops(f, RECORD, 'INSTALL_DIR is a mount point', { STUB_MOUNTPOINT: f.install });
});

for (const path of ['data', 'data/postgres', 'uploads', 'data/backup-storage']) {
  test(`Record stops when ${path} is a symlink`, (t) => {
    const f = fixture(t);
    const target = join(f.root, 'elsewhere');
    fs.renameSync(join(f.install, path), target);
    fs.symlinkSync(target, join(f.install, path));
    assertStops(f, RECORD, `${path} is a symlink`);
  });
}

test('Record stops when a mount exists inside the installation directory', (t) => {
  const f = fixture(t);
  fs.writeFileSync(join(f.state, 'mounts'), `/\n${f.install}/data/backup-storage\n`);
  assertStops(f, RECORD, 'a mount exists inside INSTALL_DIR');
});

test('Record stops when the record directory already holds a record', (t) => {
  const f = recorded(t);
  assertStops(f, RECORD, 'REINSTALL_RECORD already holds a record');
});

test('Record leaves no record when an image identity cannot be read', (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.record, { mode: 0o700 });
  fs.writeFileSync(join(f.state, 'tags'), `${BASE_TAGS}blur88/erp2:latest-frontend=${SERVICES.frontend}\nblur88/erp2:latest-nginx=${SERVICES.nginx}\n`);
  assertStops(f, RECORD, 'the record is incomplete');
  assert.deepEqual(fs.readdirSync(f.record), []);
});

test('Record leaves no record when an image reference cannot be read', (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.record, { mode: 0o700 });
  const refs = join(f.state, 'container-refs');
  fs.writeFileSync(refs, fs.readFileSync(refs, 'utf8').replace(/^erp_redis=.*\n/m, ''));
  assertStops(f, RECORD, 'the record is incomplete');
  assert.deepEqual(fs.readdirSync(f.record), []);
});

for (const container of ['erp_postgres', 'erp_backend']) {
  test(`Record leaves no record when ${container} does not run the image its reference names`, (t) => {
    const f = fixture(t);
    fs.mkdirSync(f.record, { mode: 0o700 });
    fs.appendFileSync(join(f.state, 'images'), `${id('f')}\n`);
    const tags = join(f.state, 'tags');
    fs.writeFileSync(tags, fs.readFileSync(tags, 'utf8').replace(`${REFERENCES[container]}=${IMAGES[container]}`, `${REFERENCES[container]}=${id('f')}`));
    assertStops(f, RECORD, `${container} does not run the image that ${REFERENCES[container]} names now`);
    assert.deepEqual(fs.readdirSync(f.record), []);
  });
}

test('Record stops when an erp_* container belongs to another directory', (t) => {
  const f = fixture(t);
  setContainers(f, Object.keys(IMAGES).map((name) => `${name} ${name === 'erp_redis' ? join(f.root, 'elsewhere') : f.install}`));
  assertStops(f, RECORD, 'containers named erp_* that do not belong to INSTALL_DIR exist: erp_redis');
});

// --- Stop ---

test('Stop stops without a record and removes no container', (t) => {
  const f = fixture(t);
  assertStops(f, STOP, 'record the current installation first');
  assert.doesNotMatch(fs.readFileSync(join(f.state, 'calls'), 'utf8'), /compose down/);
});

const noDown = (f) => assert.doesNotMatch(fs.readFileSync(join(f.state, 'calls'), 'utf8'), /compose down/);

test('Stop stops when INSTALL_DIR is not the recorded directory, and removes no container', (t) => {
  const f = recorded(t);
  const other = join(f.root, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(join(other, '.env'), 'X=1\n');
  fs.writeFileSync(join(other, 'docker-compose.yml'), 'services: {}\n');
  setContainers(f, [...Object.keys(IMAGES).map((name) => `${name} ${f.install}`), `other_app ${other}`]);
  assertStops(f, STOP, 'INSTALL_DIR is not the recorded installation directory', { INSTALL_DIR: other });
  noDown(f);
});

test('Stop stops once the installation is archived, and leaves the clean installation running', (t) => {
  const f = archived(t);
  fs.mkdirSync(f.install);
  fs.writeFileSync(join(f.install, '.env'), 'JWT_SECRET=new\n');
  fs.writeFileSync(join(f.install, 'docker-compose.yml'), 'services: {}\n');
  setContainers(f, Object.keys(IMAGES).map((name) => `${name} ${f.install}`));
  assertStops(f, STOP, 'the installation is already archived');
  noDown(f);
});

test('Stop stops when the recorded directory no longer holds an installation', (t) => {
  const f = recorded(t);
  fs.rmSync(join(f.install, 'docker-compose.yml'));
  assertStops(f, STOP, 'INSTALL_DIR is not an ERP2 installation directory');
  noDown(f);
});

test('Stop stops when an erp_* container belongs to another directory, and removes no container', (t) => {
  const f = recorded(t);
  fs.appendFileSync(join(f.state, 'containers'), `erp_stray ${join(f.root, 'elsewhere')}\n`);
  assertStops(f, STOP, 'containers named erp_* that do not belong to INSTALL_DIR exist: erp_stray');
  noDown(f);
});

test('Stop reports erp_* containers that remain after docker compose down', (t) => {
  const f = recorded(t);
  assertStops(f, STOP, 'containers named erp_* remain', { STUB_DOWN_LEAVES: '1' });
});

test('Stop removes the containers with docker compose down, never -v', (t) => {
  const f = recorded(t);
  const result = run(f, STOP);
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(join(f.state, 'calls'), 'utf8'), /^docker compose down$/m);
  assert.doesNotMatch(STOP, /down\s+(-v|--volumes)/);
});

// --- Archive ---

test('Archive renames the installation to a 0700 archive and keeps everything inside it', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  const inside = snapshot(f).filter((line) => line.includes('/srv/erp2/')).map((line) => line.replace(/^d [0-7]+ /, 'd '));
  const result = run(f, ARCHIVE);
  assert.equal(result.status, 0, result.stderr);
  const archive = fs.readFileSync(join(f.record, 'archive-dir'), 'utf8').trim();
  assert.match(archive, new RegExp(`^${f.install}\\.pre-golive-\\d{8}T\\d{6}Z$`));
  assert.equal(fs.existsSync(f.install), false);
  assert.equal(fs.statSync(archive).mode & 0o777, 0o700);
  const moved = snapshot(f).filter((line) => line.includes(`${archive.slice(f.root.length)}/`))
    .map((line) => line.replace(archive.slice(f.root.length), '/srv/erp2').replace(/^d [0-7]+ /, 'd '));
  assert.deepEqual(moved, inside);
});

test('Archive stops without a record', (t) => {
  const f = fixture(t);
  setContainers(f, []);
  assertStops(f, ARCHIVE, 'record the current installation first');
});

test('Archive stops when INSTALL_DIR is not the recorded directory, and moves neither', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  const other = join(f.root, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(join(other, 'keep'), 'not an installation');
  assertStops(f, ARCHIVE, 'INSTALL_DIR is not the recorded installation directory', { INSTALL_DIR: other });
});

test('Archive stops when an archive is already recorded', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  fs.writeFileSync(join(f.record, 'archive-dir'), `${f.install}.pre-golive-x\n`);
  assertStops(f, ARCHIVE, 'an archive is already recorded');
});

test('Archive stops when the recorded directory has become a symlink', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  fs.renameSync(f.install, `${f.install}-real`);
  fs.symlinkSync(`${f.install}-real`, f.install);
  assertStops(f, ARCHIVE, 'INSTALL_DIR is not a directory');
});

test('Archive stops on a recorded directory that is not canonical', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  fs.writeFileSync(join(f.record, 'install-dir'), `${f.install}/\n`);
  assertStops(f, ARCHIVE, 'INSTALL_DIR is not a canonical path', { INSTALL_DIR: `${f.install}/` });
});

test('Archive stops when the directory no longer holds an installation', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  fs.rmSync(join(f.install, '.env'));
  assertStops(f, ARCHIVE, 'INSTALL_DIR is not an ERP2 installation directory');
});

test('Archive stops while erp_* containers exist', (t) => {
  const f = recorded(t);
  assertStops(f, ARCHIVE, 'remove the containers first');
});

test('Archive stops when the archive path already exists', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i <= 20; i += 1) {
    const stamp = new Date((now + i) * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    fs.mkdirSync(`${f.install}.pre-golive-${stamp}`);
  }
  assertStops(f, ARCHIVE, 'already exists');
});

test('Archive removes its archive record when the move fails, and leaves the installation in place', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  const before = snapshot(f).filter((line) => !line.includes('/record/install-dir-'));
  const result = run(f, ARCHIVE, { STUB_FAIL_MV: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the move failed; nothing was archived/);
  assert.equal(fs.existsSync(join(f.record, 'archive-dir')), false);
  assert.deepEqual(snapshot(f).filter((line) => !line.includes('/record/install-dir-')), before);
});

// --- Create the empty directory ---

test('Creating the directory stops without an archive record', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  fs.renameSync(f.install, `${f.install}.moved`);
  assertStops(f, MKDIR, 'archive the installation first');
});

test('Creating the directory stops when INSTALL_DIR is not the recorded directory', (t) => {
  const f = archived(t);
  assertStops(f, MKDIR, 'INSTALL_DIR is not the recorded installation directory', { INSTALL_DIR: join(f.root, 'new') });
});

test('Creating the directory stops when INSTALL_DIR already exists', (t) => {
  const f = archived(t);
  fs.mkdirSync(f.install);
  assertStops(f, MKDIR, 'INSTALL_DIR already exists');
});

// --- Roll back ---

function cleanInstalled(t) {
  const f = archived(t);
  fs.mkdirSync(f.install);
  fs.writeFileSync(join(f.install, 'docker-compose.yml'), 'services: {}\n');
  fs.writeFileSync(join(f.install, '.env'), 'JWT_SECRET=new\n');
  setContainers(f, Object.keys(IMAGES).map((name) => `${name} ${f.install}`));
  const other = id('f');
  fs.appendFileSync(join(f.state, 'images'), `${other}\n`);
  fs.writeFileSync(join(f.state, 'tags'), BASE_TAGS + Object.keys(SERVICES).map((s) => `blur88/erp2:latest-${s}=${other}\n`).join('')
    + `unrelated/keep:1=${IMAGES.erp_postgres}\n`);
  return f;
}

test('Roll back restores the archive, the recorded latest tags and nothing else', (t) => {
  const f = cleanInstalled(t);
  const archive = snapshot(f).filter((line) => line.includes(`${f.archive.slice(f.root.length)}/`));
  const result = run(f, ROLLBACK);
  assert.equal(result.status, 0, result.stderr);
  const tags = fs.readFileSync(join(f.state, 'tags'), 'utf8');
  for (const [s, i] of Object.entries(SERVICES)) assert.match(tags, new RegExp(`^blur88/erp2:latest-${s}=${i}$`, 'm'));
  assert.match(tags, new RegExp(`^unrelated/keep:1=${IMAGES.erp_postgres}$`, 'm'));
  const restored = snapshot(f).filter((line) => line.includes('/srv/erp2/'))
    .map((line) => line.replace('/srv/erp2/', `${f.archive.slice(f.root.length)}/`));
  assert.deepEqual(restored, archive);
  assert.equal(fs.existsSync(join(f.record, 'archive-dir')), false);
  assert.equal(fs.readdirSync(join(f.root, 'srv')).filter((n) => n.startsWith('erp2.failed-')).length, 1);
  assert.match(result.stdout, /setup\.sh start\n[\s\S]*setup\.sh health\n[\s\S]*runs its recorded images/);
  assert.equal(fs.readFileSync(join(f.state, 'container-images'), 'utf8'), Object.entries(IMAGES).map(([c, i]) => `${c}=${i}\n`).join(''));
});

for (const container of ['erp_postgres', 'erp_redis']) {
  test(`Roll back stops before changing anything when ${REFERENCES[container]} names another image`, (t) => {
    const f = cleanInstalled(t);
    const tags = join(f.state, 'tags');
    fs.writeFileSync(tags, fs.readFileSync(tags, 'utf8').replace(`${REFERENCES[container]}=${IMAGES[container]}`, `${REFERENCES[container]}=${id('f')}`));
    assertStops(f, ROLLBACK, `${REFERENCES[container]} no longer names the image ${container} ran; nothing was changed`);
    noDown(f);
  });
}

test('Roll back stops when a PostgreSQL or Redis reference was not recorded', (t) => {
  const f = cleanInstalled(t);
  const path = join(f.record, 'before.txt');
  fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace(/^reference erp_redis: .*\n/m, ''));
  assertStops(f, ROLLBACK, 'no recorded image reference for erp_redis');
});

test('Roll back reports a container that starts on an image other than the recorded one', (t) => {
  const f = cleanInstalled(t);
  const result = run(f, ROLLBACK, { STUB_START_IMAGE: `erp_frontend=${id('f')}` });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /erp_frontend does not run its recorded image/);
  assert.doesNotMatch(result.stdout, /runs its recorded images/);
});

test('Roll back stops when no archive is recorded', (t) => {
  const f = cleanInstalled(t);
  fs.rmSync(join(f.record, 'archive-dir'));
  assertStops(f, ROLLBACK, 'no archive is recorded in REINSTALL_RECORD');
});

test('Roll back stops when INSTALL_DIR is not the recorded directory, and moves nothing', (t) => {
  const f = cleanInstalled(t);
  const other = join(f.root, 'other');
  fs.mkdirSync(other);
  assertStops(f, ROLLBACK, 'INSTALL_DIR is not the recorded installation directory', { INSTALL_DIR: other });
});

test('Roll back stops when the archive is missing', (t) => {
  const f = cleanInstalled(t);
  fs.writeFileSync(join(f.record, 'archive-dir'), `${f.install}.pre-golive-missing\n`);
  assertStops(f, ROLLBACK, 'is missing');
});

test('Roll back stops when a latest tag was not recorded', (t) => {
  const f = cleanInstalled(t);
  const path = join(f.record, 'before.txt');
  fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace(/^tag blur88\/erp2:latest-backend: .*\n/m, ''));
  assertStops(f, ROLLBACK, 'no recorded image for backend');
});

for (const container of ['erp_postgres', 'erp_redis', 'erp_backend']) {
  test(`Roll back stops before changing anything when ${container}'s recorded image is gone`, (t) => {
    const f = cleanInstalled(t);
    const images = join(f.state, 'images');
    fs.writeFileSync(images, fs.readFileSync(images, 'utf8').replace(`${IMAGES[container]}\n`, ''));
    assertStops(f, ROLLBACK, `the recorded image ${IMAGES[container]} is no longer present`);
  });
}

test('Roll back stops before changing anything when an erp_* container outside the installation exists', (t) => {
  const f = cleanInstalled(t);
  fs.appendFileSync(join(f.state, 'containers'), `erp_stray ${join(f.root, 'elsewhere')}\n`);
  assertStops(f, ROLLBACK, 'containers named erp_* that do not belong to INSTALL_DIR exist: erp_stray');
});

// A label that only starts with INSTALL_DIR names another directory, such as "/srv/erp2 old".
for (const [label, suffix] of [['a space and more', ' old'], ['a trailing space', ' ']]) {
  for (const [name, script, prepare] of [['Record', RECORD, fixture], ['Stop', STOP, recorded], ['Roll back', ROLLBACK, (t) => cleanInstalled(t)]]) {
    test(`${name} stops when an erp_* container's directory label is INSTALL_DIR followed by ${label}`, (t) => {
      const f = prepare(t);
      fs.appendFileSync(join(f.state, 'containers'), `erp_stray ${f.install}${suffix}\n`);
      assertStops(f, script, 'containers named erp_* that do not belong to INSTALL_DIR exist: erp_stray');
      noDown(f);
    });
  }
}

// The stray check must stop, not pass, when Docker cannot list the containers.
for (const [name, script, prepare] of [['Record', RECORD, fixture], ['Stop', STOP, recorded], ['Roll back', ROLLBACK, (t) => cleanInstalled(t)]]) {
  test(`${name} stops when docker ps cannot list the containers`, (t) => {
    const f = prepare(t);
    assertStops(f, script, 'Cannot connect to the Docker daemon', { STUB_FAIL_PS: '1' });
    noDown(f);
  });
}

test('Roll back keeps the archive and the tags when erp_* containers remain after moving the installation aside', (t) => {
  const f = cleanInstalled(t);
  const archive = snapshot(f).filter((line) => line.includes(f.archive.slice(f.root.length)));
  const tags = fs.readFileSync(join(f.state, 'tags'), 'utf8');
  const result = run(f, ROLLBACK, { STUB_DOWN_LEAVES: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /containers named erp_\* remain/);
  assert.deepEqual(snapshot(f).filter((line) => line.includes(f.archive.slice(f.root.length))), archive);
  assert.equal(fs.readFileSync(join(f.state, 'tags'), 'utf8'), tags);
  assert.equal(fs.existsSync(f.install), false);
  assert.ok(fs.existsSync(join(f.record, 'archive-dir')));
});

test('Roll back run again after that stop skips the move aside and restores the archive', (t) => {
  const f = cleanInstalled(t);
  assert.notEqual(run(f, ROLLBACK, { STUB_DOWN_LEAVES: '1' }).status, 0);
  setContainers(f, []);
  const result = run(f, ROLLBACK);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /kept the failed installation/);
  assert.match(result.stdout, /runs its recorded images/);
  assert.equal(fs.existsSync(join(f.record, 'archive-dir')), false);
  assert.equal(fs.readdirSync(join(f.root, 'srv')).filter((n) => n.startsWith('erp2.failed-')).length, 1);
});

// --- Check the restored images ---

function rolledBack(t) {
  const f = cleanInstalled(t);
  const result = run(f, ROLLBACK);
  assert.equal(result.status, 0, result.stderr);
  return f;
}

test('Check the restored images passes when all five containers run their recorded images', (t) => {
  const f = rolledBack(t);
  const result = run(f, CHECK);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the archived installation runs its recorded images/);
});

test('Check the restored images stops when a container runs another image', (t) => {
  const f = rolledBack(t);
  const images = join(f.state, 'container-images');
  fs.writeFileSync(images, fs.readFileSync(images, 'utf8').replace(`erp_redis=${IMAGES.erp_redis}`, `erp_redis=${id('f')}`));
  assertStops(f, CHECK, 'erp_redis does not run its recorded image; do not use this installation');
});

test('Check the restored images stops when a container is missing', (t) => {
  const f = rolledBack(t);
  setContainers(f, Object.keys(IMAGES).filter((c) => c !== 'erp_nginx').map((c) => `${c} ${f.install}`));
  assertStops(f, CHECK, 'erp_nginx does not run its recorded image');
});

test('Check the restored images stops when the record lacks a container identity', (t) => {
  const f = rolledBack(t);
  const path = join(f.record, 'before.txt');
  fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace(/^container erp_backend: .*\n/m, ''));
  assertStops(f, CHECK, 'erp_backend does not run its recorded image');
});

test('Check the restored images stops without a record', (t) => {
  const f = fixture(t);
  assertStops(f, CHECK, 'no record in REINSTALL_RECORD');
});

// --- Delete ---

function deletable(t) {
  const f = cleanInstalled(t);
  const result = run(f, ROLLBACK);
  assert.equal(result.status, 0, result.stderr);
  f.failed = join(f.root, 'srv', fs.readdirSync(join(f.root, 'srv')).find((n) => n.startsWith('erp2.failed-')));
  return f;
}

test('Delete removes a failed-installation archive and nothing else', (t) => {
  const f = deletable(t);
  const kept = snapshot(f).filter((line) => !line.includes(f.failed.slice(f.root.length)));
  const result = run(f, DELETE, { DELETE_ARCHIVE: f.failed });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(f), kept);
});

test('Delete stops when DELETE_ARCHIVE is not set', (t) => {
  const f = deletable(t);
  assertStops(f, DELETE, 'set DELETE_ARCHIVE');
});

test('Delete stops on a path that is not an archive of INSTALL_DIR', (t) => {
  const f = deletable(t);
  assertStops(f, DELETE, 'not an archive of INSTALL_DIR', { DELETE_ARCHIVE: join(f.root, 'srv') });
});

test('Delete stops on a path that climbs back into INSTALL_DIR', (t) => {
  const f = deletable(t);
  assertStops(f, DELETE, 'not an archive beside INSTALL_DIR', { DELETE_ARCHIVE: `${f.failed}/../erp2` });
});

test('Delete stops on an archive name that is a symlink to the installation', (t) => {
  const f = deletable(t);
  fs.symlinkSync(f.install, `${f.install}.pre-golive-link`);
  assertStops(f, DELETE, 'is not a directory', { DELETE_ARCHIVE: `${f.install}.pre-golive-link` });
});

test('Delete stops on an archive name that does not exist', (t) => {
  const f = deletable(t);
  assertStops(f, DELETE, 'is not a directory', { DELETE_ARCHIVE: `${f.install}.pre-golive-none` });
});

test('Archive preserves the installation when container inspection fails', (t) => {
  const f = recorded(t);
  setContainers(f, []);
  assertStops(f, ARCHIVE, 'Cannot connect to the Docker daemon', { STUB_FAIL_PS: '1' });
});
for (const [name, script, prepare] of [['Stop', STOP, recorded], ['Roll back', ROLLBACK, cleanInstalled]]) {
  test(`${name} stops when container inspection fails after down`, (t) => {
    const f = prepare(t);
    const tags = fs.readFileSync(join(f.state, 'tags'), 'utf8');
    const protectedPath = name === 'Stop' ? f.install : f.archive;
    const protectedState = () => snapshot(f).filter((line) => line.includes(protectedPath.slice(f.root.length)));
    const before = protectedState();
    const archiveRecord = name === 'Stop' ? null : fs.readFileSync(join(f.record, 'archive-dir'), 'utf8');
    const result = run(f, script, { STUB_FAIL_PS_AFTER_DOWN: '1' });
    assert.deepEqual(protectedState(), before);
    if (archiveRecord !== null) assert.equal(fs.readFileSync(join(f.record, 'archive-dir'), 'utf8'), archiveRecord);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Cannot connect to the Docker daemon/);
    assert.equal(fs.readFileSync(join(f.state, 'tags'), 'utf8'), tags);
    if (name === 'Stop') assert.ok(fs.existsSync(join(f.install, '.env')));
    else {
      assert.ok(fs.existsSync(join(f.archive, '.env')));
      assert.ok(fs.existsSync(join(f.record, 'archive-dir')));
      assert.doesNotMatch(fs.readFileSync(join(f.state, 'calls'), 'utf8'), /^docker tag /m);
    }
  });
}
