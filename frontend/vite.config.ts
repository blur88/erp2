import { configDefaults, defineConfig } from 'vitest/config'
import { createLogger } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { resolveAppVersion } from './src/config/app-version.ts'

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const isVitest =
    mode === 'test' ||
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST != null ||
    process.argv.some((arg) => arg.includes('vitest'))

  const baseLogger = createLogger()
  const vitestLogger = {
    ...baseLogger,
    error(message: string, options?: any) {
      if (
        typeof message === 'string' &&
        (message.includes('WebSocket server error') || message.includes('listen EPERM'))
      ) {
        return
      }

      baseLogger.error(message, options)
    },
  }

  return {
    customLogger: isVitest ? vitestLogger : undefined,
    plugins: isVitest ? [] : [react()],
    define: {
      __APP_VERSION__: JSON.stringify(resolveAppVersion(process.env)),
    },
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, './src'),
        '@/components': path.resolve(import.meta.dirname, './src/components'),
        '@/pages': path.resolve(import.meta.dirname, './src/pages'),
        '@/hooks': path.resolve(import.meta.dirname, './src/hooks'),
        '@/services': path.resolve(import.meta.dirname, './src/services'),
        '@/store': path.resolve(import.meta.dirname, './src/store'),
        '@/utils': path.resolve(import.meta.dirname, './src/utils'),
        '@/types': path.resolve(import.meta.dirname, './src/types'),
        '@/styles': path.resolve(import.meta.dirname, './src/styles'),
        '@/assets': path.resolve(import.meta.dirname, './src/assets'),
      },
    },
    server: isVitest
      ? {
          host: '127.0.0.1',
          hmr: false,
        }
      : {
          port: 3000,
          host: true,
          proxy: {
            '/api': {
              target: 'http://localhost:3001',
              changeOrigin: true,
              secure: false,
            },
            '/socket.io': {
              target: 'http://localhost:3001',
              changeOrigin: true,
              ws: true,
            },
          },
        },
    root: '.',
    publicDir: 'public',
    build: {
      outDir: 'dist',
      sourcemap: true,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor',
                test: /node_modules[\\/](react|react-dom)[\\/]/,
                priority: 50,
              },
              {
                name: 'mui',
                test: /node_modules[\\/]@mui[\\/]/,
                priority: 40,
              },
              {
                name: 'charts',
                test: /node_modules[\\/](chart\.js|react-chartjs-2)[\\/]/,
                priority: 30,
              },
              {
                name: 'router',
                test: /node_modules[\\/](react-router|react-router-dom)[\\/]/,
                priority: 20,
              },
              {
                name: 'redux',
                test: /node_modules[\\/](@reduxjs[\\/]toolkit|react-redux)[\\/]/,
                priority: 10,
              },
            ],
          },
        },
      },
    },
    test: {
      // Preserve Vitest's console and CI reporters; add JUnit only for run mode (#1910).
      reporters: process.argv.includes('--run')
        ? [...configDefaults.reporters, 'junit']
        : configDefaults.reporters,
      globals: true,
      server: {
        deps: {
          inline: [/@mui\//, /react-transition-group/],
        },
      },
      setupFiles: ['./src/test/setup.ts', './src/setupTests.ts'],
      api: false,
      maxWorkers: 3,
      execArgv: ['--max-old-space-size=1536'],
      testTimeout: 30000,
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        '**/cypress/**',
        '**/.{idea,git,cache,output,temp}/**',
        '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
      ],
      // Environment per file extension (#1308). Both projects inherit everything
      // above via `extends: true`. `environmentMatchGlobs` did this before, but
      // Vitest 5 drops it silently; src/test/environment.test.ts fails if the
      // routing is ever ignored again. A `.test.ts` that needs a DOM opts in
      // with a `// @vitest-environment jsdom` docblock.
      projects: [
        {
          extends: true,
          test: { name: 'node', include: ['src/**/*.test.ts'], environment: 'node' },
        },
        {
          extends: true,
          test: { name: 'jsdom', include: ['src/**/*.test.tsx'], environment: 'jsdom' },
        },
      ],
    },
  }
})
