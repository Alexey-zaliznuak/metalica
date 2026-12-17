import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsUUID, MaxLength, Matches } from 'class-validator';
import { PaymentsService } from './payments.service';

class OpenPaymentDto {
  @Matches(/^(pre|end|full)$/, { message: 'Неизвестный тип оплаты' })
  kind: 'pre' | 'end' | 'full';

  @Matches(/^[1-9]\d{0,9}$/, { message: 'Некорректный ID клиента' })
  leadId: string;

  @Matches(/^\d{1,6}([.,]\d{1,2})?$/, { message: 'Некорректная сумма оплаты' })
  amount: string;
}

class PaymentTokenDto {
  @IsUUID('4', { message: 'Ссылка на оплату недействительна' })
  token: string;
}

class CheckoutDto extends PaymentTokenDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() || undefined : value)
  @IsOptional()
  @IsEmail({}, { message: 'Введите корректный email' })
  @MaxLength(254)
  email?: string;

  @Transform(({ value }) => typeof value === 'string' ? value.trim() || undefined : value)
  @IsOptional()
  @Matches(/^\+?[\d\s()-]+$/, { message: 'Введите корректный телефон' })
  @MaxLength(40)
  phone?: string;
}

@Controller('payments/orders')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class PaymentOrdersController {
  constructor(private readonly payments: PaymentsService) {}

  @Get(':number')
  @Header('Cache-Control', 'no-store')
  find(@Param('number') number: string) {
    return this.payments.findOrder(number);
  }

  @Get('customer/:id')
  @Header('Cache-Control', 'no-store')
  findCustomerOrders(@Param('id') id: string) {
    return this.payments.findCustomerOrders(id);
  }

  @Post(':number/refresh')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  refresh(@Param('number') number: string) {
    return this.payments.refreshOrder(number);
  }
}

@Controller('payments')
export class PublicPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('open')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  open(@Body() dto: OpenPaymentDto) {
    return this.payments.open(dto.kind, dto.leadId, dto.amount);
  }

  @Post('details')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  details(@Body() dto: PaymentTokenDto) {
    return this.payments.details(dto.token);
  }

  @Post('checkout')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  checkout(@Body() dto: CheckoutDto) {
    if (dto.email && dto.phone) throw new BadRequestException('Укажите только email или телефон');
    return this.payments.checkout(dto.token, dto.email ?? dto.phone);
  }
}
