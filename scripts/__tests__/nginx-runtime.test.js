const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

function probe(t, mode = 'healthy', attempts = '2') {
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
  if (mode === 'compose-failure') process.exit(1);
  if (mode === 'invalid-json') { console.log('invalid'); process.exit(0); }
  console.log(JSON.stringify({services: {
    frontend: {read_only: mode !== 'compose-writable', tmpfs: mode === 'missing-tmpfs' ? undefined : ['/cache:size=7M', '/run:size=2M'], security_opt: mode === 'missing-security' ? undefined : ['no-new-privileges:true']},
    nginx: {read_only: true, tmpfs: ['/proxy-cache:size=8M'], security_opt: mode === 'missing-security' ? undefined : ['no-new-privileges:true']}
  }}));
} else if (args[0] === 'inspect') {
  const frontend = args.at(-1).endsWith('-frontend');
  const tmpfs = frontend ? {'/cache':'size=7M','/run':'size=2M'} : {'/proxy-cache':'size=8M'};
  console.log(JSON.stringify([{
    State: {Running: mode !== 'exited' && !(mode === 'nginx-exited' && !frontend), ExitCode: 1},
    HostConfig: {SecurityOpt: mode === 'wrong-security' ? [] : ['no-new-privileges'], ReadonlyRootfs: mode !== 'writable', Tmpfs: mode === 'wrong-options' ? {} : tmpfs},
  }]));
} else if (args[0] === 'exec' && (mode === 'exited' || (mode === 'nginx-exited' && args[1].endsWith('-nginx')))) {
  console.error('container is not running'); process.exit(1);
} else if (args[0] === 'exec' && args[2] === 'curl' && args.includes('%{http_code}')) {
  console.log(mode.startsWith('client-') ? mode.slice(7) : '502');
} else if (args[0] === 'exec' && args[2] === 'curl' && mode === 'missing-curl') {
  console.error('curl: executable file not found'); process.exit(127);
} else if (args[0] === 'exec' && mode === 'wrong-mount') {
  process.exit(1);
} else if (args[0] === 'exec' && ['curl', 'wget'].includes(args[2]) && mode === 'unhealthy') {
  console.error('HTTP 503'); process.exit(1);
} else if (args[0] === 'run' && mode === 'run-failure') {
  console.error('runtime start failed'); process.exit(1);
} else if (args[0] === 'rm' && mode === 'cleanup-failure') {
  process.exit(1);
} else if (args[0] === 'logs') {
  console.log('NGINX startup diagnostic');
  const frontend = args.at(-1).endsWith('-frontend');
  const lines = frontend ? [
    ['frontend-api', '"GET /api/orders HTTP/1.1" 502 153 us="502"'],
    ['spa-path', '"GET /purchasing/orders HTTP/1.1" 200 999'],
    ['asset-path', '"GET /assets/nginx2209-missing.js HTTP/1.1" 404 999'],
  ] : [
    ['edge-api', '"GET /api/products HTTP/1.1" 502 153 us="502"'],
    ['body', '"POST /api/items HTTP/1.1" 502 153 us="502"'],
    ['rate-limit', '"GET /api/auth/login HTTP/1.1" 429 153'],
  ];
  for (const [key, line] of lines) if (mode !== key) {
    console.log(key === 'frontend-api' && mode === 'frontend-api-404' ? line.replace('502 153', '404 153') : line);
  }
  if (frontend && mode.startsWith('write-failure:')) console.error(mode.slice('write-failure:'.length));
  if (frontend && mode === 'mixed-spa-path') console.log('"GET /index.html HTTP/1.1" 200 999');
  if (frontend && mode === 'mixed-asset-path') console.log('"GET /index.html HTTP/1.1" 404 999');
  if (mode === 'marker-leak') console.log('NGINX2209_QUERY');
  for (const stream of ['stdout', 'stderr']) {
    if (mode === (frontend ? 'frontend-' : 'edge-') + stream) {
      const emit = stream === 'stderr' ? console.error : console.log;
      emit('NGINX2209_REFERER NGINX2209_FORWARDED');
    }
  }
  if (!frontend && mode === 'buffer-warning') console.error('buffered to a temporary file');
  if (!frontend && mode === 'limit-error') console.error('limiting requests');
}
`, { mode: 0o755 });
  const result = spawnSync('bash', [resolve(__dirname, '../verify-nginx-runtime.sh')], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DOCKER_LOG: log,
      PROBE_MODE: mode, NGINX_READINESS_ATTEMPTS: attempts,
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
  assert.ok(requests.includes('http://localhost:80/'));
  assert.ok(requests.includes('http://localhost:8080/health'));
  const health = result.calls.filter(a => a[0] === 'exec' && ['curl', 'wget'].includes(a[2]) && !a.includes('%{http_code}'));
  assert.deepEqual(health[0].slice(2), ['curl', '-f', '--connect-timeout', '2', '--max-time', '2', 'http://localhost:80/']);
  assert.deepEqual(health[1].slice(2), ['wget', '--no-verbose', '--tries=1', '--spider', '--timeout=2', 'http://localhost:8080/health']);
  for (const run of runs) {
    assert.ok(run.includes('--security-opt'));
    assert.ok(run.includes('no-new-privileges:true'));
  }
  const api = result.calls.find(a => a[0] === 'exec' && a[2] === 'curl' && a.includes('%{http_code}'));
  assert.ok(api.includes('http://127.0.0.1/api/orders?search=NGINX2209_QUERY'));
  assert.ok(api.includes('Referer: http://127.0.0.1/sales?search=NGINX2209_REFERER'));
  assert.ok(api.includes('X-Forwarded-For: NGINX2209_FORWARDED'));
  assert.ok(api.includes('--max-time'));
  assert.ok(!api.includes('-f'));
  const probes = result.calls.filter(a => a[0] === 'exec' && a.includes('sh') &&
    a.some(value => value.includes('NGINX2209_QUERY')));
  assert.equal(probes.length, 2);
  for (const probe of probes) {
    const script = probe[probe.indexOf('-ec') + 1];
    assert.match(script, /Referer: .*NGINX2209_REFERER/);
    assert.match(script, /X-Forwarded-For: NGINX2209_FORWARDED/);
    for (const path of ['api/products', 'api/items', 'api/auth/login',
      'purchasing/orders', 'assets/nginx2209-missing.js']) {
      assert.ok(script.includes('http://127.0.0.1/' + path + '?search=NGINX2209_QUERY'));
    }
    assert.match(script, /head -c 65536/);
    assert.match(script, /--post-file/);
    assert.match(script, /for i in 1 2 3 4 5 6/);
  }
  const compose = result.calls.find(a => a[0] === 'compose');
  assert.deepEqual(compose, ['compose', '--env-file', '/dev/null', '-f', resolve(__dirname, '../../docker-compose.yml'), 'config', '--no-interpolate', '--format', 'json']);
  assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
});

for (const [mode, message] of [
  ['writable', /effective filesystem restrictions differ/],
  ['wrong-security', /effective filesystem restrictions differ/],
  ['missing-curl', /readiness timed out/],
  ['wrong-options', /effective filesystem restrictions differ/],
  ['nginx-exited', /exited during startup/],
  ['wrong-mount', /missing writable tmpfs/],
  ['exited', /exited during startup/],
  ['unhealthy', /readiness timed out/],
  ['run-failure', /runtime start failed/],
]) {
  test(`runtime gate rejects ${mode} and emits diagnostics and cleanup`, t => {
    const result = probe(t, mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.match(result.stderr, /NGINX startup diagnostic/);
    assert.equal(result.calls.filter(a => a[0] === 'rm').length, mode === 'nginx-exited' ? 2 : 1);
    if (mode === 'exited' || mode === 'nginx-exited') {
      assert.doesNotMatch(result.stderr, /missing writable tmpfs/);
      const stopped = result.calls.find(a => a[0] === 'run' && a.includes(mode === 'exited' ? 'erp-frontend:ci' : 'erp-nginx:ci'));
      const name = stopped[stopped.indexOf('--name') + 1];
      assert.equal(result.calls.filter(a => a[0] === 'exec' && a[1] === name).length, 0);
    }
    if (mode === 'unhealthy') {
      assert.equal(result.calls.filter(a => a[0] === 'exec' && a[2] === 'curl').length, 2);
    }
  });
}

test('runtime gate fails when disposable cleanup fails', t => {
  const result = probe(t, 'cleanup-failure');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Could not remove disposable container/);
  assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
});

for (const [mode, message, attempts] of [
  ['compose-writable', /frontend must retain the Compose read-only root/],
  ['missing-security', /must retain Compose security_opt no-new-privileges:true/],
  ['missing-tmpfs', /frontend requires a nonempty Compose tmpfs list/],
  ['compose-failure', /Could not read checked-in Compose configuration/],
  ['invalid-json', /Invalid Compose configuration JSON/],
  ['healthy', /Readiness attempts must be a positive integer/, '0'],
  ['healthy', /Readiness attempts must be a positive integer/, 'invalid'],
  ['healthy', /Readiness attempts must be a positive integer/, ''],
]) {
  test(`configuration failure ${mode} (${attempts ?? 'default attempts'}) is explicit and starts no containers`, t => {
    const result = probe(t, mode, attempts);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.calls.filter(a => ['run', 'rm'].includes(a[0])).length, 0);
  });
}

test('runtime gate rejects sensitive markers and cleans both containers', t => {
  const result = probe(t, 'marker-leak');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /sensitive marker/);
  assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
});

for (const [mode, message] of [
  ['frontend-stdout', /sensitive marker/],
  ['frontend-stderr', /sensitive marker/],
  ['edge-stdout', /sensitive marker/],
  ['edge-stderr', /sensitive marker/],
  ['frontend-api', /original frontend API path/],
  ['spa-path', /original SPA path/],
  ['asset-path', /original missing asset path/],
  ['edge-api', /path-only API GET/],
  ['body', /path-only buffered POST/],
  ['rate-limit', /path-only rate-limit rejection/],
  ['buffer-warning', /suppressed request error wording/],
  ['limit-error', /suppressed request error wording/],
]) {
  test(`logging gate rejects ${mode} and removes every started container`, t => {
    const result = probe(t, mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.calls.filter(a => a[0] === 'rm').length,
      result.calls.filter(a => a[0] === 'run').length);
  });
}

for (const mode of ['mixed-spa-path', 'mixed-asset-path']) {
  test(`logging gate rejects ${mode} alongside correct original paths`, t => {
    const result = probe(t, mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /unexpected index.html redirect path/);
    assert.doesNotMatch(result.stderr, /missing original/);
    assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
  });
}

test('runtime gate rejects frontend API access-log 404 despite upstream 502', t => {
  const result = probe(t, 'frontend-api-404');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /missing original frontend API path with upstream status/);
  assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
});

for (const status of ['200', '404', '500', '503', '504']) {
  test(`runtime gate rejects frontend API client ${status} despite access-log 502`, t => {
    const result = probe(t, `client-${status}`);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`frontend API client status must be 502; got ${status}`));
    assert.doesNotMatch(result.stderr, /missing original frontend API path/);
    assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
  });
}

for (const line of [
  "/docker-entrypoint.sh: can't create /usr/share/nginx/html/env-config.js: Read-only file system",
  'can not modify /etc/nginx/conf.d/default.conf (read-only file system?)',
  'READ-ONLY FILE SYSTEM',
  "can't create startup file",
  'CAN NOT MODIFY startup file',
]) {
  test(`runtime gate rejects frontend startup write failure: ${line}`, t => {
    const result = probe(t, `write-failure:${line}`);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /frontend.*write failure/);
    assert.equal(result.calls.filter(a => a[0] === 'rm').length, 2);
  });
}
