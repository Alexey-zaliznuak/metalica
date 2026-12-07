import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { OrderPaymentKind } from '@prisma/client';
import { isEmail } from 'class-validator';

const API_URL = 'https://api.yookassa.ru/v3';
const PAYMENT_MODES = [
  'full_prepayment', 'partial_prepayment', 'advance', 'full_payment',
  'partial_payment', 'credit', 'credit_payment',
];

export interface YooKassaPayment {
  id: string;
  status: string;
  amount: { value: string; currency: string };
  metadata?: { payment_attempt?: string };
  confirmation?: { confirmation_url?: string };
}

export class YooKassaError extends Error {
  constructor(readonly status?: number, readonly rejected = false) {
    super(status ? `ЮKassa вернула HTTP ${status}` : 'ЮKassa не вернула корректный ответ');
  }
}

@Injectable()
export class YooKassaService {
  get shopId(): string {
    return process.env.TERMINAL_ID?.trim() ?? '';
  }

  get configured(): boolean {
    return Boolean(this.shopId && process.env.TERMINAL_SECRET?.trim());
  }

  receiptSettings(kind: OrderPaymentKind) {
    if (!this.configured) throw new ServiceUnavailableException('Оплата через ЮKassa ещё не настроена');
    const defaultEmail = process.env.DEFAULT_CHECKS_MAIL?.trim() ?? '';
    const mode = kind === 'PREPAYMENT'
      ? process.env.YOOKASSA_RECEIPT_PREPAYMENT_MODE?.trim() || 'partial_prepayment'
      : process.env.YOOKASSA_RECEIPT_BALANCE_MODE?.trim() || 'full_payment';
    if (!isEmail(defaultEmail) || !PAYMENT_MODES.includes(mode)) {
      throw new ServiceUnavailableException('Параметры чека ЮKassa ещё не настроены');
    }
    return { defaultEmail, mode };
  }

  create(idempotenceKey: string, body: unknown) {
    return this.request('/payments', {
      method: 'POST',
      headers: { 'Idempotence-Key': idempotenceKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  get(paymentId: string) {
    return this.request(`/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
  }

  private async request(path: string, init: RequestInit): Promise<YooKassaPayment> {
    const secret = process.env.TERMINAL_SECRET?.trim();
    if (!this.shopId || !secret) throw new YooKassaError();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Basic ${Buffer.from(`${this.shopId}:${secret}`).toString('base64')}`);
    const response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    }).catch(() => { throw new YooKassaError(); });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const rejected = response.status === 400 && body?.type === 'error' &&
        body?.code === 'invalid_request' && body?.parameter !== 'Idempotence-Key';
      throw new YooKassaError(response.status, rejected);
    }
    if (!body || typeof body.id !== 'string' || !body.id ||
        typeof body.status !== 'string' || typeof body.amount?.value !== 'string') {
      throw new YooKassaError();
    }
    return body as YooKassaPayment;
  }
}
