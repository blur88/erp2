import { createApi } from '@reduxjs/toolkit/query/react'

import { axiosBaseQuery } from './baseQuery'

/** Mirrors the backend's sanitised Backup status (#2111). No secrets are ever sent. */
export type BackupStepName =
  | 'storage'
  | 'prepare'
  | 'version-check'
  | 'snapshot'
  | 'dump'
  | 'globals'
  | 'uploads-archive'
  | 'checks'
  | 'encrypt'
  | 'store'
  | 'manifest'
  | 'publish'

export interface BackupAttemptRecord {
  /** The snapshot's Recovery point. Null when the attempt failed before the snapshot was taken. */
  recoveryPoint: string | null
  /** When the attempt started. Operational status only. */
  startedAt: string
  endedAt: string | null
  result: 'succeeded' | 'failed'
  failedStep: BackupStepName | null
  error: string | null
}

/** Mirrors the backend's retention step names (#2114). */
export type BackupRetentionStep = 'settings' | 'list' | 'expire' | 'incomplete' | 'unexpected'

/** The last retention pass, reported separately from Backup attempts (#2114). */
export interface BackupRetentionRecord {
  startedAt: string
  endedAt: string
  result: 'succeeded' | 'failed' | 'skipped'
  expiredBackups: number
  incompleteAttempts: number
  failedStep: BackupRetentionStep | null
  message: string | null
}

export type PostgresClientView =
  | { state: 'unchecked' }
  | { state: 'compatible'; clientMajor: number; serverMajor: number }
  | { state: 'mismatch'; clientMajor: number; serverMajor: number }
  | { state: 'unavailable'; reason: string }

/** Mirrors the backend's scheduling state (#2112). */
export type BackupSchedulingStatus =
  | { state: 'scheduled'; backupTime: string; nextRunAt: string }
  | { state: 'unavailable'; reason: string }

/** The daily Backup time is `HH:mm` in Malaysia time (#2112). */
export interface BackupSettingsValues {
  backupTime: string
  retentionDailyCount: number
  retentionWeeklyCount: number
  retentionMonthlyCount: number
}

export interface BackupSettingsFieldError {
  field: string
  message: string
}

/** A rejected save: the backend sends one entry per failing field as the response `message`. */
export type BackupSettingsRejection = BackupSettingsFieldError[]

export type StoredBackupSettings =
  | { state: 'valid'; settings: BackupSettingsValues }
  | { state: 'missing' }
  | { state: 'invalid'; errors: BackupSettingsFieldError[]; values: Record<string, unknown> }

/** A recovery environment holds Backups, startup cleanup and retention until the operator allows them (#2113). */
export interface BackupRecoveryHold {
  recovery: boolean
  held: boolean
  reason: string | null
}

export interface BackupStatus {
  configured: boolean
  missingSettings: string[]
  running: { attemptId: string; startedAt: string } | null
  lastAttempt: BackupAttemptRecord | null
  noAttemptSinceRestart: boolean
  lastRetention: BackupRetentionRecord | null
  recoveryHold: BackupRecoveryHold
  postgresClient: PostgresClientView
  release: { version: string; status: 'released' | 'development' | 'misconfigured'; configurationError: string | null }
  startup: 'starting' | 'ready' | 'failed'
  startupError: string | null
  /** A Backup whose outcome could not be settled. It is not listed, and Backups and retention are refused (#2106). */
  unresolvedWarning: string | null
  /** A published Backup whose directory flush storage did not confirm. It is listed (#2106). */
  durabilityWarning: string | null
  scheduling: BackupSchedulingStatus
}

/** Recent and overdue are against the 24-hour RPO target; none and unknown are not measured ages (#2115). */
export type BackupRpoState = 'recent' | 'overdue' | 'none' | 'unknown'

/** The RPO status, measured from the newest Verified Backup's Recovery point on the server clock (#2115). */
export interface BackupRpoStatus {
  state: BackupRpoState
  ageMinutes: number | null
  recoveryPoint: string | null
}

/** Whether Backup storage can be written, with a fixed reason when it cannot. Names no paths (#2111). */
export type BackupStorageAvailability = { available: true } | { available: false; reason: string }

/** The check results recorded in a Backup's manifest. Decryption is never verified by a Backup (spec story 38). */
export interface BackupCheckResults {
  uploadsReferences: string
  dumpReadable: string
  applicationRoleInGlobals: string
  decryption: string
}

export interface BackupListItem {
  recoveryPoint: string
  release: string
  archiveSize: number
  postgres: { serverMajor: number; clientMajor: number }
  checks: BackupCheckResults
}

export interface MalformedBackupItem {
  recoveryPoint: string
  reason: string
}

export type BackupListResponse =
  | {
      state: 'ok'
      backups: BackupListItem[]
      malformed: MalformedBackupItem[]
      unreleasedCount: number
      rpo: BackupRpoStatus
      storage: BackupStorageAvailability
    }
  | { state: 'unavailable'; reason: string; rpo: BackupRpoStatus; storage: BackupStorageAvailability }

export interface BackupStartAccepted {
  attemptId: string
  startedAt: string
}

export const backupApiSlice = createApi({
  reducerPath: 'backupApi',
  baseQuery: axiosBaseQuery(),
  tagTypes: ['BackupStatus', 'BackupList', 'BackupSettings'],
  endpoints: (builder) => ({
    /** In-memory status only. Polling this never lists the bucket. */
    getBackupStatus: builder.query<BackupStatus, void>({
      query: () => ({ url: '/backups/status' }),
      providesTags: ['BackupStatus'],
    }),
    /** Lists from storage. Not polled; refetched when a run finishes. */
    listBackups: builder.query<BackupListResponse, void>({
      query: () => ({ url: '/backups' }),
      providesTags: ['BackupList'],
    }),
    startBackup: builder.mutation<BackupStartAccepted, void>({
      query: () => ({ url: '/backups', method: 'POST' }),
      invalidatesTags: ['BackupStatus'],
    }),
    /** Stored settings, or why they are missing or invalid. */
    getBackupSettings: builder.query<StoredBackupSettings, void>({
      query: () => ({ url: '/backups/settings' }),
      providesTags: ['BackupSettings'],
    }),
    /** A rejected save leaves the stored row alone; a valid save re-times scheduling. */
    updateBackupSettings: builder.mutation<BackupSettingsValues, BackupSettingsValues>({
      query: (body) => ({ url: '/backups/settings', method: 'PUT', body }),
      invalidatesTags: ['BackupSettings', 'BackupStatus'],
    }),
  }),
})

export const {
  useGetBackupStatusQuery,
  useListBackupsQuery,
  useStartBackupMutation,
  useGetBackupSettingsQuery,
  useUpdateBackupSettingsMutation,
} = backupApiSlice
