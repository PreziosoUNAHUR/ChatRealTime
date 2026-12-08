import { prisma } from '../lib/prisma';

export type RoomAuthorizationResult =
  | {
      authorized: true;
      room: {
        id: string;
        name: string;
        isPrivate: boolean;
      };
    }
  | {
      authorized: false;
      reason: 'ROOM_NOT_FOUND' | 'FORBIDDEN';
    };

/**
 * Verifies whether `userId` is allowed to access `roomId`.
 * - Public rooms (`isPrivate = false`): accessible to any authenticated user.
 * - Private rooms (`isPrivate = true`): accessible only to explicit `RoomMember`s.
 */
export const authorizeRoomAccess = async (
  userId: string,
  roomId: string,
): Promise<RoomAuthorizationResult> => {
  const room = await prisma.room.findUnique({
    where: { id: roomId },
    select: {
      id: true,
      name: true,
      isPrivate: true,
      memberships: {
        where: { userId },
        select: { id: true },
        take: 1,
      },
    },
  });

  if (!room) {
    return { authorized: false, reason: 'ROOM_NOT_FOUND' };
  }

  if (room.isPrivate && room.memberships.length === 0) {
    return { authorized: false, reason: 'FORBIDDEN' };
  }

  return {
    authorized: true,
    room: {
      id: room.id,
      name: room.name,
      isPrivate: room.isPrivate,
    },
  };
};
