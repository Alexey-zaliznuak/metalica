import { useState, type FormEvent } from 'react'
import { Alert, Box, Button, Chip, CircularProgress, Divider, Link, Paper, Stack, TextField, Typography } from '@mui/material'
import RefreshIcon from '@mui/icons-material/Refresh'
import SearchIcon from '@mui/icons-material/Search'
import client from '../api/client'
import { describeApiError } from '../api/errors'
import { formatPaymentAmount, PAYMENT_LABELS, type PaymentDetails, type PaymentStatus } from '../payments/paymentDetails'
import { formatDateTime } from '../utils'

interface PaymentOrder extends PaymentDetails {
  orderNumber: string
  createdAt: string
  clientName: string | null
  bsCustomerId: number | null
  paidAt: string | null
}

const statuses: Record<PaymentStatus, string> = {
  READY: 'Оплата не начата',
  CREATING: 'Создаётся платёж',
  PENDING: 'Ожидает оплаты',
  WAITING_FOR_CAPTURE: 'Ожидает подтверждения',
  SUCCEEDED: 'Оплачено',
  CANCELED: 'Отменён',
  REJECTED: 'Платёж отклонён',
  REVIEW_REQUIRED: 'Требуется проверка',
}

function statusColor(status: PaymentStatus) {
  if (status === 'SUCCEEDED') return 'success'
  if (status === 'REJECTED' || status === 'REVIEW_REQUIRED') return 'error'
  if (status === 'CANCELED' || status === 'READY') return 'default'
  return 'warning'
}

export default function OrderLookupPage() {
  const [input, setInput] = useState('')
  const [order, setOrder] = useState<PaymentOrder | null>(null)
  const [busy, setBusy] = useState<'search' | 'refresh' | null>(null)
  const [notice, setNotice] = useState<{ severity: 'success' | 'info' | 'error'; text: string } | null>(null)
  const number = input.trim().replace(/^№\s*/, '')
  const valid = /^[1-9]\d{7}$/.test(number)

  async function search(event: FormEvent) {
    event.preventDefault()
    if (!valid || busy) return
    setBusy('search')
    setOrder(null)
    setNotice(null)
    try {
      const { data } = await client.get<PaymentOrder>(`/payments/orders/${number}`)
      setOrder(data)
    } catch (error) {
      setNotice({ severity: 'error', text: describeApiError(error, 'Не удалось найти заказ') })
    } finally {
      setBusy(null)
    }
  }

  async function refresh() {
    if (!order || busy) return
    setBusy('refresh')
    setNotice(null)
    try {
      const { data } = await client.post<{ order: PaymentOrder; checked: boolean }>(
        `/payments/orders/${order.orderNumber}/refresh`,
      )
      setOrder(data.order)
      setNotice(data.checked
        ? { severity: 'success', text: 'Статус проверен в ЮКассе.' }
        : { severity: 'info', text: 'Данные обновлены из CRM. Активного платежа для проверки нет.' })
    } catch (error) {
      setNotice({ severity: 'error', text: describeApiError(error, 'Не удалось обновить статус') })
    } finally {
      setBusy(null)
    }
  }

  return (
    <Stack spacing={2.5} sx={{ maxWidth: 700, mx: 'auto' }}>
      <Box>
        <Typography variant="h4" fontWeight={800} gutterBottom>Заказы</Typography>
        <Typography color="text.secondary">Введите восьмизначный номер заказа со страницы оплаты ЮКассы.</Typography>
      </Box>
      <Stack component="form" onSubmit={search} direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
        <TextField fullWidth label="Номер заказа" value={input} disabled={!!busy} autoComplete="off"
          placeholder="12345678" inputProps={{ inputMode: 'numeric' }}
          error={!!number && !valid && number.length >= 8}
          helperText={number && !valid && number.length >= 8 ? 'Нужны 8 цифр без начального нуля' : undefined}
          sx={{ '& .MuiOutlinedInput-root': { bgcolor: 'background.paper' } }}
          onChange={event => { setInput(event.target.value); setOrder(null); setNotice(null) }} />
        <Button type="submit" variant="contained" disabled={!valid || !!busy} sx={{ minWidth: 132, height: 56 }}
          startIcon={busy === 'search' ? <CircularProgress size={16} /> : <SearchIcon />}>
          Найти
        </Button>
      </Stack>
      {order && (
        <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 }, overflowWrap: 'anywhere' }}>
          <Stack spacing={2.5}>
            <Stack direction="row" useFlexGap flexWrap="wrap" alignItems="center" justifyContent="space-between" gap={1}>
              <Typography variant="h6" fontWeight={700}>Заказ №{order.orderNumber}</Typography>
              <Chip color={statusColor(order.status)} variant="outlined" label={statuses[order.status]} />
            </Stack>
            <Divider />
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 2 }}>
              <Box>
                <Typography variant="body2" color="text.secondary">Клиент</Typography>
                <Typography fontWeight={700}>{order.clientName || 'Имя не указано'}</Typography>
                {order.bsCustomerId && (
                  <Link href={`https://bluesales.ru/app/Customers/CustomerView.aspx?id=${order.bsCustomerId}`}
                    target="_blank" rel="noopener noreferrer" variant="body2">
                    BlueSales · ID {order.bsCustomerId}
                  </Link>
                )}
              </Box>
              <Box>
                <Typography variant="body2" color="text.secondary">{PAYMENT_LABELS[order.kind]}</Typography>
                <Typography fontWeight={700}>{formatPaymentAmount(order.amountKopecks)}</Typography>
              </Box>
              <Box>
                <Typography variant="body2" color="text.secondary">Дата создания</Typography>
                <Typography>{formatDateTime(order.createdAt)} МСК</Typography>
              </Box>
              {order.paidAt && (
                <Box>
                  <Typography variant="body2" color="text.secondary">Дата оплаты</Typography>
                  <Typography>{formatDateTime(order.paidAt)} МСК</Typography>
                </Box>
              )}
            </Box>
            <Button variant="outlined" disabled={!!busy} onClick={refresh} sx={{ alignSelf: { sm: 'flex-start' } }}
              startIcon={busy === 'refresh' ? <CircularProgress size={16} /> : <RefreshIcon />}>
              {busy === 'refresh' ? 'Проверяем…' : 'Обновить статус'}
            </Button>
          </Stack>
        </Paper>
      )}
      {notice && <Alert severity={notice.severity}>{notice.text}</Alert>}
    </Stack>
  )
}
