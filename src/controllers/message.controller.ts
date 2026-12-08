import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { HttpError } from '../lib/http-error';
import { authorizeRoomAccess } from '../services/room-auth.service';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const uuidSchema = z.string().trim().uuid('Invalid UUID format');

const querySchema = z.object({
  limit: z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === '') return DEFAULT_LIMIT;
      return Number(val);
    })
    .refine(
      (val) => Number.isInteger(val) && val >= 1 && val <= MAX_LIMIT,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    ),
  cursor: z.string().trim().uuid('cursor must be a valid message UUID').optional(),
  before: z.string().trim().min(1).optional(),
});

const readParam = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? (value[0] ?? '') : (value ?? '');

export const getRoomMessages = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const parsedRoomId = uuidSchema.safeParse(readParam(req.params.roomId));
    if (!parsedRoomId.success) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid room ID format');
    }

    const parsedQuery = querySchema.safeParse({
      limit: typeof req.query.limit === 'string' ? req.query.limit : undefined,
      cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
      before: typeof req.query.before === 'string' ? req.query.before : undefined,
    });

    if (!parsedQuery.success) {
      const details = parsedQuery.error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      }));
      throw new HttpError(
        400,
        'VALIDATION_ERROR',
        details[0]?.message ?? 'Invalid pagination parameters',
        details,
      );
    }

    const roomId = parsedRoomId.data;
    const { limit, cursor, before } = parsedQuery.data;

    const access = await authorizeRoomAccess(userId, roomId);
    if (!access.authorized) {
      if (access.reason === 'ROOM_NOT_FOUND') {
        throw new HttpError(404, 'NOT_FOUND', 'Room not found');
      }
      throw new HttpError(
        403,
        'FORBIDDEN',
        'You are not authorized to view messages in this room',
      );
    }

    // Resolve cursor or before filter.
    // `cursor` is a message UUID; `before` accepts either a message UUID or an ISO-8601 timestamp.
    let effectiveCursorId: string | undefined = cursor;
    let beforeDate: Date | undefined;

    if (!effectiveCursorId && before) {
      const beforeAsUuid = uuidSchema.safeParse(before);
      if (beforeAsUuid.success) {
        effectiveCursorId = beforeAsUuid.data;
      } else {
        const parsedDate = new Date(before);
        if (Number.isNaN(parsedDate.getTime())) {
          throw new HttpError(
            400,
            'VALIDATION_ERROR',
            'before must be a valid ISO-8601 timestamp or message UUID',
          );
        }
        beforeDate = parsedDate;
      }
    }

    let whereClause: Record<string, unknown> = { roomId };

    if (effectiveCursorId) {
      const anchor = await prisma.message.findFirst({
        where: { id: effectiveCursorId, roomId },
        select: { id: true, createdAt: true },
      });

      if (!anchor) {
        throw new HttpError(400, 'INVALID_CURSOR', 'Pagination cursor not found in this room');
      }

      whereClause = {
        roomId,
        OR: [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ],
      };
    } else if (beforeDate) {
      whereClause = {
        roomId,
        createdAt: { lt: beforeDate },
      };
    }

    const rows = await prisma.message.findMany({
      where: whereClause,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: {
        user: { select: { id: true, email: true } },
      },
    });

    const hasMore = rows.length > limit;
    const pageDesc = hasMore ? rows.slice(0, limit) : rows;
    const messages = [...pageDesc].reverse();
    const oldestMessage = messages[0];

    res.status(200).json({
      messages,
      pagination: {
        limit,
        hasMore,
        nextCursor: hasMore && oldestMessage ? oldestMessage.id : null,
      },
    });
  } catch (error) {
    next(error);
  }
};
