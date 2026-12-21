import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  MenuItem,
  Paper,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import PersonAddIcon from '@mui/icons-material/PersonAdd'
import EditIcon from '@mui/icons-material/Edit'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import Visibility from '@mui/icons-material/Visibility'
import VisibilityOff from '@mui/icons-material/VisibilityOff'
import { AxiosError } from 'axios'
import client from '../api/client'
import { describeApiError, logApiError } from '../api/errors'
import { useAuth } from '../auth/AuthContext'
import type {
  AdminUser,
  CreateUserPayload,
  OrderDirection,
  UpdateUserPayload,
  UserRole,
  UserScope,
} from '../api/types'
import {
  ASSIGNABLE_DIRECTIONS,
  ASSIGNABLE_ROLES,
  ASSIGNABLE_SCOPES,
  directionLabel,
  formatDateTime,
  isDesignerRole,
  roleLabel,
  scopeLabel,
} from '../utils'

const ROLE_CHIP_COLOR: Record<
  string,
  'default' | 'primary' | 'secondary' | 'info' | 'success' | 'warning'
> = {
  ADMIN: 'warning',
  MANAGER: 'primary',
  SKETCH_DESIGNER: 'secondary',
  REVISION_DESIGNER: 'info',
  PRODUCTION: 'success',
}

export default function UsersPage() {
  const { user: currentUser } = useAuth()
  const canManageAccounts = currentUser?.role === 'ADMIN'
  const [users, setUsers] = useState<AdminUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [dialogOpen, setDialogOpen] = useState(false)
  // null = создание нового аккаунта, иначе — редактирование существующего.
  const [editingUser, setEditingUser] = useState<AdminUser | null>(null)
  const [username, setUsername] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [role, setRole] = useState<UserRole>('MANAGER')
  const [scopes, setScopes] = useState<UserScope[]>([])
  const [directions, setDirections] = useState<OrderDirection[]>([])
  const [assignmentPercent, setAssignmentPercent] = useState('100')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [shiftSavingId, setShiftSavingId] = useState<number | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const isEditing = editingUser !== null
  // Смена и направления существуют только у художников: они участвуют в
  // автораспределении заказов.
  const showDirections = isDesignerRole(role)
  const percentValid = !showDirections ||
    (/^\d+$/.test(assignmentPercent) && Number(assignmentPercent) <= 100)

  const fetchUsers = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const endpoint = canManageAccounts ? '/users' : '/users/shift-artists'
      const { data } = await client.get<AdminUser[]>(endpoint)
      setUsers(data)
    } catch (err) {
      logApiError('загрузка пользователей', err)
      setError(describeApiError(err, 'Не удалось загрузить пользователей'))
    } finally {
      setLoading(false)
    }
  }, [canManageAccounts])

  useEffect(() => {
    fetchUsers()
  }, [fetchUsers])

  const openCreate = () => {
    setEditingUser(null)
    setUsername('')
    setName('')
    setPassword('')
    setShowPassword(false)
    setRole('MANAGER')
    setScopes([])
    setDirections([])
    setAssignmentPercent('100')
    setFormError(null)
    setDialogOpen(true)
  }

  const openEdit = (u: AdminUser) => {
    setEditingUser(u)
    setUsername(u.username)
    setName(u.name)
    setPassword('')
    setShowPassword(false)
    setRole(u.role)
    setScopes(u.scopes ?? [])
    setDirections(u.directions ?? [])
    setAssignmentPercent(String(u.assignmentPercent ?? 100))
    setFormError(null)
    setDialogOpen(true)
  }

  const handleDelete = async () => {
    if (!canManageAccounts || !deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await client.delete(`/users/${deleteTarget.id}`)
      setUsers((prev) => prev.filter((u) => u.id !== deleteTarget.id))
      setDeleteTarget(null)
    } catch (err) {
      setDeleteError(describeApiError(err, 'Не удалось удалить пользователя'))
    } finally {
      setDeleting(false)
    }
  }

  const toggleShift = async (u: AdminUser, onShift: boolean) => {
    setShiftSavingId(u.id)
    setError(null)
    try {
      const { data } = await client.patch<AdminUser>(`/users/${u.id}/shift`, {
        onShift,
      })
      setUsers((prev) => prev.map((item) => (item.id === data.id ? data : item)))
    } catch (err) {
      logApiError(`смена статуса «На смене» у ${u.name}`, err)
      setError(
        describeApiError(err, `Не удалось изменить статус «На смене» у ${u.name}`),
      )
    } finally {
      setShiftSavingId(null)
    }
  }

  const canSubmit = useMemo(
    () =>
      username.trim().length >= 3 &&
      name.trim().length >= 1 &&
      percentValid &&
      // При создании пароль обязателен, при редактировании — опционален.
      (isEditing ? password.length === 0 || password.length >= 6 : password.length >= 6) &&
      !saving,
    [username, name, password, isEditing, percentValid, saving],
  )

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    setSaving(true)
    setFormError(null)
    try {
      const fields = {
        username: username.trim(),
        name: name.trim(),
        role,
        scopes,
        directions: showDirections ? directions : [],
        assignmentPercent: showDirections ? Number(assignmentPercent) : undefined,
      }
      if (isEditing && editingUser) {
        const payload: UpdateUserPayload = fields
        if (password.length >= 6) {
          payload.password = password
        }
        const { data } = await client.patch<AdminUser>(
          `/users/${editingUser.id}`,
          payload,
        )
        setUsers((prev) => prev.map((u) => (u.id === data.id ? data : u)))
      } else {
        const payload: CreateUserPayload = { ...fields, password }
        const { data } = await client.post<AdminUser>('/users', payload)
        setUsers((prev) => [...prev, data])
      }
      setDialogOpen(false)
    } catch (err) {
      logApiError(isEditing ? 'сохранение пользователя' : 'создание пользователя', err)
      const status = (err as AxiosError)?.response?.status
      setFormError(
        status === 409
          ? 'Пользователь с таким логином уже существует'
          : describeApiError(
              err,
              isEditing ? 'Не удалось сохранить изменения' : 'Не удалось создать аккаунт',
            ),
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <Box>
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={2}
        alignItems={{ xs: 'stretch', sm: 'center' }}
        justifyContent="space-between"
        sx={{ mb: 3 }}
      >
        <Box>
          <Typography variant="h4" sx={{ fontWeight: 800 }}>
            Пользователи
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {canManageAccounts
              ? 'Управление аккаунтами, ролями и сменами'
              : 'Управление статусом «На смене» у художников'}
          </Typography>
        </Box>
        {canManageAccounts && (
          <Button
            variant="contained"
            startIcon={<PersonAddIcon />}
            onClick={openCreate}
          >
            Создать аккаунт
          </Button>
        )}
      </Stack>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      <Paper variant="outlined" sx={{ borderRadius: 1.5, overflow: 'hidden' }}>
        <TableContainer>
          <Table>
            <TableHead>
              <TableRow>
                <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>ID</TableCell>
                {canManageAccounts && <TableCell>Логин</TableCell>}
                <TableCell>Имя</TableCell>
                <TableCell>Роль</TableCell>
                <TableCell align="center">Занятость</TableCell>
                <TableCell align="center">На смене</TableCell>
                {canManageAccounts && <TableCell align="right">Действия</TableCell>}
              </TableRow>
            </TableHead>
            <TableBody>
              {loading && (
                <TableRow>
                  <TableCell colSpan={canManageAccounts ? 7 : 5} align="center" sx={{ py: 6 }}>
                    <CircularProgress />
                  </TableCell>
                </TableRow>
              )}
              {!loading && users.length === 0 && (
                <TableRow>
                  <TableCell colSpan={canManageAccounts ? 7 : 5} align="center" sx={{ py: 6 }}>
                    <Typography color="text.secondary">
                      Пользователей пока нет
                    </Typography>
                  </TableCell>
                </TableRow>
              )}
              {!loading &&
                users.map((u) => (
                  <TableRow key={u.id} hover>
                    <TableCell sx={{ display: { xs: 'none', sm: 'table-cell' } }}>{u.id}</TableCell>
                    {canManageAccounts && (
                      <TableCell sx={{ fontWeight: 600 }}>{u.username}</TableCell>
                    )}
                    <TableCell>{u.name}</TableCell>
                    <TableCell>
                      <Chip
                        size="small"
                        label={roleLabel(u.role)}
                        color={ROLE_CHIP_COLOR[u.role] ?? 'default'}
                        variant="filled"
                      />
                    </TableCell>
                    <TableCell align="center">
                      {isDesignerRole(u.role) ? `${u.assignmentPercent ?? 100}%` : '—'}
                    </TableCell>
                    <TableCell align="center">
                      {isDesignerRole(u.role) ? (
                        <Tooltip
                          title={
                            u.onShift
                              ? `На смене${u.onShiftAt ? ` с ${formatDateTime(u.onShiftAt)}` : ''}`
                              : 'Не на смене — заказы автоматически не приходят'
                          }
                        >
                          <Switch
                            size="small"
                            checked={u.onShift}
                            disabled={shiftSavingId === u.id}
                            onChange={(e) => void toggleShift(u, e.target.checked)}
                            inputProps={{
                              'aria-label': `Статус «На смене» — ${u.name}`,
                            }}
                          />
                        </Tooltip>
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          —
                        </Typography>
                      )}
                    </TableCell>
                    {canManageAccounts && (
                      <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                        <Tooltip title="Редактировать">
                          <IconButton size="small" aria-label={`Редактировать пользователя ${u.name}`} onClick={() => openEdit(u)}>
                            <EditIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        {u.id !== currentUser.id && (
                          <Tooltip title="Удалить пользователя">
                            <IconButton
                              size="small"
                              color="error"
                              aria-label={`Удалить пользователя ${u.name}`}
                              onClick={() => {
                                setDeleteError(null)
                                setDeleteTarget(u)
                              }}
                            >
                              <DeleteOutlineIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Paper>

      <Dialog
        open={canManageAccounts && !!deleteTarget}
        onClose={() => !deleting && setDeleteTarget(null)}
        maxWidth="xs"
        fullWidth
        aria-labelledby="delete-user-title"
      >
        <DialogTitle id="delete-user-title">Удалить пользователя?</DialogTitle>
        <DialogContent>
          <Typography sx={{ overflowWrap: 'anywhere' }}>
            <strong>{deleteTarget?.name} ({deleteTarget?.username})</strong> потеряет доступ к системе.
            Сообщения и история заказов сохранятся.
          </Typography>
          {deleteError && <Alert severity="error" sx={{ mt: 2 }}>{deleteError}</Alert>}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button autoFocus onClick={() => setDeleteTarget(null)} disabled={deleting}>
            Отмена
          </Button>
          <Button variant="contained" color="error" onClick={handleDelete} disabled={deleting}>
            {deleting ? 'Удаление…' : 'Удалить'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={dialogOpen}
        onClose={() => !saving && setDialogOpen(false)}
        fullWidth
        maxWidth="sm"
      >
        <form onSubmit={handleSubmit}>
          <DialogTitle>
            {isEditing ? 'Редактирование аккаунта' : 'Новый аккаунт'}
          </DialogTitle>
          <DialogContent>
            <Stack spacing={2} sx={{ mt: 1 }}>
              {formError && <Alert severity="error">{formError}</Alert>}
              <TextField
                label="Логин"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                fullWidth
                autoFocus
                helperText="Минимум 3 символа"
              />
              <TextField
                label="Имя"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                fullWidth
              />
              <TextField
                label={isEditing ? 'Новый пароль' : 'Пароль'}
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required={!isEditing}
                fullWidth
                helperText={
                  isEditing
                    ? 'Оставьте пустым, чтобы не менять. Минимум 6 символов'
                    : 'Минимум 6 символов'
                }
                InputProps={{
                  endAdornment: (
                    <InputAdornment position="end">
                      <IconButton
                        onClick={() => setShowPassword((v) => !v)}
                        edge="end"
                        size="small"
                      >
                        {showPassword ? <VisibilityOff /> : <Visibility />}
                      </IconButton>
                    </InputAdornment>
                  ),
                }}
              />
              <TextField
                select
                label="Роль"
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                fullWidth
              >
                {ASSIGNABLE_ROLES.map((r) => (
                  <MenuItem key={r.value} value={r.value}>
                    {r.label}
                  </MenuItem>
                ))}
              </TextField>
              <TextField
                select
                label="Дополнительные права"
                value={scopes}
                onChange={(e) => {
                  const next = e.target.value
                  setScopes(
                    typeof next === 'string'
                      ? (next.split(',') as UserScope[])
                      : (next as UserScope[]),
                  )
                }}
                fullWidth
                SelectProps={{
                  multiple: true,
                  renderValue: (selected) => {
                    const values = selected as UserScope[]
                    if (values.length === 0) return 'Без дополнительных прав'
                    return values.map((scope) => scopeLabel(scope)).join(', ')
                  },
                }}
                helperText="Дополнительные права поверх роли"
              >
                {ASSIGNABLE_SCOPES.map((scope) => (
                  <MenuItem key={scope.value} value={scope.value}>
                    {scope.label}
                  </MenuItem>
                ))}
              </TextField>
              {showDirections && (
                <TextField
                  select
                  label="Направления"
                  value={directions}
                  onChange={(e) => {
                    const next = e.target.value
                    setDirections(
                      typeof next === 'string'
                        ? (next.split(',') as OrderDirection[])
                        : (next as OrderDirection[]),
                    )
                  }}
                  fullWidth
                  SelectProps={{
                    multiple: true,
                    renderValue: (selected) => {
                      const values = selected as OrderDirection[]
                      if (values.length === 0) return 'Не участвует в распределении'
                      return values.map((value) => directionLabel(value)).join(', ')
                    },
                  }}
                  helperText="Круги автораспределения, в которых участвует художник"
                >
                  {ASSIGNABLE_DIRECTIONS.map((direction) => (
                    <MenuItem key={direction.value} value={direction.value}>
                      {direction.label}
                    </MenuItem>
                  ))}
                </TextField>
              )}
              {showDirections && (
                <TextField
                  label="Занятость"
                  type="number"
                  required
                  fullWidth
                  value={assignmentPercent}
                  onChange={(e) => setAssignmentPercent(e.target.value)}
                  inputProps={{ min: 0, max: 100, step: 1 }}
                  InputProps={{ endAdornment: <InputAdornment position="end">%</InputAdornment> }}
                  error={!percentValid}
                  helperText={percentValid
                    ? '50% — половина обычной доли заказов. Остаток получают художники со 100%. Если таких нет, заказы делятся пропорционально занятости. При 0% доступно только ручное назначение.'
                    : 'Введите целое число от 0 до 100.'}
                />
              )}
            </Stack>
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2 }}>
            <Button onClick={() => setDialogOpen(false)} disabled={saving}>
              Отмена
            </Button>
            <Button
              type="submit"
              variant="contained"
              disabled={!canSubmit}
              startIcon={
                saving ? <CircularProgress size={18} color="inherit" /> : null
              }
            >
              {isEditing ? 'Сохранить' : 'Создать'}
            </Button>
          </DialogActions>
        </form>
      </Dialog>
    </Box>
  )
}
