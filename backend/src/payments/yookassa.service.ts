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
  captured_at?: string;
  invoice_details?: { id?: string };
  amount: { value: string; currency: string };
  metadata?: { payment_attempt?: string };
  confirmation?: { confirmation_url?: string };
}

export interface YooKassaInvoice {
  id: string;
  status: string;
  metadata?: { payment_attempt?: string };
  delivery_method?: { url?: string };
  payment_details?: { id?: string };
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

  get sbpShopId(): string {
    return process.env.YOOKASSA_SBP_TERMINAL_ID?.trim() ?? '';
  }

  get shopIds() {
    return [this.shopId, this.sbpShopId].filter(Boolean);
  }

  async checkSbpShop(shopId: string) {
    const shop = await this.request(shopId, '/me', { method: 'GET' });
    if (shop?.payment_methods?.length !== 1 || shop.payment_methods[0] !== 'sbp') {
      throw new ServiceUnavailableException('Для этого магазина должна быть доступна только СБП');
    }
  }

  receiptSettings(kind: OrderPaymentKind) {
    if (!this.configured) throw new ServiceUnavailableException('Оплата через ЮKassa ещё не настроена');
    const defaultEmail = process.env.DEFAULT_CHECKS_MAIL?.trim() ?? '';
    const mode = {
      PREPAYMENT: process.env.YOOKASSA_RECEIPT_PREPAYMENT_MODE?.trim() || 'partial_prepayment',
      BALANCE: process.env.YOOKASSA_RECEIPT_BALANCE_MODE?.trim() || 'full_payment',
      FULL: 'full_payment',
    }[kind];
    if (!isEmail(defaultEmail) || !PAYMENT_MODES.includes(mode)) {
      throw new ServiceUnavailableException('Параметры чека ЮKassa ещё не настроены');
    }
    return { defaultEmail, mode };
  }

  async create(shopId: string, key: string, body: unknown, invoice: boolean) {
    return this.request(shopId, invoice ? '/invoices' : '/payments', {
      method: 'POST',
      headers: { 'Idempotence-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  get(shopId: string, paymentId: string): Promise<YooKassaPayment> {
    return this.request(shopId, `/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
  }

  getInvoice(shopId: string, invoiceId: string): Promise<YooKassaInvoice> {
    return this.request(shopId, `/invoices/${encodeURIComponent(invoiceId)}`, { method: 'GET' });
  }

  private async request(shopId: string, path: string, init: RequestInit) {
    const secret = shopId === this.shopId ? process.env.TERMINAL_SECRET?.trim()
      : shopId === this.sbpShopId ? process.env.YOOKASSA_SBP_TERMINAL_SECRET?.trim() : undefined;
    if (!shopId || !secret) throw new YooKassaError();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Basic ${Buffer.from(`${shopId}:${secret}`).toString('base64')}`);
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
    if (!body || typeof body !== 'object') throw new YooKassaError();
    return body;
  }
}
