const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');
const setup = resolve(__dirname, '../../setup.sh');

for (const command of ['setup', 'start', 'update']) {
  for (const state of ['missing', 'correct', 'owner', 'mode', 'symlink', 'parent-symlink', 'no-sudo', 'failed-sudo', 'failed-mkdir', 'failed-stat', 'failed-chmod']) {
    test(`${command}: Backup storage ${state}`, (t) => {
      const cwd = mkdtempSync(join(tmpdir(), 'backup-setup-'));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      writeFileSync(join(cwd, 'docker-compose.prod.yml'), '');
      if (state === 'parent-symlink') {
        mkdirSync(join(cwd, 'external'));
        mkdirSync(join(cwd, 'external/backup-storage'));
        writeFileSync(join(cwd, 'external/backup-storage/keep'), 'unchanged');
        symlinkSync('external', join(cwd, 'data'));
      } else mkdirSync(join(cwd, 'data'));
      if (state === 'symlink') {
        mkdirSync(join(cwd, 'outside'));
        writeFileSync(join(cwd, 'outside', 'keep'), 'unchanged');
        symlinkSync('../outside', join(cwd, 'data/backup-storage'));
      } else if (state !== 'missing' && state !== 'parent-symlink') mkdirSync(join(cwd, 'data/backup-storage'));
      const env = { ...process.env,
        'BASH_FUNC_docker%%': '() { echo "docker $*" >> calls; }',
        'BASH_FUNC_curl%%': '() { printf \'{"status":"healthy","services":{"backend":{"status":"healthy"},"database":{"status":"healthy"},"redis":{"status":"healthy"}}}\\n200\'; }',
        'BASH_FUNC_stat%%': `() { echo stat >> calls; ${state === 'failed-stat' ? 'return 1;' : ''} echo '${['owner', 'missing', 'no-sudo', 'failed-sudo', 'symlink', 'parent-symlink'].includes(state) ? '0:0' : '1001:1001'} ${['mode', 'missing', 'symlink', 'parent-symlink', 'failed-chmod'].includes(state) ? '755' : '700'}'; }`,
        'BASH_FUNC_sudo%%': `() { echo "sudo $*" >> calls; ${['failed-sudo', 'failed-chmod'].includes(state) ? 'return 1' : ':'}; }`,
      };
      env['BASH_FUNC_mkdir%%'] = `() { echo "mkdir $*" >> calls; ${state === 'failed-mkdir' ? 'if [[ $* == "-p data/backup-storage" ]]; then return 1; fi;' : ''} command mkdir "$@"; }`;
      if (state === 'no-sudo') env['BASH_FUNC_command%%'] = '() { if [[ $* == "-v sudo" ]]; then return 1; fi; builtin command "$@"; }';
      const stdout = execFileSync('bash', [setup, command], { cwd, env, input: '\n\n\n\n', encoding: 'utf8', timeout: 10000 });
      const calls = readFileSync(join(cwd, 'calls'), 'utf8');
      const privileged = calls.split('\n').filter(line => line.startsWith('sudo'));
      const expected = state === 'missing' ? ['sudo chown 1001:1001 data/backup-storage', 'sudo chmod 700 data/backup-storage'] : state === 'owner' || state === 'failed-sudo' ? ['sudo chown 1001:1001 data/backup-storage'] : state === 'mode' || state === 'failed-chmod' ? ['sudo chmod 700 data/backup-storage'] : [];
      assert.deepEqual(privileged, expected);
      assert.match(calls, /docker compose -f docker-compose.prod.yml up -d/);
      assert.ok(existsSync(join(cwd, 'data/backup-storage')));
      if (state === 'symlink' || state === 'parent-symlink') {
        assert.match(stdout, /WARNING.*symlink/);
        assert.equal(readFileSync(join(cwd, state === 'symlink' ? 'outside/keep' : 'external/backup-storage/keep'), 'utf8'), 'unchanged');
      }
      if (['no-sudo', 'failed-sudo'].includes(state)) {
        assert.match(stdout, /WARNING/);
        assert.match(stdout, /sudo chown 1001:1001 data\/backup-storage; sudo chmod 700 data\/backup-storage/);
      }
      const startup = calls.indexOf('docker compose -f docker-compose.prod.yml up -d');
      assert.ok(startup >= 0);
      for (const line of expected) {
        assert.ok(calls.indexOf(line) >= 0);
        assert.ok(calls.indexOf(line) < startup);
      }
      if (expected.length === 0) assert.equal(privileged.length, 0);
      if (!['symlink', 'parent-symlink'].includes(state)) {
        const preparation = calls.indexOf('mkdir -p data/backup-storage');
        assert.ok(preparation >= 0 && preparation < startup);
      }
      assert.doesNotMatch(calls, /docker compose -f docker-compose.prod.yml down/);
      if (state.startsWith('failed-')) assert.match(stdout, /WARNING/);
      if (state === 'failed-mkdir') assert.match(stdout, /Cannot create Backup storage/);
      if (state === 'failed-stat') assert.match(stdout, /Cannot inspect Backup storage/);
      if (state === 'failed-chmod') assert.match(stdout, /Cannot set Backup storage mode/);
      if (command === 'setup') assert.doesNotMatch(readFileSync(join(cwd, '.env'), 'utf8'), /BACKUP_STORAGE_HOST_DIR/);
    });
  }
}

for (const command of ['stop', 'restart', 'logs', 'status', 'check-health']) {
  test(`${command}: does not prepare Backup storage`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'backup-no-setup-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    execFileSync('bash', [setup, command], { cwd, env: {
      ...process.env,
      'BASH_FUNC_docker%%': '() { :; }',
      'BASH_FUNC_sudo%%': '() { exit 99; }',
      'BASH_FUNC_curl%%': '() { printf \'{"status":"healthy","services":{"backend":{"status":"healthy"},"database":{"status":"healthy"},"redis":{"status":"healthy"}}}\\n200\'; }',
    }, timeout: 5000 });
    assert.equal(existsSync(join(cwd, 'data')), false);
  });
}
