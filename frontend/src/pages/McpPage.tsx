import { useEffect, useState } from 'react'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import KeyIcon from '@mui/icons-material/Key'
import {
  Alert, Box, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent,
  DialogTitle, Divider, FormControlLabel, Paper, Snackbar, Stack, Typography,
} from '@mui/material'
import client from '../api/client'
import { describeApiError } from '../api/errors'

interface KeyInfo {
  suffix: string
  createdAt: string
  lastUsedAt: string | null
  allowDelete: boolean
}
interface Settings {
  key: KeyInfo | null
  tools: Array<{ name: string; description: string; mode: 'read' | 'write' | 'delete' }>
}

const endpoint = window.location.origin + '/api/mcp'
const config = JSON.stringify({ mcpServers: { metalica: {
  url: endpoint, headers: { Authorization: 'Bearer ${METALICA_MCP_KEY}' },
} } }, null, 2)
const date = (value: string) => new Date(value).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })
const codeStyle = { fontFamily: 'monospace', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', fontSize: 14, m: 0 }

export default function McpPage() {
  const [settings, setSettings] = useState<Settings>()
  const [action, setAction] = useState<'issue' | 'revoke' | null>(null)
  const [allowDelete, setAllowDelete] = useState(false)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    client.get<Settings>('/admin/mcp')
      .then(({ data }) => setSettings(data))
      .catch(err => setError(describeApiError(err, 'Не удалось загрузить настройки MCP')))
  }, [])

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setNotice('Скопировано')
    } catch {
      setNotice('Выделите текст и скопируйте вручную')
    }
  }

  async function confirm() {
    if (!settings || busy) return
    setBusy(true)
    setError('')
    try {
      if (action === 'issue') {
        const { data } = await client.post<{ key: KeyInfo; secret: string }>('/admin/mcp/key', { allowDelete })
        setSettings({ ...settings, key: data.key })
        setSecret(data.secret)
      } else {
        await client.delete('/admin/mcp/key')
        setSettings({ ...settings, key: null })
        setNotice('Ключ отозван')
      }
    } catch (err) {
      setError(describeApiError(err, 'Не удалось изменить ключ. Обновите страницу для проверки.'))
    } finally {
      setAction(null)
      setBusy(false)
    }
  }

  if (!settings) return error ? <Alert severity="error">{error}</Alert> : <CircularProgress />
  const key = settings.key
  const tools = settings.tools.filter(t => t.mode !== 'delete' || key?.allowDelete)
  return <Stack spacing={2.5}>
    <Box>
      <Typography variant="h5" fontWeight={700}>MCP для внешнего агента</Typography>
      <Typography color="text.secondary">Подключение к клиентам и заказам BlueSales от вашего имени.</Typography>
    </Box>
    {error && <Alert severity="error">{error}</Alert>}
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 1fr) minmax(0, 1fr)' }, gap: 2 }}>
      <Paper variant="outlined" sx={{ p: 2.5, minWidth: 0 }}>
        <Stack spacing={2}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1} flexWrap="wrap">
            <Typography variant="h6">Bearer-ключ для MCP</Typography>
            <Chip size="small" color={key ? 'success' : 'default'} label={key ? 'Активен' : 'Не создан'} />
          </Stack>
          <Typography variant="body2">
            <strong>Без срока действия.</strong> Ключ подходит только для MCP и работает после выхода из CRM.
            Отзыв, перевыпуск или потеря прав администратора отключат его.
          </Typography>
          {key ? <Stack spacing={0.75}>
            <Typography sx={codeStyle}>mtl_••••••••{key.suffix}</Typography>
            <Typography variant="body2">Создан {date(key.createdAt)}</Typography>
            <Typography variant="body2">{key.lastUsedAt ? 'Последний запрос ' + date(key.lastUsedAt) : 'Запросов ещё не было'}</Typography>
            <Typography variant="body2">Удаление клиентов {key.allowDelete ? 'разрешено' : 'запрещено'}</Typography>
          </Stack> : <Typography variant="body2">Храните ключ на сервере агента. Не передавайте его в переписку с клиентом.</Typography>}
          <Stack direction="row" gap={1} flexWrap="wrap">
            <Button startIcon={<KeyIcon />} variant="contained" onClick={() => {
              setAllowDelete(key?.allowDelete ?? false)
              setAction('issue')
            }}>{key ? 'Перевыпустить' : 'Создать бессрочный ключ'}</Button>
            {key && <Button color="error" onClick={() => setAction('revoke')}>Отозвать</Button>}
          </Stack>
        </Stack>
      </Paper>
      <Paper variant="outlined" sx={{ p: 2.5, minWidth: 0 }}>
        <Stack spacing={1.5}>
          <Typography variant="h6">Streamable HTTP</Typography>
          <Typography sx={codeStyle}>{endpoint}</Typography>
          <Typography variant="body2">Передавайте ключ в HTTP-заголовке каждого запроса.</Typography>
          <Box component="code" sx={{ ...codeStyle, bgcolor: 'action.hover', borderRadius: 1, p: 1.25 }}>
            {'Authorization: Bearer mtl_…'}
          </Box>
          <Typography variant="body2">В METALICA_MCP_KEY сохраните сам ключ без префикса Bearer.</Typography>
          <Stack direction="row" gap={1} flexWrap="wrap">
            <Button startIcon={<ContentCopyIcon />} onClick={() => copy(endpoint)}>URL</Button>
            <Button startIcon={<ContentCopyIcon />} onClick={() => copy(config)}>Конфигурация JSON</Button>
          </Stack>
        </Stack>
      </Paper>
    </Box>
    <Paper variant="outlined">
      <Box sx={{ p: 2.5 }}>
        <Typography variant="h6">Инструменты ({tools.length})</Typography>
        <Typography variant="body2" color="text.secondary">Начните с find_customer_orders. Для создания первого заказа используйте ensure_order.</Typography>
      </Box>
      {tools.map(tool => <Box key={tool.name}>
        <Divider />
        <Box sx={{ px: 2.5, py: 1.5, display: 'grid', gap: 1, gridTemplateColumns: { xs: '1fr', md: '240px 110px 1fr' }, alignItems: 'start' }}>
          <Typography sx={{ ...codeStyle, fontWeight: 600 }}>{tool.name}</Typography>
          <Chip sx={{ justifySelf: 'start' }} size="small" variant="outlined"
            color={tool.mode === 'delete' ? 'error' : tool.mode === 'write' ? 'primary' : 'default'}
            label={{ read: 'Чтение', write: 'Запись', delete: 'Удаление' }[tool.mode]} />
          <Typography variant="body2">{tool.description}</Typography>
        </Box>
      </Box>)}
    </Paper>
    <Dialog open={!!action} onClose={() => !busy && setAction(null)}>
      <DialogTitle>{action === 'revoke' ? 'Отозвать ключ?' : key ? 'Перевыпустить ключ?' : 'Создать бессрочный ключ для MCP?'}</DialogTitle>
      <DialogContent>
        {key && <Typography>Старый ключ сразу перестанет работать.</Typography>}
        {action === 'issue' && <>
          <Typography>Агент сможет читать и изменять все заказы и карточки клиентов, создавать ссылки на оплату и проверять платежи.</Typography>
          <FormControlLabel control={<Checkbox checked={allowDelete} onChange={e => setAllowDelete(e.target.checked)} />}
            label="Разрешить удаление клиентов без заказов" />
        </>}
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={() => setAction(null)}>Отмена</Button>
        <Button disabled={busy} color={action === 'revoke' ? 'error' : 'primary'} onClick={confirm}>
          {action === 'revoke' ? 'Отозвать' : key ? 'Перевыпустить' : 'Создать'}
        </Button>
      </DialogActions>
    </Dialog>
    <Dialog open={!!secret} disableEscapeKeyDown>
      <DialogTitle>Сохраните бессрочный ключ MCP</DialogTitle>
      <DialogContent>
        <Alert severity="warning" sx={{ mb: 2 }}>Ключ показывается один раз. После закрытия окна можно будет только выпустить новый.</Alert>
        <Box component="pre" sx={{ ...codeStyle, userSelect: 'all', bgcolor: 'action.hover', p: 1.5, borderRadius: 1 }}>{secret}</Box>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mt: 2 }}>
          <Button variant="outlined" startIcon={<ContentCopyIcon />} onClick={() => copy(secret)}>Скопировать ключ</Button>
          <Button variant="outlined" startIcon={<ContentCopyIcon />} onClick={() => copy('Bearer ' + secret)}>Скопировать с Bearer</Button>
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
          Для поля «Токен» используйте сам ключ. Для значения заголовка Authorization скопируйте его с Bearer.
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button variant="contained" onClick={() => setSecret('')}>Готово</Button>
      </DialogActions>
    </Dialog>
    <Snackbar message={notice} open={!!notice} autoHideDuration={3000} onClose={() => setNotice('')} />
  </Stack>
}
