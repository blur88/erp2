import { afterAll, afterEach, beforeAll } from 'vitest'

import { server } from '@/mocks/server'

beforeAll(() => server.listen({ onUnhandledFrame: 'warn' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())
