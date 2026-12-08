import { z } from 'zod';

export const MAX_MESSAGE_LENGTH = 2000;

export const roomIdSchema = z
  .string({ error: 'roomId must be a valid UUID' })
  .trim()
  .uuid('roomId must be a valid UUID');

/**
 * Accepts either a raw UUID string (legacy client format) or `{ roomId }`.
 */
export const roomTargetSchema = z.union([
  roomIdSchema.transform((roomId) => ({ roomId })),
  z.strictObject({
    roomId: roomIdSchema,
  }),
]);

export const sendMessageSchema = z.strictObject({
  roomId: roomIdSchema,
  content: z
    .string({ error: 'Message content must be a string' })
    .trim()
    .min(1, 'Message content cannot be empty')
    .max(
      MAX_MESSAGE_LENGTH,
      `Message content cannot exceed ${MAX_MESSAGE_LENGTH} characters`,
    ),
});

export const typingEventSchema = z.strictObject({
  roomId: roomIdSchema,
  isTyping: z.boolean({ error: 'isTyping must be a boolean' }),
});

export type SocketErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export interface SocketErrorDetail {
  field: string;
  message: string;
}

export interface SocketErrorPayload {
  code: SocketErrorCode;
  message: string;
  details?: SocketErrorDetail[];
}

export type SocketAckResponse<T = unknown> =
  | { ok: true; data?: T }
  | { ok: false; error: SocketErrorPayload };

export type SocketAckCallback<T = unknown> = (response: SocketAckResponse<T>) => void;

export const formatSocketZodError = (error: z.ZodError): SocketErrorPayload => {
  const details: SocketErrorDetail[] = error.issues.map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message,
  }));

  return {
    code: 'VALIDATION_ERROR',
    message: details[0]?.message ?? 'Invalid event payload',
    details,
  };
};
