import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OrderDirection, Prisma, Role, UserScope } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { ChatsGateway } from '../realtime/chats.gateway';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService, private gateway: ChatsGateway) {}

  private userListSelect = {
    id: true,
    username: true,
    name: true,
    role: true,
    scopes: true,
    directions: true,
    assignmentPercent: true,
    onShift: true,
    onShiftAt: true,
    createdAt: true,
  } as const;

  /** Роли, участвующие в автораспределении заказов. */
  private static readonly DESIGNER_ROLES: Role[] = [
    Role.SKETCH_DESIGNER,
    Role.REVISION_DESIGNER,
  ];

  private normalizeScopes(scopes?: UserScope[]) {
    if (!scopes) return undefined;
    return Array.from(new Set(scopes));
  }

  private normalizeDirections(directions?: OrderDirection[]) {
    if (!directions) return undefined;
    return Array.from(new Set(directions));
  }

  findAll() {
    return this.prisma.user.findMany({
      where: { deletedAt: null },
      select: this.userListSelect,
      orderBy: { id: 'asc' },
    });
  }

  /** Список только художников для экрана управления сменами. */
  findShiftArtists() {
    return this.prisma.user.findMany({
      where: { deletedAt: null, role: { in: UsersService.DESIGNER_ROLES } },
      select: this.userListSelect,
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
    });
  }

  async create(dto: CreateUserDto) {
    const username = dto.username.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { username } });
    if (existing) {
      throw new ConflictException('Пользователь с таким логином уже существует');
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const role = dto.role ?? Role.MANAGER;
    return this.prisma.user.create({
      data: {
        username,
        name: dto.name.trim(),
        role,
        assignmentPercent: UsersService.DESIGNER_ROLES.includes(role)
          ? dto.assignmentPercent
          : undefined,
        scopes: this.normalizeScopes(dto.scopes) ?? [],
        directions: this.normalizeDirections(dto.directions) ?? [],
        passwordHash,
      },
      select: this.userListSelect,
    });
  }

  async update(id: number, dto: UpdateUserDto) {
    const existing = await this.prisma.user.findUnique({ where: { id, deletedAt: null } });
    if (!existing) {
      throw new NotFoundException('Пользователь не найден');
    }

    const data: Prisma.UserUpdateInput = {};

    if (dto.username !== undefined) {
      const username = dto.username.trim().toLowerCase();
      if (username !== existing.username) {
        const conflict = await this.prisma.user.findUnique({ where: { username } });
        if (conflict) {
          throw new ConflictException('Пользователь с таким логином уже существует');
        }
      }
      data.username = username;
    }

    if (dto.name !== undefined) {
      data.name = dto.name.trim();
    }

    if (dto.role !== undefined) {
      data.role = dto.role;
    }

    if (dto.scopes !== undefined) {
      data.scopes = this.normalizeScopes(dto.scopes) ?? [];
    }

    if (dto.directions !== undefined) {
      data.directions = this.normalizeDirections(dto.directions) ?? [];
    }

    const nextRole = dto.role ?? existing.role;
    if (UsersService.DESIGNER_ROLES.includes(nextRole)) {
      data.assignmentPercent = dto.assignmentPercent;
    } else {
      // При уходе из роли художника сбрасываем настройки распределения.
      data.assignmentPercent = 100;
      data.directions = [];
      if (existing.onShift) {
        data.onShift = false;
        data.onShiftAt = new Date();
      }
    }

    if (dto.password) {
      data.passwordHash = await bcrypt.hash(dto.password, 10);
    }

    const update = this.prisma.user.update({
      where: { id, deletedAt: null },
      data,
      select: this.userListSelect,
    });
    if (dto.role !== undefined && dto.role !== Role.ADMIN) {
      const [user] = await this.prisma.$transaction([update, this.prisma.mcpKey.deleteMany({ where: { userId: id } })]);
      return user;
    }
    return update;
  }

  async remove(id: number, actorId: number) {
    if (id === actorId) throw new BadRequestException('Нельзя удалить свой аккаунт');

    await this.prisma.$transaction(async tx => {
      // Два администратора не должны одновременно удалить друг друга.
      const users = await tx.$queryRaw<{ id: number; role: Role }[]>`
        SELECT id, role FROM "User"
        WHERE id IN (${actorId}, ${id}) AND "deletedAt" IS NULL
        ORDER BY id FOR UPDATE
      `;
      if (!users.some(user => user.id === actorId && user.role === Role.ADMIN)) {
        throw new ForbiddenException();
      }
      if (!users.some(user => user.id === id)) throw new NotFoundException('Пользователь не найден');

      // Сохраняем авторство сообщений и историю заказов. Логины при вводе
      // приводятся к нижнему регистру, поэтому служебное имя не займёт логин.
      await tx.user.update({
        where: { id },
        data: {
          deletedAt: new Date(), username: `DELETED-${id}`, passwordHash: '',
          onShift: false, onShiftAt: null, scopes: [], directions: [],
        },
      });
      await tx.chatMember.deleteMany({ where: { userId: id } });
      await tx.userOrderStatusNotification.deleteMany({ where: { userId: id } });
      await tx.mcpKey.deleteMany({ where: { userId: id } });
    });
    this.gateway.disconnectUser(id);
  }

  /**
   * Переключает статус «На смене». Художник вызывает для себя, администратор —
   * для любого художника (например, если сотрудник пропал со связи).
   */
  async setShift(id: number, onShift: boolean) {
    const existing = await this.prisma.user.findUnique({
      where: { id, deletedAt: null },
      select: { role: true, onShift: true },
    });
    if (!existing) {
      throw new NotFoundException('Пользователь не найден');
    }
    if (!UsersService.DESIGNER_ROLES.includes(existing.role)) {
      throw new BadRequestException(
        'Статус «На смене» доступен только художникам эскиза и правок',
      );
    }
    if (existing.onShift === onShift) {
      return this.prisma.user.findUniqueOrThrow({
        where: { id, deletedAt: null },
        select: this.userListSelect,
      });
    }

    return this.prisma.user.update({
      where: { id, deletedAt: null },
      data: { onShift, onShiftAt: new Date() },
      select: this.userListSelect,
    });
  }
}
