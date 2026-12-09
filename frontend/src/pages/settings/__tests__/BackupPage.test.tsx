import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider'
import { AdapterDateFns } from '@mui/x-date-pickers/AdapterDateFns'

const authState = vi.hoisted(() => ({ role: 'admin' as string }))

vi.mock('@/hooks/useRedux', () => ({
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({ auth: { user: { role: authState.role } } }),
}))

const hooks = vi.hoisted(() => ({
  status: vi.fn(),
  list: vi.fn(),
  start: vi.fn(),
  refetchList: vi.fn(),
  refetchStatus: vi.fn(() => Promise.resolve()),
  trigger: vi.fn(),
  settings: vi.fn(),
  saveSettings: vi.fn(),
  saveTrigger: vi.fn(),
}))

vi.mock('@/store/api/backupApi', () => ({
  useGetBackupStatusQuery: (...args: unknown[]) => hooks.status(...args),
  useListBackupsQuery: (...args: unknown[]) => hooks.list(...args),
  useStartBackupMutation: () => hooks.start(),
  useGetBackupSettingsQuery: (...args: unknown[]) => hooks.settings(...args),
  useUpdateBackupSettingsMutation: () => hooks.saveSettings(),
}))

import BackupPage from '../BackupPage'

/**
 * The Backup time picker is a group of hour and minute spinbuttons (MUI X v9), not a textbox. These read it as
 * `HH:mm` and type a whole time into it.
 */
const timeGroup = () => screen.getByRole('group', { name: 'Backup time (Malaysia time)' })
const timeValue = () => {
  const hours = within(timeGroup()).getByRole('spinbutton', { name: 'Hours' }).textContent
  const minutes = within(timeGroup()).getByRole('spinbutton', { name: 'Minutes' }).textContent
  return `${hours}:${minutes}`
}

/** The app wraps every page in the date adapter (main.tsx); the Backup time picker needs it here too. */
function renderPage() {
  return render(
    <LocalizationProvider dateAdapter={AdapterDateFns}>
      <BackupPage />
    </LocalizationProvider>,
  )
}

type Status = Record<string, unknown>

function status(overrides: Partial<Status> = {}): Status {
  return {
    running: null,
    lastAttempt: null,
    noAttemptSinceRestart: true,
    postgresClient: { state: 'compatible', clientMajor: 19, serverMajor: 19 },
    release: { version: '1.2.3', status: 'released', configurationError: null },
    startup: 'ready',
    startupError: null,
    scheduling: { state: 'scheduled', backupTime: '02:00', nextRunAt: '2026-11-28T18:00:00.000Z' },
    recoveryHold: { recovery: false, held: false, reason: null },
    unresolvedWarning: null,
    durabilityWarning: null,
    ...overrides,
  }
}

const VALID_SETTINGS = {
  backupTime: '02:00',
  retentionDailyCount: 7,
  retentionWeeklyCount: 4,
  retentionMonthlyCount: 3,
}

const listOk = {
  state: 'ok',
  backups: [
    {
      recoveryPoint: '20261128T101500123Z',
      release: '1.2.3',
      archiveSize: 2 * 1024 * 1024,
      postgres: { serverMajor: 19, clientMajor: 19 },
      checks: {
        uploadsReferences: 'passed',
        dumpReadable: 'passed',
        applicationRoleInGlobals: 'passed',
      },
    },
  ],
  malformed: [],
  unreleasedCount: 0,
  rpo: { state: 'recent', ageMinutes: 12, recoveryPoint: '20261128T101500123Z' },
  storage: { available: true },
}

function setHooks({
  statusValue = status(),
  listValue = listOk as Record<string, unknown>,
  listError = false,
  listLoading = false,
  settingsValue = { state: 'valid', settings: VALID_SETTINGS } as Record<string, unknown>,
}: {
  statusValue?: Status
  listValue?: Record<string, unknown> | undefined
  listError?: boolean
  listLoading?: boolean
  settingsValue?: Record<string, unknown>
} = {}) {
  hooks.status.mockReturnValue({ data: statusValue, isError: false, refetch: hooks.refetchStatus })
  hooks.list.mockReturnValue({
    data: listValue,
    isLoading: listLoading,
    isError: listError,
    refetch: hooks.refetchList,
  })
  hooks.start.mockReturnValue([hooks.trigger, { isLoading: false }])
  hooks.settings.mockReturnValue({ data: settingsValue, isError: false })
  hooks.saveSettings.mockReturnValue([hooks.saveTrigger, { isLoading: false }])
}

beforeEach(() => {
  authState.role = 'admin'
  hooks.status.mockReset()
  hooks.list.mockReset()
  hooks.start.mockReset()
  hooks.refetchList.mockReset()
  hooks.refetchStatus.mockReset()
  hooks.trigger.mockReset()
  hooks.settings.mockReset()
  hooks.saveSettings.mockReset()
  hooks.saveTrigger.mockReset()
})

describe('BackupPage (#2111)', () => {
  it('describes Backups as local to this ERP2 VM', () => {
    setHooks()
    renderPage()
    expect(screen.getByText('Local Backups stored inside this ERP2 VM')).toBeInTheDocument()
  })

  it('links to the Backup & Restore runbook, which is the only restore procedure', () => {
    setHooks()
    renderPage()
    const link = screen.getByRole('link', { name: 'Backup & Restore runbook' })
    expect(link).toHaveAttribute(
      'href',
      'https://github.com/blur88/erp2/blob/main/docs/deployment/BACKUP_RESTORE_RUNBOOK.md',
    )
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('lists Backups from storage', () => {
    setHooks()
    renderPage()
    const table = screen.getByRole('table', { name: 'Backups' })
    expect(within(table).getByText('20261128T101500123Z')).toBeInTheDocument()
    expect(within(table).getByText('2.0 MiB')).toBeInTheDocument()
  })

  it('shows the check results of each Backup, without a decryption field', () => {
    setHooks()
    renderPage()
    const table = screen.getByRole('table', { name: 'Backups' })
    expect(within(table).getByTestId('backup-checks')).toHaveTextContent(
      'uploads, dump and role passed',
    )
  })

  it('shows the empty state only when storage was read and holds no Backups', () => {
    setHooks({ listValue: { state: 'ok', backups: [], malformed: [] } })
    renderPage()
    expect(screen.getByTestId('backup-empty')).toHaveTextContent('No Backups yet.')
    expect(screen.queryByTestId('backup-unavailable')).not.toBeInTheDocument()
  })

  it('shows unavailable, never an empty list, when storage cannot be read', () => {
    setHooks({ listValue: { state: 'unavailable', reason: 'Backup storage is unavailable' } })
    renderPage()
    expect(screen.getByTestId('backup-unavailable')).toBeInTheDocument()
    expect(screen.queryByTestId('backup-empty')).not.toBeInTheDocument()
  })

  it('shows unavailable when the list request itself fails', () => {
    setHooks({ listValue: undefined, listError: true })
    renderPage()
    expect(screen.getByTestId('backup-unavailable')).toBeInTheDocument()
  })

  it('reports malformed manifests separately from the list', () => {
    setHooks({
      listValue: {
        state: 'ok',
        backups: [],
        malformed: [{ recoveryPoint: '20261127T000000000Z', reason: 'manifest is not valid JSON' }],
      },
    })
    renderPage()
    expect(screen.getByTestId('backup-malformed')).toHaveTextContent('manifest is not valid JSON')
  })

  it('reads "no attempt since restart" after a restart', () => {
    setHooks()
    renderPage()
    expect(screen.getByTestId('backup-no-attempt')).toHaveTextContent('No attempt since restart.')
  })

  it('shows the failing step and the sanitised error for the last attempt', () => {
    setHooks({
      statusValue: status({
        noAttemptSinceRestart: false,
        lastAttempt: {
          recoveryPoint: '20261128T101500123Z',
          startedAt: '2026-11-28T10:15:00.123Z',
          endedAt: '2026-11-28T10:16:00.000Z',
          result: 'failed',
          failedStep: 'store',
          error: 'Could not store the archive',
        },
      }),
    })
    renderPage()
    expect(screen.getByTestId('backup-last-attempt')).toHaveTextContent(
      'Failed at Storing the archive: Could not store the archive',
    )
  })

  it('shows a failed retention pass separately from a successful last attempt', () => {
    setHooks({
      statusValue: status({
        noAttemptSinceRestart: false,
        lastAttempt: {
          recoveryPoint: '20261128T101500123Z',
          startedAt: '2026-11-28T10:15:00.123Z',
          endedAt: '2026-11-28T10:16:00.000Z',
          result: 'succeeded',
          failedStep: null,
          error: null,
        },
        lastRetention: {
          startedAt: '2026-11-28T10:16:00.000Z',
          endedAt: '2026-11-28T10:16:02.000Z',
          result: 'failed',
          expiredBackups: 0,
          incompleteAttempts: 0,
          failedStep: 'list',
          message: 'Backup storage is unavailable',
        },
      }),
    })
    renderPage()
    expect(screen.getByTestId('backup-last-attempt')).toHaveTextContent('Succeeded.')
    expect(screen.getByTestId('backup-retention')).toHaveTextContent(
      'Failed at Listing storage: Backup storage is unavailable',
    )
  })

  it('reports the counts of a succeeded retention pass', () => {
    setHooks({
      statusValue: status({
        lastRetention: {
          startedAt: '2026-11-28T10:16:00.000Z',
          endedAt: '2026-11-28T10:16:02.000Z',
          result: 'succeeded',
          expiredBackups: 2,
          incompleteAttempts: 1,
          failedStep: null,
          message: null,
        },
      }),
    })
    renderPage()
    expect(screen.getByTestId('backup-retention')).toHaveTextContent(
      'Expired Backups deleted: 2. Incomplete attempts removed: 1.',
    )
  })

  it('explains why a retention pass was skipped', () => {
    setHooks({
      statusValue: status({
        lastRetention: {
          startedAt: '2026-11-28T10:16:00.000Z',
          endedAt: '2026-11-28T10:16:00.000Z',
          result: 'skipped',
          expiredBackups: 0,
          incompleteAttempts: 0,
          failedStep: null,
          message: 'Backup settings are missing or invalid, so retention was skipped',
        },
      }),
    })
    renderPage()
    expect(screen.getByTestId('backup-retention')).toHaveTextContent(
      'Skipped: Backup settings are missing or invalid',
    )
  })

  it('reads "no retention pass since restart" before the first pass', () => {
    setHooks()
    renderPage()
    expect(screen.getByTestId('backup-retention')).toHaveTextContent(
      'No retention pass since restart.',
    )
  })

  it('blocks Backups and says why on a PostgreSQL major mismatch', () => {
    setHooks({
      statusValue: status({
        postgresClient: { state: 'mismatch', clientMajor: 18, serverMajor: 19 },
      }),
    })
    renderPage()
    expect(screen.getByText(/does not match the database server major 19/)).toBeInTheDocument()
  })

  it('202 starts a Backup, then polls status until the run is recorded, then lists once', async () => {
    const user = userEvent.setup()
    hooks.trigger.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          attemptId: '20261128T101500000Z',
          startedAt: '2026-11-28T10:15:00.123Z',
        }),
    })
    setHooks()
    const { rerender } = renderPage()

    expect(hooks.status).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ pollingInterval: 0 }),
    )
    await user.click(screen.getByRole('button', { name: 'Back up now' }))
    expect(hooks.trigger).toHaveBeenCalledTimes(1)

    rerender(
      <LocalizationProvider dateAdapter={AdapterDateFns}>
        <BackupPage />
      </LocalizationProvider>,
    )
    expect(hooks.status).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ pollingInterval: 2000 }),
    )
    expect(hooks.refetchList).not.toHaveBeenCalled()

    hooks.status.mockReturnValue({
      data: status({
        noAttemptSinceRestart: false,
        lastAttempt: {
          recoveryPoint: '20261128T101500123Z',
          startedAt: '2026-11-28T10:15:00.123Z',
          endedAt: '2026-11-28T10:15:30.000Z',
          result: 'succeeded',
          failedStep: null,
          error: null,
        },
      }),
      isError: false,
    })
    rerender(
      <LocalizationProvider dateAdapter={AdapterDateFns}>
        <BackupPage />
      </LocalizationProvider>,
    )
    expect(hooks.status).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ pollingInterval: 0 }),
    )
    expect(hooks.refetchList).toHaveBeenCalledTimes(1)
  })

  it('409 reports that a Backup is already running, reads the server, and polls until it ends', async () => {
    const user = userEvent.setup()
    hooks.trigger.mockReturnValue({ unwrap: () => Promise.reject({ status: 409 }) })
    // The page starts from a stale "idle" status; the server reports the running attempt on refetch.
    setHooks()
    hooks.refetchStatus.mockImplementation(() => {
      hooks.status.mockReturnValue({
        data: status({
          running: { attemptId: '20261128T101500000Z', startedAt: '2026-11-28T10:15:00.123Z' },
        }),
        isError: false,
        refetch: hooks.refetchStatus,
      })
      return Promise.resolve()
    })
    const { rerender } = renderPage()

    await user.click(screen.getByRole('button', { name: 'Back up now' }))
    expect(await screen.findByText('A Backup is already running.')).toBeInTheDocument()
    expect(hooks.refetchStatus).toHaveBeenCalledTimes(1)
    rerender(
      <LocalizationProvider dateAdapter={AdapterDateFns}>
        <BackupPage />
      </LocalizationProvider>,
    )
    expect(hooks.status).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ pollingInterval: 2000 }),
    )
    expect(screen.getByTestId('backup-running')).toBeInTheDocument()
  })

  it('shows the page only to administrators and makes no status or list request otherwise', () => {
    authState.role = 'manager'
    setHooks()
    renderPage()
    expect(
      screen.getByText('Administrator access is required to manage Backups.'),
    ).toBeInTheDocument()
    expect(hooks.status).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ skip: true }),
    )
    expect(hooks.list).toHaveBeenLastCalledWith(undefined, expect.objectContaining({ skip: true }))
  })
})

describe('BackupPage scheduling and settings (#2112)', () => {
  it('says scheduling is unavailable and gives the reason', () => {
    setHooks({
      statusValue: status({
        scheduling: {
          state: 'unavailable',
          reason: 'Backup settings are missing from the database.',
        },
      }),
    })
    renderPage()
    expect(screen.getByTestId('backup-scheduling')).toHaveTextContent(
      'Scheduling unavailable: Backup settings are missing from the database.',
    )
  })

  it('keeps Back up now available while scheduling is unavailable', () => {
    setHooks({
      statusValue: status({
        scheduling: {
          state: 'unavailable',
          reason: 'Stored Backup settings are invalid (backupTime).',
        },
      }),
    })
    renderPage()
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeEnabled()
  })

  it('pre-fills the form from the stored valid settings, with the Backup time picker', () => {
    setHooks()
    renderPage()
    expect(timeValue()).toBe('02:00')
    expect(screen.getByLabelText('Daily Backups kept')).toHaveValue(7)
    expect(screen.getByLabelText('Weekly Backups kept')).toHaveValue(4)
    expect(screen.getByLabelText('Monthly Backups kept')).toHaveValue(3)
    expect(screen.queryByLabelText(/Interval/)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/window/)).not.toBeInTheDocument()
  })

  it('states the next scheduled Backup in Malaysia time, and the daily time', () => {
    setHooks()
    renderPage()
    // 18:00 UTC on 28 Nov is 02:00 on 29 Nov in Malaysia.
    expect(screen.getByTestId('backup-scheduling')).toHaveTextContent('Next scheduled Backup:')
    expect(screen.getByTestId('backup-scheduling')).toHaveTextContent(
      '29 Nov 2026, 02:00 (Malaysia time)',
    )
    expect(screen.getByTestId('backup-scheduling')).toHaveTextContent('Runs daily at 02:00.')
  })

  it('shows stored invalid settings with their errors beside the field, and says scheduling is stopped', () => {
    setHooks({
      settingsValue: {
        state: 'invalid',
        errors: [
          {
            field: 'backupTime',
            message: 'Backup time must be a 24-hour time from 00:00 to 23:59, in HH:mm form',
          },
        ],
        values: { ...VALID_SETTINGS, backupTime: '25:00' },
      },
    })
    renderPage()
    const alert = screen.getByTestId('backup-settings-invalid')
    expect(alert).toHaveTextContent('backupTime')
    expect(alert).toHaveTextContent('Scheduling is stopped')
    expect(
      screen.getByText('Backup time must be a 24-hour time from 00:00 to 23:59, in HH:mm form'),
    ).toBeInTheDocument()
  })

  it('says settings are missing and shows defaults that are not saved until the administrator saves', () => {
    setHooks({ settingsValue: { state: 'missing' } })
    renderPage()
    expect(screen.getByTestId('backup-settings-missing')).toHaveTextContent(
      'Backup settings are missing',
    )
    expect(timeValue()).toBe('02:00')
    expect(screen.getByText(/nothing is saved until you save/i)).toBeInTheDocument()
  })

  it('blocks a value that is not a whole number before any request is sent', async () => {
    const user = userEvent.setup()
    setHooks()
    renderPage()
    const daily = screen.getByLabelText('Daily Backups kept')
    await user.clear(daily)
    await user.type(daily, '1.5')
    await user.click(screen.getByRole('button', { name: 'Save settings' }))
    expect(screen.getByText('Daily count must be a whole number')).toBeInTheDocument()
    expect(hooks.saveTrigger).not.toHaveBeenCalled()
  })

  it('shows the server field errors from a rejected save and does not say it was saved', async () => {
    const user = userEvent.setup()
    setHooks()
    hooks.saveTrigger.mockReturnValue({
      unwrap: () =>
        Promise.reject({
          status: 400,
          data: [
            { field: 'retentionMonthlyCount', message: 'Monthly count must be between 1 and 120' },
          ],
        }),
    })
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Save settings' }))
    expect(await screen.findByText('Monthly count must be between 1 and 120')).toBeInTheDocument()
    expect(screen.queryByText('Settings saved.')).not.toBeInTheDocument()
  })

  it('saves valid values and reports that scheduling was updated', async () => {
    const user = userEvent.setup()
    setHooks()
    hooks.saveTrigger.mockReturnValue({
      unwrap: () => Promise.resolve({ ...VALID_SETTINGS, backupTime: '19:00' }),
    })
    renderPage()
    await user.click(within(timeGroup()).getByRole('spinbutton', { name: 'Hours' }))
    await user.keyboard('1900')
    await user.click(screen.getByRole('button', { name: 'Save settings' }))
    expect(hooks.saveTrigger).toHaveBeenCalledWith({ ...VALID_SETTINGS, backupTime: '19:00' })
    expect(await screen.findByText('Settings saved. Scheduling is updated.')).toBeInTheDocument()
  })
})

describe('BackupPage recovery environment (#2113)', () => {
  const reason =
    'This is a recovery environment, so Backups (manual, scheduled and catch-up), startup cleanup and retention are held to protect the Backup storage.'

  it('shows why Backups are held and disables Back up now', () => {
    setHooks({
      statusValue: status({
        recoveryHold: { recovery: true, held: true, reason },
        scheduling: { state: 'unavailable', reason },
      }),
    })
    renderPage()
    expect(screen.getByTestId('backup-recovery-hold')).toHaveTextContent(reason)
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeDisabled()
  })

  it('shows no hold, and keeps Back up now enabled, outside a recovery environment', () => {
    setHooks({ statusValue: status() })
    renderPage()
    expect(screen.queryByTestId('backup-recovery-hold')).toBeNull()
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeEnabled()
  })
})

describe('BackupPage publication warnings (#2106)', () => {
  const UNRESOLVED =
    '20261128T101500123Z: its publishing marker could not be checked, so its publication is unknown. The Backup is not listed.'
  const DURABILITY =
    '20261128T101500123Z: it is published, but the storage did not confirm the flush to disk. A power loss before the disk does may leave it unlisted.'

  it('shows an unresolved publication, with its text, and hides the unconfirmed flush', () => {
    setHooks({ statusValue: status({ unresolvedWarning: UNRESOLVED }) })
    renderPage()
    expect(screen.getByTestId('backup-unresolved')).toHaveTextContent(UNRESOLVED)
    expect(screen.queryByTestId('backup-durability')).toBeNull()
  })

  it('shows an unconfirmed flush, with its text, hides the unresolved publication, and does not refuse Backups', () => {
    setHooks({ statusValue: status({ durabilityWarning: DURABILITY }) })
    renderPage()
    expect(screen.getByTestId('backup-durability')).toHaveTextContent(DURABILITY)
    expect(screen.queryByTestId('backup-unresolved')).toBeNull()
    expect(screen.getByRole('button', { name: 'Back up now' })).toBeEnabled()
  })

  it('shows neither warning when there is no unresolved or unconfirmed publication', () => {
    setHooks({ statusValue: status() })
    renderPage()
    expect(screen.queryByTestId('backup-unresolved')).toBeNull()
    expect(screen.queryByTestId('backup-durability')).toBeNull()
  })
})

describe('BackupPage protection (#2115)', () => {
  const RP = '20261128T101500123Z'
  const okList = (overrides: Record<string, unknown> = {}) => ({ ...listOk, ...overrides })
  const rpo = (state: string, ageMinutes: number | null, recoveryPoint: string | null = RP) => ({
    state,
    ageMinutes,
    recoveryPoint,
  })

  it('shows Recent with the age and the Recovery point it is measured from', () => {
    setHooks({ listValue: okList({ rpo: rpo('recent', 732) }) })
    renderPage()
    const panel = screen.getByTestId('backup-rpo')
    expect(panel).toHaveAttribute('data-state', 'recent')
    expect(within(panel).getByText('Recent')).toBeInTheDocument()
    expect(within(panel).getByText(/12 h 12 min ago/)).toBeInTheDocument()
    expect(within(panel).getByText(new RegExp(RP))).toBeInTheDocument()
    expect(screen.queryByTestId('backup-rpo-warning')).not.toBeInTheDocument()
  })

  it('shows Recent for an age just under 24 hours, with no warning', () => {
    setHooks({ listValue: okList({ rpo: rpo('recent', 1439) }) })
    renderPage()
    expect(screen.getByTestId('backup-rpo')).toHaveAttribute('data-state', 'recent')
    expect(screen.getByTestId('backup-rpo')).toHaveTextContent('23 h 59 min ago')
    expect(screen.queryByTestId('backup-rpo-warning')).not.toBeInTheDocument()
  })

  it('shows Overdue, the RPO breach, from 24 hours, with a warning', () => {
    setHooks({ listValue: okList({ rpo: rpo('overdue', 1440) }) })
    renderPage()
    expect(screen.getByTestId('backup-rpo')).toHaveAttribute('data-state', 'overdue')
    expect(screen.getByTestId('backup-rpo')).toHaveTextContent('Overdue (RPO breach)')
    expect(screen.getByTestId('backup-rpo-warning')).toHaveTextContent(
      'past the 24-hour RPO target',
    )
  })

  it('shows No Verified Backup, with a warning, when storage is readable but holds none', () => {
    setHooks({
      listValue: okList({ backups: [], rpo: rpo('none', null, null), unreleasedCount: 0 }),
    })
    renderPage()
    expect(screen.getByTestId('backup-rpo')).toHaveAttribute('data-state', 'none')
    expect(screen.getByTestId('backup-rpo')).toHaveTextContent('No Verified Backup')
    expect(screen.getByTestId('backup-no-verified')).toHaveTextContent(
      'No Verified Backup exists yet.',
    )
  })

  it('shows Unknown, with no age, when the age cannot be established', () => {
    setHooks({ listValue: okList({ rpo: rpo('unknown', null, null) }) })
    renderPage()
    expect(screen.getByTestId('backup-rpo')).toHaveAttribute('data-state', 'unknown')
    expect(screen.getByTestId('backup-rpo')).toHaveTextContent('Unknown')
    expect(screen.queryByText(/ago/)).not.toBeInTheDocument()
  })

  it('shows Unknown when storage is unreachable, and the storage warning', () => {
    setHooks({
      listValue: {
        state: 'unavailable',
        reason: 'Backup storage is unavailable',
        rpo: rpo('unknown', null, null),
        storage: { available: false, reason: 'Backup storage directory is missing' },
      },
    })
    renderPage()
    expect(screen.getByTestId('backup-rpo')).toHaveAttribute('data-state', 'unknown')
    expect(screen.getByTestId('backup-unavailable')).toBeInTheDocument()
  })

  it('shows Unknown without crashing while the list has not loaded', () => {
    setHooks()
    hooks.list.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: hooks.refetchList,
    })
    renderPage()
    expect(screen.getByTestId('backup-rpo')).toHaveAttribute('data-state', 'unknown')
  })

  it('lists unreleased Backups as not counting towards the RPO, and still warns that no Verified Backup exists', () => {
    setHooks({
      listValue: okList({
        backups: [
          { ...listOk.backups[0], recoveryPoint: '20261128T110000000Z', release: 'unreleased' },
        ],
        rpo: rpo('none', null, null),
        unreleasedCount: 1,
      }),
    })
    renderPage()
    expect(
      within(screen.getByRole('table', { name: 'Backups' })).getByText('unreleased'),
    ).toBeInTheDocument()
    expect(screen.getByTestId('backup-unreleased')).toHaveTextContent(
      '1 unreleased Backup is listed but does not count towards the RPO.',
    )
    expect(screen.getByTestId('backup-no-verified')).toBeInTheDocument()
  })

  it('states that Backups are inside this VM and do not protect against losing this machine', () => {
    setHooks({ listValue: okList() })
    renderPage()
    expect(screen.getByTestId('backup-location')).toHaveTextContent(
      'stored inside this VM, on this machine',
    )
    expect(screen.getByTestId('backup-location')).toHaveTextContent(
      'do not protect against losing this machine',
    )
  })

  it('warns when the production build has no valid Release', () => {
    setHooks({
      statusValue: status({
        release: {
          version: 'unreleased',
          status: 'misconfigured',
          configurationError: 'APP_VERSION must be X.Y.Z in production',
        },
      }),
    })
    renderPage()
    expect(screen.getByText(/APP_VERSION must be X.Y.Z in production/)).toBeInTheDocument()
  })

  it('shows every configuration warning at once', () => {
    setHooks({
      statusValue: status({
        postgresClient: { state: 'mismatch', clientMajor: 18, serverMajor: 19 },
        release: {
          version: 'unreleased',
          status: 'misconfigured',
          configurationError: 'APP_VERSION missing',
        },
      }),
      listValue: {
        state: 'unavailable',
        reason: 'Backup storage is unavailable',
        rpo: rpo('unknown', null, null),
        storage: { available: false, reason: 'Backup storage directory is missing' },
      },
      settingsValue: {
        state: 'invalid',
        errors: [
          {
            field: 'backupTime',
            message: 'Backup time must be a 24-hour time from 00:00 to 23:59, in HH:mm form',
          },
        ],
        values: { backupTime: '25:00' },
      },
    })
    renderPage()
    expect(screen.getByText(/does not match the database server major 19/)).toBeInTheDocument()
    expect(screen.getByText('APP_VERSION missing')).toBeInTheDocument()
    expect(screen.getByTestId('backup-storage')).toHaveTextContent(
      'Backup storage is unavailable: Backup storage directory is missing.',
    )
    expect(screen.getByTestId('backup-unavailable')).toBeInTheDocument()
    expect(screen.getByTestId('backup-settings-invalid')).toBeInTheDocument()
  })

  it('shows Backup storage as available', () => {
    setHooks({ listValue: okList() })
    renderPage()
    expect(screen.getByTestId('backup-storage')).toHaveTextContent('Backup storage: available.')
  })

  it('shows Backup storage as unavailable with its fixed reason', () => {
    setHooks({
      listValue: okList({
        storage: { available: false, reason: 'Backup storage is not a directory' },
      }),
    })
    renderPage()
    expect(screen.getByTestId('backup-storage')).toHaveTextContent(
      'Backup storage is unavailable: Backup storage is not a directory.',
    )
  })
})
