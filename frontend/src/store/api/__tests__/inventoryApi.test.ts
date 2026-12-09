import { configureStore } from '@reduxjs/toolkit'
import { describe, expect, it, vi } from 'vitest'

import { inventoryApiSlice } from '@/store/api/inventoryApi'

const { mockApi } = vi.hoisted(() => ({
  // This API path uses Axios's config-object overload.
  mockApi: vi.fn<(config: import('axios').AxiosRequestConfig) => Promise<{ data: unknown }>>(),
}))

vi.mock('@/services/api', () => ({ default: mockApi }))

describe('inventoryApiSlice', () => {
  it('defines core inventory endpoints', () => {
    expect(inventoryApiSlice.endpoints.getProducts).toBeDefined()
    expect(inventoryApiSlice.endpoints.createProduct).toBeDefined()
    expect(inventoryApiSlice.endpoints.updateProduct).toBeDefined()
    expect(inventoryApiSlice.endpoints.getCategories).toBeDefined()
    expect(inventoryApiSlice.endpoints.getDashboardStats).toBeDefined()
    expect(inventoryApiSlice.endpoints.getStockMovements).toBeDefined()
    expect(inventoryApiSlice.endpoints.getOutOfStockProducts).toBeDefined()
    expect(inventoryApiSlice.endpoints.getStockAdjustments).toBeDefined()
    expect(inventoryApiSlice.endpoints.createStockAdjustment).toBeDefined()
    expect(inventoryApiSlice.endpoints.updateStockAdjustment).toBeDefined()
    expect(inventoryApiSlice.endpoints.completeStockAdjustment).toBeDefined()
    expect(inventoryApiSlice.endpoints.updateStockAdjustmentNotes).toBeDefined()
    expect(inventoryApiSlice.endpoints.revertStockAdjustment).toBeDefined()
    expect(inventoryApiSlice.endpoints.createCategory).toBeDefined()
    expect(inventoryApiSlice.endpoints.updateCategory).toBeDefined()
    expect(inventoryApiSlice.endpoints.getCategoryBySlug).toBeDefined()
    expect(inventoryApiSlice.endpoints.setCategoryEnabled).toBeDefined()
    expect(inventoryApiSlice.endpoints.checkProductDuplicate).toBeDefined()
    expect(inventoryApiSlice.endpoints.checkCategoryDuplicate).toBeDefined()
  })
})

describe('getProducts params', () => {
  it('sends uppercase sortOrder ASC by default', async () => {
    mockApi.mockResolvedValue({ data: { data: [], meta: { total: 0 } } })

    const store = configureStore({
      reducer: { [inventoryApiSlice.reducerPath]: inventoryApiSlice.reducer },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware().concat(inventoryApiSlice.middleware),
    })

    await store.dispatch(inventoryApiSlice.endpoints.getProducts.initiate(undefined))

    expect(mockApi).toHaveBeenCalledTimes(1)
    const [sentConfig] = mockApi.mock.calls[0]
    expect(sentConfig.params.sortOrder).toBe('ASC')
    expect(sentConfig.params.isActive).toBe(true)
    expect(sentConfig.params.sortBy).toBe('name')
  })
})
