const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

for (const [label, config, failure, permitted] of [
  ['development', { services: { backend: { environment: { NODE_ENV: 'development' } } } }, false, true],
  ['production', { services: { backend: { environment: { NODE_ENV: 'production' } } } }, false, false],
  ['missing NODE_ENV', { services: { backend: { environment: {} } } }, false, false],
  ['failed config', {}, true, false],
  ['malformed config', null, false, false],
]) {
  test(`Docker maintenance ${permitted ? 'rebuilds' : 'preserves resources'} with ${label}`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'maintain-docker-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, 'protected-image'), 'keep');
    const output = execFileSync('bash', [resolve(__dirname, '../../maintain.sh')], {
      cwd, input: '8\nq\n', encoding: 'utf8', timeout: 5000,
      env: { ...process.env,
        BUILDX_GIT_LABELS: '0',
        BUILDX_GIT_CHECK_DIRTY: '0',
        'BASH_FUNC_docker%%': `() {
          echo "$* | $BUILDX_GIT_LABELS $BUILDX_GIT_CHECK_DIRTY" >> calls
          if [[ $* == 'compose config --format json' ]]; then
            ${failure ? 'return 1' : `printf '%s' '${config === null ? 'invalid json' : JSON.stringify(config)}'`}
          else
            rm -f protected-image
          fi
        }`,
      },
    });
    const calls = readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n');
    assert.equal(existsSync(join(cwd, 'protected-image')), !permitted);
    assert.deepEqual(calls, permitted
      ? ['compose config --format json | 0 0', 'system prune -f | 0 0', 'compose up --build -d | 1 1']
      : ['compose config --format json | 0 0']);
    if (!permitted) assert.match(output, /NODE_ENV=development.*\.env/);
  });
}

test('Docker maintenance refuses missing jq without touching protected resources', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'maintain-no-jq-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'protected-data'), 'keep');
  const output = execFileSync('bash', [resolve(__dirname, '../../maintain.sh')], {
    cwd, input: '8\nq\n', encoding: 'utf8', timeout: 5000,
    env: { ...process.env,
      'BASH_FUNC_command%%': '() { if [[ $* == "-v jq" ]]; then return 1; fi; builtin command "$@"; }',
      'BASH_FUNC_docker%%': '() { echo "$*" >> calls; rm -f protected-data; }',
    },
  });
  assert.match(output, /jq is required.*[Ii]nstall jq/);
  assert.equal(existsSync(join(cwd, 'calls')), false);
  assert.equal(readFileSync(join(cwd, 'protected-data'), 'utf8'), 'keep');
});
