import { NextFunction, Request, Response } from 'express';
import { Prisma, Role, RoomMemberRole } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { HttpError } from '../lib/http-error';

const uuidSchema = z.string().trim().uuid('Invalid UUID format');

const createRoomSchema = z.strictObject({
  name: z
    .string({ error: 'Room name is required' })
    .trim()
    .min(1, 'Room name is required')
    .max(60, 'Room name cannot exceed 60 characters'),
  isPrivate: z.boolean().optional().default(false),
  memberIds: z.array(uuidSchema).max(100).optional(),
});

const addMemberSchema = z.strictObject({
  userId: uuidSchema,
  role: z
    .enum([RoomMemberRole.OWNER, RoomMemberRole.MEMBER])
    .optional()
    .default(RoomMemberRole.MEMBER),
});

const readParam = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? (value[0] ?? '') : (value ?? '');

export const createRoom = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    if (req.user?.role !== Role.ADMIN) {
      throw new HttpError(403, 'FORBIDDEN', 'Only administrators can create rooms');
    }

    const parsed = createRoomSchema.safeParse(req.body);
    if (!parsed.success) {
      next(parsed.error);
      return;
    }

    const { name, isPrivate, memberIds } = parsed.data;
    const creatorId = req.user.id;

    const uniqueMembers = new Map<string, RoomMemberRole>();
    if (isPrivate) {
      uniqueMembers.set(creatorId, RoomMemberRole.OWNER);
      for (const memberId of memberIds ?? []) {
        if (!uniqueMembers.has(memberId)) {
          uniqueMembers.set(memberId, RoomMemberRole.MEMBER);
        }
      }
    }

    const room = await prisma.room.create({
      data: {
        name,
        isPrivate,
        ...(uniqueMembers.size > 0
          ? {
              memberships: {
                create: Array.from(uniqueMembers.entries()).map(([userId, role]) => ({
                  userId,
                  role,
                })),
              },
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        isPrivate: true,
        createdAt: true,
      },
    });

    req.log?.info('Room created', { roomId: room.id, isPrivate: room.isPrivate });
    res.status(201).json({ room });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        next(new HttpError(409, 'ROOM_EXISTS', 'Room already exists'));
        return;
      }
      if (error.code === 'P2003') {
        next(new HttpError(400, 'INVALID_MEMBER', 'One or more memberIds do not exist'));
        return;
      }
    }
    next(error);
  }
};

export const getRooms = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const rooms = await prisma.room.findMany({
      where: {
        OR: [{ isPrivate: false }, { memberships: { some: { userId } } }],
      },
      select: {
        id: true,
        name: true,
        isPrivate: true,
        createdAt: true,
      },
      orderBy: { name: 'asc' },
    });

    res.status(200).json({ rooms });
  } catch (error) {
    next(error);
  }
};

export const deleteRoom = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    if (req.user?.role !== Role.ADMIN) {
      throw new HttpError(403, 'FORBIDDEN', 'Only administrators can delete rooms');
    }

    const parsedId = uuidSchema.safeParse(readParam(req.params.id));
    if (!parsedId.success) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid room ID format');
    }

    const roomId = parsedId.data;

    await prisma.$transaction([
      prisma.message.deleteMany({ where: { roomId } }),
      prisma.roomMember.deleteMany({ where: { roomId } }),
      prisma.room.delete({ where: { id: roomId } }),
    ]);

    req.log?.info('Room deleted', { roomId });
    res.status(204).send();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      next(new HttpError(404, 'NOT_FOUND', 'Room not found'));
      return;
    }
    next(error);
  }
};

export const addRoomMember = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const requester = req.user;
    if (!requester) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const parsedRoomId = uuidSchema.safeParse(readParam(req.params.roomId));
    if (!parsedRoomId.success) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid room ID format');
    }

    const parsedBody = addMemberSchema.safeParse(req.body);
    if (!parsedBody.success) {
      next(parsedBody.error);
      return;
    }

    const roomId = parsedRoomId.data;
    const { userId, role } = parsedBody.data;

    const room = await prisma.room.findUnique({
      where: { id: roomId },
      select: {
        id: true,
        memberships: {
          where: { userId: requester.id },
          select: { role: true },
          take: 1,
        },
      },
    });

    if (!room) {
      throw new HttpError(404, 'NOT_FOUND', 'Room not found');
    }

    const isOwner = room.memberships[0]?.role === RoomMemberRole.OWNER;
    if (requester.role !== Role.ADMIN && !isOwner) {
      throw new HttpError(
        403,
        'FORBIDDEN',
        'Only administrators or room owners can manage members',
      );
    }

    const member = await prisma.roomMember.upsert({
      where: { roomId_userId: { roomId, userId } },
      update: { role },
      create: { roomId, userId, role },
      select: { id: true, roomId: true, userId: true, role: true, joinedAt: true },
    });

    req.log?.info('Room member added', { roomId, targetUserId: userId, role });
    res.status(201).json({ member });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
      next(new HttpError(404, 'USER_NOT_FOUND', 'User not found'));
      return;
    }
    next(error);
  }
};

export const removeRoomMember = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const requester = req.user;
    if (!requester) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const parsedRoomId = uuidSchema.safeParse(readParam(req.params.roomId));
    const parsedUserId = uuidSchema.safeParse(readParam(req.params.userId));

    if (!parsedRoomId.success || !parsedUserId.success) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid room ID or user ID format');
    }

    const roomId = parsedRoomId.data;
    const targetUserId = parsedUserId.data;

    const room = await prisma.room.findUnique({
      where: { id: roomId },
      select: {
        id: true,
        memberships: {
          where: { userId: requester.id },
          select: { role: true },
          take: 1,
        },
      },
    });

    if (!room) {
      throw new HttpError(404, 'NOT_FOUND', 'Room not found');
    }

    const isOwner = room.memberships[0]?.role === RoomMemberRole.OWNER;
    if (requester.role !== Role.ADMIN && !isOwner) {
      throw new HttpError(
        403,
        'FORBIDDEN',
        'Only administrators or room owners can manage members',
      );
    }

    await prisma.roomMember.delete({
      where: { roomId_userId: { roomId, userId: targetUserId } },
    });

    req.log?.info('Room member removed', { roomId, targetUserId });
    res.status(204).send();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      next(new HttpError(404, 'NOT_FOUND', 'Membership not found'));
      return;
    }
    next(error);
  }
};
