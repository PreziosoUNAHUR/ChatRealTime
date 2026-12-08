import { Request, Response } from 'express';
import { Prisma, Role, RoomMemberRole } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';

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
  role: z.enum([RoomMemberRole.OWNER, RoomMemberRole.MEMBER]).optional().default(RoomMemberRole.MEMBER),
});

const readParam = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? (value[0] ?? '') : (value ?? '');

const formatValidationError = (
  error: z.ZodError,
): { message: string; errors: Array<{ field: string; message: string }> } => ({
  message: error.issues[0]?.message ?? 'Invalid request payload',
  errors: error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  })),
});

export const createRoom = async (req: Request, res: Response): Promise<void> => {
  if (req.user?.role !== Role.ADMIN) {
    res.status(403).json({ message: 'Only administrators can create rooms' });
    return;
  }

  const parsed = createRoomSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(formatValidationError(parsed.error));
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

  try {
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

    res.status(201).json({ room });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        res.status(409).json({ message: 'Room already exists' });
        return;
      }
      if (error.code === 'P2003') {
        res.status(400).json({ message: 'One or more memberIds do not exist' });
        return;
      }
    }

    console.error('createRoom error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const getRooms = async (req: Request, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ message: 'Authentication required' });
    return;
  }

  try {
    const rooms = await prisma.room.findMany({
      where: {
        OR: [
          { isPrivate: false },
          { memberships: { some: { userId } } },
        ],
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
    console.error('getRooms error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const deleteRoom = async (req: Request, res: Response): Promise<void> => {
  if (req.user?.role !== Role.ADMIN) {
    res.status(403).json({ message: 'Only administrators can delete rooms' });
    return;
  }

  const parsedId = uuidSchema.safeParse(readParam(req.params.id));
  if (!parsedId.success) {
    res.status(400).json({ message: 'Invalid room ID format' });
    return;
  }

  const roomId = parsedId.data;

  try {
    await prisma.$transaction([
      prisma.message.deleteMany({ where: { roomId } }),
      prisma.roomMember.deleteMany({ where: { roomId } }),
      prisma.room.delete({ where: { id: roomId } }),
    ]);
    res.status(204).send();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      res.status(404).json({ message: 'Room not found' });
      return;
    }
    console.error('deleteRoom error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const addRoomMember = async (req: Request, res: Response): Promise<void> => {
  const requester = req.user;
  if (!requester) {
    res.status(401).json({ message: 'Authentication required' });
    return;
  }

  const parsedRoomId = uuidSchema.safeParse(readParam(req.params.roomId));
  if (!parsedRoomId.success) {
    res.status(400).json({ message: 'Invalid room ID format' });
    return;
  }

  const parsedBody = addMemberSchema.safeParse(req.body);
  if (!parsedBody.success) {
    res.status(400).json(formatValidationError(parsedBody.error));
    return;
  }

  const roomId = parsedRoomId.data;
  const { userId, role } = parsedBody.data;

  try {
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
      res.status(404).json({ message: 'Room not found' });
      return;
    }

    const isOwner = room.memberships[0]?.role === RoomMemberRole.OWNER;
    if (requester.role !== Role.ADMIN && !isOwner) {
      res.status(403).json({ message: 'Only administrators or room owners can manage members' });
      return;
    }

    const member = await prisma.roomMember.upsert({
      where: { roomId_userId: { roomId, userId } },
      update: { role },
      create: { roomId, userId, role },
      select: { id: true, roomId: true, userId: true, role: true, joinedAt: true },
    });

    res.status(201).json({ member });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
      res.status(404).json({ message: 'User not found' });
      return;
    }
    console.error('addRoomMember error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};

export const removeRoomMember = async (req: Request, res: Response): Promise<void> => {
  const requester = req.user;
  if (!requester) {
    res.status(401).json({ message: 'Authentication required' });
    return;
  }

  const parsedRoomId = uuidSchema.safeParse(readParam(req.params.roomId));
  const parsedUserId = uuidSchema.safeParse(readParam(req.params.userId));

  if (!parsedRoomId.success || !parsedUserId.success) {
    res.status(400).json({ message: 'Invalid room ID or user ID format' });
    return;
  }

  const roomId = parsedRoomId.data;
  const targetUserId = parsedUserId.data;

  try {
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
      res.status(404).json({ message: 'Room not found' });
      return;
    }

    const isOwner = room.memberships[0]?.role === RoomMemberRole.OWNER;
    if (requester.role !== Role.ADMIN && !isOwner) {
      res.status(403).json({ message: 'Only administrators or room owners can manage members' });
      return;
    }

    await prisma.roomMember.delete({
      where: { roomId_userId: { roomId, userId: targetUserId } },
    });

    res.status(204).send();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      res.status(404).json({ message: 'Membership not found' });
      return;
    }
    console.error('removeRoomMember error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
};
