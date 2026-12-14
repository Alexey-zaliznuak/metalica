import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useLocation, useParams } from 'react-router-dom'
import axios from 'axios'
import { Alert, Box, Button, Checkbox, Container, FormControlLabel, Paper, Skeleton, Stack, TextField, Typography } from '@mui/material'
import { describeApiError } from '../api/errors'
import {
  canReplacePayment, formatPaymentAmount, PAYMENT_LABELS, PAYMENT_STATUS_LABELS,
  type PaymentDetails, type PaymentStatus,
} from '../payments/paymentDetails'

const publicClient = axios.create({ baseURL: '/api/payments' })

type PaymentSession = PaymentDetails & { token: string }

export default function PaymentPage() {
  const { pathname, hash } = useLocation()
  return <PaymentForm key={pathname + hash} />
}

function PaymentForm() {
  const { hash, search } = useLocation()
  const { kind, leadId, amount } = useParams()
  const returned = new URLSearchParams(search).get('returned') === '1'
  const [payment, setPayment] = useState<PaymentSession | null>(null)
  const [sendReceipt, setSendReceipt] = useState(false)
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const checkoutInFlight = useRef(false)

  useEffect(() => {
    const request = new AbortController()
    let timer: number | undefined
    let token = kind ? '' : hash.slice(1)
    async function load() {
      try {
        const options = { signal: request.signal }
        let data: PaymentSession
        if (token) {
          const details = await publicClient.post<PaymentDetails>('/details', { token }, options)
          data = { ...details.data, token }
        } else {
          const session = await publicClient.post<PaymentSession>('/open', { kind, leadId, amount }, options)
          data = session.data
          token = data.token
        }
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
    if (token || kind) void load()
    else setError('Ссылка на оплату недействительна')
    return () => { request.abort(); window.clearTimeout(timer) }
  }, [refresh, hash, kind, leadId, amount])

  async function proceed(event: FormEvent) {
    event.preventDefault()
    if (checkoutInFlight.current || !payment) return
    checkoutInFlight.current = true
    setSubmitting(true)
    setCheckoutError(null)
    try {
      const { data } = await publicClient.post<{ confirmationUrl: string | null; status: PaymentStatus }>(
        '/checkout', {
          token: payment.token,
          ...(canStart && sendReceipt && email.trim() ? { email: email.trim() } : {}),
        },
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
              {error}{(kind || hash) && <Button onClick={() => setRefresh((value) => value + 1)}>Обновить</Button>}
            </Alert>
          )}
          {checkoutError && <Alert severity="error">{checkoutError}</Alert>}
          {showAction && (
            <>
              {canStart && (
                <Stack alignItems="center">
                  <FormControlLabel
                    sx={{ mx: 0 }}
                    control={
                      <Checkbox
                        size="small"
                        checked={sendReceipt}
                        onChange={event => setSendReceipt(event.target.checked)}
                        disabled={submitting}
                      />
                    }
                    label="Получить чек на email"
                  />
                  {sendReceipt && (
                    <TextField
                      fullWidth
                      placeholder="Введите email"
                      type="email"
                      name="email"
                      autoComplete="email"
                      inputProps={{ maxLength: 254, 'aria-label': 'Email для чека' }}
                      value={email}
                      onChange={event => setEmail(event.target.value)}
                      disabled={submitting}
                    />
                  )}
                </Stack>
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
