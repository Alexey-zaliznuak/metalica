import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useLocation, useParams } from 'react-router-dom'
import axios from 'axios'
import { Alert, Button, Skeleton } from '@mui/material'
import yooKassaLogo from '../payments/yookassa.svg'
import styles from './PaymentPage.module.css'
import { describeApiError } from '../api/errors'
import {
  canReplacePayment, formatPaymentAmount, PAYMENT_LABELS, PAYMENT_STATUS_LABELS,
  type PaymentDetails, type PaymentStatus,
} from '../payments/paymentDetails'

const publicClient = axios.create({ baseURL: '/api/payments' })

type PaymentSession = PaymentDetails & { token: string }

function validReceiptContact(value: string) {
  const contact = value.trim()
  if (!contact || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) return true
  const phone = contact.replace(/[\s()-]/g, '')
  return /^(?:\+?7\d{10}|8\d{10}|\d{10}|\+[1-689]\d{7,14})$/.test(phone)
}

export default function PaymentPage() {
  const { key } = useLocation()
  const [restores, setRestores] = useState(0)

  useEffect(() => {
    // Back/forward cache restores a live form without remounting React.
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setRestores(count => count + 1)
    }
    window.addEventListener('pageshow', onShow)
    return () => window.removeEventListener('pageshow', onShow)
  }, [])

  return <PaymentForm key={key + ':' + restores} />
}

function PaymentForm() {
  const { hash, search } = useLocation()
  const { kind, leadId, amount } = useParams()
  const returned = new URLSearchParams(search).get('returned') === '1'
  const [payment, setPayment] = useState<PaymentSession | null>(null)
  const [sendReceipt, setSendReceipt] = useState(false)
  const [contact, setContact] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const checkoutInFlight = useRef(false)
  const visitToken = useRef(kind ? '' : hash.slice(1))
  const opening = useRef<Promise<PaymentSession> | null>(null)

  useEffect(() => {
    if (submitting) return
    const request = new AbortController()
    let timer: number | undefined
    async function load() {
      if (checkoutInFlight.current) return
      try {
        const token = visitToken.current
        let data: PaymentSession
        if (token) {
          const details = await publicClient.post<PaymentDetails>('/details', { token }, { signal: request.signal })
          data = { ...details.data, token }
        } else {
          // Share the initial request across effect reruns within this visit only.
          opening.current ??= publicClient.post<PaymentSession>('/open', { kind, leadId, amount })
            .then(response => response.data)
          data = await opening.current
        }
        if (request.signal.aborted || checkoutInFlight.current) return
        visitToken.current = data.token
        setPayment(data)
        setError(null)
        if (data.status === 'PENDING' || data.status === 'WAITING_FOR_CAPTURE' || data.status === 'CREATING') {
          timer = window.setTimeout(load, 5000)
        }
      } catch (err) {
        if (request.signal.aborted || checkoutInFlight.current) return
        opening.current = null
        setError(describeApiError(err, 'Не удалось проверить статус оплаты'))
      }
    }
    if (visitToken.current || kind) void load()
    else setError('Ссылка на оплату недействительна')
    return () => { request.abort(); window.clearTimeout(timer) }
  }, [refresh, kind, leadId, amount, submitting])

  async function proceed(event: FormEvent) {
    event.preventDefault()
    if (checkoutInFlight.current || !payment) return
    const receipt = canStart && sendReceipt ? contact.trim() : ''
    checkoutInFlight.current = true
    setSubmitting(true)
    setError(null)
    setCheckoutError(null)
    try {
      const { data } = await publicClient.post<{ confirmationUrl: string | null; status: PaymentStatus }>(
        '/checkout', {
          token: payment.token,
          ...(receipt && { [receipt.includes('@') ? 'email' : 'phone']: receipt }),
        },
      )
      if (data.confirmationUrl) {
        // Keep polling paused until navigation finishes.
        window.location.assign(data.confirmationUrl)
        return
      }
      setPayment((current) => current && { ...current, status: data.status })
    } catch (err) {
      setCheckoutError(describeApiError(err, 'Не удалось перейти к оплате'))
    }
    checkoutInFlight.current = false
    setSubmitting(false)
  }

  const canStart = canReplacePayment(payment?.status)
  const canContinue = payment?.status === 'PENDING' || payment?.status === 'CREATING'
  const showStatus = payment && (returned || payment.status !== 'READY')
  const showAction = payment && (canStart || canContinue)

  const formattedAmount = payment && formatPaymentAmount(payment.amountKopecks)

  return (
    <main className={styles.page}>
      <article className={styles.card}>
        <header className={styles.header}>
          <img src={yooKassaLogo} alt="ЮKassa" width="68" height="16" />
          <span>Металлити</span>
        </header>
        <form className={styles.form} onSubmit={proceed}>
          <h1 className={styles.heading}>
            Идентификатор платежа{payment?.orderNumber && ` №${payment.orderNumber}`}
          </h1>
          {payment ? (
            <p className={styles.amount} title={PAYMENT_LABELS[payment.kind]}>
              {formattedAmount}
            </p>
          ) : !error && <Skeleton width="45%" height={64} sx={{ mx: 'auto' }} />}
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
                <>
                  <label className={styles.receipt}>
                    <input
                      type="checkbox"
                      checked={sendReceipt}
                      onChange={event => setSendReceipt(event.target.checked)}
                      disabled={submitting}
                    />
                    Получить чек на email или телефон
                  </label>
                  {sendReceipt && (
                    <input
                      className={styles.contact}
                      placeholder="Введите email или телефон"
                      type="text"
                      name="receiptContact"
                      autoCapitalize="none"
                      spellCheck={false}
                      maxLength={254}
                      aria-label="Email или телефон для чека"
                      value={contact}
                      ref={input => input?.setCustomValidity(validReceiptContact(contact) ? '' : 'Введите корректный email или телефон')}
                      onChange={event => setContact(event.target.value)}
                      disabled={submitting}
                    />
                  )}
                </>
              )}
              <button type="submit" className={styles.pay} disabled={submitting}>
                <span aria-hidden="true">🔒</span>
                {submitting ? 'Готовим платёж…' : canContinue ? 'Продолжить оплату' : `Оплатить ${formattedAmount}`}
              </button>
            </>
          )}
          <p className={styles.note}>
            {window.location.protocol === 'https:' && <>Соединение защищено SSL<br /></>}
            Платёж обрабатывается через ЮKassa
          </p>
        </form>
        <footer className={styles.seller}>
          <div>ИП Иванец Демьян Николаевич</div>
          <div>ИНН 773007462772</div>
          <div>ОГРНИП 316774600266272</div>
        </footer>
      </article>
    </main>
  )
}
