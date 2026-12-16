import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  ParseIntPipe,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { OrdersService } from './orders.service';
import { SketchSendService } from './sketch-send.service';
import { SendSketchDto, SketchTemplateDto } from './dto/send-sketch.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { UpdateOrderCommentDto } from './dto/update-order-comment.dto';
import { UpdateCrmStatusDto } from './dto/update-crm-status.dto';
import { ReorderOrderStatusesDto } from './dto/reorder-order-statuses.dto';
import { UpdateOrderStatusSettingsDto } from './dto/update-order-status-settings.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AuthUser, CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { UpdateAttachmentPhotoSizeDto } from '../storage/dto/update-attachment-photo-size.dto';

@UseGuards(JwtAuthGuard)
@Controller('orders')
export class OrdersController {
  constructor(private orders: OrdersService, private sketches: SketchSendService) {}

  @Get('sketch-templates')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  sketchTemplates() {
    return this.sketches.templates();
  }

  @Patch('sketch-templates/:id')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  updateSketchTemplate(@Param('id', ParseIntPipe) id: number, @Body() dto: SketchTemplateDto) {
    return this.sketches.saveTemplate(id, dto);
  }

  @Get(':id/attachments/:attachmentId/sketch')
  @Header('Cache-Control', 'no-store')
  previewSketch(@Param('id', ParseIntPipe) id: number, @Param('attachmentId', ParseIntPipe) attachmentId: number) {
    return this.sketches.preview(id, attachmentId);
  }

  @Post(':id/attachments/:attachmentId/sketch')
  sendSketch(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Body() dto: SendSketchDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.sketches.send(id, attachmentId, dto, user);
  }

  @Get()
  findAll(
    @Query('orderStatusId') orderStatusId?: string,
    @Query('noStatus') noStatus?: string,
    @Query('q') q?: string,
    @Query('deliveryManagers') deliveryManagers?: string | string[],
    @Query('onboardingManagers') onboardingManagers?: string | string[],
    @Query('sketchDesigners') sketchDesigners?: string | string[],
    @Query('revisionDesigners') revisionDesigners?: string | string[],
    @Query('ignoreDesigners') ignoreDesigners?: string,
    @Query('withoutPinnedSketches') withoutPinnedSketches?: string,
    @Query('onlyUrgent') onlyUrgent?: string,
    @Query('shippingDeadlineFrom') shippingDeadlineFrom?: string,
    @Query('shippingDeadlineTo') shippingDeadlineTo?: string,
    @Query('deliveryTypes') deliveryTypes?: string | string[],
    @Query('sizes') sizes?: string | string[],
    @Query('systemTags') systemTags?: string | string[],
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('tagIds') tagIds?: string | string[],
    @Query('country') country?: string,
  ) {
    const toArray = (value?: string | string[]): string[] | undefined => {
      if (value == null) return undefined;
      const arr = Array.isArray(value) ? value : [value];
      const cleaned = arr.map((v) => v.trim()).filter((v) => v.length > 0);
      return cleaned.length > 0 ? cleaned : undefined;
    };

    return this.orders.findAll({
      orderStatusId:
        orderStatusId !== undefined && orderStatusId !== ''
          ? Number(orderStatusId)
          : undefined,
      noStatus: noStatus === 'true' || noStatus === '1',
      q,
      deliveryManagers: toArray(deliveryManagers),
      onboardingManagers: toArray(onboardingManagers),
      sketchDesigners: toArray(sketchDesigners),
      revisionDesigners: toArray(revisionDesigners),
      ignoreDesigners: ignoreDesigners === 'true' || ignoreDesigners === '1',
      withoutPinnedSketches: withoutPinnedSketches === 'true' || withoutPinnedSketches === '1',
      onlyUrgent: onlyUrgent === 'true' || onlyUrgent === '1',
      shippingDeadlineFrom,
      shippingDeadlineTo,
      deliveryTypes: toArray(deliveryTypes),
      sizes: toArray(sizes),
      systemTags: toArray(systemTags),
      tagIds: toArray(tagIds),
      country,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('filter-options')
  getFilterOptions() {
    return this.orders.getManagerOptions();
  }

  @Get('spain-activity')
  getSpainActivity() {
    return this.orders.getSpainActivity();
  }

  @Get('order-statuses')
  getOrderStatuses() {
    return this.orders.getOrderStatuses();
  }

  @Patch('order-statuses/order')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  reorderOrderStatuses(@Body() dto: ReorderOrderStatusesDto) {
    return this.orders.reorderOrderStatuses(dto.orderedIds);
  }

  @Patch('order-statuses/:id/settings')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  updateOrderStatusSettings(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOrderStatusSettingsDto,
  ) {
    return this.orders.updateOrderStatusSettings(id, {
      showTimeInStatus: dto.showTimeInStatus,
      alertAfterMinutes: dto.alertAfterMinutes ?? null,
      closesSketch: dto.closesSketch,
      assignSketchDesigner: dto.assignSketchDesigner,
      assignRevisionDesigner: dto.assignRevisionDesigner,
    });
  }

  @Get('tags')
  getTags() {
    return this.orders.getTags();
  }

  @Get('crm-statuses')
  getCrmStatuses() {
    return this.orders.getCrmStatuses();
  }

  @Get('assignees')
  getAssignees() {
    return this.orders.getAssignees();
  }

  @Get('status-sync')
  getOrderStatusSync(@Query('ids') ids?: string) {
    return this.orders.getOrderStatusSync(
      (ids ?? '')
        .split(',')
        .map((id) => Number(id))
        .filter(Number.isInteger),
    );
  }

  @Get(':id')
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.orders.findOne(id);
  }

  @Post(':id/refresh')
  refreshFromBluesales(@Param('id', ParseIntPipe) id: number) {
    return this.orders.requestBluesalesRefresh(id);
  }

  @Get(':id/attachments/:attachmentId/production')
  @Header('Cache-Control', 'private, no-store')
  downloadProductionImage(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Query('textSize') textSize?: string,
  ) {
    return this.orders.downloadProductionImage(id, attachmentId, textSize);
  }

  @Patch(':id/print-photos/:attachmentId/photo-size')
  updatePrintPhotoSize(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Body() dto: UpdateAttachmentPhotoSizeDto,
  ) {
    return this.orders.updatePrintPhotoSize(id, attachmentId, dto);
  }

  @Get(':id/attachments/:attachmentId/production/status')
  @Header('Cache-Control', 'private, no-store')
  productionFileStatus(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Query('textSize') textSize?: string,
  ) {
    return this.orders.productionFileStatus(id, attachmentId, textSize);
  }

  @Post(':id/attachments/:attachmentId/production')
  prepareProductionFile(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Query('textSize') textSize?: string,
  ) {
    return this.orders.productionFileStatus(id, attachmentId, textSize, true);
  }

  @Post(':id/attachments/:attachmentId/production/expedite')
  expediteProductionFile(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Query('textSize') textSize?: string,
  ) {
    return this.orders.expediteProductionFile(id, attachmentId, textSize);
  }

  @Patch(':id')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOrderDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.orders.update(id, dto, user);
  }

  @Delete(':id')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.orders.remove(id, user);
  }

  @Patch(':id/comment')
  updateComment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOrderCommentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.orders.updateComment(id, dto.comment, user);
  }

  @Patch(':id/order-status')
  updateOrderStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOrderStatusDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.orders.updateOrderStatus(id, dto.statusId, user);
  }

  @Patch(':id/crm-status')
  updateCrmStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmStatusDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.orders.updateCrmStatus(
      id,
      dto.crmStatusId ?? null,
      dto.crmStatus ?? null,
      user,
    );
  }

  @Get(':id/metrics')
  metrics(@Param('id', ParseIntPipe) id: number) {
    return this.orders.getMetrics(id);
  }

  @Get(':id/events')
  events(@Param('id', ParseIntPipe) id: number) {
    return this.orders.getEvents(id);
  }
}
