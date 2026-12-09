import { fireEvent, render, screen } from '@testing-library/react'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import { describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ThemeProvider, type Theme } from '@mui/material/styles'
import { darkTheme } from '@/styles/theme'
import { jsdomDesktopTheme } from '@/test/jsdomDesktopTheme'

import TopBar from '../TopBar'

vi.mock('../NotificationPanel', () => ({ default: () => null }))
vi.mock('../SystemStatus', () => ({
  default: ({ onOpen }: { onOpen: (e: React.MouseEvent<HTMLElement>) => void }) => (
    <button data-testid="system-status" onClick={onOpen}>
      SystemStatus
    </button>
  ),
}))
vi.mock('../SearchModal', () => ({
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="search-modal" /> : null),
}))
vi.mock('../KeyboardShortcutsPanel', () => ({
  default: ({ anchorEl }: { anchorEl: HTMLElement | null }) =>
    anchorEl ? <div data-testid="shortcuts-modal" /> : null,
}))

const mockUseMatches = vi.fn()

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useMatches: () => mockUseMatches(),
  }
})

function makeStore(unreadCount = 0) {
  return configureStore({
    reducer: {
      notifications: (state = { notifications: [], unreadCount }) => state,
    },
  })
}

type RouterEntry = string | { pathname: string; state?: unknown }

function renderTopBar(entry: RouterEntry, collapsed = false, theme?: Theme) {
  const ui = (
    <Provider store={makeStore()}>
      <MemoryRouter initialEntries={[entry]}>
        <TopBar collapsed={collapsed} onMobileMenuOpen={vi.fn()} />
      </MemoryRouter>
    </Provider>
  )

  return render(theme ? <ThemeProvider theme={theme}>{ui}</ThemeProvider> : ui)
}

describe('TopBar breadcrumbs', () => {
  it('shows leaf segment for a known single-segment path', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard')
    expect(screen.getByText('Dashboard')).toBeInTheDocument()
  })

  it('shows multi-segment breadcrumb for deep path', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Create Product' } }])
    renderTopBar('/inventory/products/create')
    expect(screen.getByText('Inventory')).toBeInTheDocument()
    expect(screen.getByText('Products')).toBeInTheDocument()
    expect(screen.getByText('Create Product')).toBeInTheDocument()
  })

  it('renders nothing in breadcrumb area for unmapped path', () => {
    mockUseMatches.mockReturnValue([])
    renderTopBar('/unknown/path')
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
  })

  it('renders ancestor breadcrumb segments as links for navigable paths', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Products' } }])
    renderTopBar('/inventory/products')
    const inventoryLink = screen.getByRole('link', { name: 'Inventory' })
    expect(inventoryLink).toBeInTheDocument()
    expect(inventoryLink).toHaveAttribute('href', '/inventory')
  })

  it('shows inventory costing for the renamed settings path', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Inventory Costing' } }])
    renderTopBar('/settings/inventory-costing')
    expect(screen.getByText('Inventory Costing')).toBeInTheDocument()
  })

  it('shows order number leaf for sales order detail (no location.state)', () => {
    mockUseMatches.mockReturnValue([
      {
        handle: { title: 'Sales Order', breadcrumbParam: 'orderNumber' },
        params: { orderNumber: 'SO-123' },
      },
    ])
    renderTopBar('/sales/orders/SO-123/view')
    expect(screen.getByText('Sales')).toBeInTheDocument()
    expect(screen.getByText('Sales Orders')).toBeInTheDocument()
    expect(screen.getByText('SO-123')).toBeInTheDocument()
    expect(screen.queryByText('Sales Order')).not.toBeInTheDocument()
  })

  it('shows order number leaf for purchase order detail (no location.state)', () => {
    mockUseMatches.mockReturnValue([
      {
        handle: { title: 'Purchase Order', breadcrumbParam: 'orderNumber' },
        params: { orderNumber: 'PO-456' },
      },
    ])
    renderTopBar('/purchasing/orders/PO-456/view')
    expect(screen.getByText('Purchasing')).toBeInTheDocument()
    expect(screen.getByText('Purchase Orders')).toBeInTheDocument()
    expect(screen.getByText('PO-456')).toBeInTheDocument()
    expect(screen.queryByText('Purchase Order')).not.toBeInTheDocument()
  })

  it('location.state.breadcrumbTitle overrides the URL param leaf', () => {
    mockUseMatches.mockReturnValue([
      {
        handle: { title: 'Sales Order', breadcrumbParam: 'orderNumber' },
        params: { orderNumber: 'SO-123' },
      },
    ])
    renderTopBar({ pathname: '/sales/orders/SO-123/view', state: { breadcrumbTitle: 'SO-999' } })
    expect(screen.getByText('SO-999')).toBeInTheDocument()
    expect(screen.queryByText('SO-123')).not.toBeInTheDocument()
  })
})

describe('TopBar search', () => {
  it('opens search modal when search trigger is clicked', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard', false, jsdomDesktopTheme)
    fireEvent.click(screen.getByRole('button', { name: /open global search/i }))
    expect(screen.getByTestId('search-modal')).toBeInTheDocument()
  })

  it('hides the search trigger below lg with the production theme at 1024px', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard', false, darkTheme)

    expect(screen.getByLabelText(/open global search/i)).not.toBeVisible()
    expect(screen.queryByRole('button', { name: /open global search/i })).not.toBeInTheDocument()
  })

  it('opens search modal on Ctrl+K', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard')
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    expect(screen.getByTestId('search-modal')).toBeInTheDocument()
  })

  it('does not open search modal when Ctrl+K fires inside an input', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard')
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
    expect(screen.queryByTestId('search-modal')).not.toBeInTheDocument()
    document.body.removeChild(input)
  })
})

describe('TopBar keyboard shortcuts modal', () => {
  it('opens shortcuts modal when keyboard icon is clicked', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard')
    fireEvent.click(screen.getByRole('button', { name: /keyboard shortcuts/i }))
    expect(screen.getByTestId('shortcuts-modal')).toBeInTheDocument()
  })

  it('opens shortcuts modal when ? key is pressed', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard')
    fireEvent.keyDown(window, { key: '?' })
    expect(screen.getByTestId('shortcuts-modal')).toBeInTheDocument()
  })

  it('does not open shortcuts modal when ? fires inside an input', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard')
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    fireEvent.keyDown(input, { key: '?' })
    expect(screen.queryByTestId('shortcuts-modal')).not.toBeInTheDocument()
    document.body.removeChild(input)
  })

  it('does not open shortcuts modal when ? fires inside a textarea', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Dashboard' } }])
    renderTopBar('/dashboard')
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()
    fireEvent.keyDown(textarea, { key: '?' })
    expect(screen.queryByTestId('shortcuts-modal')).not.toBeInTheDocument()
    document.body.removeChild(textarea)
  })
})

describe('TopBar mobile layout', () => {
  it('shows leaf page title on mobile and hides search trigger', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Create Product' } }])
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    renderTopBar('/inventory/products/create')
    expect(screen.getByText('Create Product')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /open drawer/i })).toBeInTheDocument()
  })
})

describe('TopBar accounting breadcrumbs', () => {
  it('shows Accounting > Chart of Accounts as plain text', () => {
    mockUseMatches.mockReturnValue([{ handle: { title: 'Chart of Accounts' } }])
    // Force desktop layout for breadcrumb test
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes('max-width'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    renderTopBar('/accounting/chart-of-accounts')
    expect(screen.getByText('Accounting')).toBeInTheDocument()
    expect(screen.getByText('Chart of Accounts')).toBeInTheDocument()
    // Accounting is not a link (no /accounting index route)
    expect(screen.queryByRole('link', { name: 'Accounting' })).toBeNull()
  })
})
