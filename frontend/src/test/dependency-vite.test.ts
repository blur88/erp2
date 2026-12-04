// The production bundler must preserve axios' default export (#2165).
import { test, expect } from 'vitest'
import { build } from 'vite'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

test('Vite production output can create an axios client and dispatch a request', async () => {
  // Keep the entry in the project so its imports resolve the installed tree.
  const directory = await mkdtemp(
    join(process.cwd(), 'node_modules/.axios-bundle-'),
  )
  try {
    const entry = join(directory, 'entry.js')
    await writeFile(
      entry,
      `
      import axios from 'axios';
      const client = axios.create({ baseURL: 'https://erp.invalid/api' });
      client.interceptors.request.use(config => {
        config.headers.set('X-ERP-Test', 'bundled');
        return config;
      });
      export async function request() {
        const response = await client.get('/health', { adapter: async config => ({
          data: { url: client.getUri(config), header: config.headers.get('X-ERP-Test') },
          status: 200, statusText: 'OK', headers: {}, config,
        }) });
        return response.data;
      }
    `,
    )
    await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        outDir: join(directory, 'output'),
        lib: { entry, formats: ['es'], fileName: () => 'bundle.mjs' },
      },
    })
    const bundled = await import(
      /* @vite-ignore */ pathToFileURL(join(directory, 'output/bundle.mjs'))
        .href
    )
    await expect(bundled.request()).resolves.toEqual({
      url: 'https://erp.invalid/api/health',
      header: 'bundled',
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
