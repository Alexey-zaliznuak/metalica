export type PaymentKind = 'PREPAYMENT' | 'BALANCE' | 'FULL'
export type PaymentStatus = 'READY' | 'CREATING' | 'PENDING' | 'WAITING_FOR_CAPTURE' |
  'SUCCEEDED' | 'CANCELED' | 'REJECTED' | 'REVIEW_REQUIRED'

export interface PaymentDetails {
  orderNumber: string | null
  kind: PaymentKind
  amountKopecks: number
  status: PaymentStatus
}

export const PAYMENT_LABELS: Record<PaymentKind, string> = {
  PREPAYMENT: 'Предоплата',
  BALANCE: 'Остаток оплаты',
  FULL: 'Полная оплата',
}

export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  READY: 'Ожидает оплаты',
  CREATING: 'Платёж готовится',
  PENDING: 'Ожидаем подтверждения от ЮKassa',
  WAITING_FOR_CAPTURE: 'Ожидаем завершения платежа',
  SUCCEEDED: 'Оплачено',
  CANCELED: 'Оплата отменена. Можно попробовать снова.',
  REJECTED: 'Не удалось создать платёж. Можно попробовать снова.',
  REVIEW_REQUIRED: 'Статус платежа нужно уточнить у менеджера.',
}

const rubles = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', minimumFractionDigits: 0, maximumFractionDigits: 2,
})

export function formatPaymentAmount(kopecks: number) {
  return rubles.format(kopecks / 100)
}

export function canReplacePayment(status?: PaymentStatus) {
  return !status || status === 'READY' || status === 'CANCELED' || status === 'REJECTED'
}
