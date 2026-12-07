import { Body, Controller, Get, Header, HttpCode, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { OrderPaymentKind, Role } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEmail, IsEnum, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { PaymentsService } from './payments.service';

class CreatePaymentLinkDto {
  @IsEnum(OrderPaymentKind)
  kind: OrderPaymentKind;

  @IsOptional()
  @IsString()
  @MaxLength(9)
  amount?: string;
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
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.MANAGER)
@Controller('orders/:orderId/payment-links')
export class OrderPaymentLinksController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.payments.listLinks(orderId);
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  create(@Param('orderId', ParseIntPipe) orderId: number, @Body() dto: CreatePaymentLinkDto) {
    return this.payments.createLink(orderId, dto.kind, dto.amount?.trim());
  }
}

@Controller('payments')
export class PublicPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  // The token is in the request body so it stays out of proxy and API access logs.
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
    return this.payments.checkout(dto.token, dto.email);
  }
}
