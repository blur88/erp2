import { useEffect, useMemo } from 'react'
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  FormHelperText,
  Grid,
  MenuItem,
  Switch,
  TextField,
} from '@mui/material'
import { Controller, useForm } from 'react-hook-form'
import { yupResolver } from '@hookform/resolvers/yup'
import * as yup from 'yup'

import { useNotification } from '@/hooks/useNotification'
import { rtkErrorMessage } from '@/utils/errorMessage'
import { useCreateAccountMutation, useUpdateAccountMutation } from '@/store/api/accountingApi'
import type { Account, AccountTreeNode, AccountType } from '@/types'

const ACCOUNT_TYPES: { value: AccountType; label: string }[] = [
  { value: 'Asset', label: 'Asset' },
  { value: 'Liability', label: 'Liability' },
  { value: 'Equity', label: 'Equity' },
  { value: 'Income', label: 'Income' },
  { value: 'Expense', label: 'Expense' },
]

// When CREATING, only offer parents the backend will accept: assertParentValid
// rejects a parent that is postable (a leaf), inactive, or of a different type
// than the child, so offering those just buys the user a 400 on submit.
//
// When EDITING, list every account. assertParentValid runs on create only, so an
// existing account may legitimately sit under a parent that has since been
// deactivated — and the (disabled) Parent field has to render that parent's name
// rather than fall blank because its option was filtered away.
function flattenForParent(
  tree: AccountTreeNode[],
  type: AccountType,
  creating: boolean,
): { id: string; name: string; depth: number }[] {
  const result: { id: string; name: string; depth: number }[] = []
  const walk = (nodes: AccountTreeNode[], depth: number) => {
    for (const node of nodes) {
      const legalParent = !node.isPostable && node.isActive && node.type === type
      if (!creating || legalParent) {
        result.push({ id: node.id, name: node.name, depth })
      }
      if (node.children.length > 0) {
        walk(node.children, depth + 1)
      }
    }
  }
  walk(tree, 0)
  return result
}

interface AccountFormData {
  code: string
  name: string
  type: AccountType
  parentId: string
  description: string
  isProviderClearing: boolean
  isBankAccount: boolean
}

interface AccountFormDialogProps {
  open: boolean
  account: AccountTreeNode | null
  // Set when the form was opened from a group row's "Add Child Account": prefills
  // the parent and inherits its type. The backend rejects a child whose type
  // differs from its parent, so the two must be seeded together.
  parent?: AccountTreeNode | null
  tree: AccountTreeNode[]
  onClose: () => void
  onSuccess: () => void
}

const accountSchema = yup.object({
  code: yup.string().required('Code is required').max(20, 'Code must be 20 characters or less'),
  name: yup.string().required('Name is required').max(120, 'Name must be 120 characters or less'),
  type: yup
    .string()
    .oneOf(ACCOUNT_TYPES.map((t) => t.value))
    .required('Type is required'),
  parentId: yup.string().nullable().default(''),
  description: yup.string().nullable().default(''),
  isProviderClearing: yup.boolean().default(false),
  isBankAccount: yup.boolean().default(false),
})

export default function AccountFormDialog({
  open,
  account,
  parent = null,
  tree,
  onClose,
  onSuccess,
}: AccountFormDialogProps) {
  const { showError } = useNotification()
  const [createAccount] = useCreateAccountMutation()
  const [updateAccount] = useUpdateAccountMutation()

  const isEdit = !!account

  const {
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors },
  } = useForm<AccountFormData>({
    resolver: yupResolver(accountSchema) as any,
    defaultValues: {
      code: '',
      name: '',
      type: 'Asset',
      parentId: '',
      description: '',
      isProviderClearing: false,
      isBankAccount: false,
    },
  })

  const selectedType = watch('type')
  const selectedParentId = watch('parentId')
  const clearingValue = watch('isProviderClearing')
  const bankValue = watch('isBankAccount')

  useEffect(() => {
    if (open) {
      if (account) {
        reset({
          code: account.code,
          name: account.name,
          type: account.type,
          parentId: account.parentId ?? '',
          description: account.description ?? '',
          isProviderClearing: account.isProviderClearing ?? false,
          isBankAccount: account.isBankAccount ?? false,
        })
      } else {
        reset({
          code: '',
          name: '',
          // A child must share its parent's type — the backend rejects it otherwise.
          type: parent?.type ?? 'Asset',
          parentId: parent?.id ?? '',
          description: '',
          isProviderClearing: false,
          isBankAccount: false,
        })
      }
    }
  }, [account, parent, open, reset])

  // Spec §9.1: only a postable Asset may carry the flag. The form cannot edit
  // isPostable today, so the non-postable branch is a defensive reset for a
  // loaded group account — kept as a rule on the value so it stays correct if
  // postability ever becomes editable.
  const canFlag = selectedType === 'Asset' && (account ? account.isPostable : true)
  useEffect(() => {
    if (!open || canFlag) return
    if (clearingValue) setValue('isProviderClearing', false)
    if (bankValue) setValue('isBankAccount', false)
  }, [open, canFlag, clearingValue, bankValue, setValue])

  const parentOptions = useMemo(
    () => flattenForParent(tree, selectedType, !isEdit),
    [tree, selectedType, isEdit],
  )

  // Switching Type invalidates a parent of the old type. Drop it rather than
  // submitting a pair the backend will reject.
  useEffect(() => {
    if (!open || isEdit) return
    if (selectedParentId && !parentOptions.some((p) => p.id === selectedParentId)) {
      setValue('parentId', '')
    }
  }, [open, isEdit, selectedParentId, parentOptions, setValue])

  const onSubmit = async (data: AccountFormData) => {
    try {
      const payload: Record<string, unknown> = {
        code: data.code,
        name: data.name,
        type: data.type,
        parentId: data.parentId || undefined,
        description: data.description?.trim() || undefined,
        isProviderClearing: canFlag ? data.isProviderClearing : false,
        isBankAccount: canFlag ? data.isBankAccount : false,
      }

      if (account) {
        await updateAccount({ id: account.id, data: payload as any }).unwrap()
      } else {
        await createAccount(payload as any).unwrap()
      }
      onSuccess()
    } catch (err: any) {
      // axiosBaseQuery rejects with { status, data: '<backend message>' }; read
      // the reason through the shared helper, never err.data.message (#1298).
      showError(rtkErrorMessage(err, 'Failed to save account'))
    }
  }

  const handleClose = () => {
    onClose()
  }

  return (
    <Dialog open={open} onClose={handleClose} maxWidth="md" fullWidth>
      <DialogTitle>{isEdit ? 'Edit Account' : 'Add New Account'}</DialogTitle>
      <form onSubmit={handleSubmit(onSubmit)}>
        <DialogContent dividers>
          <Grid container spacing={2}>
            <Grid size={{ xs: 12, md: 6 }}>
              <Controller
                name="code"
                control={control}
                render={({ field }) => (
                  <TextField
                    {...field}
                    fullWidth
                    size="small"
                    label="Code"
                    disabled={isEdit}
                    error={!!errors.code}
                    helperText={errors.code?.message}
                  />
                )}
              />
            </Grid>
            <Grid size={{ xs: 12, md: 6 }}>
              <Controller
                name="name"
                control={control}
                render={({ field }) => (
                  <TextField
                    {...field}
                    fullWidth
                    size="small"
                    label="Name"
                    error={!!errors.name}
                    helperText={errors.name?.message}
                  />
                )}
              />
            </Grid>
            <Grid size={{ xs: 12, md: 6 }}>
              <Controller
                name="type"
                control={control}
                render={({ field }) => (
                  <TextField
                    {...field}
                    fullWidth
                    size="small"
                    select
                    label="Type"
                    // A child's type is dictated by its parent; letting the user
                    // change it here would guarantee a 400 on submit.
                    disabled={isEdit || !!parent}
                    error={!!errors.type}
                    helperText={parent ? `Inherited from ${parent.name}` : undefined}
                  >
                    {ACCOUNT_TYPES.map((t) => (
                      <MenuItem key={t.value} value={t.value}>
                        {t.label}
                      </MenuItem>
                    ))}
                  </TextField>
                )}
              />
            </Grid>
            <Grid size={{ xs: 12, md: 6 }}>
              <Controller
                name="parentId"
                control={control}
                render={({ field }) => (
                  <TextField
                    {...field}
                    fullWidth
                    size="small"
                    select
                    label="Parent Account"
                    disabled={isEdit}
                    error={!!errors.parentId}
                  >
                    <MenuItem value="">(None — Top Level)</MenuItem>
                    {parentOptions.map((p) => (
                      <MenuItem key={p.id} value={p.id} sx={{ pl: 2 + p.depth * 2 }}>
                        {p.name}
                      </MenuItem>
                    ))}
                  </TextField>
                )}
              />
            </Grid>
            <Grid size={12}>
              <Controller
                name="description"
                control={control}
                render={({ field }) => (
                  <TextField
                    {...field}
                    value={field.value || ''}
                    fullWidth
                    size="small"
                    label="Description"
                    multiline
                    rows={3}
                    error={!!errors.description}
                    helperText={errors.description?.message}
                  />
                )}
              />
            </Grid>
            <Grid size={12}>
              <Controller
                name="isProviderClearing"
                control={control}
                render={({ field }) => (
                  <FormControl>
                    <FormControlLabel
                      control={
                        <Switch
                          checked={canFlag && !!field.value}
                          disabled={!canFlag}
                          onChange={(e) => {
                            field.onChange(e.target.checked)
                            if (e.target.checked) setValue('isBankAccount', false)
                          }}
                        />
                      }
                      label="Provider clearing account"
                    />
                    <FormHelperText>
                      Payments recorded to this account can be settled in Provider Settlements.
                      Changing this does not alter posted journals or settlements.
                    </FormHelperText>
                  </FormControl>
                )}
              />
            </Grid>
            <Grid size={12}>
              <Controller
                name="isBankAccount"
                control={control}
                render={({ field }) => (
                  <FormControl>
                    <FormControlLabel
                      control={
                        <Switch
                          checked={canFlag && !!field.value}
                          disabled={!canFlag}
                          onChange={(e) => {
                            field.onChange(e.target.checked)
                            if (e.target.checked) setValue('isProviderClearing', false)
                          }}
                        />
                      }
                      label="Bank account"
                    />
                    <FormHelperText>
                      Only bank accounts can receive Provider Settlements. Changing this does not
                      alter posted journals or settlements.
                    </FormHelperText>
                  </FormControl>
                )}
              />
            </Grid>
          </Grid>
        </DialogContent>
        <DialogActions>
          <Button onClick={handleClose}>Cancel</Button>
          <Button type="submit" variant="contained">
            {isEdit ? 'Update Account' : 'Create Account'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}
