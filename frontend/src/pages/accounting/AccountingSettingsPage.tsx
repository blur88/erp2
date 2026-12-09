import { useEffect, useState } from 'react'
import { Alert, Box, Stack, Typography } from '@mui/material'
import { useForm } from 'react-hook-form'
import { yupResolver } from '@hookform/resolvers/yup'
import * as yup from 'yup'

import PageHeader from '@/components/common/PageHeader'
import { ListSkeleton } from '@/components/common/ListSkeleton'
import { useNotification } from '@/hooks/useNotification'
import { useAppSelector, useAppDispatch } from '@/hooks/useRedux'
import {
  useGetAccountsQuery,
  useGetAccountingSettingsQuery,
  useUpdateAccountingSettingsMutation,
  useBulkUpdateFormBMappingsMutation,
  useGetPaymentMethodMappingsQuery,
  useBulkUpdatePaymentMethodMappingsMutation,
  useGetBalanceSheetGroupsQuery,
  useSetBalanceSheetGroupsMutation,
  accountingApi,
} from '@/store/api/accountingApi'
import type { AccountingSettings } from '@/types'
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard'

import DefaultAccountsSection from './DefaultAccountsSection'
import type { FormValues } from './DefaultAccountsSection'
import FormBMappingSection from './FormBMappingSection'
import { useFormBMappingDraft } from './useFormBMappingDraft'
import PaymentMethodMappingSection from './PaymentMethodMappingSection'
import { usePaymentMethodMappingDraft } from './usePaymentMethodMappingDraft'
import BalanceSheetGroupsSection from './BalanceSheetGroupsSection'
import { useBalanceSheetGroupsDraft } from './useBalanceSheetGroupsDraft'
import SettingsActionBar from './SettingsActionBar'

const schema = yup.object({
  cashAccountId: yup.string().required('Cash account is required'),
  bankAccountId: yup.string().required('Bank account is required'),
  inventoryAccountId: yup.string().required('Inventory account is required'),
  supplierDepositAccountId: yup.string().required('Supplier deposit account is required'),
  customerDepositAccountId: yup.string().required('Customer deposit account is required'),
  openingBalanceEquityAccountId: yup
    .string()
    .required('Opening balance equity account is required'),
  ownerCapitalAccountId: yup.string().required('Owner capital account is required'),
  ownerDrawingsAccountId: yup.string().required('Owner drawings account is required'),
  salesRevenueAccountId: yup.string().required('Sales revenue account is required'),
  cogsAccountId: yup.string().required('COGS account is required'),
  defaultExpenseAccountId: yup.string().required('Default expense account is required'),
})

function toFormValues(settings: AccountingSettings): FormValues {
  return {
    cashAccountId: settings.cashAccountId,
    bankAccountId: settings.bankAccountId,
    inventoryAccountId: settings.inventoryAccountId,
    supplierDepositAccountId: settings.supplierDepositAccountId,
    customerDepositAccountId: settings.customerDepositAccountId,
    openingBalanceEquityAccountId: settings.openingBalanceEquityAccountId,
    ownerCapitalAccountId: settings.ownerCapitalAccountId,
    ownerDrawingsAccountId: settings.ownerDrawingsAccountId,
    salesRevenueAccountId: settings.salesRevenueAccountId,
    cogsAccountId: settings.cogsAccountId,
    defaultExpenseAccountId: settings.defaultExpenseAccountId,
  }
}

export default function AccountingSettingsPage() {
  const { showSuccess, showError } = useNotification()

  // Every role can read the mappings (#895), but PUT /accounting/settings is
  // admin-only: these decide which GL accounts sales/purchasing auto-post into.
  // Non-admins see the current mappings without a way to save them.
  const isAdmin = useAppSelector((state) => state.auth?.user?.role === 'admin')

  const {
    data: settings,
    isLoading: settingsLoading,
    error: settingsError,
  } = useGetAccountingSettingsQuery()

  const {
    data: accountsResponse,
    isLoading: accountsLoading,
    error: accountsError,
  } = useGetAccountsQuery({
    postableOnly: true,
    activeOnly: true,
  } as Record<string, unknown>)

  const [updateSettings] = useUpdateAccountingSettingsMutation()

  const draft = useFormBMappingDraft()
  const [bulkUpdateMappings] = useBulkUpdateFormBMappingsMutation()

  const {
    data: paymentMethodMappings,
    isLoading: paymentMappingsLoading,
    error: paymentMappingsError,
  } = useGetPaymentMethodMappingsQuery()
  const pmDraft = usePaymentMethodMappingDraft()
  const [bulkUpdatePaymentMethodMappings] = useBulkUpdatePaymentMethodMappingsMutation()

  const {
    data: balanceSheetGroups,
    isLoading: groupsLoading,
    error: groupsError,
  } = useGetBalanceSheetGroupsQuery()
  const bsgDraft = useBalanceSheetGroupsDraft(balanceSheetGroups)
  const [setBalanceSheetGroups] = useSetBalanceSheetGroupsMutation()
  const [isSaving, setIsSaving] = useState(false)
  const [mappingSaveError, setMappingSaveError] = useState<string | null>(null)
  const dispatch = useAppDispatch()

  const accounts = accountsResponse?.data ?? []
  const loading = settingsLoading || accountsLoading || paymentMappingsLoading || groupsLoading
  // The accounts query fills every dropdown, so its failure is just as fatal as
  // the settings one — without it the selects render with no options at all.
  // The payment mappings query feeds its own section, and a failed load there
  // must not render as "No payment methods found".
  const loadError = settingsError ?? accountsError ?? paymentMappingsError ?? groupsError
  // axiosBaseQuery returns { status, data } with the message in `data`, so read
  // that first; `.message` only covers a raw Error escaping the base query.
  const error = loadError
    ? (loadError as any)?.data || (loadError as any)?.message || 'Failed to load settings.'
    : null

  const {
    control,
    handleSubmit,
    formState: { errors, isDirty: isFormDirty },
    reset,
  } = useForm<FormValues>({
    resolver: yupResolver(schema) as any,
    defaultValues: {
      cashAccountId: '',
      bankAccountId: '',
      inventoryAccountId: '',
      supplierDepositAccountId: '',
      customerDepositAccountId: '',
      openingBalanceEquityAccountId: '',
      ownerCapitalAccountId: '',
      ownerDrawingsAccountId: '',
      salesRevenueAccountId: '',
      cogsAccountId: '',
      defaultExpenseAccountId: '',
    },
  })

  const isDirty = isFormDirty || draft.isDirty || pmDraft.isDirty || bsgDraft.isDirty
  const { UnsavedChangesDialog } = useUnsavedChangesGuard(isDirty, isSaving)

  useEffect(() => {
    if (settings) {
      reset(toFormValues(settings))
    }
  }, [settings, reset])

  /*
   * Normalizes every error shape this page can see into a string.
   *
   * axiosBaseQuery returns `{ status, data }` with the message in `data` — a
   * string for our own 400s, but an object when Nest's ValidationPipe returns
   * its `message` array. Passing any of those straight into a template literal
   * renders "[object Object]", which tells the user nothing and hides a real
   * validation message.
   */
  const errorMessage = (err: any, fallback: string): string => {
    const raw = err?.data?.message ?? err?.data ?? err?.message
    if (typeof raw === 'string' && raw.trim()) return raw
    if (Array.isArray(raw) && raw.length) return raw.join('; ')
    return fallback
  }

  /*
   * Rejects on BOTH failure modes. The old onSubmit caught the mutation error
   * and notified, so handleSubmit(onSubmit)() resolved even on an API failure —
   * and Promise.allSettled would have classified that as fulfilled.
   */
  const saveDefaultAccounts = () =>
    new Promise<void>((resolve, reject) => {
      let attempted = false
      handleSubmit(async (data) => {
        attempted = true
        try {
          await updateSettings(data).unwrap()
          reset(data)
          resolve()
        } catch (err: any) {
          reject(new Error(errorMessage(err, 'Failed to save accounting settings')))
        }
      })()
        .then(() => {
          // handleSubmit resolves without ever calling the callback when the
          // form is invalid. Silence there would read as a successful save.
          if (!attempted) reject(new Error('Fix the highlighted fields before saving.'))
        })
        // Without this, an unexpected throw from handleSubmit itself leaves
        // the wrapper promise pending forever — and Promise.allSettled would
        // never settle, hanging the save with the buttons disabled.
        .catch(reject)
    })

  const saveMappings = async () => {
    const rows = await bulkUpdateMappings({ mappings: draft.changedItems() })
      .unwrap()
      .catch((err: any) => {
        // axiosBaseQuery returns { status, data } with the message in `data`.
        // Rethrowing the raw object would render as "[object Object]".
        throw new Error(errorMessage(err, 'Unable to save the Form B mappings. Please try again.'))
      })
    /*
     * Write the authoritative response into the cache BEFORE clearing the
     * draft. Tag invalidation refetches asynchronously, so clearing first
     * leaves a window where an empty overlay sits over stale rows — and a
     * failed refetch would leave it stale indefinitely.
     */
    ;(dispatch as any)(
      accountingApi.util.updateQueryData('getFormBMappings', undefined, () => rows),
    )
    draft.reset()
  }

  const savePaymentMethodMappings = async () => {
    const rows = await bulkUpdatePaymentMethodMappings({ mappings: pmDraft.payload })
      .unwrap()
      .catch((err: any) => {
        throw new Error(
          errorMessage(err, 'Unable to save the payment method mappings. Please try again.'),
        )
      })
    /*
     * Same ordering as saveMappings: the authoritative response goes into the
     * cache BEFORE the draft clears. Tag invalidation refetches asynchronously,
     * so clearing first leaves a window where an empty overlay sits over stale
     * rows — and a failed refetch would leave it stale indefinitely.
     */
    ;(dispatch as any)(
      accountingApi.util.updateQueryData('getPaymentMethodMappings', undefined, () => rows),
    )
    pmDraft.reset()
  }

  const saveBalanceSheetGroups = async () => {
    const rows = await setBalanceSheetGroups({ groups: bsgDraft.payload })
      .unwrap()
      .catch((err: any) => {
        throw new Error(
          errorMessage(err, 'Unable to save the Balance Sheet grouping. Please try again.'),
        )
      })
    /*
     * Same ordering as the other two: the authoritative response goes into the
     * cache BEFORE the draft re-seeds, so no window exists where an empty
     * overlay sits over stale rows.
     */
    ;(dispatch as any)(
      accountingApi.util.updateQueryData('getBalanceSheetGroups', undefined, () => rows),
    )
  }

  const handleSave = async () => {
    setIsSaving(true)
    setMappingSaveError(null)

    /*
     * SEQUENTIAL, mappings first — not Promise.allSettled over both.
     *
     * The two validations read each other's data. A mapping write checks the
     * account against the CURRENT COGS/Sales roots (form-b-mapping.service
     * resolveUpdate), while a settings write checks whether its NEW roots would
     * capture an already-mapped account (accounting-settings.service
     * assertNoMappedAccountCaptured, added by #1174). Run concurrently, both
     * validate against pre-change state and both commit, landing a mapped
     * account inside an excluded subtree — precisely the state that guard
     * exists to prevent.
     *
     * Mappings go first so the settings guard sees them: if the new roots would
     * capture a just-saved mapping, settings is rejected with its own message
     * and the mapping stands. The reverse order would let a root move land
     * first and silently invalidate a mapping the user is still editing.
     */
    const jobs: { name: string; run: () => Promise<void> }[] = []
    if (draft.isDirty) jobs.push({ name: 'Form B mappings', run: saveMappings })
    /*
     * Payment method mappings validate only against their own method and
     * account, never against the COGS/Sales roots the settings guard inspects,
     * so they are independent of the Form B-before-settings ordering. Guarded
     * on isDirty because the DTO rejects an empty mappings array.
     */
    if (pmDraft.isDirty) {
      jobs.push({ name: 'Payment method mappings', run: savePaymentMethodMappings })
    }
    if (isFormDirty) jobs.push({ name: 'Default Accounts', run: saveDefaultAccounts })
    /*
     * LAST, after Default Accounts.
     *
     * The backend validates Balance Sheet grouping conflicts from BOTH sides
     * against post-write state (#1239), and the two saves can each create a
     * conflict the other would have to see. Running groups after settings means
     * the group write validates against the settings the user just committed,
     * so a rejection names the state they will actually be left in. The reverse
     * order would validate the groups against settings that are about to
     * change.
     */
    if (bsgDraft.isDirty) {
      jobs.push({ name: 'Balance Sheet grouping', run: saveBalanceSheetGroups })
    }

    const results: PromiseSettledResult<void>[] = []
    for (const job of jobs) {
      try {
        await job.run()
        results.push({ status: 'fulfilled', value: undefined })
      } catch (reason) {
        // Every job still runs: a rejected mappings save must not silently
        // swallow the user's Default Accounts edit. Ordering is for validation
        // coherence, not for short-circuiting.
        results.push({ status: 'rejected', reason })
      }
    }
    setIsSaving(false)

    const failed = jobs.filter((_, i) => results[i].status === 'rejected')
    const succeeded = jobs.filter((_, i) => results[i].status === 'fulfilled')

    const reasonFor = (name: string) => {
      const i = jobs.findIndex((j) => j.name === name)
      const r = results[i]
      return r.status === 'rejected'
        ? String(
            (r as PromiseRejectedResult).reason?.message ?? (r as PromiseRejectedResult).reason,
          )
        : ''
    }

    if (failed.some((j) => j.name === 'Form B mappings')) {
      setMappingSaveError(reasonFor('Form B mappings'))
    }

    if (failed.length === 0) {
      showSuccess('Accounting settings saved successfully.')
      return
    }

    if (succeeded.length === 0) {
      showError(failed.map((j) => `${j.name} failed: ${reasonFor(j.name)}`).join(' '))
      return
    }

    // Mixed: name both halves, and say the failed drafts survive for retry.
    showError(
      `${succeeded.map((j) => j.name).join(' and ')} saved. ` +
        `${failed.map((j) => j.name).join(' and ')} failed — your changes are still available to retry.`,
    )
  }

  const handleCancel = () => {
    reset()
    draft.reset()
    pmDraft.reset()
    bsgDraft.reset()
    setMappingSaveError(null)
  }

  return (
    /*
     * The SimpleListPage shape, not GenericOverviewPage's document-flow scroll.
     *
     * This outer Box deliberately has NO `overflow`: the page itself never
     * scrolls, so the header and the action bar stay put as fixed-height flex
     * siblings while only the middle pane moves. That is how the 18 list pages
     * in this app keep their headers static — they do not use `position:
     * sticky`, they simply never scroll the element.
     *
     * Consequence to preserve: exactly ONE vertical scroller on the page, the
     * middle Box below. SettingsTableFrame sets each table's own scroller to
     * `visible` so the seven tables grow to full height inside it rather than
     * nesting seven more.
     */
    <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <PageHeader
        title="Accounting Settings"
        subtitle="Configure the default accounts the system posts to, and map accounts to Form B tax filing lines."
      />

      {error && (
        <Alert severity="error" sx={{ mb: 3 }}>
          {error}
        </Alert>
      )}

      {/* The only scrolling pane. `minHeight: 0` is what lets it shrink below
          its content instead of pushing the action bar off-screen. */}
      <Box
        data-testid="accounting-settings-scroll-pane"
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          // Matches GenericOverviewPage's old gutter compensation so the
          // scrollbar sits outside the content rather than over it.
          mr: { xs: -2, sm: -3 },
          pr: { xs: 2, sm: 3 },
          pb: 2,
        }}
      >
        <Stack spacing={3}>
          {/*
            Three named groups. Default Accounts sets the channel fallbacks and
            drives automatic posting; Payment Method Mapping overrides those
            fallbacks per method; Form B mapping drives a statutory report and
            nothing else. Keeping them visually separate stops a mapping being
            read as ordinary posting configuration.
          */}
          {loading ? (
            <ListSkeleton rows={8} columns={2} />
          ) : error ? null : (
            <DefaultAccountsSection
              accounts={accounts}
              control={control}
              errors={errors}
              disabled={!isAdmin || isSaving}
            />
          )}

          {!isAdmin && !loading && !error && (
            <Alert severity="info" sx={{ mt: 2 }}>
              Account mappings are read-only. Only an administrator can change them.
            </Alert>
          )}

          {!loading && !error && (
            <PaymentMethodMappingSection
              rows={paymentMethodMappings ?? []}
              accounts={accounts}
              draft={pmDraft}
              disabled={!isAdmin || isSaving}
            />
          )}

          {!loading && !error && (
            <BalanceSheetGroupsSection
              accounts={accounts}
              rows={balanceSheetGroups ?? []}
              draft={bsgDraft}
              disabled={!isAdmin || isSaving}
            />
          )}

          <FormBMappingSection
            isAdmin={isAdmin}
            disabled={isSaving}
            draft={draft}
            saveError={mappingSaveError}
          />
        </Stack>
      </Box>
      {isAdmin && !loading && !error && (
        <SettingsActionBar
          isDirty={isDirty}
          isSaving={isSaving}
          onCancel={handleCancel}
          onSave={handleSave}
        />
      )}
      {UnsavedChangesDialog}
    </Box>
  )
}
