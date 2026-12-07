import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton,
  Stack, Tab, Tabs, TextField, Tooltip, Typography,
} from '@mui/material'
import CurrencyRubleIcon from '@mui/icons-material/CurrencyRuble'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import client from '../api/client'
import { describeApiError } from '../api/errors'
import { canReplacePayment, PAYMENT_STATUS_LABELS, type PaymentDetails, type PaymentKind } from '../payments/paymentDetails'

interface PaymentLink extends PaymentDetails { url: string }

export default function OrderPaymentButton({ orderId }: { orderId: number }) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<PaymentKind>('PREPAYMENT')
  const [amount, setAmount] = useState('')
  const [details, setDetails] = useState<PaymentDetails[]>([])
  const [copiedLink, setCopiedLink] = useState('')
  const [copied, setCopied] = useState(false)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const copying = useRef(false)
  const endpoint = `/orders/${orderId}/payment-links`
  const selected = details.find((payment) => payment.kind === kind)

  useEffect(() => {
    if (!open) return
    const request = new AbortController()
    setLoading(true)
    void client.get<PaymentDetails[]>(endpoint, { signal: request.signal })
      .then(({ data }) => {
        if (request.signal.aborted) return
        setDetails(data)
        const balance = data.find((payment) => payment.kind === 'BALANCE')
        setAmount(balance ? String(balance.amountKopecks / 100) : '')
      })
      .catch((err) => {
        if (!request.signal.aborted) setError(describeApiError(err, 'Не удалось загрузить платежи'))
      })
      .finally(() => { if (!request.signal.aborted) setLoading(false) })
    return () => request.abort()
  }, [endpoint, open])

  function clearFeedback() {
    setCopiedLink('')
    setCopied(false)
    setError(null)
  }

  async function copy(event: FormEvent) {
    event.preventDefault()
    if (copying.current || loading) return
    copying.current = true
    setBusy(true)
    clearFeedback()
    // Promise-backed clipboard data keeps the original tap valid in Safari.
    const response = client.post<PaymentLink>(endpoint, { kind, ...(kind === 'BALANCE' ? { amount: amount.trim() } : {}) })
      .then(({ data }) => data)
    let clipboard: Promise<boolean> | undefined
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      try {
        const content = response.then(({ url }) => new Blob([url], { type: 'text/plain' }))
        void content.catch(() => {})
        clipboard = navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })]).then(() => true, () => false)
      } catch {
        // The text field below remains available if clipboard access is unavailable.
      }
    }

    try {
      const link = await response
      setCopiedLink(link.url)
      setDetails((previous) => [...previous.filter((payment) => payment.kind !== kind), link])
      const written = await clipboard || await navigator.clipboard?.writeText(link.url).then(() => true, () => false)
      setCopied(Boolean(written))
    } catch (err) {
      setError(describeApiError(err, 'Не удалось создать ссылку на оплату'))
    } finally {
      copying.current = false
      setBusy(false)
    }
  }

  return (
    <>
      <Tooltip title="Ссылка на оплату">
        <IconButton
          size="small"
          aria-label="Ссылка на оплату"
          onClick={() => {
            clearFeedback()
            setOpen(true)
          }}
        >
          <CurrencyRubleIcon fontSize="small" />
        </IconButton>
      </Tooltip>
      <Dialog open={open} onClose={() => { if (!busy) setOpen(false) }} fullWidth maxWidth="xs">
        <Box component="form" onSubmit={(event) => void copy(event)}>
          <DialogTitle>Ссылка на оплату</DialogTitle>
          <Tabs
            value={kind}
            onChange={(_, value: PaymentKind) => { setKind(value); clearFeedback() }}
            variant="fullWidth"
            aria-label="Тип оплаты"
          >
            <Tab value="PREPAYMENT" label="Предоплата 500 ₽" disabled={busy} />
            <Tab value="BALANCE" label="Остаток оплаты" disabled={busy} />
          </Tabs>
          <DialogContent dividers>
            <Stack spacing={2}>
              {kind === 'BALANCE' && (
                <TextField
                  label="Сумма в рублях"
                  value={amount}
                  onChange={(event) => { setAmount(event.target.value); clearFeedback() }}
                  inputProps={{ inputMode: 'decimal', maxLength: 9 }}
                  disabled={loading || busy || !canReplacePayment(selected?.status)}
                  helperText="Оплата только через СБП"
                  required
                />
              )}
              {selected && selected.status !== 'READY' && (
                <Typography color="text.secondary" variant="body2">{PAYMENT_STATUS_LABELS[selected.status]}</Typography>
              )}
              {error && <Alert severity="error">{error}</Alert>}
              {copied && <Alert severity="success">Ссылка скопирована</Alert>}
              {copiedLink && !copied && (
                <TextField
                  label="Ссылка для копирования"
                  value={copiedLink}
                  InputProps={{ readOnly: true }}
                  onFocus={(event) => event.target.select()}
                  fullWidth
                />
              )}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setOpen(false)} disabled={busy}>Закрыть</Button>
            <Button
              type="submit"
              variant="contained"
              startIcon={<ContentCopyIcon />}
              disabled={loading || busy || (kind === 'BALANCE' && !amount.trim())}
            >
              {busy ? 'Готовим ссылку…' : 'Скопировать ссылку'}
            </Button>
          </DialogActions>
        </Box>
      </Dialog>
    </>
  )
}
