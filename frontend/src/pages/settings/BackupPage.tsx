import React, { useEffect, useRef, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Link,
  Paper,
  Stack,
  TextField,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material'
import { TimePicker } from '@mui/x-date-pickers/TimePicker'
import PageHeader from '@/components/common/PageHeader'

/** The only restore procedure (#2113). It lives in the repository, so the link goes to the default branch. */
const BACKUP_RESTORE_RUNBOOK_URL =
  'https://github.com/blur88/erp2/blob/main/docs/deployment/BACKUP_RESTORE_RUNBOOK.md'
import { useAppSelector } from '@/hooks/useRedux'
import {
  useGetBackupSettingsQuery,
  useGetBackupStatusQuery,
  useListBackupsQuery,
  useStartBackupMutation,
  useUpdateBackupSettingsMutation,
} from '@/store/api/backupApi'
import type {
  BackupCheckResults,
  BackupListResponse,
  BackupStorageAvailability,
  BackupRpoStatus,
  BackupSettingsRejection,
  BackupSettingsValues,
  BackupStatus,
  BackupRetentionRecord,
  BackupRetentionStep,
  BackupStepName,
  StoredBackupSettings,
} from '@/store/api/backupApi'

/** Status is polled only while a Backup runs. The bucket is listed separately, once per finished run. */
export const BACKUP_POLL_INTERVAL_MS = 2000

const STEP_LABELS: Record<BackupStepName, string> = {
  storage: 'Storage check',
  prepare: 'Preparing',
  'version-check': 'PostgreSQL version check',
  snapshot: 'Database snapshot',
  dump: 'Database dump',
  globals: 'Roles and globals',
  'uploads-archive': 'Uploads archive',
  checks: 'Checks',
  archive: 'Archive',
  store: 'Storing the archive',
  manifest: 'Manifest',
  publish: 'Publishing',
}

const RETENTION_STEP_LABELS: Record<BackupRetentionStep, string> = {
  settings: 'Reading settings',
  list: 'Listing storage',
  expire: 'Deleting expired Backups',
  incomplete: 'Removing incomplete attempts',
  unexpected: 'Retention',
}

const formatDate = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : '—')

const formatMiB = (bytes: number): string => `${(bytes / 2 ** 20).toFixed(1)} MiB`

/** The manifest's integrity check results for one Backup (spec story 38). */
function checksSummary(checks: BackupCheckResults): string {
  const allPassed =
    checks.uploadsReferences === 'passed' &&
    checks.dumpReadable === 'passed' &&
    checks.applicationRoleInGlobals === 'passed'
  const parts = allPassed ? 'uploads, dump and role passed' : 'a check did not pass'
  return parts
}

export default function BackupPage() {
  const isAdmin = useAppSelector((state) => state.auth?.user?.role) === 'admin'

  /** Set after an accepted start (its start time) or a conflict (null). */
  const [watching, setWatching] = useState<{ startedAt: string | null } | null>(null)
  const [startMessage, setStartMessage] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)

  /** True while a start is awaited or an attempt is running. Drives status polling only. */
  const [polling, setPolling] = useState(false)
  const {
    data: status,
    isError: statusError,
    refetch: refetchStatus,
  } = useGetBackupStatusQuery(undefined, {
    skip: !isAdmin,
    pollingInterval: polling ? BACKUP_POLL_INTERVAL_MS : 0,
  })
  useEffect(() => {
    setPolling(watching !== null || Boolean(status?.running))
  }, [watching, status])

  const {
    data: list,
    isLoading: listLoading,
    isError: listError,
    refetch: refetchList,
  } = useListBackupsQuery(undefined, { skip: !isAdmin })

  const [startBackup, { isLoading: starting }] = useStartBackupMutation()
  const { data: storedSettings } = useGetBackupSettingsQuery(undefined, { skip: !isAdmin })
  const [saveSettings] = useUpdateBackupSettingsMutation()

  // A run is finished when status shows no running attempt and, for an accepted start, its own attempt is recorded.
  useEffect(() => {
    if (!watching || !status) return
    const finished =
      !status.running &&
      (watching.startedAt === null || status.lastAttempt?.startedAt === watching.startedAt)
    if (finished) setWatching(null)
  }, [watching, status])

  // The bucket is listed once when polling ends, never during it.
  const wasPolling = useRef(false)
  useEffect(() => {
    if (wasPolling.current && !polling) refetchList()
    wasPolling.current = polling
  }, [polling, refetchList])

  if (!isAdmin) {
    return (
      <Box sx={{ p: 3 }} data-testid="backup-page">
        <PageHeader title="Backup & Restore" />
        <Alert severity="warning">Administrator access is required to manage Backups.</Alert>
      </Box>
    )
  }

  const onBackUp = async () => {
    setConflict(false)
    setStartMessage(null)
    try {
      const accepted = await startBackup().unwrap()
      setWatching({ startedAt: accepted.startedAt })
    } catch (error: any) {
      if (error?.status === 409) {
        setConflict(true)
        // A 409 means a run is in progress. Read it from the server before watching, so a stale "idle" is not taken as the end of the run.
        await refetchStatus().catch(() => undefined)
        setWatching({ startedAt: null })
      } else if (error?.status === 503) {
        setStartMessage('Backups are not ready yet.')
      } else {
        setStartMessage('The Backup could not be started.')
      }
    }
  }

  return (
    <Box sx={{ p: 3 }} data-testid="backup-page">
      <Stack spacing={3}>
        <PageHeader
          title="Backup & Restore"
          subtitle="Local Backups stored inside this ERP2 VM"
          primaryAction={{
            label: 'Back up now',
            onClick: onBackUp,
            disabled: starting || polling || (status ? status.recoveryHold.held : true),
          }}
        />

        <Typography variant="body2" data-testid="backup-runbook">
          To restore from a Backup, follow the{' '}
          <Link href={BACKUP_RESTORE_RUNBOOK_URL} target="_blank" rel="noopener noreferrer">
            Backup & Restore runbook
          </Link>
          .
        </Typography>

        <ProtectionSection list={list} />

        <StatusSection status={status} statusError={statusError} />

        <SettingsSection stored={storedSettings} saveSettings={saveSettings} />

        {conflict && <Alert severity="info">A Backup is already running.</Alert>}
        {startMessage && <Alert severity="error">{startMessage}</Alert>}

        <Paper sx={{ p: 2 }}>
          <Typography variant="h6" gutterBottom>
            Backups
          </Typography>
          <BackupListSection list={list} loading={listLoading} failed={listError} />
        </Paper>
      </Stack>
    </Box>
  )
}

function StatusSection({
  status,
  statusError,
}: {
  status: BackupStatus | undefined
  statusError: boolean
}) {
  if (statusError) {
    return <Alert severity="error">Backup status could not be loaded.</Alert>
  }
  if (!status) {
    return <CircularProgress size={20} aria-label="Loading Backup status" />
  }

  const lastAttempt = status.lastAttempt
  const client = status.postgresClient

  return (
    <Stack spacing={2} data-testid="backup-status">
      <SchedulingLine scheduling={status.scheduling} />

      {status.recoveryHold.held && (
        <Alert severity="warning" data-testid="backup-recovery-hold">
          {status.recoveryHold.reason}
        </Alert>
      )}

      {status.startup === 'failed' && (
        <Alert severity="error">{status.startupError ?? 'Backups are disabled.'}</Alert>
      )}
      {status.unresolvedWarning && (
        <Alert severity="error" data-testid="backup-unresolved">
          {status.unresolvedWarning}
        </Alert>
      )}
      {status.durabilityWarning && (
        <Alert severity="warning" data-testid="backup-durability">
          {status.durabilityWarning}
        </Alert>
      )}
      {status.release.status === 'misconfigured' && (
        <Alert severity="error">{status.release.configurationError}</Alert>
      )}
      {status.release.status === 'development' && (
        <Alert severity="info">Development build: Backups are labelled unreleased.</Alert>
      )}
      {client.state === 'mismatch' && (
        <Alert severity="error">
          PostgreSQL client major {client.clientMajor} does not match the database server major{' '}
          {client.serverMajor}. Backups are blocked until the images match.
        </Alert>
      )}
      {client.state === 'unavailable' && (
        <Alert severity="warning">PostgreSQL version check could not run: {client.reason}</Alert>
      )}

      <Box>
        <Typography variant="subtitle1" gutterBottom>
          Last attempt
        </Typography>
        {status.running && (
          <Typography data-testid="backup-running">
            Running since {formatDate(status.running.startedAt)}.
          </Typography>
        )}
        {status.noAttemptSinceRestart || !lastAttempt ? (
          <Typography data-testid="backup-no-attempt">No attempt since restart.</Typography>
        ) : lastAttempt.result === 'succeeded' ? (
          <Typography data-testid="backup-last-attempt">
            Succeeded. Started {formatDate(lastAttempt.startedAt)}, ended{' '}
            {formatDate(lastAttempt.endedAt)}.
          </Typography>
        ) : (
          <Alert severity="error" data-testid="backup-last-attempt">
            Failed at{' '}
            {lastAttempt.failedStep ? STEP_LABELS[lastAttempt.failedStep] : 'an unknown step'}
            {lastAttempt.error ? `: ${lastAttempt.error}` : '.'} Started{' '}
            {formatDate(lastAttempt.startedAt)}.
          </Alert>
        )}
      </Box>

      <Box>
        <Typography variant="subtitle1" gutterBottom>
          Last retention pass
        </Typography>
        <RetentionResult retention={status.lastRetention} />
      </Box>
    </Stack>
  )
}

/** Shown apart from the last attempt: a retention failure does not change a Backup result (#2114). */
function RetentionResult({ retention }: { retention: BackupRetentionRecord | null }) {
  if (!retention) {
    return <Typography data-testid="backup-retention">No retention pass since restart.</Typography>
  }
  if (retention.result === 'skipped') {
    return (
      <Typography data-testid="backup-retention">
        Skipped: {retention.message ?? 'retention was not run.'}
      </Typography>
    )
  }
  if (retention.result === 'failed') {
    return (
      <Alert severity="warning" data-testid="backup-retention">
        Failed at{' '}
        {retention.failedStep ? RETENTION_STEP_LABELS[retention.failedStep] : 'an unknown step'}
        {retention.message ? `: ${retention.message}` : '.'} Backup results are unaffected.
      </Alert>
    )
  }
  return (
    <Typography data-testid="backup-retention">
      Expired Backups deleted: {retention.expiredBackups}. Incomplete attempts removed:{' '}
      {retention.incompleteAttempts}.
    </Typography>
  )
}

const UNKNOWN_RPO: BackupRpoStatus = { state: 'unknown', ageMinutes: null, recoveryPoint: null }

const RPO_LABELS: Record<BackupRpoStatus['state'], string> = {
  recent: 'Recent',
  overdue: 'Overdue (RPO breach)',
  none: 'No Verified Backup',
  unknown: 'Unknown',
}

const RPO_SEVERITY: Record<BackupRpoStatus['state'], 'success' | 'warning' | 'error' | 'info'> = {
  recent: 'success',
  overdue: 'error',
  none: 'warning',
  unknown: 'info',
}

/** An age in whole hours and minutes, for a 24-hour target (#2115). */
function formatAge(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return hours > 0 ? `${hours} h ${rest} min` : `${rest} min`
}

/** The 24-hour RPO status, Backup storage availability, and the warnings about Verified Backups (#2115). */
function ProtectionSection({ list }: { list: BackupListResponse | undefined }) {
  const rpo = list?.rpo ?? UNKNOWN_RPO
  const storage: BackupStorageAvailability | null = list?.storage ?? null
  const unreleased = list?.state === 'ok' ? list.unreleasedCount : 0
  const age = formatAge(rpo.ageMinutes ?? 0)

  return (
    <Paper sx={{ p: 2 }} data-testid="backup-protection">
      <Typography variant="h6" gutterBottom>
        Protection
      </Typography>
      <Stack spacing={2}>
        <Box data-testid="backup-rpo" data-state={rpo.state}>
          <Alert severity={RPO_SEVERITY[rpo.state]} variant="outlined" icon={false}>
            <Typography component="span" sx={{ fontWeight: 600 }}>
              {RPO_LABELS[rpo.state]}
            </Typography>
            {rpo.state === 'unknown' && (
              <Typography component="span">
                {' '}
                The age of the newest Verified Backup cannot be established.
              </Typography>
            )}
            {rpo.state === 'none' && (
              <Typography component="span"> Backup storage holds no Verified Backup.</Typography>
            )}
            {(rpo.state === 'recent' || rpo.state === 'overdue') && (
              <Typography component="span">
                {' '}
                Newest Verified Backup: {rpo.recoveryPoint}, {age} ago. Target: under 24 hours.
              </Typography>
            )}
          </Alert>
        </Box>
        {rpo.state === 'overdue' && (
          <Alert severity="error" data-testid="backup-rpo-warning">
            The newest Verified Backup is {age} old, past the 24-hour RPO target.
          </Alert>
        )}
        {rpo.state === 'none' && (
          <Alert severity="warning" data-testid="backup-no-verified">
            No Verified Backup exists yet. Run a Backup and wait for it to publish.
          </Alert>
        )}
        {unreleased > 0 && (
          <Typography data-testid="backup-unreleased">
            {unreleased} unreleased Backup{unreleased === 1 ? ' is' : 's are'} listed but{' '}
            {unreleased === 1 ? 'does' : 'do'} not count towards the RPO.
          </Typography>
        )}
        {storage && <StorageLine storage={storage} />}
        <Typography data-testid="backup-location" variant="body2" color="text.secondary">
          Backups are stored inside this VM, on this machine. They do not protect against losing
          this machine or its disk. This page makes no claim based on VM backups.
        </Typography>
      </Stack>
    </Paper>
  )
}

function StorageLine({ storage }: { storage: BackupStorageAvailability }) {
  if (storage.available === true)
    return <Typography data-testid="backup-storage">Backup storage: available.</Typography>
  return (
    <Typography data-testid="backup-storage">
      Backup storage is unavailable: {storage.reason}.
    </Typography>
  )
}

function BackupListSection({
  list,
  loading,
  failed,
}: {
  list: ReturnType<typeof useListBackupsQuery>['data']
  loading: boolean
  failed: boolean
}) {
  if (loading) return <CircularProgress size={20} aria-label="Loading Backups" />
  if (failed || list?.state === 'unavailable') {
    return (
      <Alert severity="error" data-testid="backup-unavailable">
        Backup storage is unavailable. The Backups could not be listed, so this is not an empty
        list.
      </Alert>
    )
  }
  if (!list) return null

  return (
    <>
      {list.malformed.length > 0 && (
        <Alert severity="warning" sx={{ mb: 2 }} data-testid="backup-malformed">
          {list.malformed.length} Backup{list.malformed.length === 1 ? ' has' : 's have'} a
          malformed manifest and
          {list.malformed.length === 1 ? ' is' : ' are'} not listed as valid:{' '}
          {list.malformed.map((item) => `${item.recoveryPoint} (${item.reason})`).join('; ')}
        </Alert>
      )}
      {list.backups.length === 0 ? (
        <Typography data-testid="backup-empty">No Backups yet.</Typography>
      ) : (
        <TableContainer>
          <Table size="small" aria-label="Backups">
            <TableHead>
              <TableRow>
                <TableCell>Recovery point (UTC)</TableCell>
                <TableCell>Release</TableCell>
                <TableCell align="right">Size</TableCell>
                <TableCell>PostgreSQL (server / client)</TableCell>
                <TableCell>Checks</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {list.backups.map((backup) => (
                <TableRow key={backup.recoveryPoint}>
                  <TableCell>{backup.recoveryPoint}</TableCell>
                  <TableCell>{backup.release}</TableCell>
                  <TableCell align="right">{formatMiB(backup.archiveSize)}</TableCell>
                  <TableCell>
                    {backup.postgres.serverMajor} / {backup.postgres.clientMajor}
                  </TableCell>
                  <TableCell data-testid="backup-checks">{checksSummary(backup.checks)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </>
  )
}

function SchedulingLine({ scheduling }: { scheduling: BackupStatus['scheduling'] | undefined }) {
  if (!scheduling) return null
  if (scheduling.state === 'unavailable') {
    return (
      <Alert severity="warning" data-testid="backup-scheduling">
        Scheduling unavailable: {scheduling.reason}
      </Alert>
    )
  }
  return (
    <Typography data-testid="backup-scheduling">
      Next scheduled Backup: {formatMalaysiaTime(scheduling.nextRunAt)} (Malaysia time). Runs daily
      at {scheduling.backupTime}.
    </Typography>
  )
}

/** Scheduled times are shown in Malaysia time, whatever the browser's timezone is (#2112). */
function formatMalaysiaTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '-'
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kuala_Lumpur',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

/** A Date carrying the time of day, for the picker. Null when the text is not a valid `HH:mm`. */
function timeToDate(text: string): Date | null {
  if (!TIME_PATTERN.test(text)) return null
  const [hours, minutes] = text.split(':').map(Number)
  return new Date(2000, 0, 1, hours, minutes)
}

/** The `HH:mm` text of a picker value. Empty when the picker has no valid time, so the save names it. */
function dateToTime(date: Date | null): string {
  if (!date || Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

type SettingsField = keyof BackupSettingsValues

/** Field order, labels and the names used in messages. Bounds are enforced by the backend. */
const SETTINGS_FIELDS: { field: SettingsField; label: string; name: string; help?: string }[] = [
  {
    field: 'backupTime',
    label: 'Backup time (Malaysia time)',
    name: 'Backup time',
    help: 'Daily, 24-hour time from 00:00 to 23:59',
  },
  {
    field: 'retentionDailyCount',
    label: 'Daily Backups kept',
    name: 'Daily count',
    help: '1 to 365',
  },
  {
    field: 'retentionWeeklyCount',
    label: 'Weekly Backups kept',
    name: 'Weekly count',
    help: '1 to 104',
  },
  {
    field: 'retentionMonthlyCount',
    label: 'Monthly Backups kept',
    name: 'Monthly count',
    help: '1 to 120',
  },
]

const DEFAULT_SETTINGS: BackupSettingsValues = {
  backupTime: '02:00',
  retentionDailyCount: 7,
  retentionWeeklyCount: 4,
  retentionMonthlyCount: 3,
}

type FormValues = Record<SettingsField, string>

function toForm(values: object): FormValues {
  const form = {} as FormValues
  const raw = values as Record<string, unknown>
  for (const { field } of SETTINGS_FIELDS) {
    const value = raw[field]
    form[field] = value === undefined || value === null ? '' : String(value)
  }
  return form
}

/** Field messages for a stored row that failed validation, so each bad value is named beside its input. */
function storedFieldErrors(
  stored: StoredBackupSettings | undefined,
): Partial<Record<SettingsField, string>> {
  if (!stored || stored.state !== 'invalid') return {}
  const mapped: Partial<Record<SettingsField, string>> = {}
  for (const { field, message } of stored.errors) {
    if (SETTINGS_FIELDS.some((known) => known.field === field))
      mapped[field as SettingsField] = message
  }
  return mapped
}

function settingsBanner(stored: StoredBackupSettings | undefined) {
  if (!stored) return null
  if (stored.state === 'missing') {
    return (
      <Alert severity="error" data-testid="backup-settings-missing">
        Backup settings are missing from the database. Scheduling is stopped until you save valid
        settings. The values below are defaults, and nothing is saved until you save.
      </Alert>
    )
  }
  if (stored.state === 'invalid') {
    const fields = stored.errors.map((error) => error.field).join(', ')
    return (
      <Alert severity="error" data-testid="backup-settings-invalid">
        Stored Backup settings are invalid ({fields}). Scheduling is stopped until you save valid
        settings. Manual Backups still work.
      </Alert>
    )
  }
  return null
}

function SettingsSection({
  stored,
  saveSettings,
}: {
  stored: StoredBackupSettings | undefined
  saveSettings: ReturnType<typeof useUpdateBackupSettingsMutation>[0]
}) {
  const initial = (): FormValues => {
    if (!stored) return toForm(DEFAULT_SETTINGS)
    if (stored.state === 'valid') return toForm(stored.settings)
    if (stored.state === 'invalid') return toForm(stored.values)
    return toForm(DEFAULT_SETTINGS)
  }
  const [form, setForm] = useState<FormValues>(initial)
  const [clientErrors, setClientErrors] = useState<Partial<Record<SettingsField, string>>>({})
  const [serverErrors, setServerErrors] = useState<Partial<Record<SettingsField, string>>>(() =>
    storedFieldErrors(stored),
  )
  const [formError, setFormError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)

  // Adopt a new server snapshot (after a save or a restore). Edits in progress are not overwritten by an unchanged snapshot.
  const snapshot = useRef(stored)
  useEffect(() => {
    if (snapshot.current === stored) return
    snapshot.current = stored
    setForm(initial())
    setClientErrors({})
    setServerErrors(storedFieldErrors(stored))
    setFormError(null)
    setSaved(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored])

  const update = (field: SettingsField, value: string) => {
    setForm((current) => ({ ...current, [field]: value }))
    setSaved(false)
  }

  const onSave = async (event: React.FormEvent) => {
    event.preventDefault()
    setSaved(false)
    setFormError(null)
    setServerErrors({})

    const nextClientErrors: Partial<Record<SettingsField, string>> = {}
    const payload = {} as BackupSettingsValues
    for (const { field, name } of SETTINGS_FIELDS) {
      const text = form[field].trim()
      if (field === 'backupTime') {
        if (TIME_PATTERN.test(text)) payload.backupTime = text
        else nextClientErrors.backupTime = `${name} must be a 24-hour time, HH:mm`
      } else if (!/^\d+$/.test(text)) {
        nextClientErrors[field] = `${name} must be a whole number`
      } else {
        payload[field] = Number(text)
      }
    }
    setClientErrors(nextClientErrors)
    if (Object.keys(nextClientErrors).length > 0) return

    setSaving(true)
    try {
      await saveSettings(payload).unwrap()
      setSaved(true)
    } catch (error: any) {
      if (error?.status === 400 && Array.isArray(error.data)) {
        const rejection = error.data as BackupSettingsRejection
        const mapped: Partial<Record<SettingsField, string>> = {}
        for (const { field, message } of rejection) {
          if (SETTINGS_FIELDS.some((known) => known.field === field))
            mapped[field as SettingsField] = message
        }
        setServerErrors(mapped)
        setFormError('Fix the highlighted settings. Nothing was saved.')
      } else {
        setFormError('The settings could not be saved.')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Paper sx={{ p: 2 }} data-testid="backup-settings">
      <Typography variant="h6" gutterBottom>
        Settings
      </Typography>
      <Stack spacing={2}>
        {settingsBanner(stored)}
        <Box component="form" onSubmit={onSave} noValidate>
          <Stack spacing={2}>
            <Box
              sx={{
                display: 'grid',
                gap: 2,
                gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)' },
              }}
            >
              {SETTINGS_FIELDS.map(({ field, label, help }) => {
                const message = clientErrors[field] ?? serverErrors[field]
                if (field === 'backupTime') {
                  return (
                    <TimePicker
                      key={field}
                      label={label}
                      ampm={false}
                      value={timeToDate(form[field])}
                      onChange={(value) => update(field, dateToTime(value))}
                      slotProps={{
                        textField: {
                          name: field,
                          error: Boolean(message),
                          helperText: message ?? help,
                        },
                      }}
                    />
                  )
                }
                return (
                  <TextField
                    key={field}
                    label={label}
                    type="number"
                    value={form[field]}
                    onChange={(event) => update(field, event.target.value)}
                    error={Boolean(message)}
                    helperText={message ?? help}
                    slotProps={{ htmlInput: { min: 1, step: 1 } }}
                  />
                )
              })}
            </Box>
            {formError && <Alert severity="error">{formError}</Alert>}
            {saved && <Alert severity="success">Settings saved. Scheduling is updated.</Alert>}
            <Box>
              <Button type="submit" variant="contained" disabled={saving}>
                Save settings
              </Button>
            </Box>
          </Stack>
        </Box>
      </Stack>
    </Paper>
  )
}
