const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, rmSync, existsSync, statSync, symlinkSync, chmodSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');
const root = resolve(__dirname, '../..');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'setup-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(join(root, 'setup.sh'), join(dir, 'setup.sh'));
  const env = { ...process.env,
    'BASH_FUNC_docker%%': '() { printf "%s\\n" "$*" >> calls; }',
    'BASH_FUNC_curl%%': '() { return 22; }',
  };
  // CI exports application settings such as NODE_ENV=test. Each installation
  // fixture owns its configuration; override tests explicitly set f.env later.
  for (const match of readFileSync(join(root, '.env.example'), 'utf8').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)) delete env[match[1]];
  return { dir, env,
    online() {
      copyFileSync(join(dir, 'setup.sh'), join(dir, 'release-setup.sh'));
      copyFileSync(join(root, 'docker-compose.yml'), join(dir, 'release-compose.yml'));
      copyFileSync(join(root, '.env.example'), join(dir, 'release-env'));
      env['BASH_FUNC_curl%%'] = `() { printf '%s\\n' "$*" >> requests; case "$*" in *api.github.com*) echo '{"tag_name":"v2.0.0","draft":false,"prerelease":false,"published_at":"2026-12-01"}';; */setup.sh) cat release-setup.sh;; */docker-compose.yml) cat release-compose.yml;; */.env.example) cat release-env;; *--write-out*) printf '{"status":"healthy","services":{"backend":{"status":"healthy"},"database":{"status":"healthy"},"redis":{"status":"healthy"}}}\\n200';; esac; }`;
    },
    run(args = [], input = '0\n') {
      const r = spawnSync('bash', ['./setup.sh', ...args], { cwd: dir, env, input, encoding: 'utf8', timeout: 10000 });
      assert.ifError(r.error);
      return { ...r, output: r.stdout + r.stderr };
    },
    installed(state = {}) {
      this.online();
      const text = readFileSync(join(root, '.env.example'), 'utf8').replace('BACKUP_RECOVERY_ENVIRONMENT=', 'BACKUP_RECOVERY_ENVIRONMENT=false').replace('DATABASE_PASSWORD=', 'DATABASE_PASSWORD=original-secret').replace('REDIS_PASSWORD=', 'REDIS_PASSWORD=original-redis').replace('JWT_SECRET=', 'JWT_SECRET=original-jwt');
      writeFileSync(join(dir, '.env'), text, { mode: 0o600 });
      copyFileSync(join(root, 'docker-compose.yml'), join(dir, 'docker-compose.yml'));
      copyFileSync(join(root, '.env.example'), join(dir, '.env.example'));
      mkdirSync(join(dir, 'data/backup-storage'), { recursive: true });
      writeFileSync(join(dir, 'data/backup-storage/keep'), 'protected Backup');
      this.docker({ containers: true, tags: { 'blur88/erp2:latest-backend': 'sha256:old-backend', 'blur88/erp2:latest-frontend': 'sha256:old-frontend', 'blur88/erp2:latest-nginx': 'sha256:old-nginx' }, ...state });
    },
    docker(state = {}) {
      writeFileSync(join(dir, 'docker-state.json'), JSON.stringify({ containers: false, installed: '1.0.0', tags: {}, ...state }));
      env['BASH_FUNC_docker%%'] = `() { '${process.execPath}' '${join(root, 'scripts/__tests__/helpers/setup-docker.cjs')}' "$@"; }`;
      env['BASH_FUNC_stat%%'] = '() { if [[ $* == *data/backup-storage* ]]; then echo "1001:1001 700"; elif [[ $* == *" uploads" || $* == *" logs" ]]; then echo "1001:1001 755"; else command stat "$@"; fi; }';
    },
    calls() { return existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''; },
  };
}

test('opening and exiting the menu never installs or updates', t => {
  const f = fixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.output);
  for (const item of ['1 Install', '2 Update', '3 Start', '4 Stop', '5 Restart', '6 Status', '7 Logs', '8 Health', '0 Exit']) assert.ok(r.output.includes(item), r.output);
  assert.doesNotMatch(f.calls(), /pull|build|\bup\b|\bdown\b/);
  assert.equal(existsSync(join(f.dir, '.env')), false);
});

for (const command of ['install', 'update']) {
  test(`${command} refuses an unavailable Release check without changing files or tags`, t => {
    const f = fixture(t);
    const r = f.run([command]);
    assert.notEqual(r.status, 0);
    assert.match(r.output, /Latest Release: Unknown/);
    assert.match(r.output, /Setup script: Update status unknown/);
    assert.doesNotMatch(f.calls(), /pull|\btag\b|\bup\b|\bdown\b/);
    assert.equal(existsSync(join(f.dir, '.env')), false);
  });
}

test('the screen reads the installed Release from the stopped container image', t => {
  const f = fixture(t);
  f.env['BASH_FUNC_docker%%'] = `() { printf '%s\n' "$*" >> calls; case "$*" in 'container inspect --format {{.Image}} erp_backend') echo sha256:stopped;; 'image inspect --format {{json .Config.Env}} sha256:stopped') echo '["APP_VERSION=1.2.3"]';; esac; }`;
  const r = f.run();
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /Installed Release: v1.2.3/);
  assert.doesNotMatch(f.calls(), /image inspect.*latest-backend/);
});

for (const signal of ['.env', 'container', 'data/postgres', 'uploads', 'data/backup-storage']) {
  test(`install refuses existing installation: ${signal}`, t => {
    const f = fixture(t); f.online();
    if (signal === 'container') f.env['BASH_FUNC_docker%%'] = '() { printf "%s\\n" "$*" >> calls; [[ $1 != ps ]] || echo erp_backend; }';
    else if (signal === '.env') writeFileSync(join(f.dir, '.env'), 'KEEP=secret', { mode: 0o600 });
    else { mkdirSync(join(f.dir, signal), { recursive: true }); writeFileSync(join(f.dir, signal, 'keep'), 'protected'); }
    const before = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
    const r = f.run(['install']);
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /existing installation.*Update/i);
    assert.doesNotMatch(f.calls(), /pull|\btag\b|\bup\b|\bdown\b/);
    assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), before);
    if (signal === '.env') assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), 'KEEP=secret');
    else if (signal !== 'container') assert.equal(readFileSync(join(f.dir, signal, 'keep'), 'utf8'), 'protected');
  });
}

test('install from one script creates a private production env and starts checked Release images', t => {
  const f = fixture(t); f.online(); f.docker();
  const r = f.run(['install'], 'https://erp.test\nhttps://erp.test\n\n');
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /deployed successfully/);
  const env = readFileSync(join(f.dir, '.env'), 'utf8');
  assert.match(env, /BACKUP_RECOVERY_ENVIRONMENT=false/);
  assert.match(env, /DATABASE_PASSWORD=[a-f0-9]{128}/);
  assert.match(env, /FRONTEND_URL='https:\/\/erp.test'/);
  assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, 0o600);
  for (const directory of ['uploads', 'logs', 'data/postgres']) assert.equal(statSync(join(f.dir, directory)).mode & 0o777, 0o755, directory);
  assert.doesNotMatch(r.output, new RegExp(env.match(/DATABASE_PASSWORD=(.*)/)[1]));
  assert.doesNotMatch(r.output, /Backups.*unconfigured|BACKUP_AGE_RECIPIENT|BACKUP_STORAGE_DIR/);
  const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  assert.ok(state.up);
  assert.equal(state.tags['blur88/erp2:latest-backend'], 'sha256:checked-backend');
  assert.match(f.calls(), /pull blur88\/erp2:v2.0.0-backend/);
  assert.match(f.calls(), /up -d --no-build --pull never/);
  assert.doesNotMatch(f.calls(), /pull .*latest-|\bdown\b/);
  const checked = readFileSync(join(f.dir, 'config-observations'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(checked.some(c => c.compose === state.up.compose && c.env === state.up.env && c.node === state.up.node));
});

test('update preserves existing credentials, records previous files, and checks health after up', t => {
  const f = fixture(t); f.installed();
  const previous = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
  const r = f.run(['update'], 'y\n');
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /Stop business transactions/);
  assert.match(r.output, /Verified/);
  for (const [name, value] of Object.entries(previous)) assert.equal(readFileSync(join(f.dir, name + '.previous'), 'utf8'), value);
  assert.equal(statSync(join(f.dir, '.env.previous')).mode & 0o777, 0o600);
  const env = readFileSync(join(f.dir, '.env'), 'utf8');
  assert.match(env, /DATABASE_PASSWORD=original-secret/);
  assert.match(env, /REDIS_PASSWORD=original-redis/);
  assert.doesNotMatch(r.output, /original-secret|original-redis|original-jwt/);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.match(f.calls(), /up -d --no-build --pull never/);
  assert.doesNotMatch(f.calls(), /\bdown\b/);
});

test('Update refuses a missing recovery marker before replacing the script or changing the deployment', t => {
  const f = fixture(t); f.installed();
  const env = readFileSync(join(f.dir, '.env'), 'utf8').replace('BACKUP_RECOVERY_ENVIRONMENT=false\n', '');
  writeFileSync(join(f.dir, '.env'), env);
  writeFileSync(join(f.dir, 'release-setup.sh'), readFileSync(join(f.dir, 'release-setup.sh'), 'utf8') + '\n# replacement must not be applied\n');
  const files = Object.fromEntries(['setup.sh', '.env', '.env.example', 'docker-compose.yml'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
  const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /BACKUP_RECOVERY_ENVIRONMENT/);
  for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), content, name);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), state);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
  assert.equal(existsSync(join(f.dir, '.env.previous')), false);
});

for (const [marker, expected] of [['true', /BACKUP_RECOVERY_ENVIRONMENT must be exactly false/], ['invalid-marker-secret', /BACKUP_RECOVERY_ENVIRONMENT/]]) {
  test(`Update refuses recovery marker ${marker === 'true' ? 'true' : 'invalid'} from dotenv`, t => {
    const f = fixture(t); f.installed();
    const before = readFileSync(join(f.dir, '.env'), 'utf8').replace('BACKUP_RECOVERY_ENVIRONMENT=false', `BACKUP_RECOVERY_ENVIRONMENT=${marker}`);
    writeFileSync(join(f.dir, '.env'), before);
    const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, expected);
    assert.doesNotMatch(r.output, /invalid-marker-secret|original-secret|original-redis|original-jwt/);
    assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), before);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, tags);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
  });
}

for (const [scenario, state, input] of [
  ['cancel', {}, 'n\n'], ['tag failure', { failTag: 2 }, 'y\n'],
]) {
  test(`before up: ${scenario} preserves files, image tags and running containers`, t => {
    const f = fixture(t); f.installed(state);
    const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
    const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
    const r = f.run(['update'], input);
    assert.notEqual(r.status, 0, r.output);
    for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), content);
    const after = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    for (const name of Object.keys(tags)) assert.equal(after.tags[name], tags[name], name);
    assert.equal(after.up, undefined);
    assert.doesNotMatch(f.calls(), /\bdown\b|\brestart\b|\bstop\b/);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  });
}

test('after up begins, a startup failure keeps candidate files and previous recovery copies', t => {
  const f = fixture(t); f.installed({ failUp: true });
  writeFileSync(join(f.dir, 'release-env'), readFileSync(join(f.dir, 'release-env'), 'utf8').replace('PORT=3001', 'PORT=3002'));
  const oldEnv = readFileSync(join(f.dir, '.env'), 'utf8');
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /after up began.*No automatic rollback/);
  assert.match(r.output, /BACKUP_RESTORE_RUNBOOK/);
  assert.doesNotMatch(r.output, /deployed successfully/);
  assert.equal(readFileSync(join(f.dir, '.env.previous'), 'utf8'), oldEnv);
  assert.equal(readFileSync(join(f.dir, '.env.example'), 'utf8'), readFileSync(join(f.dir, 'release-env'), 'utf8'));
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags['blur88/erp2:latest-backend'], 'sha256:checked-backend');
  assert.doesNotMatch(f.calls(), /\bdown\b/);
});

test('Install refuses when docker ps cannot inspect existing containers before touching data', t => {
  const f = fixture(t); f.online(); f.docker({ containers: true, failPs: true, tags: { 'blur88/erp2:latest-backend': 'sha256:old-backend' } });
  mkdirSync(join(f.dir, 'data/backup-storage'), { recursive: true });
  writeFileSync(join(f.dir, 'data/backup-storage/keep'), 'protected Backup');
  const script = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
  const storage = statSync(join(f.dir, 'data/backup-storage'));
  const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  const r = f.run(['install']);
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Cannot inspect existing containers/);
  assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), script);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.equal(statSync(join(f.dir, 'data/backup-storage')).ino, storage.ino);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), state);
  assert.equal(existsSync(join(f.dir, '.env')), false);
  assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
});

test('Update refuses when candidate Compose cannot be resolved before changing protected state', t => {
  const f = fixture(t); f.installed({ failConfigResolve: true });
  const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml', 'setup.sh'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
  const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Cannot resolve candidate configuration/);
  for (const [name, contents] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), contents, name);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), state);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
});

test('Update refuses a target setup.sh that fails bash -n before replacing the active script', t => {
  const f = fixture(t); f.installed();
  writeFileSync(join(f.dir, 'release-setup.sh'), '#!/usr/bin/env bash\nif then\n');
  const active = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml', 'setup.sh'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
  const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Target setup\.sh failed bash -n/);
  for (const [name, contents] of Object.entries(active)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), contents, name);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, tags);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
});

test('Update refuses when existing .env permissions cannot be inspected', t => {
  const f = fixture(t); f.installed();
  f.env['BASH_FUNC_stat%%'] = '() { if [[ $* == *".env"* ]]; then return 1; elif [[ $* == *data/backup-storage* ]]; then echo "1001:1001 700"; else command stat "$@"; fi; }';
  const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml', 'setup.sh'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
  const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Cannot inspect \.env permissions/);
  for (const [name, contents] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), contents, name);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, tags);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
});

for (const [name, state, diagnostic] of [
  ['pulled application image inspection', { failAppImageInspect: true }, /Cannot inspect Release image: backend/],
  ['backend APP_VERSION read', { failAppVersionRead: true }, /Cannot read backend APP_VERSION/],
]) {
  test(`Update refuses failed ${name} checks without changing active deployment state`, t => {
    const f = fixture(t); f.installed(state);
    const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml'].map(file => [file, readFileSync(join(f.dir, file), 'utf8')]));
    const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, diagnostic);
    for (const [file, contents] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, file), 'utf8'), contents, file);
    const after = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    for (const name of Object.keys(tags)) if (name.startsWith('blur88/erp2:latest-')) assert.equal(after.tags[name], tags[name], name);
    assert.equal(after.containers, true);
    assert.equal(after.up, undefined);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
  });
}

for (const service of ['postgres', 'redis']) {
  test(`Install refuses candidate Compose without ${service} image before retagging or starting`, t => {
    const f = fixture(t); f.online();
    f.docker({ missingComposeImage: service, tags: {
      'blur88/erp2:latest-backend': 'sha256:old-backend',
      'blur88/erp2:latest-frontend': 'sha256:old-frontend',
      'blur88/erp2:latest-nginx': 'sha256:old-nginx',
    } });
    const script = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
    const r = f.run(['install'], '\n\n\n\n\n\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, new RegExp(`Missing ${service} image in candidate Compose`));
    assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), script);
    assert.equal(existsSync(join(f.dir, '.env')), false);
    const after = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    for (const [name, image] of Object.entries({
      'blur88/erp2:latest-backend': 'sha256:old-backend',
      'blur88/erp2:latest-frontend': 'sha256:old-frontend',
      'blur88/erp2:latest-nginx': 'sha256:old-nginx',
    })) assert.equal(after.tags[name], image, name);
    assert.equal(after.containers, false);
    assert.equal(after.up, undefined);
    assert.match(f.calls(), /pull blur88\/erp2:v2\.0\.0-backend/);
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
  });
}

for (const image of ['postgres:19.0-alpine3.24', 'redis:8.6.8-alpine3.23']) {
  test(`Update refuses failed ${image.split(':')[0]} image pull before changing active deployment state`, t => {
    const f = fixture(t); f.installed({ failPullImage: image });
    const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml'].map(file => [file, readFileSync(join(f.dir, file), 'utf8')]));
    const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, new RegExp(`Cannot pull ${image.split(':')[0]}`));
    for (const [file, contents] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, file), 'utf8'), contents, file);
    const after = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    for (const name of Object.keys(tags)) if (name.startsWith('blur88/erp2:latest-')) assert.equal(after.tags[name], tags[name], name);
    assert.equal(after.containers, true);
    assert.equal(after.up, undefined);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
  });
}

test('Install refuses invalid Backup storage after preparation warnings without changing the path', t => {
  const f = fixture(t); f.online(); f.docker({ tags: {
    'blur88/erp2:latest-backend': 'sha256:old-backend',
    'blur88/erp2:latest-frontend': 'sha256:old-frontend',
    'blur88/erp2:latest-nginx': 'sha256:old-nginx',
  } });
  mkdirSync(join(f.dir, 'data/backup-storage'), { recursive: true });
  const before = statSync(join(f.dir, 'data/backup-storage'));
  f.env['BASH_FUNC_stat%%'] = '() { if [[ $* == *data/backup-storage* ]]; then echo "0:0 755"; else command stat "$@"; fi; }';
  f.env['BASH_FUNC_sudo%%'] = '() { return 1; }';
  const r = f.run(['install'], '\n\n\n\n\n\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Cannot set Backup storage owner|Cannot set Backup storage mode/);
  assert.match(r.output, /Backup storage requires owner 1001:1001 and mode 0700/);
  assert.equal(existsSync(join(f.dir, '.env')), false);
  assert.equal(statSync(join(f.dir, 'data/backup-storage')).ino, before.ino);
  assert.equal(statSync(join(f.dir, 'data/backup-storage')).mode, before.mode);
  const after = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  for (const [name, image] of Object.entries({
    'blur88/erp2:latest-backend': 'sha256:old-backend',
    'blur88/erp2:latest-frontend': 'sha256:old-frontend',
    'blur88/erp2:latest-nginx': 'sha256:old-nginx',
  })) assert.equal(after.tags[name], image, name);
  assert.equal(after.up, undefined);
  assert.match(f.calls(), /pull blur88\/erp2:v2\.0\.0-backend/);
  assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
});

test('Update refuses when current application image IDs cannot be recorded', t => {
  const f = fixture(t); f.installed({ failImageLs: 'blur88/erp2:latest-backend' });
  const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml', 'setup.sh'].map(file => [file, readFileSync(join(f.dir, file), 'utf8')]));
  const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Cannot record current image: backend/);
  for (const [file, contents] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, file), 'utf8'), contents, file);
  const after = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  for (const name of Object.keys(tags)) if (name.startsWith('blur88/erp2:latest-')) assert.equal(after.tags[name], tags[name], name);
  assert.equal(after.containers, true);
  assert.equal(after.up, undefined);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
});

test('a failed pre-up restoration retains the unrestored credential copy and gives recovery instructions', t => {
  const f = fixture(t); f.installed();
  writeFileSync(join(f.dir, 'release-env'), readFileSync(join(f.dir, 'release-env'), 'utf8') + '\nRECOVERY_TEST_SETTING=candidate\n');
  const originalEnv = readFileSync(join(f.dir, '.env'), 'utf8');
  const beforeState = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  f.env['BASH_FUNC_chmod%%'] = '() { if [[ $1 == 600 && $2 == .env ]]; then return 1; fi; command chmod "$@"; }';
  f.env['BASH_FUNC_mv%%'] = '() { if [[ ${3##*/} == original-.env && $4 == .env ]]; then return 1; fi; command mv "$@"; }';
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Restoration failed\. Recovery files retained at/);
  assert.match(r.output, /Do not start services; follow docs\/deployment\/BACKUP_RESTORE_RUNBOOK\.md/);
  assert.doesNotMatch(r.output, /deployed successfully|original-secret|original-redis|original-jwt|candidate-only-secret/);
  const stage = r.output.match(/Recovery files retained at (.+?)\. Do not start services/);
  assert.ok(stage, r.output);
  const staging = resolve(f.dir, stage[1]);
  assert.equal(existsSync(staging), true);
  assert.equal(readFileSync(join(staging, 'original-.env'), 'utf8'), originalEnv);
  assert.equal(statSync(join(staging, 'original-.env')).mode & 0o777, 0o600);
  assert.equal(existsSync(join(staging, 'original-docker-compose.yml')), false);
  assert.equal(existsSync(join(staging, 'original-.env.example')), false);
  assert.equal(readFileSync(join(f.dir, 'docker-compose.yml'), 'utf8'), readFileSync(join(root, 'docker-compose.yml'), 'utf8'));
  assert.equal(readFileSync(join(f.dir, '.env.example'), 'utf8'), readFileSync(join(root, '.env.example'), 'utf8'));
  const activeEnv = readFileSync(join(f.dir, '.env'), 'utf8');
  assert.match(activeEnv, /RECOVERY_TEST_SETTING=candidate/);
  assert.match(activeEnv, /DATABASE_PASSWORD=original-secret/);
  assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, 0o600);
  const afterState = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  for (const [name, image] of Object.entries(beforeState.tags)) {
    if (name.startsWith('blur88/erp2:latest-')) assert.equal(afterState.tags[name], image, name);
  }
  assert.equal(afterState.containers, true);
  assert.equal(afterState.up, undefined);
  assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  assert.doesNotMatch(f.calls(), /compose .*\bup\b|\bstart\b|\brestart\b/);
});

for (const [name, state, diagnostic] of [
  ['missing application image', { missingImage: true }, /Missing Release image/],
  ['APP_VERSION mismatch', { imageVersion: '9.0.0' }, /APP_VERSION/],
  ['Postgres major change', { postgres: '180000' }, /Postgres major version changes/],
  ['unknown Postgres version', { noPostgres: true }, /Cannot determine Postgres/],
]) {
  test(`${name} stops Update without changing protected resources`, t => {
    const f = fixture(t); f.installed(state);
    const before = readFileSync(join(f.dir, '.env'), 'utf8');
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, diagnostic);
    assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), before);
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
  });
}

for (const [variable, value] of [['NODE_ENV', 'development'], ['BACKUP_RECOVERY_ENVIRONMENT', 'true']]) {
  test(`exported ${variable} overrides dotenv and refuses deployment`, t => {
    const f = fixture(t); f.installed(); f.env[variable] = value;
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, new RegExp(variable + ' must be exactly'));
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b|\bpull\b/);
  });
}

test('Update refuses a dev dotenv with corrective instructions', t => {
  const f = fixture(t); f.installed();
  const dev = readFileSync(join(f.dir, '.env'), 'utf8').replace('NODE_ENV=production', 'NODE_ENV=development');
  writeFileSync(join(f.dir, '.env'), dev);
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /NODE_ENV must be exactly production.*maintain.sh/);
  assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), dev);
  assert.doesNotMatch(f.calls(), /\bup\b|\btag\b|\bpull\b|\bdown\b/);
});

test('dotenv merge keeps quoted and multiline credentials literally and never executes them', t => {
  const f = fixture(t); f.installed();
  const raw = String.raw`DATABASE_PASSWORD='kept $dollar # hash "double" \'quote\''` + '\n';
  const multiline = 'JWT_SECRET="kept\nsecond line with `touch SHOULD_NOT_EXIST` $(touch ALSO_NOT_EXIST)"';
  const env = readFileSync(join(f.dir, '.env'), 'utf8').replace('DATABASE_PASSWORD=original-secret\n', raw).replace('JWT_SECRET=original-jwt', multiline);
  writeFileSync(join(f.dir, '.env'), env);
  const r = f.run(['update'], 'y\n');
  assert.equal(r.status, 0, r.output);
  const result = readFileSync(join(f.dir, '.env'), 'utf8');
  assert.ok(result.includes(raw)); assert.ok(result.includes(multiline));
  assert.equal(existsSync(join(f.dir, 'SHOULD_NOT_EXIST')), false);
  assert.equal(existsSync(join(f.dir, 'ALSO_NOT_EXIST')), false);
  assert.doesNotMatch(r.output, /second line|kept \$dollar/);
});

for (const [name, invalid, diagnostic] of [
  ['malformed assignment', 'BROKEN LINE\n', /Malformed existing dotenv assignment/],
  ['duplicate setting', 'DATABASE_PASSWORD=duplicate-secret\n', /Duplicate setting: DATABASE_PASSWORD/],
  ['trailing syntax after a quoted value', "DATABASE_PASSWORD='trailing-secret' extra\n", /Incompatible dotenv syntax for DATABASE_PASSWORD/],
  ['unterminated quoted setting', "DATABASE_PASSWORD='unterminated-secret\n", /Unterminated quoted setting: DATABASE_PASSWORD/],
]) {
  test(`Update refuses ${name} without changing protected state or printing values`, t => {
    const f = fixture(t); f.installed();
    const originalEnv = readFileSync(join(f.dir, '.env'), 'utf8');
    const invalidEnv = name === 'malformed assignment' || name === 'duplicate setting' ? originalEnv + invalid :
      originalEnv.replace('DATABASE_PASSWORD=original-secret\n', invalid);
    writeFileSync(join(f.dir, '.env'), invalidEnv);
    const active = Object.fromEntries(['setup.sh', '.env', '.env.example', 'docker-compose.yml'].map(file => [file, readFileSync(join(f.dir, file), 'utf8')]));
    const beforeState = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, diagnostic);
    assert.doesNotMatch(r.output, /original-secret|original-redis|original-jwt|duplicate-secret|trailing-secret|unterminated-secret/);
    for (const [file, contents] of Object.entries(active)) assert.equal(readFileSync(join(f.dir, file), 'utf8'), contents, file);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), beforeState);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    assert.equal(existsSync(join(f.dir, '.env.previous')), false);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b|\bstart\b|\bstop\b|\brestart\b/);
  });
}

for (const remove of [false, true]) {
  test(`settings missing from template are listed by name and ${remove ? 'removed on yes' : 'kept by default'}`, t => {
    const f = fixture(t); f.installed();
    writeFileSync(join(f.dir, '.env'), readFileSync(join(f.dir, '.env'), 'utf8') + '\nLEGACY=do-not-print\nBACKUP_AGE_RECIPIENT=retired-recipient\nBACKUP_STORAGE_DIR=/retired/storage\n');
    const r = f.run(['update'], `${remove ? 'y' : ''}\ny\n`);
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /Settings not present in the Release template:\n  LEGACY/);
    assert.match(r.output, /BACKUP_AGE_RECIPIENT/);
    assert.match(r.output, /BACKUP_STORAGE_DIR/);
    assert.doesNotMatch(r.output, /retired-recipient|\/retired\/storage/);
    for (const name of ['BACKUP_AGE_RECIPIENT', 'BACKUP_STORAGE_DIR']) {
      assert.equal(readFileSync(join(f.dir, '.env'), 'utf8').includes(`${name}=`), !remove);
    }
    assert.match(r.output, /Remove all listed settings\? \[y\/N\]:/);
    assert.doesNotMatch(r.output, /do-not-print/);
    assert.equal(readFileSync(join(f.dir, '.env'), 'utf8').includes('LEGACY=do-not-print'), !remove);
  });
}

test('new settings use their template defaults, generate markers or ask markers', t => {
  const f = fixture(t); f.installed();
  writeFileSync(join(f.dir, 'release-env'), readFileSync(join(f.dir, 'release-env'), 'utf8') + '\nOPTIONAL=\nNEW_DEFAULT=value\n# setup: generate\nNEW_SECRET=\n# setup: ask\nNEW_INPUT=default\n');
  const r = f.run(['update'], 'entered $literal\ny\n');
  assert.equal(r.status, 0, r.output);
  const env = readFileSync(join(f.dir, '.env'), 'utf8');
  assert.match(env, /^OPTIONAL=$/m);
  assert.match(env, /^NEW_DEFAULT=value$/m);
  assert.match(env, /^NEW_SECRET=[a-f0-9]{128}$/m);
  assert.match(env, /^NEW_INPUT='entered \$literal'$/m);
  assert.doesNotMatch(r.output, /entered \$literal/);
});

for (const marker of ['# setup: execute', '#setup: ask', '# setup: ask\n# comment']) {
  test(`unknown or malformed template marker ${JSON.stringify(marker)} refuses install`, t => {
    const f = fixture(t); f.online(); f.docker();
    writeFileSync(join(f.dir, 'release-env'), marker + '\nSOME_SETTING=\n');
    const r = f.run(['install']);
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /setup marker|Setup marker/i);
    assert.equal(existsSync(join(f.dir, '.env')), false);
    assert.doesNotMatch(f.calls(), /\bup\b|\btag\b/);
  });
}

for (const [name, suffix, diagnostic] of [
  ['duplicate marker', '# setup: ask\n# setup: generate\nNEW_SETTING=value\n', /Malformed setup marker/],
  ['duplicate setting', 'PORT=3002\n', /Duplicate template setting: PORT/],
  ['malformed line', 'MALFORMED TEMPLATE LINE\n', /Malformed Release template setting/],
  ['trailing marker', '# setup: ask\n', /Setup marker must be directly above a setting/],
  ['misplaced marker', '# setup: ask\n# intervening comment\nNEW_SETTING=value\n', /Setup marker must be directly above a setting/],
]) {
  test(`Update refuses ${name} in the Release template and preserves the installation`, t => {
    const f = fixture(t); f.installed();
    const active = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml', 'setup.sh'].map(file => [file, readFileSync(join(f.dir, file), 'utf8')]));
    const beforeState = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    writeFileSync(join(f.dir, 'release-env'), readFileSync(join(f.dir, 'release-env'), 'utf8') + suffix);
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, diagnostic);
    for (const [file, contents] of Object.entries(active)) assert.equal(readFileSync(join(f.dir, file), 'utf8'), contents, file);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), beforeState);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    assert.equal(existsSync(join(f.dir, '.env.previous')), false);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b|\bstart\b|\bstop\b|\brestart\b/);
  });
}

test('an incompatible existing value stops and names the setting without its value', t => {
  const f = fixture(t); f.installed();
  const env = readFileSync(join(f.dir, '.env'), 'utf8').replace('DATABASE_LOGGING=false', 'DATABASE_LOGGING=incompatible-secret');
  writeFileSync(join(f.dir, '.env'), env);
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /DATABASE_LOGGING/);
  assert.doesNotMatch(r.output, /incompatible-secret/);
  assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), env);
  assert.doesNotMatch(f.calls(), /\bup\b|\btag\b/);
});

test('Update cancellation preserves the active .env mode after approving the deferred chmod', t => {
  const f = fixture(t); f.installed(); chmodSync(join(f.dir, '.env'), 0o644);
  const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
  const beforeDocker = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  const activeTags = Object.fromEntries(Object.entries(beforeDocker.tags).filter(([name]) => name.startsWith('blur88/erp2:latest-')));
  const r = f.run(['update'], 'y\nn\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Update cancelled; active configuration and containers are unchanged/);
  for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), content);
  assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, 0o644);
  const after = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  assert.equal(after.containers, beforeDocker.containers);
  for (const [name, image] of Object.entries(activeTags)) assert.equal(after.tags[name], image, name);
  assert.equal(after.up, beforeDocker.up);
  assert.doesNotMatch(f.calls(), /\bdown\b|\brestart\b|\bstop\b/);
});

for (const approve of [false, true]) {
  test(`loose env permissions are ${approve ? 'tightened only after confirmation' : 'kept when confirmation is declined'}`, t => {
    const f = fixture(t); f.installed(); chmodSync(join(f.dir, '.env'), 0o644);
    const r = f.run(['update'], `${approve ? 'y' : 'n'}\ny\n`);
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /current mode.*644.*recommended.*600/i);
    if (!approve) assert.match(r.output, /WARNING.*permissions/);
    assert.equal(statSync(join(f.dir, '.env')).mode & 0o777, approve ? 0o600 : 0o644);
    assert.match(readFileSync(join(f.dir, '.env'), 'utf8'), /DATABASE_PASSWORD=original-secret/);
  });
}

for (const action of ['install', 'update']) {
  test(`${action} replaces the script once and restarts pinned to one Release`, t => {
    const f = fixture(t);
    if (action === 'update') f.installed(); else { f.online(); f.docker(); }
    const released = readFileSync(join(f.dir, 'release-setup.sh'), 'utf8') + '\nprintf "executed\\n" >> script-executions\n';
    writeFileSync(join(f.dir, 'release-setup.sh'), released);
    const r = f.run([action], action === 'install' ? '\n\n\n\n\n\n' : 'y\n');
    assert.equal(r.status, 0, r.output);
    assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), released);
    assert.equal(readFileSync(join(f.dir, 'script-executions'), 'utf8'), 'executed\n');
    const requests = readFileSync(join(f.dir, 'requests'), 'utf8');
    assert.equal(requests.split('\n').filter(s => s.includes('/releases/latest')).length, 1);
    assert.match(requests, /releases\/tags\/v2.0.0/);
    assert.doesNotMatch(requests, /\/v(?!2\.0\.0)/);
  });
}

test('an explicit Update target with a script checksum mismatch stops without replacing it', t => {
  const f = fixture(t); f.installed();
  writeFileSync(join(f.dir, 'release-setup.sh'), readFileSync(join(f.dir, 'release-setup.sh'), 'utf8') + '\n# changed\n');
  const before = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
  const r = f.run(['update', 'v2.0.0'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /checksum.*match/i);
  assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), before);
  assert.doesNotMatch(f.calls(), /\bup\b|\btag\b/);
  assert.doesNotMatch(readFileSync(join(f.dir, 'requests'), 'utf8'), /releases\/latest/);
});

for (const [installed, diagnostic, ok] of [['2.0.0', /Already up to date/, true], ['3.0.0', /Downgrade refused/, false]]) {
  test(`explicit target v2.0.0 compared with installed ${installed}`, t => {
    const f = fixture(t); f.installed({ installed });
    const before = readFileSync(join(f.dir, '.env'), 'utf8');
    const r = f.run(['update', 'v2.0.0'], 'y\n');
    assert.equal(r.status === 0, ok, r.output);
    assert.match(r.output, diagnostic);
    assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), before);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b/);
  });
}

for (const target of ['main', 'v1.2', 'v99.0.0']) {
  test(`invalid or unpublished target ${target} cannot deploy`, t => {
    const f = fixture(t); f.installed();
    const r = f.run(['update', target], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /Unknown|Invalid target/);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b/);
  });
}

for (const command of ['start', 'stop', 'restart', 'status', 'logs', 'health']) {
  test(`offline ${command} uses only local files and images`, t => {
    const f = fixture(t); f.installed();
    f.env['BASH_FUNC_curl%%'] = `() { if [[ $* == *--write-out* ]]; then printf '{"status":"healthy","services":{"backend":{"status":"healthy"},"database":{"status":"healthy"},"redis":{"status":"healthy"}}}\\n200'; else echo 'curl: (22) HTTP 403 rate limit' >&2; return 22; fi; }`;
    const r = f.run([command]);
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /Latest Release: Unknown/);
    assert.match(r.output, /403 rate limit/);
    assert.doesNotMatch(f.calls(), /(?:^|\n)pull | compose .*\bpull | --build(?: |$)|(?:^|\n)build /);
    if (command === 'start') assert.match(f.calls(), /up -d --no-build --pull never/);
  });
}

for (const action of ['install', 'update']) {
  test(`${action} stops on a checksum mismatch after the one permitted restart`, t => {
    const f = fixture(t);
    if (action === 'update') f.installed(); else { f.online(); f.docker(); }
    writeFileSync(join(f.dir, 'release-setup.sh'), readFileSync(join(f.dir, 'release-setup.sh'), 'utf8') + '\n# first target\n');
    f.env['BASH_FUNC_curl%%'] = f.env['BASH_FUNC_curl%%'].replace('cat release-setup.sh', 'cat release-setup.sh; if [[ -n ${_ERP2_SETUP_REEXEC:-} ]]; then echo "# changed after restart"; fi');
    const r = f.run([action], '\n\n\n\n\n\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /checksum does not match/);
    assert.equal((r.output.match(/restarting /g) || []).length, 1);
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b/);
    assert.ok(readFileSync(join(f.dir, 'setup.sh'), 'utf8').endsWith('# first target\n'));
  });
}

for (const action of ['install', 'update']) {
  test(`a newer latest Release after ${action} target selection cannot change any Release artifact`, t => {
    const f = fixture(t); if (action === 'update') f.installed(); else { f.online(); f.docker(); }
    writeFileSync(join(f.dir, 'release-setup.sh'), readFileSync(join(f.dir, 'release-setup.sh'), 'utf8') + '\n# target change\n');
    f.env['BASH_FUNC_curl%%'] = f.env['BASH_FUNC_curl%%'].replace('*api.github.com*)', '*api.github.com*) if [[ $* == */latest && -f selected-once ]]; then echo \'{"tag_name":"v3.0.0","draft":false,"prerelease":false,"published_at":"2026-12-02"}\'; return; fi; touch selected-once;');
    const r = f.run([action], action === 'update' ? 'y\n' : '\n\n\n\n\n\n');
    assert.equal(r.status, 0, r.output);
    const requests = readFileSync(join(f.dir, 'requests'), 'utf8');
    assert.equal((requests.match(/releases\/latest/g) || []).length, 1);
    for (const artifact of ['setup.sh', 'docker-compose.yml', '.env.example']) assert.ok(requests.includes('/v2.0.0/' + artifact), requests);
    assert.doesNotMatch(requests, /\/v3\.0\.0/);
    assert.doesNotMatch(f.calls(), /v3\.0\.0/);
    for (const service of ['backend', 'frontend', 'nginx']) assert.ok(f.calls().includes('pull blur88/erp2:v2.0.0-' + service));
  });
}

for (const path of ['data', 'data/backup-storage']) {
  test(`Update refuses a symlink at ${path} without touching its target`, t => {
    const f = fixture(t); f.installed();
    mkdirSync(join(f.dir, 'outside')); writeFileSync(join(f.dir, 'outside/keep'), 'protected');
    rmSync(join(f.dir, path), { recursive: true, force: true });
    symlinkSync(path === 'data' ? 'outside' : '../outside', join(f.dir, path));
    const before = readFileSync(join(f.dir, '.env'), 'utf8');
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /symlink/);
    assert.equal(readFileSync(join(f.dir, 'outside/keep'), 'utf8'), 'protected');
    assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), before);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b/);
  });
}

test('a failure replacing the last file restores all earlier files and tags before up', t => {
  const f = fixture(t); f.installed();
  const before = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml'].map(name => [name, readFileSync(join(f.dir, name), 'utf8')]));
  writeFileSync(join(f.dir, 'release-env'), before['.env.example'].replace('PORT=3001', 'PORT=3002'));
  f.env['BASH_FUNC_mv%%'] = '() { if [[ $* == *"/.env .env" && ! -f failed-move ]]; then touch failed-move; return 1; fi; command mv "$@"; }';
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  for (const [name, content] of Object.entries(before)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), content);
  const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  assert.equal(state.tags['blur88/erp2:latest-backend'], 'sha256:old-backend');
  assert.equal(state.up, undefined);
  assert.doesNotMatch(f.calls(), /\bdown\b/);
});

test('unhealthy operational health never reports success or automatically rolls back', t => {
  const f = fixture(t); f.installed();
  f.env['BASH_FUNC_curl%%'] = f.env['BASH_FUNC_curl%%'].replace('"redis":{"status":"healthy"}', '"redis":{"status":"unhealthy"}');
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /redis=unhealthy/);
  assert.match(r.output, /No automatic rollback/);
  assert.doesNotMatch(r.output, /deployed successfully/);
  assert.ok(existsSync(join(f.dir, '.env.previous')));
  assert.doesNotMatch(f.calls(), /\bdown\b/);
});

for (const choice of ['1', '2']) {
  test(`offline menu choice ${choice} refuses Install or Update`, t => {
    const f = fixture(t);
    const r = f.run([], choice + '\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /Install and Update require a published Release/);
    assert.doesNotMatch(f.calls(), /\bup\b|\btag\b|\bpull\b/);
    assert.equal(existsSync(join(f.dir, '.env')), false);
  });
}

test('a failed first install restores originally absent files and moving image tags', t => {
  const f = fixture(t); f.online(); f.docker({ failTag: 2 });
  const r = f.run(['install'], '\n\n\n');
  assert.notEqual(r.status, 0, r.output);
  for (const name of ['.env', '.env.example', 'docker-compose.yml']) assert.equal(existsSync(join(f.dir, name)), false);
  const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
  assert.equal(Object.keys(state.tags).filter(n => n.includes(':latest-')).length, 0);
  assert.equal(state.up, undefined);
  assert.doesNotMatch(f.calls(), /\bdown\b/);
});

test('a dev refusal leaves setup.sh unchanged even when the Release contains a script update', t => {
  const f = fixture(t); f.installed(); f.env.NODE_ENV = 'development';
  writeFileSync(join(f.dir, 'release-setup.sh'), readFileSync(join(f.dir, 'release-setup.sh'), 'utf8') + '\n# new script\n');
  const before = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
  const r = f.run(['update'], 'y\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /NODE_ENV must be exactly production/);
  assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), before);
});

for (const condition of ['missing', 'not-directory', 'stat-failure', 'wrong-owner', 'wrong-mode', 'config-failure']) {
  test(`Update guard ${condition} preserves active files, tags, containers and Backup contents`, t => {
    const f = fixture(t); f.installed({ failConfig: condition === 'config-failure' });
    if (condition === 'missing' || condition === 'not-directory') {
      rmSync(join(f.dir, 'data/backup-storage'), { recursive: true });
      if (condition === 'not-directory') writeFileSync(join(f.dir, 'data/backup-storage'), 'protected Backup');
    }
    if (['stat-failure', 'wrong-owner', 'wrong-mode'].includes(condition)) {
      const response = condition === 'stat-failure' ? 'return 1' : `echo '${condition === 'wrong-owner' ? '0:0 700' : '1001:1001 755'}'`;
      f.env['BASH_FUNC_stat%%'] = `() { if [[ $* == *data/backup-storage* ]]; then ${response}; else command stat "$@"; fi; }`;
    }
    const files = Object.fromEntries(['.env', '.env.example', 'docker-compose.yml'].map(n => [n, readFileSync(join(f.dir, n), 'utf8')]));
    const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, condition === 'config-failure' ? /Candidate configuration is incompatible/ : condition === 'stat-failure' ? /Cannot inspect Backup storage/ : condition.startsWith('wrong-') ? /owner 1001:1001 and mode 0700/ : /Backup storage must be a real directory/);
    for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(f.dir, name), 'utf8'), text);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, tags);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b|\bstop\b|\brestart\b/);
    if (condition === 'not-directory') assert.equal(readFileSync(join(f.dir, 'data/backup-storage'), 'utf8'), 'protected Backup');
    else if (condition !== 'missing') assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
  });
}

for (const condition of ['logs-symlink', 'logs-file', 'mkdir-failure', 'metadata-failure', 'no-sudo', 'owner-failure', 'mode-failure', 'metadata-not-fixed']) {
  test(`Install application storage guard ${condition} protects files and refuses startup`, t => {
    const f = fixture(t); f.online(); f.docker();
    mkdirSync(join(f.dir, 'outside')); writeFileSync(join(f.dir, 'outside/keep'), 'protected');
    if (condition === 'logs-symlink') symlinkSync('outside', join(f.dir, 'logs'));
    if (condition === 'logs-file') writeFileSync(join(f.dir, 'logs'), 'protected');
    if (condition === 'mkdir-failure') f.env['BASH_FUNC_mkdir%%'] = '() { [[ $* != *"-- uploads" ]] || return 1; command mkdir "$@"; }';
    if (['metadata-failure', 'no-sudo', 'owner-failure', 'mode-failure', 'metadata-not-fixed'].includes(condition)) {
      const stat = condition === 'metadata-failure' ? 'return 1' : 'echo "1000:1000 700"';
      f.env['BASH_FUNC_stat%%'] = f.env['BASH_FUNC_stat%%'].replace('echo "1001:1001 755"', stat);
    }
    if (condition === 'no-sudo') f.env['BASH_FUNC_command%%'] = '() { [[ $* != "-v sudo" ]] || return 1; builtin command "$@"; }';
    f.env['BASH_FUNC_sudo%%'] = `() { printf '%s\\n' "$*" >> privileged; ${condition === 'owner-failure' ? 'return 1' : condition === 'mode-failure' ? '[[ $1 != chmod ]]' : ':'}; }`;
    const r = f.run(['install'], '\n\n\n');
    assert.notEqual(r.status, 0, r.output);
    const expected = { 'logs-symlink': /Refusing symlink: logs/, 'logs-file': /Not a directory: logs/, 'mkdir-failure': /Cannot create uploads/, 'metadata-failure': /Cannot inspect uploads/, 'no-sudo': /sudo is unavailable/, 'owner-failure': /Cannot set uploads owner/, 'mode-failure': /Cannot set uploads mode/, 'metadata-not-fixed': /Invalid owner or mode on prepared uploads/ };
    assert.match(r.output, expected[condition]);
    assert.equal(readFileSync(join(f.dir, 'outside/keep'), 'utf8'), 'protected');
    if (condition === 'logs-file') assert.equal(readFileSync(join(f.dir, 'logs'), 'utf8'), 'protected');
    assert.equal(existsSync(join(f.dir, '.env')), false);
    assert.doesNotMatch(f.calls(), /\bup\b|\btag\b|\bdown\b/);
    if (['logs-symlink', 'logs-file', 'mkdir-failure', 'metadata-failure', 'no-sudo'].includes(condition)) assert.equal(existsSync(join(f.dir, 'privileged')), false);
  });
}

for (const setting of ['DATABASE_LOGGING', 'DATABASE_SSL', 'CSP_REPORT_ONLY']) {
  test(`Update rejects invalid boolean format for ${setting} without exposing the value`, t => {
    const f = fixture(t); f.installed();
    const secret = 'invalid-boolean-secret';
    const before = readFileSync(join(f.dir, '.env'), 'utf8').replace(`${setting}=false`, `${setting}=${secret}`);
    writeFileSync(join(f.dir, '.env'), before);
    const active = Object.fromEntries(['setup.sh', '.env', '.env.example', 'docker-compose.yml'].map(file => [file, readFileSync(join(f.dir, file), 'utf8')]));
    const beforeState = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, new RegExp(`Incompatible setting.*${setting}`));
    assert.doesNotMatch(r.output, new RegExp(`${secret}|original-secret|original-redis|original-jwt`));
    for (const [file, contents] of Object.entries(active)) assert.equal(readFileSync(join(f.dir, file), 'utf8'), contents, file);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), beforeState);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    assert.equal(existsSync(join(f.dir, '.env.previous')), false);
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b|\bstart\b|\bstop\b|\brestart\b/);
  });
}

for (const setting of ['PORT', 'DATABASE_PORT', 'REDIS_PORT']) {
  test(`Update rejects nonnumeric ${setting} format without exposing the value`, t => {
    const f = fixture(t); f.installed();
    const defaults = { PORT: '3001', DATABASE_PORT: '5432', REDIS_PORT: '6379' };
    const secret = 'not-a-port-secret';
    const before = readFileSync(join(f.dir, '.env'), 'utf8').replace(`${setting}=${defaults[setting]}`, `${setting}=${secret}`);
    writeFileSync(join(f.dir, '.env'), before);
    const active = Object.fromEntries(['setup.sh', '.env', '.env.example', 'docker-compose.yml'].map(file => [file, readFileSync(join(f.dir, file), 'utf8')]));
    const beforeState = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, new RegExp(`Incompatible setting.*${setting}`));
    assert.doesNotMatch(r.output, new RegExp(`${secret}|original-secret|original-redis|original-jwt`));
    for (const [file, contents] of Object.entries(active)) assert.equal(readFileSync(join(f.dir, file), 'utf8'), contents, file);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), beforeState);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    assert.equal(existsSync(join(f.dir, '.env.previous')), false);
    assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b|\bstart\b|\bstop\b|\brestart\b/);
  });
}

test('successful exported overrides are identical in candidate checks and actual up', t => {
  const f = fixture(t); f.installed();
  writeFileSync(join(f.dir, '.env'), readFileSync(join(f.dir, '.env'), 'utf8').replace('NODE_ENV=production', 'NODE_ENV=development').replace('BACKUP_RECOVERY_ENVIRONMENT=false', 'BACKUP_RECOVERY_ENVIRONMENT=true'));
  f.env.NODE_ENV = 'production'; f.env.BACKUP_RECOVERY_ENVIRONMENT = 'false';
  const r = f.run(['update'], 'y\n');
  assert.equal(r.status, 0, r.output);
  const up = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).up;
  assert.equal(up.node, 'production');
  assert.match(up.env, /NODE_ENV=development/);
  assert.match(up.env, /BACKUP_RECOVERY_ENVIRONMENT=true/);
  const checked = readFileSync(join(f.dir, 'config-observations'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(checked.some(c => c.node === up.node && c.env === up.env && c.compose === up.compose));
});

test('Install refuses an unpreparable Postgres mount parent before retagging or startup', t => {
  const f = fixture(t); f.online(); f.docker();
  f.env['BASH_FUNC_chmod%%'] = '() { [[ $* != "0755 data/postgres" ]] || return 1; command chmod "$@"; }';
  const r = f.run(['install'], '\n\n\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Cannot prepare Postgres parent directory permissions/);
  assert.equal(existsSync(join(f.dir, '.env')), false);
  assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
});

test('Install refuses a symlinked Postgres parent without changing its target', t => {
  const f = fixture(t); f.online(); f.docker();
  mkdirSync(join(f.dir, 'data')); mkdirSync(join(f.dir, 'outside'), { mode: 0o700 });
  writeFileSync(join(f.dir, 'outside/keep'), 'protected');
  symlinkSync('../outside', join(f.dir, 'data/postgres'));
  const r = f.run(['install'], '\n\n\n');
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /symlink.*Update/);
  assert.equal(readFileSync(join(f.dir, 'outside/keep'), 'utf8'), 'protected');
  assert.equal(statSync(join(f.dir, 'outside')).mode & 0o777, 0o700);
  assert.doesNotMatch(f.calls(), /\btag\b|\bup\b|\bdown\b/);
});

for (const inspection of ['failure', 'partial-output']) {
  test(`Install fails closed when directory inspection returns ${inspection}`, t => {
    const f = fixture(t); f.online(); f.docker();
    mkdirSync(join(f.dir, 'data/postgres'), { recursive: true });
    f.env['BASH_FUNC_find%%'] = `() { ${inspection === 'partial-output' ? "echo protected;" : ''} return 1; }`;
    const before = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
    const r = f.run(['install'], '\n\n\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /Cannot safely inspect.*data\/postgres/);
    assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), before);
    assert.equal(existsSync(join(f.dir, '.env')), false);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, {});
  });
}

for (const action of ['install', 'update']) {
  for (const file of ['docker-compose.yml', '.env.example', '.env']) {
    for (const kind of ['directory', 'symlink']) {
      test(`${action} refuses ${kind} active ${file} before changing script or storage`, t => {
        const f = fixture(t);
        if (action === 'update') f.installed(); else { f.online(); f.docker(); }
        rmSync(join(f.dir, file), { force: true });
        if (kind === 'directory') { mkdirSync(join(f.dir, file)); writeFileSync(join(f.dir, file, 'keep'), 'protected'); }
        else { writeFileSync(join(f.dir, 'outside-file'), 'protected'); symlinkSync('outside-file', join(f.dir, file)); }
        writeFileSync(join(f.dir, 'release-setup.sh'), readFileSync(join(f.dir, 'release-setup.sh'), 'utf8') + '\n# replacement\n');
        const before = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
        const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
        const r = f.run([action], '\n\n\ny\n');
        assert.notEqual(r.status, 0, r.output);
        assert.match(r.output, action === 'install' && file === '.env' ? /Existing installation.*Update/ : /Refusing non-regular active file/);
        assert.equal(readFileSync(kind === 'directory' ? join(f.dir, file, 'keep') : join(f.dir, 'outside-file'), 'utf8'), 'protected');
        assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), before);
        assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), state);
        assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
        assert.equal(existsSync(join(f.dir, '.env.previous')), false);
      });
    }
  }
}

for (const path of ['data', 'uploads', 'data/backup-storage']) {
  test(`Install refuses a symlink at ${path} and preserves its target`, t => {
    const f = fixture(t); f.online(); f.docker();
    mkdirSync(join(f.dir, 'outside'), { mode: 0o700 });
    writeFileSync(join(f.dir, 'outside/keep'), 'protected');
    if (path.includes('/')) mkdirSync(join(f.dir, 'data'));
    symlinkSync(path.includes('/') ? '../outside' : 'outside', join(f.dir, path));
    const before = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
    writeFileSync(join(f.dir, 'release-setup.sh'), before + '\n# replacement\n');
    const r = f.run(['install'], '\n\n\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, /symlink.*Update/);
    assert.equal(readFileSync(join(f.dir, 'outside/keep'), 'utf8'), 'protected');
    assert.equal(statSync(join(f.dir, 'outside')).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), before);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, {});
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
  });
}
for (const condition of ['missing-env', 'symlink-env', 'unknown-release']) {
  test(`Update refuses ${condition} while preserving the installation`, t => {
    const f = fixture(t); f.installed(condition === 'unknown-release' ? { installed: 'unknown' } : {});
    const before = readFileSync(join(f.dir, '.env'), 'utf8');
    if (condition !== 'unknown-release') rmSync(join(f.dir, '.env'));
    if (condition === 'symlink-env') { writeFileSync(join(f.dir, 'outside-env'), before); symlinkSync('outside-env', join(f.dir, '.env')); }
    const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    const script = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
    const r = f.run(['update'], 'y\n');
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, condition === 'symlink-env' ? /Refusing non-regular active file: .env/ : /Update requires a regular .env and a known installed Release/);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), state);
    assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), script);
    assert.equal(readFileSync(join(f.dir, 'data/backup-storage/keep'), 'utf8'), 'protected Backup');
    if (condition !== 'missing-env') assert.equal(readFileSync(join(f.dir, '.env'), 'utf8'), before);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
  });
}
test('Install refuses a dangling .env symlink without replacing it', t => {
  const f = fixture(t); f.online(); f.docker();
  symlinkSync('missing-credentials', join(f.dir, '.env'));
  const r = f.run(['install']);
  assert.notEqual(r.status, 0, r.output);
  assert.match(r.output, /Existing installation.*Update/);
  assert.equal(require('node:fs').readlinkSync(join(f.dir, '.env')), 'missing-credentials');
  assert.equal(existsSync(join(f.dir, 'missing-credentials')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, {});
  assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
});
for (const path of ['data', 'data/postgres', 'uploads', 'data/backup-storage']) {
  for (const condition of ['file', 'unreadable', 'unenterable']) {
    test(`Install refuses ${condition} persistent path ${path} without altering it`, t => {
      const f = fixture(t); f.online(); f.docker();
      if (path !== 'data') mkdirSync(join(f.dir, 'data'), { recursive: true });
      if (condition === 'file') writeFileSync(join(f.dir, path), 'protected');
      else { mkdirSync(join(f.dir, path)); writeFileSync(join(f.dir, path, 'keep'), 'protected'); chmodSync(join(f.dir, path), condition === 'unreadable' ? 0o300 : 0o400); }
      // The external privilege boundary fails; inaccessible contents cannot be assumed empty.
      f.env['BASH_FUNC_sudo%%'] = '() { return 1; }';
      const mode = statSync(join(f.dir, path)).mode;
      const script = readFileSync(join(f.dir, 'setup.sh'), 'utf8');
      writeFileSync(join(f.dir, 'release-setup.sh'), script + '\n# replacement\n');
      const r = f.run(['install'], '\n\n\n');
      assert.notEqual(r.status, 0, r.output);
      assert.match(r.output, condition === 'file' ? /persistent path is not a directory/ : /Cannot safely inspect/);
      assert.equal(statSync(join(f.dir, path)).mode, mode);
      assert.equal(readFileSync(join(f.dir, 'setup.sh'), 'utf8'), script);
      if (condition !== 'file') chmodSync(join(f.dir, path), 0o700);
      assert.equal(readFileSync(join(f.dir, path, ...(condition === 'file' ? [] : ['keep'])), 'utf8'), 'protected');
      assert.equal(existsSync(join(f.dir, '.env')), false);
      assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, {});
      assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
    });
  }
}

for (const action of ['install', 'update', 'status', 'stop', 'restart', 'logs']) {
  test(`${action} reports missing jq accurately and retains supported local operation`, t => {
    const f = fixture(t); f.installed();
    f.env['BASH_FUNC_command%%'] = '() { if [[ $* == "-v jq" ]]; then return 1; fi; builtin command "$@"; }';
    const state = JSON.parse(readFileSync(join(f.dir, 'docker-state.json')));
    const r = f.run([action]);
    assert.match(r.output, /jq is required.*[Ii]nstall.*[Uu]pdate.*[Ii]nstall jq/);
    assert.equal(r.status === 0, !['install', 'update'].includes(action), r.output);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))), state);
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b/);
  });
}

test('a late fresh Install failure before up can be retried without deleting prepared directories', t => {
  const f = fixture(t); f.online(); f.docker({ failTag: 2 });
  const first = f.run(['install'], '\n\n\n');
  assert.notEqual(first.status, 0, first.output);
  assert.match(first.output, /Preparation failed.*restored/);
  assert.equal(existsSync(join(f.dir, '.env')), false);
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).up, undefined);
  const prepared = ['data/backup-storage', 'data/postgres', 'uploads', 'logs'].map(p => [p, statSync(join(f.dir, p)).ino]);
  // Actual OS permissions make the prepared directory inaccessible to the
  // operator. The external privilege boundary reports the known-empty fixture.
  const storage = join(f.dir, 'data/backup-storage');
  chmodSync(storage, 0o000);
  f.env['BASH_FUNC_sudo%%'] = '() { [[ $* == "find data/backup-storage -mindepth 1 -maxdepth 1 -print -quit" ]] || return 1; echo "$*" >> inspections; }';
  try {
    const retry = f.run(['install'], '\n\n\n');
    assert.equal(retry.status, 0, retry.output);
    for (const [p, inode] of prepared) assert.equal(statSync(join(f.dir, p)).ino, inode);
    assert.equal(statSync(storage).mode & 0o777, 0o000);
    assert.match(readFileSync(join(f.dir, 'inspections'), 'utf8'), /find data\/backup-storage -mindepth 1 -maxdepth 1 -print -quit/);
    assert.match(retry.output, /deployed successfully/);
    assert.doesNotMatch(f.calls(), /\bdown\b/);
  } finally { chmodSync(storage, 0o700); } // Fixture teardown only, after retry.
});

for (const inspection of ['no-sudo', 'nonempty']) {
  test(`Install preserves inaccessible persistent data when privileged inspection is ${inspection}`, t => {
    const f = fixture(t); f.online(); f.docker();
    mkdirSync(join(f.dir, 'uploads')); writeFileSync(join(f.dir, 'uploads/keep'), 'protected'); chmodSync(join(f.dir, 'uploads'), 0o000);
    if (inspection === 'no-sudo') f.env['BASH_FUNC_command%%'] = '() { if [[ $* == "-v sudo" ]]; then return 1; fi; builtin command "$@"; }';
    else f.env['BASH_FUNC_sudo%%'] = '() { [[ $* == "find uploads -mindepth 1 -maxdepth 1 -print -quit" ]] || return 1; echo uploads/keep; }';
    const r = f.run(['install']);
    assert.notEqual(r.status, 0, r.output);
    assert.match(r.output, inspection === 'no-sudo' ? /Cannot safely inspect uploads; sudo is unavailable/ : /Existing installation.*Update/);
    assert.equal(statSync(join(f.dir, 'uploads')).mode & 0o777, 0);
    chmodSync(join(f.dir, 'uploads'), 0o700);
    assert.equal(readFileSync(join(f.dir, 'uploads/keep'), 'utf8'), 'protected');
    assert.equal(existsSync(join(f.dir, '.env')), false);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, {});
    assert.doesNotMatch(f.calls(), /\bpull\b|\btag\b|\bup\b|\bdown\b/);
  });
}

test('Start remains local when jq is missing from the Release check prerequisites', t => {
  const f = fixture(t); f.installed();
  f.env['BASH_FUNC_command%%'] = '() { if [[ $* == "-v jq" ]]; then return 1; fi; builtin command "$@"; }';
  const tags = JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags;
  const r = f.run(['start']);
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /jq is required for Install and Update/);
  assert.match(f.calls(), /up -d --no-build --pull never/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'docker-state.json'))).tags, tags);
  assert.equal(existsSync(join(f.dir, 'requests')), false);
  assert.doesNotMatch(f.calls(), /\bpull blur88|\btag\b|--build/);
});
