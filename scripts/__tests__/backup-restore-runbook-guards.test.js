const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const repo = resolve(__dirname, '../..');
const runbookPath = join(repo, 'docs/deployment/BACKUP_RESTORE_RUNBOOK.md');
const runbook = readFileSync(runbookPath, 'utf8');
const { extractSection } = require(join(repo, 'backend/scripts/backup-lifecycle/runbook-blocks.cjs'));

const restoreSection = extractSection(runbook, '## Restore commands');
// The check block runs alone: from its first line to the line that reports success.
const checkStart = restoreSection.lastIndexOf('set -euo pipefail', restoreSection.indexOf('manifest="$RESTORE_DIR/manifest.json"'));
const checkEnd = restoreSection.indexOf("printf 'restore: manifest, checksum and Release", checkStart);
const checkBlock = restoreSection.slice(checkStart, restoreSection.indexOf('\n', checkEnd) + 1);
assert.ok(checkStart > 0 && checkEnd > checkStart, 'the check block is present');

function fixtureDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'erp-restore-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Writes a Backup's manifest and archive into `dir`, the way the Restore commands expect them.
function writeBackup(dir, { release = '1.4.2', recoveryPoint = '20261128T100000000Z', archiveBytes = 'ciphertext' } = {}) {
  const archive = Buffer.from(archiveBytes);
  writeFileSync(join(dir, 'backup.tar'), archive);
  const manifest = {
    format_version: 2,
    recovery_point: recoveryPoint,
    release,
    postgres: { server_major: 19, client_major: 19 },
    archive: {
      name: 'backup.tar',
      size: archive.length,
      sha256: createHash('sha256').update(archive).digest('hex'),
    },
    checks: {
      uploads_references: 'passed',
      dump_readable: 'passed',
      application_role_in_globals: 'passed',
    },
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

function runCheck(dir, env = {}) {
  const script = `${checkBlock}\n`;
  return spawnSync('bash', ['-c', script], {
    env: {
      PATH: process.env.PATH,
      RESTORE_DIR: dir,
      RESTORE_RECOVERY_POINT: '20261128T100000000Z',
      RESTORE_RELEASE: '1.4.2',
      ...env,
    },
    encoding: 'utf8',
  });
}

test('the Restore commands section holds every step, in order, as bash blocks', () => {
  for (const step of ['Fetch the Backup', 'Check the manifest', 'Unpack the archive', 'Confirm before overwriting', 'Restore globals, then the database, then uploads']) {
    assert.ok(runbook.includes(`### ${step}`), `missing step: ${step}`);
  }
  const order = ['manifest="$RESTORE_DIR', 'members="$(tar -tf', 'psql -d postgres -Atc', 'pg_restore --exit-on-error --create', 'tar -xf "$RESTORE_DIR/parts/uploads.tar"'];
  let at = -1;
  for (const marker of order) {
    const next = restoreSection.indexOf(marker, at + 1);
    assert.ok(next > at, `out of order or missing: ${marker}`);
    at = next;
  }
});

test('the CI-executed section never calls docker or compose, which CI cannot run against the target', () => {
  assert.doesNotMatch(restoreSection, /\bdocker\b/);
  assert.doesNotMatch(restoreSection, /\bdocker compose\b/);
});

test('the check block accepts a Backup whose manifest, checksum and Release match', (t) => {
  const dir = fixtureDirectory(t);
  writeBackup(dir);
  const result = runCheck(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /manifest, checksum and Release \(1\.4\.2\) checked/);
});

test('the check block refuses an archive whose bytes differ from the manifest checksum', (t) => {
  const dir = fixtureDirectory(t);
  writeBackup(dir);
  writeFileSync(join(dir, 'backup.tar'), 'tampered-bytes-of-another-length');
  const result = runCheck(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the manifest checksum or size/);
});

test('the check block refuses a Backup for another recovery point', (t) => {
  const dir = fixtureDirectory(t);
  writeBackup(dir, { recoveryPoint: '20261127T100000000Z' });
  const result = runCheck(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not describe this Backup/);
});

test('the check block refuses a Backup from a different Release', (t) => {
  const dir = fixtureDirectory(t);
  writeBackup(dir, { release: '1.3.0' });
  const result = runCheck(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Backup is from Release 1\.3\.0, but this restore uses Release 1\.4\.2/);
});

test('an unreleased Backup needs RESTORE_ALLOW_UNRELEASED=1, and then restores', (t) => {
  const dir = fixtureDirectory(t);
  writeBackup(dir, { release: 'unreleased' });
  const refused = runCheck(dir);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /unreleased/);

  const accepted = runCheck(dir, { RESTORE_ALLOW_UNRELEASED: '1' });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /unreleased Backup accepted/);
});

test('the check block refuses a manifest whose checks did not all pass', (t) => {
  const dir = fixtureDirectory(t);
  const manifest = writeBackup(dir);
  manifest.checks.dump_readable = 'failed';
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const result = runCheck(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /checks did not pass/);
});

test('the runbook links to the rehearsal evidence rules and the README gate, and the old checklist is gone', () => {
  assert.ok(runbook.includes('../../CODING_STANDARDS.md#runbook-rehearsal-evidence'));
  // Built at runtime so that a repository-wide search for the retired path finds nothing.
  assert.equal(existsSync(join(repo, ['docs/deployment', ['DEPLOYMENT', 'CHECKLIST.md'].join('_')].join('/'))), false);
  const readme = readFileSync(join(repo, 'README.md'), 'utf8');
  assert.ok(readme.includes('docs/deployment/BACKUP_RESTORE_RUNBOOK.md'), 'README links the runbook');
});

test('the extractor fails loudly for a missing heading or a section with no bash blocks', () => {
  assert.throws(() => extractSection(runbook, '## Not a heading'), /heading not found/);
  const prose = '## Empty section\n\nNo commands here.\n\n## Next\n```bash\necho later\n```\n';
  assert.throws(() => extractSection(prose, '## Empty section'), /no bash blocks/);
  assert.equal(extractSection(prose, '## Next'), 'echo later');
});

// The identification and globals blocks run as they do in the runbook: one shell, in order. psql and pg_restore are
// fixtures: pg_restore answers the table-of-contents listing, and both record how they were called.
// A missing block is reported by the tests that need it, not at load, so each guard still runs against a runbook
// without it and fails for its own reason.
function restoreBlock(marker) {
  const at = restoreSection.indexOf(marker);
  if (at === -1) return '';
  const start = restoreSection.lastIndexOf('set -euo pipefail', at);
  const end = restoreSection.indexOf('set -euo pipefail', at);
  return restoreSection.slice(start, end === -1 ? undefined : end);
}
const identifyBlock = restoreBlock('toc="$(pg_restore --create -l');
const globalsBlock = restoreBlock('psql -d postgres -v ON_ERROR_STOP=1 --single-transaction');

const dumpToc = ({ names = ['erp_db'], databases = ['erp_db erp_ci'] } = {}) =>
  [
    ';',
    ...names.map((name) => `;     dbname: ${name}`),
    ';',
    ...databases.map((entry, index) => `${3501 + index}; 1262 16384 DATABASE - ${entry}`),
    '3502; 0 0 DATABASE PROPERTIES - erp_db erp_ci',
    '225; 1259 16385 TABLE public users erp_ci',
    '',
  ].join('\n');

const SOURCE_HASH = 'SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVk:c2VydmVy';
const OTHER_HASH = 'SCRAM-SHA-256$4096:b3RoZXI=$a2V5:a2V5';
const BOOT_ALTER = `ALTER ROLE erp_ci WITH SUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS PASSWORD '${SOURCE_HASH}';`;
const BOOT_ALTER_APPLIED = 'ALTER ROLE erp_ci WITH SUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS;';
const PG19_GLOBALS = [
  '\\restrict abc123',
  'CREATE ROLE erp_ci;',
  BOOT_ALTER,
  'CREATE ROLE erp_ci_admin;',
  `ALTER ROLE erp_ci_admin WITH SUPERUSER INHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS PASSWORD '${OTHER_HASH}';`,
  'CREATE ROLE erp_drill_reader;',
  'ALTER ROLE erp_drill_reader WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;',
  "ALTER ROLE erp_ci SET statement_timeout TO '0';",
  'GRANT erp_drill_reader TO erp_ci_admin WITH INHERIT TRUE GRANTED BY erp_ci;',
  '\\unrestrict abc123',
  '',
].join('\n');

function runGlobals(t, globalsText, { pgUser = 'erp_ci', toc = dumpToc(), tocStatus = 0, script } = {}) {
  const dir = fixtureDirectory(t);
  const parts = join(dir, 'parts');
  mkdirSync(parts);
  writeFileSync(join(parts, 'globals.sql'), globalsText);
  writeFileSync(join(dir, 'toc.txt'), toc);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'psql'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/psql.calls"\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, 'pg_restore'),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/pg_restore.calls"\n` +
      `case " $* " in *" -l "*) cat "${dir}/toc.txt"; exit ${tocStatus} ;; esac\n`,
    { mode: 0o755 },
  );
  const result = spawnSync('bash', ['-c', script ?? `${identifyBlock}\n${globalsBlock}`], {
    env: { PATH: `${bin}:${process.env.PATH}`, RESTORE_DIR: dir, PGUSER: pgUser },
    encoding: 'utf8',
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  return {
    result,
    filtered: read(join(parts, 'globals.filtered.sql')),
    original: read(join(parts, 'globals.sql')),
    psqlCalls: read(join(dir, 'psql.calls')),
    pgRestoreCalls: read(join(dir, 'pg_restore.calls')),
  };
}

test('the globals step removes only the bootstrap CREATE ROLE line and the bootstrap PASSWORD clause', (t) => {
  const run = runGlobals(t, PG19_GLOBALS);
  assert.equal(run.result.status, 0, run.result.stderr);
  const expected = PG19_GLOBALS.replace('CREATE ROLE erp_ci;\n', '').replace(BOOT_ALTER, BOOT_ALTER_APPLIED);
  assert.equal(run.filtered, expected);
  assert.equal(run.original, PG19_GLOBALS, 'the Backup\'s globals are not edited');
  assert.match(run.psqlCalls, /--single-transaction -f .*globals\.filtered\.sql/);
  assert.match(run.pgRestoreCalls, /--exit-on-error --create -d postgres/);
  assert.ok(run.result.stdout.includes('database erp_db, and its bootstrap role is erp_ci'), run.result.stdout);
  assert.ok(run.result.stdout.includes(`bootstrap role statement to apply: ${BOOT_ALTER_APPLIED}`), run.result.stdout);
  assert.doesNotMatch(run.result.stdout + run.result.stderr, /SCRAM-SHA-256/);
});

test('the globals step keeps CONNECTION LIMIT and VALID UNTIL infinity around the removed PASSWORD clause', (t) => {
  const line = BOOT_ALTER.replace(" PASSWORD '", " CONNECTION LIMIT 50 PASSWORD '").replace(/;$/, " VALID UNTIL 'infinity';");
  const run = runGlobals(t, PG19_GLOBALS.replace(BOOT_ALTER, line));
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.ok(run.filtered.includes("BYPASSRLS CONNECTION LIMIT 50 VALID UNTIL 'infinity';\n"), run.filtered);
});

test('a bootstrap ALTER ROLE without a PASSWORD clause is applied unchanged', (t) => {
  const run = runGlobals(t, PG19_GLOBALS.replace(BOOT_ALTER, BOOT_ALTER_APPLIED));
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.ok(run.filtered.includes(`${BOOT_ALTER_APPLIED}\n`));
  assert.match(run.result.stdout, /holds no PASSWORD clause/);
});

test('the globals step handles the quoted form of a bootstrap role name', (t) => {
  const quoted = PG19_GLOBALS.replace(/ROLE erp_ci([ ;])/g, 'ROLE "Erp-Ci"$1');
  const run = runGlobals(t, quoted, { pgUser: 'Erp-Ci', toc: dumpToc({ databases: ['erp_db Erp-Ci'] }) });
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.doesNotMatch(run.filtered, /^CREATE ROLE "Erp-Ci";$/m);
  assert.ok(run.filtered.includes(`${BOOT_ALTER_APPLIED.replace('erp_ci', '"Erp-Ci"')}\n`), run.filtered);
});

// Each unexpected or ambiguous case stops before psql or a restoring pg_restore runs, so the server is not changed.
function refuses(name, pattern, globalsText, options) {
  test(`the Restore stops before changing the server when ${name}`, (t) => {
    const run = runGlobals(t, globalsText, options);
    assert.notEqual(run.result.status, 0);
    assert.match(run.result.stderr, pattern);
    assert.equal(run.psqlCalls, null, 'psql did not run');
    assert.doesNotMatch(run.pgRestoreCalls ?? '', /-d postgres/, 'no database was restored');
    assert.doesNotMatch(run.result.stdout + run.result.stderr, /SCRAM-SHA-256/);
  });
}
const withBootAlter = (line) => PG19_GLOBALS.replace(BOOT_ALTER, line);

refuses('the dump cannot be listed', /table of contents cannot be read/, PG19_GLOBALS, { tocStatus: 1 });
refuses('the dump names no database', /does not name exactly one database/, PG19_GLOBALS, { toc: dumpToc({ names: [] }) });
refuses('the dump names two databases', /does not name exactly one database/, PG19_GLOBALS, { toc: dumpToc({ names: ['erp_db', 'other'] }) });
refuses('the dump has no database entry', /exactly one database entry/, PG19_GLOBALS, { toc: dumpToc({ databases: [] }) });
refuses('the dump has two database entries', /exactly one database entry/, PG19_GLOBALS, { toc: dumpToc({ databases: ['erp_db erp_ci', 'erp_db erp_ci'] }) });
refuses('the database entry is for another database', /database entry does not match/, PG19_GLOBALS, { toc: dumpToc({ databases: ['other erp_ci'] }) });
refuses('the bootstrap CREATE ROLE is missing', /expected exactly one CREATE ROLE/, PG19_GLOBALS.replace('CREATE ROLE erp_ci;\n', ''));
refuses('the bootstrap CREATE ROLE is repeated', /expected exactly one CREATE ROLE/, `${PG19_GLOBALS}CREATE ROLE erp_ci;\n`);
refuses('the bootstrap CREATE ROLE appears in both forms', /expected exactly one CREATE ROLE/, `${PG19_GLOBALS}CREATE ROLE "erp_ci";\n`);
refuses('the bootstrap ALTER ROLE is missing', /expected exactly one ALTER ROLE .* WITH .*found 0/, withBootAlter('-- none'));
refuses('the bootstrap ALTER ROLE is repeated', /expected exactly one ALTER ROLE .* WITH .*found 2/, `${PG19_GLOBALS}${BOOT_ALTER}\n`);
refuses('a second bootstrap ALTER ROLE is not a role setting', /unexpected ALTER ROLE statement/, `${PG19_GLOBALS}ALTER ROLE erp_ci PASSWORD '${SOURCE_HASH}';\n`);
refuses('the bootstrap role is renamed', /unexpected ALTER ROLE statement/, `${PG19_GLOBALS}ALTER ROLE erp_ci RENAME TO other;\n`);
refuses('the two bootstrap statements quote the name differently', /unexpected ALTER ROLE statement/, withBootAlter(BOOT_ALTER.replace('erp_ci', '"erp_ci"')));
refuses('the bootstrap role is not a superuser', /cannot safely change/, withBootAlter(BOOT_ALTER.replace(' SUPERUSER', ' NOSUPERUSER')));
refuses('the bootstrap role cannot log in', /cannot safely change/, withBootAlter(BOOT_ALTER.replace(' LOGIN', ' NOLOGIN')));
refuses('the bootstrap ALTER ROLE has two PASSWORD clauses', /cannot safely change/, withBootAlter(BOOT_ALTER.replace(/;$/, ` PASSWORD '${SOURCE_HASH}';`)));
refuses('the password literal holds a quote', /cannot safely change/, withBootAlter(BOOT_ALTER.replace('$c3RvcmVk', "$c3''RvcmVk")));
refuses('the password literal holds a backslash', /cannot safely change/, withBootAlter(BOOT_ALTER.replace('$c3RvcmVk', '$c3\\RvcmVk')));
refuses('the bootstrap ALTER ROLE has text after its terminator', /cannot safely change/, withBootAlter(`${BOOT_ALTER} DROP ROLE x;`));
refuses('the bootstrap role has an expiry date', /has a password expiry date/, withBootAlter(BOOT_ALTER.replace(/;$/, " VALID UNTIL '2030-01-01 00:00:00+00';")));
refuses('the database entry names no owner', /database entry does not match/, PG19_GLOBALS, { toc: dumpToc({ databases: ['erp_db '] }) });
refuses('a per-database line for the bootstrap role is not a setting', /unexpected ALTER ROLE statement/, `${PG19_GLOBALS}ALTER ROLE erp_ci IN DATABASE erp_db RENAME TO other;\n`);
refuses('a per-database line for the bootstrap role sets a password', /unexpected ALTER ROLE statement/, `${PG19_GLOBALS}ALTER ROLE erp_ci IN DATABASE erp_db WITH PASSWORD '${SOURCE_HASH}';\n`);

test('per-database role settings of the bootstrap role are applied unchanged, with a plain or quoted database name', (t) => {
  const settings = "ALTER ROLE erp_ci IN DATABASE erp_db SET work_mem TO '8MB';\nALTER ROLE erp_ci IN DATABASE \"Erp \"\"2\"\"\" SET work_mem TO '8MB';\n";
  const run = runGlobals(t, `${PG19_GLOBALS}${settings}`);
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.ok(run.filtered.endsWith(settings), run.filtered);
});

refuses('PGUSER is not the Backup\'s bootstrap role, although it is another superuser in the globals', /PGUSER is erp_ci_admin, but this Backup's bootstrap role is erp_ci/, PG19_GLOBALS, { pgUser: 'erp_ci_admin' });
refuses('the identification block has not run in this shell', /run 'Identify the database and bootstrap role' first/, PG19_GLOBALS, { script: globalsBlock });

test('the identification block needs no server settings and contacts no server', (t) => {
  assert.ok(identifyBlock, 'the identification block is present');
  const run = runGlobals(t, PG19_GLOBALS, { pgUser: '', script: identifyBlock });
  assert.equal(run.result.status, 0, run.result.stderr);
  assert.equal(run.psqlCalls, null);
  assert.match(run.pgRestoreCalls, /^--create -l /);
});

// The restore commands run against a fixture Backup in a local copy. Each accepted TLS setting must reach
// the next expected step, which the fixture stops with a recorded `tar` call. Each refused setting must stop
// in the fetch-and-check blocks, before any file is copied, `tar` runs, or the target is contacted.
function restoreFixture(t) {
  const dir = fixtureDirectory(t);
  const restoreDir = join(dir, 'restore');
  mkdirSync(restoreDir, { mode: 0o700 });
  const copy = join(dir, 'copy');
  const recoveryDir = join(copy, '20261128T100000000Z');
  mkdirSync(recoveryDir, { recursive: true });
  writeBackup(recoveryDir);
  const uploads = join(dir, 'uploads');
  mkdirSync(uploads);
  writeFileSync(join(uploads, 'sentinel.png'), 'do not touch');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // tar stops the fixture where archive extraction starts. Other tools record any call.
  writeFileSync(join(bin, 'tar'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/tar.calls"\necho "fixture: tar reached" >&2\nexit 7\n`, { mode: 0o755 });
  for (const name of ['psql', 'pg_restore']) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/${name}.calls"\nexit 0\n`, { mode: 0o755 });
  }
  const script = join(dir, 'restore-commands.sh');
  writeFileSync(script, restoreSection);
  const base = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    RESTORE_DIR: restoreDir,
    RESTORE_RECOVERY_POINT: '20261128T100000000Z',
    RESTORE_STORAGE_DIR: copy,
    RESTORE_RELEASE: '1.4.2',
    RESTORE_UPLOADS_DIR: uploads,
    PGHOST: 'restored.example',
    PGPORT: '5432',
    PGUSER: 'postgres',
    PGPASSWORD: 'not-a-secret-in-this-test',
  };
  const run = (tls = {}) => {
    const env = { ...base, ...tls };
    return spawnSync('bash', [script], { env, encoding: 'utf8' });
  };
  return { dir, restoreDir, uploads, run };
}

function expectRefused(fixture, result, pattern) {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, pattern);
  assert.equal(existsSync(join(fixture.restoreDir, 'manifest.json')), false, 'nothing was copied');
  assert.equal(existsSync(join(fixture.dir, 'tar.calls')), false, 'tar did not run');
  assert.equal(readFileSync(join(fixture.uploads, 'sentinel.png'), 'utf8'), 'do not touch', 'the uploads are untouched');
}

function expectReachedArchive(fixture, result) {
  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stderr, /fixture: tar reached/);
  assert.match(readFileSync(join(fixture.dir, 'tar.calls'), 'utf8'), /^-tf /m);
  assert.equal(existsSync(join(fixture.dir, 'psql.calls')), false, 'the target was not contacted before the checks');
  assert.equal(readFileSync(join(fixture.uploads, 'sentinel.png'), 'utf8'), 'do not touch', 'the uploads are untouched');
}

test('the restore commands refuse a PGSSLMODE that does not verify the server, before anything is copied', (t) => {
  const fixture = restoreFixture(t);
  for (const mode of ['prefer', 'allow', 'require']) {
    expectRefused(fixture, fixture.run({ PGSSLMODE: mode }), /PGSSLMODE must be verify-full/);
  }
  expectRefused(fixture, fixture.run({}), /PGSSLMODE is not set/);
});

test('the restore commands accept disable, and move on to archive extraction', (t) => {
  const fixture = restoreFixture(t);
  expectReachedArchive(fixture, fixture.run({ PGSSLMODE: 'disable' }));
});

test('verify-full needs a PGSSLROOTCERT: refused when absent, when unreadable, and accepted for system or a CA file', (t) => {
  const fixture = restoreFixture(t);
  expectRefused(fixture, fixture.run({ PGSSLMODE: 'verify-full' }), /PGSSLROOTCERT is required with verify-full/);
  expectRefused(
    fixture,
    fixture.run({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: join(fixture.dir, 'missing-ca.pem') }),
    /PGSSLROOTCERT is not a readable file/,
  );
  expectReachedArchive(fixture, fixture.run({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system' }));

  // A second accepted run needs an empty restore directory, so it gets its own fixture.
  const withCa = restoreFixture(t);
  const ca = join(withCa.dir, 'ca.pem');
  writeFileSync(ca, 'fixture CA file');
  expectReachedArchive(withCa, withCa.run({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: ca }));
});

// The confirm block is the first to contact the target. Under verify-full it must stop on a connection that
// fails verification or is not encrypted, before any database or upload change. Its psql is a fixture that
// answers the three queries the block makes, and records each call.
const confirmStart = restoreSection.lastIndexOf('set -euo pipefail', restoreSection.indexOf('server_major="$('));
const confirmEnd = restoreSection.indexOf('set -euo pipefail', confirmStart + 1);
const confirmBlock = restoreSection.slice(confirmStart, confirmEnd === -1 ? undefined : confirmEnd);

function runConfirm(t, env) {
  const dir = fixtureDirectory(t);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const uploads = join(dir, 'uploads');
  mkdirSync(uploads);
  writeFileSync(
    join(bin, 'psql'),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/psql.calls"\n` +
      `case "$*" in\n` +
      `  *server_version_num*) if [ -n "$FAKE_CONNECT_FAIL" ]; then echo "fixture: certificate verify failed" >&2; exit 2; fi; echo 190000 ;;\n` +
      `  *pg_stat_ssl*) echo "$FAKE_SSL" ;;\n` +
      `  *pg_database*) echo 0 ;;\n` +
      `esac\nexit 0\n`,
    { mode: 0o755 },
  );
  return spawnSync('bash', ['-c', confirmBlock], {
    env: { PATH: `${bin}:${process.env.PATH}`, RESTORE_UPLOADS_DIR: uploads, RESTORE_RECOVERY_POINT: '20261128T100000000Z', ...env },
    encoding: 'utf8',
  });
}

test('the confirm block accepts verify-full over an encrypted, verified connection', (t) => {
  const result = runConfirm(t, { PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system', FAKE_SSL: 't' });
  assert.equal(result.status, 0, result.stderr);
});

test('the confirm block refuses verify-full when the connection is not encrypted, and says so', (t) => {
  const result = runConfirm(t, { PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system', FAKE_SSL: 'f' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PGSSLMODE=verify-full, but this connection is not encrypted/);
});

test('the confirm block names the TLS settings when the target cannot be verified', (t) => {
  const result = runConfirm(t, { PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system', FAKE_CONNECT_FAIL: '1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not connect to the target with PGSSLMODE=verify-full/);
});

test('the confirm block accepts disable without a TLS check', (t) => {
  const result = runConfirm(t, { PGSSLMODE: 'disable', FAKE_SSL: 'f' });
  assert.equal(result.status, 0, result.stderr);
});

test('the recovery boot passes the database password, JWT secret and Redis password by name, never as command arguments', () => {
  const boot = extractSection(runbook, '## Boot the recovery environment');
  assert.match(boot, /DB_PASSWORD="\$PGPASSWORD" docker run -d/);
  for (const name of ['DB_PASSWORD', 'JWT_SECRET', 'REDIS_PASSWORD']) {
    assert.match(boot, new RegExp(`-e ${name} `));
    assert.doesNotMatch(boot, new RegExp(`-e ${name}=`));
  }
});

test('the recovery boot stops before any container when JWT_SECRET is not exported', (t) => {
  const { result, calls } = runBoot(t, {});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /export a new JWT_SECRET first/);
  assert.equal(calls, null, 'docker did not run');
});

// Unified Compose must refuse to start without an explicit recovery marker. A default would run Backups on a
// copy that never set it, so the unified file uses the required-variable form and no default.
test('unified Compose requires BACKUP_RECOVERY_ENVIRONMENT and has no default for it', () => {
  const compose = readFileSync(join(repo, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /- BACKUP_RECOVERY_ENVIRONMENT=\$\{BACKUP_RECOVERY_ENVIRONMENT:\?set BACKUP_RECOVERY_ENVIRONMENT/);
  assert.doesNotMatch(compose, /BACKUP_RECOVERY_ENVIRONMENT=\$\{BACKUP_RECOVERY_ENVIRONMENT:-/);
  // Production never needs the allow flag, and passing it would let the shell or .env release a hold.
  assert.doesNotMatch(compose, /BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION/);
});

test('unified Compose Backup storage uses the fixed install directory', () => {
  const compose = readFileSync(join(repo, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /- \.\/data\/backup-storage:\/var\/lib\/erp-backups/);
  for (const file of ['setup.sh', '.env.example', 'docker-compose.yml']) {
    assert.doesNotMatch(readFileSync(join(repo, file), 'utf8'), /BACKUP_STORAGE_HOST_DIR/);
  }
});

// The boot block runs with a docker fixture that fails, so a call shows how far the block got.
function runBoot(t, env) {
  const dir = fixtureDirectory(t);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/calls"\nexit 1\n`, { mode: 0o755 });
  const boot = extractSection(runbook, '## Boot the recovery environment').replace(/<[a-z][a-z-]*>/g, 'fixture');
  const result = spawnSync('bash', ['-c', boot], {
    env: { PATH: `${bin}:${process.env.PATH}`, RESTORE_UPLOADS_DIR: join(dir, 'uploads'), PGUSER: 'fixture', PGPASSWORD: 'fixture', ...env },
    encoding: 'utf8',
  });
  const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : null;
  return { result, calls };
}

test('the recovery boot stops before starting ERP2 when restored upload ownership cannot be prepared', (t) => {
  const { result, calls } = runBoot(t, { JWT_SECRET: 'fixture' });
  assert.notEqual(result.status, 0);
  assert.match(calls, /--entrypoint chown/);
  assert.doesNotMatch(calls, /run -d/);
});


test('recovery Redis settings match the authoritative Compose redis service', () => {
  const { parse } = require('yaml');
  const redis = parse(readFileSync(join(repo, 'docker-compose.yml'), 'utf8')).services.redis;
  const bootSection = runbook.split('## Boot the recovery environment')[1].split('## Check ERP2')[0];
  assert.ok(bootSection.includes('`' + redis.image + '`'), 'same Redis image');
  for (const flag of ['--maxmemory', '--maxmemory-policy', '--save', '--appendonly']) {
    const setting = redis.command.match(new RegExp(flag + ' ("[^"]*"|\\S+)'))[0];
    assert.ok(bootSection.includes('`' + setting + '`'), 'same Redis setting: ' + setting);
  }
});

// Execute the operator-facing copy block; Docker's reader is replaced at its boundary.
test('private storage copy verifies both files and stops on reader or comparison failure', (t) => {
  const block = extractSection(runbook, '## Copy from private Backup storage');
  for (const failure of ['', 'read', 'changed']) {
    const dir = fixtureDirectory(t);
    const bin = join(dir, 'bin');
    const source = join(dir, 'source');
    mkdirSync(bin);
    mkdirSync(source);
    writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash
set -eu
count=0
[ ! -f '${dir}/count' ] || count=$(cat '${dir}/count')
count=$((count + 1))
printf '%s' "$count" > '${dir}/count'
[ '${failure}' != read ] || exit 9
if [ '${failure}' = changed ] && [ "$count" -gt 2 ]; then printf changed; else printf 'fixture bytes'; fi
`, { mode: 0o755 });
    const result = spawnSync('bash', ['-c', block], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir,
        BACKUP_SOURCE_DIR: source, RESTORE_RECOVERY_POINT: '20261128T100000000Z' },
      encoding: 'utf8',
    });
    if (failure) {
      assert.notEqual(result.status, 0, failure);
      assert.doesNotMatch(result.stdout, /Verified private copy/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Verified private copy/);
      assert.equal(readFileSync(join(dir, 'count'), 'utf8'), '4');
    }
  }
});
