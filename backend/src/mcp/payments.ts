import {
  BadGatewayException, BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import type { PaymentsService } from '../payments/payments.service';
import { fingerprint, McpProblem } from './helpers';

type PaymentInput = {
  customerId: number;
  amount: number;
  kind: 'pre' | 'end' | 'full';
  requestId: string;
};

type Payment = Pick<Awaited<ReturnType<PaymentsService['findOrder']>>,
  'orderNumber' | 'amountKopecks' | 'kind' | 'status' | 'paidAt' | 'createdAt'>;

function details(customerId: number, payment: Payment) {
  return {
    customerId, paymentNumber: payment.orderNumber,
    kind: { PREPAYMENT: 'pre', BALANCE: 'end', FULL: 'full' }[payment.kind],
    amount: payment.amountKopecks / 100, currency: 'RUB',
    status: payment.status, paid: payment.status === 'SUCCEEDED',
    createdAt: payment.createdAt, paidAt: payment.paidAt,
  };
}

function paymentError(error: unknown): never {
  if (error instanceof NotFoundException) throw new McpProblem('NOT_FOUND', 'Клиент или платёж не найден.');
  if (error instanceof ConflictException) throw new McpProblem('CONFLICT', error.message);
  if (error instanceof BadRequestException) throw new McpProblem('INVALID_INPUT', error.message);
  if (error instanceof BadGatewayException || error instanceof ServiceUnavailableException) {
    throw new McpProblem('PAYMENT_UNAVAILABLE', 'Не удалось подтвердить данные платежа. Повторите тот же запрос позже.');
  }
  throw new McpProblem('INTERNAL', 'Результат не подтверждён. Повторите запрос с теми же параметрами.');
}

export class McpPayments {
  constructor(private readonly service: PaymentsService, private readonly actorId: number) {}

  async create({ customerId, kind, amount, requestId }: PaymentInput) {
    try {
      const payment = await this.service.createMcpLink(customerId, kind, amount, {
        key: 'payment:' + customerId + ':' + requestId, userId: this.actorId,
        fingerprint: fingerprint({ customerId, kind, amount }),
      });
      return { ...details(customerId, payment), paymentUrl: payment.paymentUrl, created: payment.created };
    } catch (error) {
      paymentError(error);
    }
  }

  async check(customerId: number, number: string) {
    try {
      const { order, checked } = await this.service.refreshOrder(number, customerId);
      if (order.bsCustomerId !== customerId) throw new NotFoundException();
      return { ...details(customerId, order), checkedWithProvider: checked };
    } catch (error) {
      paymentError(error);
    }
  }
}
