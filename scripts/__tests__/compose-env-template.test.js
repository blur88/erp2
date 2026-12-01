const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');

const root = resolve(__dirname, '../..');
const compose = readFileSync(resolve(root, 'docker-compose.yml'), 'utf8');
const template = readFileSync(resolve(root, '.env.example'), 'utf8');
function composeVariables(source) {
  return new Set([...source.matchAll(/\$\$|\$(?:\{([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*))/g)]
    .map(match => match[1] ?? match[2]).filter(Boolean));
}
const variables = composeVariables(compose);

test('Compose variables include bare and braced names while respecting escaped dollars', () => {
  assert.deepEqual([...composeVariables('$BARE ${BRACED} ${DEFAULT:-value} ${REQUIRED:?set it} $_lower')],
    ['BARE', 'BRACED', 'DEFAULT', 'REQUIRED', '_lower']);
  assert.deepEqual([...composeVariables('$$ESCAPED $${ESCAPED_TOO} $$$BARE $$$${ESCAPED_AGAIN}')], ['BARE']);
});
const lines = template.split('\n');
const settings = lines.filter(line => /^[A-Z][A-Z0-9_]*=/.test(line)).map(line => line.split('=')[0]);

test('every Compose variable has a template setting', () => {
  for (const name of variables) assert.ok(settings.includes(name), `missing ${name}`);
});
test('every template setting is used by Compose', () => {
  for (const name of settings) assert.ok(variables.has(name), `unused ${name}`);
});
test('template settings are unique', () => {
  assert.equal(settings.length, new Set(settings).size);
});
test('only generate and ask setup markers exist', () => {
  for (const line of lines.filter(line => /^\s*#\s*setup\s*:/i.test(line))) {
    assert.ok(['# setup: generate', '# setup: ask'].includes(line), `invalid marker ${line}`);
  }
});
test('each setup marker is directly above a setting', () => {
  lines.forEach((line, index) => {
    if (/^\s*#\s*setup\s*:/i.test(line)) assert.match(lines[index + 1] ?? '', /^[A-Z][A-Z0-9_]*=/);
  });
});

test('ask markers are limited to the public URLs and Backup recipient', () => {
  const asked = lines.flatMap((line, index) => line === '# setup: ask' ? [lines[index + 1].split('=')[0]] : []);
  assert.deepEqual(asked, ['ALLOWED_ORIGINS', 'FRONTEND_URL', 'BACKUP_AGE_RECIPIENT']);
});
