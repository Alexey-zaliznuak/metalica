import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useLocation, useParams } from 'react-router-dom'
import axios from 'axios'
import { Alert, Box, Button, Container, Paper, Skeleton, Stack, TextField, Typography } from '@mui/material'
import { describeApiError } from '../api/errors'
import {
  canReplacePayment, formatPaymentAmount, PAYMENT_LABELS, PAYMENT_STATUS_LABELS,
  type PaymentDetails, type PaymentStatus,
} from '../payments/paymentDetails'

const publicClient = axios.create({ baseURL: '/api/payments' })

export default function PaymentPage() {
  const { hash, search } = useLocation()
  const { kind, leadId, amount } = useParams()
  if (kind && leadId && amount) {
    return <LeadPayment key={`${kind}/${leadId}/${amount}`} kind={kind} leadId={leadId} amount={amount} />
  }
  const token = hash.slice(1)
  const returned = new URLSearchParams(search).get('returned') === '1'
  return <PaymentForm key={token} token={token} returned={returned} />
}

function LeadPayment({ kind, leadId, amount }: { kind: string; leadId: string; amount: string }) {
  const [payment, setPayment] = useState<PaymentDetails | null>(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const request = new AbortController()
    let timer: number | undefined
    async function open() {
      try {
        const { data } = await publicClient.post<PaymentDetails & { confirmationUrl: string | null }>(
          '/open', { kind, leadId, amount }, { signal: request.signal },
        )
        if (request.signal.aborted) return
        if (data.confirmationUrl) {
          window.location.replace(data.confirmationUrl)
          return
        }
        setPayment(data)
        if (data.status === 'CREATING' || data.status === 'WAITING_FOR_CAPTURE' || data.status === 'PENDING') {
          timer = window.setTimeout(open, 5000)
        }
      } catch (err) {
        if (!request.signal.aborted) setError(describeApiError(err, 'Не удалось открыть оплату'))
      }
    }
    void open()
    return () => { request.abort(); window.clearTimeout(timer) }
  }, [kind, leadId, amount, refresh])

  return (
    <Container component="main" maxWidth="xs" sx={{ py: { xs: 4, sm: 8 } }}>
      <Paper variant="outlined" sx={{ p: { xs: 3, sm: 4 } }}>
        <Stack spacing={2}>
          <Typography component="h1" variant="h5">{payment ? PAYMENT_LABELS[payment.kind] : 'Оплата заказа'}</Typography>
          {payment && <Typography variant="h4">{formatPaymentAmount(payment.amountKopecks)}</Typography>}
          <Alert severity={error ? 'error' : payment?.status === 'SUCCEEDED' ? 'success' : 'info'} role="status">
            {error || (payment ? PAYMENT_STATUS_LABELS[payment.status] : 'Открываем страницу ЮKassa…')}
          </Alert>
          {(error || payment?.status === 'CANCELED' || payment?.status === 'REJECTED') && (
            <Button variant="contained" onClick={() => { setError(''); setPayment(null); setRefresh(value => value + 1) }}>
              Попробовать снова
            </Button>
          )}
        </Stack>
      </Paper>
    </Container>
  )
}

function PaymentForm({ token, returned }: { token: string; returned: boolean }) {
  const [payment, setPayment] = useState<PaymentDetails | null>(null)
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const checkoutInFlight = useRef(false)

  useEffect(() => {
    const request = new AbortController()
    let timer: number | undefined
    async function load() {
      try {
        const { data } = await publicClient.post<PaymentDetails>('/details', { token }, { signal: request.signal })
        if (request.signal.aborted) return
        setPayment(data)
        setError(null)
        if (data.status === 'PENDING' || data.status === 'WAITING_FOR_CAPTURE' || data.status === 'CREATING') {
          timer = window.setTimeout(load, 5000)
        }
      } catch (err) {
        if (request.signal.aborted) return
        setError(describeApiError(err, 'Не удалось проверить статус оплаты'))
      }
    }
    if (token) void load()
    else setError('Ссылка на оплату недействительна')
    return () => { request.abort(); window.clearTimeout(timer) }
  }, [refresh, token])

  async function proceed(event: FormEvent) {
    event.preventDefault()
    if (checkoutInFlight.current || !payment) return
    checkoutInFlight.current = true
    setSubmitting(true)
    setCheckoutError(null)
    try {
      const { data } = await publicClient.post<{ confirmationUrl: string | null; status: PaymentStatus }>(
        '/checkout', { token, ...(email.trim() ? { email: email.trim() } : {}) },
      )
      if (data.confirmationUrl) {
        window.location.assign(data.confirmationUrl)
        return
      }
      setPayment((current) => current && { ...current, status: data.status })
    } catch (err) {
      setCheckoutError(describeApiError(err, 'Не удалось перейти к оплате'))
    } finally {
      setRefresh((value) => value + 1)
      checkoutInFlight.current = false
      setSubmitting(false)
    }
  }

  const canStart = canReplacePayment(payment?.status)
  const canContinue = payment?.status === 'PENDING' || payment?.status === 'CREATING'
  const showStatus = payment && (returned || payment.status !== 'READY')
  const showAction = payment && (canStart || canContinue)

  return (
    <Container component="main" maxWidth="xs" sx={{ py: { xs: 4, sm: 8 } }}>
      <Paper variant="outlined" sx={{ p: { xs: 3, sm: 4 }, borderRadius: 2 }}>
        <Stack component="form" onSubmit={(event) => void proceed(event)} spacing={3}>
          <Typography component="h1" variant="h5">{payment ? PAYMENT_LABELS[payment.kind] : 'Оплата заказа'}</Typography>
          {payment ? (
            <Box>
              {payment.orderNumber && <Typography variant="body2" color="text.secondary">Заказ №{payment.orderNumber}</Typography>}
              <Typography component="p" variant="h4" sx={{ mt: 1 }}>{formatPaymentAmount(payment.amountKopecks)}</Typography>
            </Box>
          ) : !error && <Skeleton height={64} />}
          {showStatus && (
            <Alert severity={payment.status === 'SUCCEEDED' ? 'success' : 'info'} role="status">
              {PAYMENT_STATUS_LABELS[payment.status]}
            </Alert>
          )}
          {error && (
            <Alert severity="error">
              {error}{token && <Button onClick={() => setRefresh((value) => value + 1)}>Обновить</Button>}
            </Alert>
          )}
          {checkoutError && <Alert severity="error">{checkoutError}</Alert>}
          {showAction && (
            <>
              {canStart && (
                <TextField
                  label="Email для чека"
                  helperText="По желанию"
                  type="email"
                  name="email"
                  autoComplete="email"
                  inputProps={{ maxLength: 254 }}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={submitting}
                />
              )}
              <Button type="submit" variant="contained" size="large" disabled={submitting}>
                {submitting ? 'Готовим платёж…' : canContinue ? 'Продолжить оплату' : 'Перейти к оплате'}
              </Button>
            </>
          )}
        </Stack>
      </Paper>
    </Container>
  )
}
