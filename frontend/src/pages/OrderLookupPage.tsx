import { useState, type FormEvent } from 'react'
import { Alert, Box, Button, Chip, CircularProgress, Divider, Link, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material'
import RefreshIcon from '@mui/icons-material/Refresh'
import SearchIcon from '@mui/icons-material/Search'
import client from '../api/client'
import { describeApiError } from '../api/errors'
import { formatPaymentAmount, PAYMENT_LABELS, type PaymentDetails, type PaymentStatus } from '../payments/paymentDetails'
import { formatDateTime } from '../utils'

interface PaymentOrder extends PaymentDetails {
  id?: number
  bsOrderNumber?: string | null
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
  const [searchBy, setSearchBy] = useState<'order' | 'customer'>('order')
  const [orders, setOrders] = useState<PaymentOrder[]>([])
  const [searching, setSearching] = useState(false)
  const [refreshing, setRefreshing] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ severity: 'success' | 'info' | 'error'; text: string } | null>(null)
  const busy = searching || refreshing !== null
  const byCustomer = searchBy === 'customer'
  const number = input.trim().replace(/^№\s*/, '')
  const valid = byCustomer
    ? /^[1-9]\d{0,9}$/.test(number) && Number(number) <= 2_147_483_647
    : /^[1-9]\d{7}$/.test(number)

  function clearResults() {
    setOrders([])
    setNotice(null)
  }

  async function search(event: FormEvent) {
    event.preventDefault()
    if (!valid || busy) return
    setSearching(true)
    clearResults()
    try {
      if (byCustomer) {
        const { data } = await client.get<PaymentOrder[]>(`/payments/orders/customer/${number}`)
        setOrders(data)
        if (!data.length) setNotice({ severity: 'info', text: 'По этому ID клиента оплаты не найдены.' })
      } else {
        const { data } = await client.get<PaymentOrder>(`/payments/orders/${number}`)
        setOrders([data])
      }
    } catch (error) {
      setNotice({ severity: 'error', text: describeApiError(error, byCustomer ? 'Не удалось загрузить оплаты' : 'Не удалось найти заказ') })
    } finally {
      setSearching(false)
    }
  }

  async function refresh(orderNumber: string) {
    if (busy) return
    setRefreshing(orderNumber)
    setNotice(null)
    try {
      const { data } = await client.post<{ order: PaymentOrder; checked: boolean }>(
        `/payments/orders/${orderNumber}/refresh`,
      )
      setOrders(current => current.map(order => order.orderNumber === orderNumber
        ? { ...order, ...data.order, bsCustomerId: byCustomer ? order.bsCustomerId : data.order.bsCustomerId }
        : order))
      setNotice(data.checked
        ? { severity: 'success', text: 'Статус проверен в ЮКассе.' }
        : { severity: 'info', text: 'Данные обновлены из CRM. Активного платежа для проверки нет.' })
    } catch (error) {
      setNotice({ severity: 'error', text: describeApiError(error, 'Не удалось обновить статус') })
    } finally {
      setRefreshing(null)
    }
  }

  return (
    <Stack spacing={2.5} sx={{ maxWidth: 700, mx: 'auto' }}>
      <Box>
        <Typography variant="h4" fontWeight={800} gutterBottom>Заказы</Typography>
        <Typography color="text.secondary">Найдите оплату по номеру заказа ЮКассы или все оплаты по ID клиента BlueSales.</Typography>
      </Box>
      <Stack component="form" onSubmit={search} direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
        <TextField select label="Искать по" value={searchBy} disabled={busy} sx={{ minWidth: 200 }}
          onChange={event => {
            setSearchBy(event.target.value === 'customer' ? 'customer' : 'order')
            clearResults()
          }}>
          <MenuItem value="order">Номеру заказа</MenuItem>
          <MenuItem value="customer">ID клиента BlueSales</MenuItem>
        </TextField>
        <TextField fullWidth label={byCustomer ? 'ID клиента BlueSales' : 'Номер заказа'}
          value={input} disabled={busy} autoComplete="off"
          placeholder={byCustomer ? '123456' : '12345678'} inputProps={{ inputMode: 'numeric' }}
          error={!!number && !valid && (byCustomer || number.length >= 8)}
          helperText={number && !valid && (byCustomer || number.length >= 8)
            ? byCustomer ? 'Введите числовой ID клиента' : 'Нужны 8 цифр без начального нуля'
            : undefined}
          sx={{ '& .MuiOutlinedInput-root': { bgcolor: 'background.paper' } }}
          onChange={event => { setInput(event.target.value); clearResults() }} />
        <Button type="submit" variant="contained" disabled={!valid || busy} sx={{ minWidth: 132, height: 56 }}
          startIcon={searching ? <CircularProgress size={16} /> : <SearchIcon />}>
          Найти
        </Button>
      </Stack>
      {notice && <Alert severity={notice.severity}>{notice.text}</Alert>}
      {orders.map(order => (
        <Paper key={order.id ?? order.orderNumber} variant="outlined" sx={{ p: { xs: 2, sm: 3 }, overflowWrap: 'anywhere' }}>
          <Stack spacing={2.5}>
            <Stack direction="row" useFlexGap flexWrap="wrap" alignItems="center" justifyContent="space-between" gap={1}>
              <Typography variant="h6" fontWeight={700}>
                {order.orderNumber ? `Заказ №${order.orderNumber}`
                  : order.bsOrderNumber ? `Заказ BlueSales №${order.bsOrderNumber}` : PAYMENT_LABELS[order.kind]}
              </Typography>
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
            {order.orderNumber && (
              <Button variant="outlined" disabled={busy} onClick={() => order.orderNumber && refresh(order.orderNumber)}
                sx={{ alignSelf: { sm: 'flex-start' } }}
                startIcon={refreshing === order.orderNumber ? <CircularProgress size={16} /> : <RefreshIcon />}>
                {refreshing === order.orderNumber ? 'Проверяем…' : 'Обновить статус'}
              </Button>
            )}
          </Stack>
        </Paper>
      ))}
    </Stack>
  )
}
