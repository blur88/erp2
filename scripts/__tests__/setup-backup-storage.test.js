const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');
const setup = resolve(__dirname, '../../setup.sh');

for (const command of ['setup', 'start', 'update']) {
  for (const state of ['missing', 'correct', 'owner', 'mode', 'symlink', 'parent-symlink', 'no-sudo', 'failed-sudo']) {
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
        'BASH_FUNC_stat%%': `() { echo '${['owner', 'missing', 'no-sudo', 'failed-sudo'].includes(state) ? '0:0' : '1001:1001'} ${state === 'mode' || state === 'missing' ? '755' : '700'}'; }`,
        'BASH_FUNC_sudo%%': `() { echo "sudo $*" >> calls; ${state === 'failed-sudo' ? 'return 1' : ':'}; }`,
      };
      if (state === 'no-sudo') env['BASH_FUNC_command%%'] = '() { if [[ $* == "-v sudo" ]]; then return 1; fi; builtin command "$@"; }';
      const stdout = execFileSync('bash', [setup, command], { cwd, env, input: '\n\n\n\n', encoding: 'utf8', timeout: 10000 });
      const calls = readFileSync(join(cwd, 'calls'), 'utf8');
      const privileged = calls.split('\n').filter(line => line.startsWith('sudo'));
      const expected = state === 'missing' ? ['sudo chown 1001:1001 data/backup-storage', 'sudo chmod 700 data/backup-storage'] : state === 'owner' || state === 'failed-sudo' ? ['sudo chown 1001:1001 data/backup-storage'] : state === 'mode' ? ['sudo chmod 700 data/backup-storage'] : [];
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
      assert.ok(calls.indexOf('sudo') < calls.indexOf('docker compose -f docker-compose.prod.yml up -d'));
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
