// Verify the application's current Axios ESM consumer in production output (#2165).
// This does not claim to reproduce the historical Rolldown rc.17 CJS defect.
import { test, expect, vi } from 'vitest'
import { build } from 'vite'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

test('production output resolves Axios ESM and executes the application auth client', async () => {
  const directory = await mkdtemp(
    join(process.cwd(), 'node_modules/.axios-bundle-'),
  )
  const axiosResolutions: Array<{ importer: string; id: string }> = []
  try {
    const entry = join(directory, 'entry.js')
    await writeFile(
      entry,
      `
      import axios from 'axios';
      export async function request() {
        axios.defaults.adapter = async config => ({
          data: { url: axios.getUri(config), method: config.method,
            body: JSON.parse(config.data), contentType: config.headers.get('Content-Type') },
          status: 200, statusText: 'OK', headers: {}, config,
        });
        // Load the real consumer after configuring the transport boundary.
        // authApi's module initialization calls the real bundled axios.create.
        const { authApi } = await import(${JSON.stringify(resolve('src/services/authApi.ts'))});
        const response = await authApi.login({ username: 'compatibility', password: 'fixture' });
        return { createType: typeof axios.create, data: response.data };
      }
    `,
    )
    await build({
      configFile: resolve('vite.config.ts'),
      mode: 'production',
      logLevel: 'silent',
      plugins: [
        {
          name: 'record-axios-entry',
          moduleParsed({ id, importedIds }) {
            for (const imported of importedIds) {
              if (imported.includes('/axios/'))
                axiosResolutions.push({ importer: id, id: imported })
            }
          },
        },
      ],
      build: {
        outDir: join(directory, 'output'),
        sourcemap: false,
        lib: { entry, formats: ['es'], fileName: () => 'bundle.mjs' },
      },
    })
    const authResolution = axiosResolutions.find(({ importer }) =>
      importer.endsWith('/src/services/authApi.ts'),
    )
    expect(authResolution?.id).toMatch(/\/axios\/index\.js$/)
    vi.stubGlobal('window', {
      __ENV__: { VITE_API_BASE_URL: 'https://erp.invalid/api' },
    })
    const bundled = await import(
      /* @vite-ignore */ pathToFileURL(join(directory, 'output/bundle.mjs'))
        .href
    )
    await expect(bundled.request()).resolves.toEqual({
      createType: 'function',
      data: {
        url: 'https://erp.invalid/api/auth/login',
        method: 'post',
        body: { username: 'compatibility', password: 'fixture' },
        contentType: 'application/json',
      },
    })
  } finally {
    vi.unstubAllGlobals()
    await rm(directory, { recursive: true, force: true })
  }
}, 60000)
