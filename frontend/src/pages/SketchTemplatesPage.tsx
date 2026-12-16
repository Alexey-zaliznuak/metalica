import { useEffect, useState } from 'react'
import AddIcon from '@mui/icons-material/Add'
import ChevronRightIcon from '@mui/icons-material/ChevronRight'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import {
  Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton,
  List, ListItemButton, ListItemText, Paper, Stack, TextField, Typography,
} from '@mui/material'
import client from '../api/client'
import { describeApiError } from '../api/errors'
import { SketchTarget } from '../components/SketchSendDialog'

interface Rule {
  id: number
  name: string
  targetStatusId: number | null
  messages: string[]
}

const path = '/orders/sketch-templates'

export default function SketchTemplatesPage() {
  const [rules, setRules] = useState<Rule[]>([])
  const [draft, setDraft] = useState<Rule | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    client.get<Rule[]>(path)
      .then(({ data }) => setRules(data))
      .catch(err => setError(describeApiError(err, 'Не удалось загрузить статусы')))
      .finally(() => setLoading(false))
  }, [])

  const close = () => {
    setDraft(null)
    setError('')
  }

  const save = async () => {
    if (!draft || saving) return
    setSaving(true)
    setError('')
    try {
      const updated = { ...draft, messages: draft.messages.map(m => m.trim()).filter(Boolean) }
      await client.patch(`${path}/${draft.id}`, { messages: updated.messages, targetStatusId: draft.targetStatusId })
      setRules(prev => prev.map(rule => rule.id === draft.id ? updated : rule))
      close()
    } catch (err) {
      setError(describeApiError(err, 'Не удалось сохранить настройки'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Box sx={{ maxWidth: 880, mx: 'auto' }}>
      <Typography variant="h4" fontWeight={800} gutterBottom>Отправка эскизов</Typography>
      <Typography color="text.secondary" sx={{ mb: 3 }}>
        Выберите текущий статус заказа, чтобы настроить сообщения и статус после отправки.
        Тексты чередуются по кругу отдельно для каждого заказа и статуса.
      </Typography>
      {loading && <CircularProgress />}
      {error && !draft && <Alert severity="error">{error}</Alert>}
      {!loading && !error && !rules.length && <Alert severity="info">В справочнике пока нет статусов</Alert>}
      <Paper variant="outlined" sx={{ overflow: 'hidden' }}>
        <List disablePadding>
          {rules.map((rule, index) => {
            const target = rules.find(r => r.id === rule.targetStatusId)
            return (
              <ListItemButton key={rule.id} divider={index < rules.length - 1}
                onClick={() => setDraft({ ...rule, messages: rule.messages.length ? rule.messages : [''] })}>
                <ListItemText primary={rule.name} primaryTypographyProps={{ fontWeight: 600 }}
                  secondary={rule.messages.length || target
                    ? `Сообщений: ${rule.messages.length} · ${target ? '→ ' + target.name : 'Без смены статуса'}`
                    : 'Без настроек'} />
                <ChevronRightIcon color="action" />
              </ListItemButton>
            )
          })}
        </List>
      </Paper>
      {draft && (
        <Dialog open fullWidth maxWidth="sm" onClose={saving ? undefined : close}>
          <DialogTitle>{draft.name}</DialogTitle>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <SketchTarget statuses={rules} value={draft.targetStatusId} disabled={saving}
                onChange={targetStatusId => setDraft({ ...draft, targetStatusId })} />
              <Typography variant="body2" color="text.secondary">
                Сообщения отправляются по порядку. Пустые строки не сохраняются.
              </Typography>
              {draft.messages.map((message, index) => (
                <Stack key={index} direction="row" spacing={1} alignItems="center">
                  <TextField fullWidth multiline minRows={2} maxRows={8} disabled={saving}
                    label={`Сообщение ${index + 1}`} inputProps={{ maxLength: 4000 }} value={message}
                    onChange={event => {
                      const messages = [...draft.messages]
                      messages[index] = event.target.value
                      setDraft({ ...draft, messages })
                    }} />
                  <IconButton aria-label={`Удалить сообщение ${index + 1}`} disabled={saving}
                    onClick={() => setDraft({ ...draft, messages: draft.messages.filter((_, i) => i !== index) })}>
                    <DeleteOutlineIcon />
                  </IconButton>
                </Stack>
              ))}
              <Button startIcon={<AddIcon />} sx={{ alignSelf: 'flex-start' }}
                disabled={saving || draft.messages.length >= 50}
                onClick={() => setDraft({ ...draft, messages: [...draft.messages, ''] })}>
                Добавить сообщение
              </Button>
              {error && <Alert severity="error">{error}</Alert>}
            </Stack>
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 2 }}>
            <Button disabled={saving} onClick={close}>Отмена</Button>
            <Button disabled={saving} variant="contained" onClick={save}>Сохранить</Button>
          </DialogActions>
        </Dialog>
      )}
    </Box>
  )
}
