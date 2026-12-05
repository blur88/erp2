const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

function probe(t, mode = 'healthy') {
  const dir = mkdtempSync(join(tmpdir(), 'nginx-runtime-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'docker.log');
  writeFileSync(log, '');
  // Docker is the external boundary. Real image startup is verified separately.
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DOCKER_LOG, JSON.stringify(args) + '\\n');
const mode = process.env.PROBE_MODE;
if (args[0] === 'compose') {
  console.log(JSON.stringify({services: {
    frontend: {read_only: true, tmpfs: ['/cache:size=7M', '/run:size=2M']},
    nginx: {read_only: true, tmpfs: ['/proxy-cache:size=8M']}
  }}));
} else if (args[0] === 'inspect') {
  const frontend = args.at(-1).endsWith('-frontend');
  const tmpfs = frontend ? {'/cache':'size=7M','/run':'size=2M'} : {'/proxy-cache':'size=8M'};
  console.log(JSON.stringify([{
    State: {Running: mode !== 'exited' && !(mode === 'nginx-exited' && !frontend), ExitCode: 1},
    HostConfig: {ReadonlyRootfs: mode !== 'writable', Tmpfs: mode === 'wrong-options' ? {} : tmpfs},
  }]));
} else if (args[0] === 'exec' && mode === 'wrong-mount') {
  process.exit(1);
} else if (args[0] === 'exec' && args[2] === 'wget' && mode === 'unhealthy') {
  console.error('HTTP 503'); process.exit(1);
} else if (args[0] === 'run' && mode === 'run-failure') {
  console.error('runtime start failed'); process.exit(1);
} else if (args[0] === 'rm' && mode === 'cleanup-failure') {
  process.exit(1);
} else if (args[0] === 'logs') {
  console.log('NGINX startup diagnostic');
}
`, { mode: 0o755 });
  const result = spawnSync('bash', [resolve(__dirname, '../verify-nginx-runtime.sh')], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DOCKER_LOG: log,
      PROBE_MODE: mode, NGINX_READINESS_ATTEMPTS: '2',
      'BASH_FUNC_sleep%%': '() { :; }' },
    encoding: 'utf8', timeout: 15000,
  });
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  return { ...result, calls };
}

test('runtime gate uses Compose restrictions and normal image commands, then cleans both containers', t => {
  const result = probe(t);
  assert.equal(result.status, 0, result.stderr);
  const runs = result.calls.filter(a => a[0] === 'run');
  assert.equal(runs.length, 2);
  assert.ok(runs[0].includes('--read-only'));
  assert.ok(runs[0].includes('/cache:size=7M'));
  assert.ok(runs[0].includes('/run:size=2M'));
  assert.ok(runs[1].includes('/proxy-cache:size=8M'));
  assert.equal(runs[0].at(-1), 'erp-frontend:ci');
  assert.equal(runs[1].at(-1), 'erp-nginx:ci');
  const requests = result.calls.filter(a => a[0] === 'exec').flat();
  assert.ok(requests.includes('http://127.0.0.1:80/'));
  assert.ok(requests.includes('http://127.0.0.1:80/health'));
  assert.ok(requests.includes('http://127.0.0.1:8080/health'));
  assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
});

for (const [mode, message] of [
  ['writable', /effective filesystem restrictions differ/],
  ['wrong-options', /effective filesystem restrictions differ/],
  ['nginx-exited', /exited before readiness/],
  ['wrong-mount', /missing writable tmpfs/],
  ['exited', /exited before readiness/],
  ['unhealthy', /readiness timed out/],
  ['run-failure', /runtime start failed/],
]) {
  test(`runtime gate rejects ${mode} and emits diagnostics and cleanup`, t => {
    const result = probe(t, mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.match(result.stderr, /NGINX startup diagnostic/);
    assert.equal(result.calls.filter(a => a[0] === 'rm').length, mode === 'nginx-exited' ? 2 : 1);
    if (mode === 'unhealthy') {
      assert.equal(result.calls.filter(a => a[0] === 'exec' && a[2] === 'wget').length, 2);
    }
  });
}

test('runtime gate fails when disposable cleanup fails', t => {
  const result = probe(t, 'cleanup-failure');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Could not remove disposable container/);
  assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
});
