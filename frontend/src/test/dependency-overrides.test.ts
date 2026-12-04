// Exercise the shared override CLI with frontend Vitest discovery (#2165).
import { test, onTestFinished } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

const root = resolve(import.meta.dirname, '../../..')
const checker = join(root, 'backend/scripts/check-dependency-overrides.mjs')
const fixtures = join(
  root,
  'backend/scripts/__tests__/fixtures/dependency-overrides',
)

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'frontend-overrides-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const manifest = JSON.parse(
    readFileSync(join(fixtures, 'shared/package.json')),
  )
  delete manifest.jest
  manifest.type = 'module'
  manifest.devDependencies = { vitest: '^5.0.0' }
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest))
  writeFileSync(
    join(directory, 'package-lock.json'),
    readFileSync(join(fixtures, 'shared/package-lock.json')),
  )
  symlinkSync(
    join(root, 'frontend/node_modules'),
    join(directory, 'node_modules'),
    'dir',
  )
  // Load the real frontend config, including both projects and inherited excludes.
  writeFileSync(
    join(directory, 'vite.config.ts'),
    `export { default } from ${JSON.stringify(join(root, 'frontend/vite.config.ts'))}\n`,
  )
  for (const spec of [
    'src/dependency.test.ts',
    'src/dependency.test.tsx',
    'src/dist/dependency.test.ts',
    'src/dependency.spec.ts',
    'notes/dependency.test.ts',
  ]) {
    mkdirSync(resolve(directory, spec, '..'), { recursive: true })
    writeFileSync(join(directory, spec), '')
  }
  execFileSync('git', ['init', '--quiet'], { cwd: directory })
  execFileSync('git', ['add', '.'], { cwd: directory })
  execFileSync(
    'git',
    [
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    ],
    { cwd: directory },
  )
  const entries = JSON.parse(
    readFileSync(join(fixtures, 'shared-exceptions.json')),
  )
  return { directory, entries }
}

function check({ directory, entries }, spec) {
  writeFileSync(
    join(directory, 'allowlist.json'),
    JSON.stringify(entries.map((entry) => ({ ...entry, spec }))),
  )
  return spawnSync(
    process.execPath,
    [
      checker,
      directory,
      join(fixtures, 'documented.md'),
      join(directory, 'allowlist.json'),
    ],
    { encoding: 'utf8' },
  )
}

test(
  'accepts tracked specs discovered in both actual frontend Vitest projects',
  { timeout: 120000 },
  () => {
    const project = fixture()
    for (const spec of ['src/dependency.test.ts', 'src/dependency.test.tsx']) {
      const result = check(project, spec)
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /checks passed/)
    }
  },
)

test(
  'rejects tracked files excluded by frontend project includes or inherited excludes',
  { timeout: 120000 },
  () => {
    const project = fixture()
    for (const spec of [
      'src/dist/dependency.test.ts',
      'src/dependency.spec.ts',
      'notes/dependency.test.ts',
    ]) {
      const result = check(project, spec)
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /not in the Vitest test suite/)
    }
  },
)

test(
  'preserves spec reference safeguards for frontend exceptions',
  { timeout: 120000 },
  () => {
    const project = fixture()
    for (const [spec, message] of [
      [undefined, /Missing spec/],
      [42, /Invalid spec/],
      ['/absolute.test.ts', /Invalid spec/],
      ['src/absent.test.ts', /Nonexistent spec/],
    ]) {
      const result = check(project, spec)
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, message)
    }
    writeFileSync(join(project.directory, 'src/untracked.test.ts'), '')
    const result = check(project, 'src/untracked.test.ts')
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /Untracked spec/)
  },
)

test(
  'rejects stale frontend exceptions when any exact identity field changes',
  { timeout: 120000 },
  () => {
    for (const field of [
      'parent',
      'parentVersion',
      'dependency',
      'declared',
      'resolved',
    ]) {
      const project = fixture()
      project.entries[0][field] += '-changed'
      const result = check(project, 'src/dependency.test.ts')
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /Stale allowlist entry/)
      assert.match(
        result.stderr,
        /archiver-utils@2.1.0 -> glob: declared \^7.1.4, resolved 14.0.6/,
      )
    }
  },
)

test(
  'checks only the selected project documentation section',
  { timeout: 120000 },
  () => {
    const project = fixture()
    const docs = join(project.directory, 'overrides.md')
    writeFileSync(
      docs,
      '# Overrides\n\n## Backend\n\n| `glob` | Backend only | Remove later |\n\n## Frontend\n\n| `other` | Frontend only | Remove later |\n',
    )
    writeFileSync(join(project.directory, 'allowlist.json'), '[]')
    const result = spawnSync(
      process.execPath,
      [
        checker,
        project.directory,
        `${docs}#frontend`,
        join(project.directory, 'allowlist.json'),
      ],
      { encoding: 'utf8' },
    )
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /Undocumented override key "glob"/)
    assert.match(result.stderr, /Stale documented override key "other"/)
    const backend = spawnSync(
      process.execPath,
      [
        checker,
        project.directory,
        `${docs}#backend`,
        join(project.directory, 'allowlist.json'),
      ],
      { encoding: 'utf8' },
    )
    assert.equal(backend.status, 1, backend.stderr)
    assert.doesNotMatch(backend.stderr, /documented override key/)
    const missing = spawnSync(
      process.execPath,
      [
        checker,
        project.directory,
        `${docs}#missing`,
        join(project.directory, 'allowlist.json'),
      ],
      { encoding: 'utf8' },
    )
    assert.equal(missing.status, 2, missing.stderr)
    assert.match(missing.stderr, /Missing documentation section/)
  },
)

test(
  'rejects the observed Vite/Rolldown incompatibilities without an exception',
  { timeout: 120000 },
  () => {
    const project = fixture()
    for (const [version, declared] of [
      ['8.3.8', '~1.2.18'],
      ['8.4.1', '~1.3.4'],
    ]) {
      writeFileSync(
        join(project.directory, 'package.json'),
        JSON.stringify({
          name: 'rolldown-fixture',
          version: '1.0.0',
          dependencies: { vite: version },
          overrides: { rolldown: '1.0.0-rc.16' },
        }),
      )
      writeFileSync(
        join(project.directory, 'package-lock.json'),
        JSON.stringify({
          name: 'rolldown-fixture',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': {
              name: 'rolldown-fixture',
              version: '1.0.0',
              dependencies: { vite: version },
            },
            'node_modules/vite': {
              version,
              dependencies: { rolldown: declared },
            },
            'node_modules/rolldown': { version: '1.0.0-rc.16' },
          },
        }),
      )
      writeFileSync(
        join(project.directory, 'docs.md'),
        '| `rolldown` | Historical workaround | Remove after interop test passes |\n',
      )
      writeFileSync(join(project.directory, 'allowlist.json'), '[]')
      const result = spawnSync(
        process.execPath,
        [
          checker,
          project.directory,
          join(project.directory, 'docs.md'),
          join(project.directory, 'allowlist.json'),
        ],
        { encoding: 'utf8' },
      )
      assert.equal(result.status, 1, result.stderr)
      assert.ok(
        result.stderr.includes(
          `vite@${version} -> rolldown: declared ${declared}, resolved 1.0.0-rc.16`,
        ),
        result.stderr,
      )
    }
  },
)

test(
  'rejects frontend specs that escape the repository through a symlink',
  { timeout: 120000 },
  () => {
    const project = fixture()
    const outside = mkdtempSync(join(tmpdir(), 'outside-spec-'))
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }))
    writeFileSync(join(outside, 'outside.test.ts'), '')
    symlinkSync(
      join(outside, 'outside.test.ts'),
      join(project.directory, 'src/outside.test.ts'),
    )
    execFileSync('git', ['add', 'src/outside.test.ts'], {
      cwd: project.directory,
    })
    const result = check(project, 'src/outside.test.ts')
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /outside the repository/)
  },
)
