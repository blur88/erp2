// Cover both installed flatted consumers after removing its override (#2165).
import { test, expect } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { gunzipSync } from 'node:zlib'

const fromApp = createRequire(import.meta.url)
const fromCache = createRequire(fromApp.resolve('flat-cache'))
const fromUI = createRequire(fromApp.resolve('@vitest/ui/reporter'))

test('flat-cache persists and reloads cyclic cache data through flatted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dependency-cache-'))
  const { create } = fromApp('flat-cache')
  try {
    const value: { name: string; self?: unknown } = { name: 'erp' }
    value.self = value
    const cache = create({ cacheDir: directory, cacheId: 'compatibility' })
    cache.set('value', value)
    cache.save(true)
    const restored = create({
      cacheDir: directory,
      cacheId: 'compatibility',
    }).get('value')
    expect(restored.name).toBe('erp')
    expect(restored.self).toBe(restored)
    expect(fromCache('flatted/package.json').version).toBe(
      fromUI('flatted/package.json').version,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('Vitest HTML reporter serializes a real passing run through flatted', async () => {
  const directory = await mkdtemp(
    join(process.cwd(), 'node_modules/.html-reporter-'),
  )
  try {
    await writeFile(
      join(directory, 'passing.test.js'),
      "import { test, expect } from 'vitest'; test('report compatibility', () => expect(2 + 2).toBe(4));",
    )
    await writeFile(
      join(directory, 'vitest.config.mjs'),
      `export default {
      test: { root: ${JSON.stringify(directory)}, include: ['passing.test.js'], exclude: [],
        reporters: [['html', { outputDir: './report' }]], maxWorkers: 1 }
    }`,
    )
    await promisify(execFile)(
      process.execPath,
      [
        join(dirname(fromApp.resolve('vitest/package.json')), 'vitest.mjs'),
        'run',
        '--config',
        join(directory, 'vitest.config.mjs'),
      ],
      { cwd: directory, timeout: 20000 },
    )
    const report = fromUI('flatted').parse(
      gunzipSync(
        await readFile(join(directory, 'report/ui/html.meta.json.gz')),
      ).toString(),
    )
    expect(report.unhandledErrors).toEqual([])
    expect(report.files).toHaveLength(1)
    expect(report.files[0].tasks[0].name).toBe('report compatibility')
    expect(report.files[0].tasks[0].result.state).toBe('pass')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
