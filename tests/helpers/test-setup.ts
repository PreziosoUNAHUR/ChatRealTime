import 'dotenv/config';
import type { AddressInfo } from 'net';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { createServer, type ServerBundle } from '../../src/app';
import type { AppConfig } from '../../src/config/env';
import { prisma } from '../../src/lib/prisma';
import type { SocketAckResponse } from '../../src/sockets/chat.schemas';

export interface TestServerHandle extends ServerBundle {
  url: string;
  close: () => Promise<void>;
}

export const resetDatabase = async (): Promise<void> => {
  await prisma.message.deleteMany();
  await prisma.roomMember.deleteMany();
  await prisma.room.deleteMany();
  await prisma.user.deleteMany();
};

export const startTestServer = async (
  overrides: Partial<AppConfig> = {},
): Promise<TestServerHandle> => {
  const bundle = createServer({
    port: 0,
    messageCooldownMs: 0,
    apiRateLimitMax: 1000,
    authRateLimitMax: 100,
    createRoomRateLimitMax: 100,
    ...overrides,
  });

  await new Promise<void>((resolve) => {
    bundle.httpServer.listen(0, '127.0.0.1', () => resolve());
  });

  const address = bundle.httpServer.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      bundle.io.removeAllListeners();
      bundle.io.close(() => {
        if (bundle.httpServer.listening) {
          bundle.httpServer.close(() => resolve());
        } else {
          resolve();
        }
      });
    });
  };

  return { ...bundle, url, close };
};

export const createSocketClient = (
  url: string,
  token?: string,
): ClientSocket =>
  ioClient(url, {
    auth: token !== undefined ? { token } : {},
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  });

export const connectSocket = async (
  url: string,
  token: string,
): Promise<ClientSocket> => {
  const socket = createSocketClient(url, token);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Timed out waiting for socket connection'));
    }, 5000);

    socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });

    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      socket.disconnect();
      reject(err);
    });
  });

  return socket;
};

export const expectSocketConnectError = async (
  url: string,
  token?: string,
): Promise<Error> => {
  const socket = createSocketClient(url, token);

  return new Promise<Error>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Expected connect_error but timed out'));
    }, 5000);

    socket.once('connect', () => {
      clearTimeout(timer);
      socket.disconnect();
      reject(new Error('Expected connection rejection, but socket connected'));
    });

    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      socket.disconnect();
      resolve(err);
    });
  });
};

export const emitWithAck = <T = unknown>(
  socket: ClientSocket,
  event: string,
  payload: unknown,
): Promise<SocketAckResponse<T>> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ack on event "${event}"`));
    }, 5000);

    socket.emit(event, payload, (response: SocketAckResponse<T>) => {
      clearTimeout(timer);
      resolve(response);
    });
  });

export const waitForEvent = <T = unknown>(
  socket: ClientSocket,
  event: string,
  timeoutMs = 5000,
): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for event "${event}"`));
    }, timeoutMs);

    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
