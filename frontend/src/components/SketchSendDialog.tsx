import { useEffect, useState } from 'react'
import SendIcon from '@mui/icons-material/Send'
import {
  Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  MenuItem, Stack, TextField, Typography,
} from '@mui/material'
import client from '../api/client'
import { describeApiError } from '../api/errors'
import type { Attachment, Order } from '../api/types'

type Status = { id: number; name: string }

export function SketchTarget({ statuses, value, onChange, disabled }: {
  statuses: Status[]
  value: number | null
  onChange: (value: number | null) => void
  disabled: boolean
}) {
  return (
    <TextField
      select fullWidth label="Статус после отправки" value={value ?? ''} disabled={disabled}
      onChange={event => onChange(Number(event.target.value) || null)}
    >
      <MenuItem value="">Не менять статус</MenuItem>
      {statuses.map(status => <MenuItem key={status.id} value={status.id}>{status.name}</MenuItem>)}
    </TextField>
  )
}

interface Preview {
  sourceStatusId: number
  previewId: string
  message: string
  targetStatusId: number | null
  warning: string | null
}

export default function SketchSendDialog({ order, photo, statuses, onClose, onSent }: {
  order: Order
  photo: Attachment
  statuses: Status[]
  onClose: () => void
  onSent: (result: { warning: string | null }) => void
}) {
  const path = `/orders/${order.id}/attachments/${photo.id}/sketch`
  const [draft, setDraft] = useState<Preview | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const changed = draft && draft.sourceStatusId !== (order.orderStatusId ?? 0)

  useEffect(() => {
    const controller = new AbortController()
    client.get<Preview>(path, { signal: controller.signal })
      .then(({ data }) => setDraft(data))
      .catch(err => {
        if (!controller.signal.aborted) setError(describeApiError(err, 'Не удалось подготовить сообщение'))
      })
    return () => controller.abort()
  }, [path])

  const send = async () => {
    if (!draft || sending || changed || error || !draft.message.trim()) return
    setSending(true)
    try {
      const { sourceStatusId, previewId, message, targetStatusId } = draft
      const { data } = await client.post(path, { sourceStatusId, previewId, message, targetStatusId })
      onSent(data)
    } catch (err) {
      setError(describeApiError(err, 'Отправка не подтверждена. Проверьте диалог в BlueSales перед повтором.'))
      setSending(false)
    }
  }

  return (
    <Dialog open fullWidth maxWidth="xs" onClose={sending ? undefined : onClose}>
      <DialogTitle>Отправить фото клиенту</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 0.5 }}>
          <Stack direction="row" spacing={2} alignItems="center">
            <Box component="img" src={photo.thumbnailUrl || photo.previewUrl || photo.url} alt={photo.filename}
              sx={{ width: 88, height: 88, objectFit: 'contain', borderRadius: 1, bgcolor: 'action.hover' }} />
            <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <Typography fontWeight={700}>{order.lead?.fullName || order.lead?.name || 'Клиент BlueSales'}</Typography>
              <Typography variant="body2" color="text.secondary">
                Заказ №{order.orderNumber} · {order.orderStatus || 'Без статуса'}
              </Typography>
            </Box>
          </Stack>
          {!draft && !error && <CircularProgress size={24} />}
          {draft && (
            <>
              <TextField
                label="Сообщение" multiline minRows={3} maxRows={9} value={draft.message}
                disabled={sending || !!error} inputProps={{ maxLength: 4000 }}
                onChange={event => setDraft({ ...draft, message: event.target.value })}
              />
              <SketchTarget statuses={statuses} value={draft.targetStatusId} disabled={sending || !!error}
                onChange={targetStatusId => setDraft({ ...draft, targetStatusId })} />
              {draft.warning && <Alert severity="warning">{draft.warning}</Alert>}
            </>
          )}
          {changed && !sending && <Alert severity="warning">Статус изменился. Откройте отправку заново.</Alert>}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={sending}>{error ? 'Закрыть' : 'Отмена'}</Button>
        <Button variant="contained" disabled={sending || !!changed || !!error || !draft?.message.trim()}
          startIcon={sending ? <CircularProgress size={16} color="inherit" /> : <SendIcon />}
          onClick={send}>
          {sending ? 'Отправка…' : 'Отправить'}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
