import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import type { Socket as ClientSocket } from 'socket.io-client';
import { prisma } from '../../src/lib/prisma';
import { generateToken } from '../../src/utils/jwt';
import {
  connectSocket,
  emitWithAck,
  expectSocketConnectError,
  resetDatabase,
  startTestServer,
  waitForEvent,
  type TestServerHandle,
} from '../helpers/test-setup';

interface CreatedUser {
  id: string;
  email: string;
  token: string;
}

describe('Socket.IO Authentication, Room Authorization, Zod Validation & Paginated History', () => {
  let server: TestServerHandle;
  const openSockets: ClientSocket[] = [];

  const registerAndLogin = async (
    email: string,
    role: Role = Role.USER,
  ): Promise<CreatedUser> => {
    const password = 'Password1234!';
    const regRes = await request(server.app)
      .post('/api/auth/register')
      .send({ email, password });

    expect(regRes.status).toBe(201);
    const userId = regRes.body.user.id as string;

    if (role === Role.ADMIN) {
      await prisma.user.update({
        where: { id: userId },
        data: { role: Role.ADMIN },
      });
    }

    const loginRes = await request(server.app)
      .post('/api/auth/login')
      .send({ email, password });

    expect(loginRes.status).toBe(200);
    return {
      id: userId,
      email: loginRes.body.user.email as string,
      token: loginRes.body.token as string,
    };
  };

  const trackSocket = async (token: string): Promise<ClientSocket> => {
    const socket = await connectSocket(server.url, token);
    openSockets.push(socket);
    return socket;
  };

  beforeAll(async () => {
    server = await startTestServer();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  afterEach(async () => {
    for (const socket of openSockets.splice(0, openSockets.length)) {
      socket.removeAllListeners();
      socket.disconnect();
    }
    await resetDatabase();
  });

  afterAll(async () => {
    await server.close();
  });

  describe('Socket.IO JWT Handshake Rejection', () => {
    it('rejects missing, malformed, wrong-secret, and expired JWTs', async () => {
      const user = await registerAndLogin('handshake@example.com');

      const missingErr = await expectSocketConnectError(server.url);
      expect(missingErr.message).toBe('Authentication error');

      const malformedErr = await expectSocketConnectError(
        server.url,
        'not.a.valid.jwt',
      );
      expect(malformedErr.message).toBe('Authentication error');

      const wrongSecretToken = jwt.sign(
        { id: user.id, role: Role.USER },
        'completely-wrong-secret-key',
        { expiresIn: '1h' },
      );
      const wrongSecretErr = await expectSocketConnectError(
        server.url,
        wrongSecretToken,
      );
      expect(wrongSecretErr.message).toBe('Authentication error');

      const expiredToken = generateToken({ id: user.id, role: Role.USER }, '-10s');
      const expiredErr = await expectSocketConnectError(server.url, expiredToken);
      expect(expiredErr.message).toBe('Authentication error');
    });
  });

  describe('Room-Level Authorization (REST + WebSocket)', () => {
    it('blocks User A from joining, sending messages, or reading history of User B private room', async () => {
      const admin = await registerAndLogin('admin@example.com', Role.ADMIN);
      const userA = await registerAndLogin('usera@example.com', Role.USER);
      const userB = await registerAndLogin('userb@example.com', Role.USER);

      // Admin creates a private room restricted to Admin + User B.
      const createRes = await request(server.app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({
          name: 'VIP Private Room',
          isPrivate: true,
          memberIds: [userB.id],
        });

      expect(createRes.status).toBe(201);
      const privateRoomId = createRes.body.room.id as string;
      expect(createRes.body.room.isPrivate).toBe(true);

      // User A should NOT see User B's private room in GET /api/rooms.
      const roomsForA = await request(server.app)
        .get('/api/rooms')
        .set('Authorization', `Bearer ${userA.token}`);
      expect(roomsForA.status).toBe(200);
      expect(roomsForA.body.rooms.some((r: { id: string }) => r.id === privateRoomId)).toBe(false);

      // User B SHOULD see the private room.
      const roomsForB = await request(server.app)
        .get('/api/rooms')
        .set('Authorization', `Bearer ${userB.token}`);
      expect(roomsForB.status).toBe(200);
      expect(roomsForB.body.rooms.some((r: { id: string }) => r.id === privateRoomId)).toBe(true);

      const socketA = await trackSocket(userA.token);
      const socketB = await trackSocket(userB.token);

      // User A cannot join the private room.
      const joinAckA = await emitWithAck(socketA, 'joinRoom', privateRoomId);
      expect(joinAckA.ok).toBe(false);
      if (!joinAckA.ok) {
        expect(joinAckA.error.code).toBe('FORBIDDEN');
      }

      // User A cannot send a message to the private room.
      const sendAckA = await emitWithAck(socketA, 'sendMessage', {
        roomId: privateRoomId,
        content: 'Unauthorized intrusion attempt',
      });
      expect(sendAckA.ok).toBe(false);
      if (!sendAckA.ok) {
        expect(sendAckA.error.code).toBe('FORBIDDEN');
      }

      // Confirm nothing was persisted by User A.
      const countAfterA = await prisma.message.count({
        where: { roomId: privateRoomId },
      });
      expect(countAfterA).toBe(0);

      // User B CAN join and send a message in the private room.
      const joinAckB = await emitWithAck(socketB, 'joinRoom', { roomId: privateRoomId });
      expect(joinAckB.ok).toBe(true);

      let userAReceivedPrivateMsg = false;
      socketA.on('newMessage', () => {
        userAReceivedPrivateMsg = true;
      });

      const msgPromiseB = waitForEvent<{ content: string; roomId: string }>(
        socketB,
        'newMessage',
      );
      const sendAckB = await emitWithAck(socketB, 'sendMessage', {
        roomId: privateRoomId,
        content: 'Top secret message from User B',
      });
      expect(sendAckB.ok).toBe(true);

      const receivedByB = await msgPromiseB;
      expect(receivedByB.content).toBe('Top secret message from User B');
      expect(receivedByB.roomId).toBe(privateRoomId);

      // Wait briefly to ensure User A never received broadcast.
      await new Promise((r) => setTimeout(r, 150));
      expect(userAReceivedPrivateMsg).toBe(false);

      // User A cannot read private room message history via REST.
      const historyForA = await request(server.app)
        .get(`/api/rooms/${privateRoomId}/messages`)
        .set('Authorization', `Bearer ${userA.token}`);
      expect(historyForA.status).toBe(403);

      // User B CAN read private room message history via REST.
      const historyForB = await request(server.app)
        .get(`/api/rooms/${privateRoomId}/messages`)
        .set('Authorization', `Bearer ${userB.token}`);
      expect(historyForB.status).toBe(200);
      expect(historyForB.body.messages).toHaveLength(1);
      expect(historyForB.body.messages[0].content).toBe('Top secret message from User B');
    });
  });

  describe('Zod Validation on WebSocket Payloads', () => {
    it('rejects empty messages, oversized messages, and invalid room IDs cleanly without crashing', async () => {
      const admin = await registerAndLogin('val-admin@example.com', Role.ADMIN);
      const createRes = await request(server.app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ name: 'General Validation' });
      const roomId = createRes.body.room.id as string;

      const socket = await trackSocket(admin.token);
      const joinOk = await emitWithAck(socket, 'joinRoom', roomId);
      expect(joinOk.ok).toBe(true);

      // 1. Invalid roomId on joinRoom, leaveRoom, sendMessage, typing.
      const invalidJoin = await emitWithAck(socket, 'joinRoom', 'not-a-uuid');
      expect(invalidJoin.ok).toBe(false);
      if (!invalidJoin.ok) expect(invalidJoin.error.code).toBe('VALIDATION_ERROR');

      const invalidLeave = await emitWithAck(socket, 'leaveRoom', {
        roomId: 'bad-id',
        extraField: true,
      });
      expect(invalidLeave.ok).toBe(false);
      if (!invalidLeave.ok) expect(invalidLeave.error.code).toBe('VALIDATION_ERROR');

      const invalidSendRoom = await emitWithAck(socket, 'sendMessage', {
        roomId: '12345',
        content: 'Hello',
      });
      expect(invalidSendRoom.ok).toBe(false);
      if (!invalidSendRoom.ok) expect(invalidSendRoom.error.code).toBe('VALIDATION_ERROR');

      const invalidTyping = await emitWithAck(socket, 'typing', {
        roomId: 'invalid',
        isTyping: 'yes',
      });
      expect(invalidTyping.ok).toBe(false);
      if (!invalidTyping.ok) expect(invalidTyping.error.code).toBe('VALIDATION_ERROR');

      // 2. Empty and whitespace-only messages.
      const emptyMsg = await emitWithAck(socket, 'sendMessage', {
        roomId,
        content: '',
      });
      expect(emptyMsg.ok).toBe(false);
      if (!emptyMsg.ok) expect(emptyMsg.error.code).toBe('VALIDATION_ERROR');

      const whitespaceMsg = await emitWithAck(socket, 'sendMessage', {
        roomId,
        content: '     \n\t   ',
      });
      expect(whitespaceMsg.ok).toBe(false);
      if (!whitespaceMsg.ok) expect(whitespaceMsg.error.code).toBe('VALIDATION_ERROR');

      // 3. Oversized message (> 2000 chars).
      const oversizedMsg = await emitWithAck(socket, 'sendMessage', {
        roomId,
        content: 'x'.repeat(2001),
      });
      expect(oversizedMsg.ok).toBe(false);
      if (!oversizedMsg.ok) expect(oversizedMsg.error.code).toBe('VALIDATION_ERROR');

      // 4. Null payload does not crash server and socket remains healthy.
      const nullPayload = await emitWithAck(socket, 'sendMessage', null);
      expect(nullPayload.ok).toBe(false);

      const validAfterErrors = await emitWithAck(socket, 'sendMessage', {
        roomId,
        content: '  Still alive and trimmed!  ',
      });
      expect(validAfterErrors.ok).toBe(true);

      const stored = await prisma.message.findMany({ where: { roomId } });
      expect(stored).toHaveLength(1);
      expect(stored[0]!.content).toBe('Still alive and trimmed!');
    });
  });

  describe('Real-Time E2E Messaging & Paginated REST History', () => {
    it('exchanges real-time messages between two clients, persists in order, and paginates history via cursor and before', async () => {
      const admin = await registerAndLogin('e2e-admin@example.com', Role.ADMIN);
      const user1 = await registerAndLogin('e2e-user1@example.com', Role.USER);
      const user2 = await registerAndLogin('e2e-user2@example.com', Role.USER);

      const createRes = await request(server.app)
        .post('/api/rooms')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ name: 'Public Lobby' });
      expect(createRes.status).toBe(201);
      const roomId = createRes.body.room.id as string;

      const socket1 = await trackSocket(user1.token);
      const socket2 = await trackSocket(user2.token);

      expect((await emitWithAck(socket1, 'joinRoom', roomId)).ok).toBe(true);
      expect((await emitWithAck(socket2, 'joinRoom', roomId)).ok).toBe(true);

      const plannedMessages = [
        { sender: socket1, email: user1.email, text: 'Message 1' },
        { sender: socket2, email: user2.email, text: 'Message 2' },
        { sender: socket1, email: user1.email, text: 'Message 3' },
        { sender: socket2, email: user2.email, text: 'Message 4' },
        { sender: socket1, email: user1.email, text: 'Message 5' },
      ];

      const receivedIds: string[] = [];

      for (const item of plannedMessages) {
        const p1 = waitForEvent<{
          id: string;
          content: string;
          user: { email: string };
        }>(socket1, 'newMessage');
        const p2 = waitForEvent<{
          id: string;
          content: string;
          user: { email: string };
        }>(socket2, 'newMessage');

        const ack = await emitWithAck(item.sender, 'sendMessage', {
          roomId,
          content: item.text,
        });
        expect(ack.ok).toBe(true);

        const [msg1, msg2] = await Promise.all([p1, p2]);
        expect(msg1.id).toBe(msg2.id);
        expect(msg1.content).toBe(item.text);
        expect(msg1.user.email).toBe(item.email);
        expect(msg2.content).toBe(item.text);
        receivedIds.push(msg1.id);

        // Ensure strictly increasing timestamps for deterministic `before` test.
        await new Promise((r) => setTimeout(r, 15));
      }

      // Verify PostgreSQL chronological persistence.
      const dbMessages = await prisma.message.findMany({
        where: { roomId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      expect(dbMessages.map((m) => m.content)).toEqual([
        'Message 1',
        'Message 2',
        'Message 3',
        'Message 4',
        'Message 5',
      ]);

      // Page 1: newest 2 messages in chronological order -> [Message 4, Message 5].
      const page1 = await request(server.app)
        .get(`/api/rooms/${roomId}/messages?limit=2`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(page1.status).toBe(200);
      expect(page1.body.messages.map((m: { content: string }) => m.content)).toEqual([
        'Message 4',
        'Message 5',
      ]);
      expect(page1.body.pagination.hasMore).toBe(true);
      expect(page1.body.pagination.nextCursor).toBe(receivedIds[3]);

      // Page 2 using cursor -> [Message 2, Message 3].
      const page2 = await request(server.app)
        .get(`/api/rooms/${roomId}/messages?limit=2&cursor=${page1.body.pagination.nextCursor}`)
        .set('Authorization', `Bearer ${user2.token}`);
      expect(page2.status).toBe(200);
      expect(page2.body.messages.map((m: { content: string }) => m.content)).toEqual([
        'Message 2',
        'Message 3',
      ]);
      expect(page2.body.pagination.hasMore).toBe(true);
      expect(page2.body.pagination.nextCursor).toBe(receivedIds[1]);

      // Page 3 using cursor -> [Message 1], hasMore: false.
      const page3 = await request(server.app)
        .get(`/api/rooms/${roomId}/messages?limit=2&cursor=${page2.body.pagination.nextCursor}`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(page3.status).toBe(200);
      expect(page3.body.messages.map((m: { content: string }) => m.content)).toEqual([
        'Message 1',
      ]);
      expect(page3.body.pagination.hasMore).toBe(false);
      expect(page3.body.pagination.nextCursor).toBeNull();

      // Test `before` ISO timestamp filter (messages strictly before Message 4).
      const beforeIso = dbMessages[3]!.createdAt.toISOString();
      const beforePage = await request(server.app)
        .get(`/api/rooms/${roomId}/messages?limit=10&before=${encodeURIComponent(beforeIso)}`)
        .set('Authorization', `Bearer ${user1.token}`);
      expect(beforePage.status).toBe(200);
      expect(beforePage.body.messages.map((m: { content: string }) => m.content)).toEqual([
        'Message 1',
        'Message 2',
        'Message 3',
      ]);
      expect(beforePage.body.pagination.hasMore).toBe(false);
    });
  });
});
