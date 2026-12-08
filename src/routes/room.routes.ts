import { Router } from 'express';
import {
  addRoomMember,
  createRoom,
  deleteRoom,
  getRooms,
  removeRoomMember,
} from '../controllers/room.controller';
import { verifyToken } from '../middlewares/auth.middleware';
import { createLimiter } from '../middlewares/rate-limit.middleware';

export interface RoomRouterOptions {
  createRoomWindowMs?: number;
  createRoomMax?: number;
}

export const createRoomRouter = (options: RoomRouterOptions = {}): Router => {
  const roomRouter = Router();

  const createRoomLimiter = createLimiter({
    windowMs: options.createRoomWindowMs ?? 60 * 1000,
    limit: options.createRoomMax ?? 10,
    message: 'Too many room creation attempts. Please wait a minute and try again.',
  });

  roomRouter.get('/', verifyToken, getRooms);
  roomRouter.post('/', verifyToken, createRoomLimiter, createRoom);
  roomRouter.delete('/:id', verifyToken, deleteRoom);
  roomRouter.post('/:roomId/members', verifyToken, addRoomMember);
  roomRouter.delete('/:roomId/members/:userId', verifyToken, removeRoomMember);

  return roomRouter;
};

export default createRoomRouter();
