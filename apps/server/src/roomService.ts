import { randomInt } from "node:crypto";
import type { RedisClient } from "./redis.ts";

export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_LENGTH = 6;
export const DEFAULT_MAX_CODE_ATTEMPTS = 10;

const MEMBER_FIELD_PREFIX = "member:";

export type RoomRole = "host" | "viewer";

export interface RoomMember {
  id: string;
  role: RoomRole;
}

export interface RoomState {
  code: string;
  hostId: string;
  createdAt: string;
  members: RoomMember[];
  expiresInSeconds: number;
}

export interface LeaveRoomResult {
  code: string;
  leftUserId: string;
  closed: boolean;
  room: RoomState | null;
}

export class RoomServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class RoomValidationError extends RoomServiceError {
  constructor(message: string) {
    super(message, 400, "INVALID_INPUT");
  }
}

export class RoomNotFoundError extends RoomServiceError {
  constructor(roomCode: string) {
    super(`Room "${roomCode}" does not exist or has expired`, 404, "ROOM_NOT_FOUND");
  }
}

export class MemberNotFoundError extends RoomServiceError {
  constructor(roomCode: string, userId: string) {
    super(
      `Member "${userId}" is not in room "${roomCode}"`,
      404,
      "MEMBER_NOT_FOUND",
    );
  }
}

export class RoomCodeCollisionError extends RoomServiceError {
  constructor(attempts: number) {
    super(
      `Unable to allocate a unique room code after ${attempts} attempts`,
      503,
      "ROOM_CODE_COLLISION",
    );
  }
}

export interface RoomServiceOptions {
  ttlSeconds: number;
  maxCodeAttempts?: number;
  generateCode?: () => string;
}

function roomKey(code: string): string {
  return `room:${code}`;
}

function lockKey(code: string): string {
  return `room:lock:${code}`;
}

function memberField(userId: string): string {
  return `${MEMBER_FIELD_PREFIX}${userId}`;
}

/** Generates a random 6-character alphanumeric room code avoiding ambiguous glyphs. */
export function generateRoomCode(): string {
  let code = "";
  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
    code += ROOM_CODE_ALPHABET[randomInt(0, ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

function validateUserId(rawUserId: unknown, label: string): string {
  if (typeof rawUserId !== "string") {
    throw new RoomValidationError(`${label} must be a non-empty string`);
  }
  const trimmed = rawUserId.trim();
  if (!trimmed) {
    throw new RoomValidationError(`${label} must not be empty`);
  }
  if (trimmed.length > 64) {
    throw new RoomValidationError(`${label} must be at most 64 characters`);
  }
  return trimmed;
}

function normalizeRoomCode(rawCode: unknown): string {
  if (typeof rawCode !== "string") {
    throw new RoomValidationError("Room code must be a 6-character string");
  }
  const normalized = rawCode.trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(normalized)) {
    throw new RoomNotFoundError(normalized || rawCode);
  }
  return normalized;
}

function parseRoomHash(
  code: string,
  hash: Record<string, string>,
  ttl: number,
): RoomState {
  const hostId = hash.hostId;
  const createdAt = hash.createdAt;
  if (!hostId || !createdAt) {
    throw new RoomNotFoundError(code);
  }

  const members: RoomMember[] = [];
  for (const [field, value] of Object.entries(hash)) {
    if (!field.startsWith(MEMBER_FIELD_PREFIX)) {
      continue;
    }
    const id = field.slice(MEMBER_FIELD_PREFIX.length);
    const role: RoomRole = value === "host" ? "host" : "viewer";
    members.push({ id, role });
  }

  members.sort((a, b) => {
    if (a.role !== b.role) {
      return a.role === "host" ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });

  return {
    code,
    hostId,
    createdAt,
    members,
    expiresInSeconds: ttl > 0 ? ttl : 0,
  };
}

/** Manages room creation, joining, leaving, collision retry, and Redis TTL storage. */
export class RoomService {
  private readonly redis: RedisClient;
  private readonly ttlSeconds: number;
  private readonly maxCodeAttempts: number;
  private readonly codeGenerator: () => string;

  constructor(redis: RedisClient, options: RoomServiceOptions) {
    this.redis = redis;
    this.ttlSeconds = options.ttlSeconds;
    this.maxCodeAttempts = options.maxCodeAttempts ?? DEFAULT_MAX_CODE_ATTEMPTS;
    this.codeGenerator = options.generateCode ?? generateRoomCode;
  }

  private async refreshExpiry(code: string): Promise<void> {
    await Promise.all([
      this.redis.expire(roomKey(code), this.ttlSeconds),
      this.redis.expire(lockKey(code), this.ttlSeconds),
    ]);
  }

  /** Creates a room with a unique 6-character code, retrying on code collisions. */
  async createRoom(rawHostId: string): Promise<RoomState> {
    const hostId = validateUserId(rawHostId, "hostId");
    const createdAt = new Date().toISOString();

    for (let attempt = 0; attempt < this.maxCodeAttempts; attempt += 1) {
      const candidate = this.codeGenerator().trim().toUpperCase();
      if (!/^[A-Z0-9]{6}$/.test(candidate)) {
        throw new Error(`Generated invalid room code "${candidate}"`);
      }

      const reserved = await this.redis.set(lockKey(candidate), hostId, {
        condition: "NX",
        expiration: { type: "EX", value: this.ttlSeconds },
      });

      if (reserved !== "OK") {
        continue;
      }

      await this.redis.hSet(roomKey(candidate), {
        hostId,
        createdAt,
        [memberField(hostId)]: "host",
      });
      await this.redis.expire(roomKey(candidate), this.ttlSeconds);

      return {
        code: candidate,
        hostId,
        createdAt,
        members: [{ id: hostId, role: "host" }],
        expiresInSeconds: this.ttlSeconds,
      };
    }

    throw new RoomCodeCollisionError(this.maxCodeAttempts);
  }

  /** Fetches the current state of an active room by its 6-character code. */
  async getRoom(rawCode: string): Promise<RoomState> {
    const code = normalizeRoomCode(rawCode);
    const hash = await this.redis.hGetAll(roomKey(code));
    if (Object.keys(hash).length === 0) {
      throw new RoomNotFoundError(code);
    }
    const ttl = await this.redis.ttl(roomKey(code));
    return parseRoomHash(code, hash, ttl);
  }

  /** Adds a member to an existing room and refreshes its Redis expiry. */
  async joinRoom(rawCode: string, rawUserId: string): Promise<RoomState> {
    const code = normalizeRoomCode(rawCode);
    const userId = validateUserId(rawUserId, "userId");

    const hash = await this.redis.hGetAll(roomKey(code));
    if (Object.keys(hash).length === 0 || !hash.hostId) {
      throw new RoomNotFoundError(code);
    }

    const role: RoomRole = userId === hash.hostId ? "host" : "viewer";
    const field = memberField(userId);
    if (hash[field] !== role) {
      await this.redis.hSet(roomKey(code), { [field]: role });
      hash[field] = role;
    }

    await this.refreshExpiry(code);
    return parseRoomHash(code, hash, this.ttlSeconds);
  }

  /** Removes a member from a room, or closes the room if the host leaves. */
  async leaveRoom(rawCode: string, rawUserId: string): Promise<LeaveRoomResult> {
    const code = normalizeRoomCode(rawCode);
    const userId = validateUserId(rawUserId, "userId");

    const hash = await this.redis.hGetAll(roomKey(code));
    if (Object.keys(hash).length === 0 || !hash.hostId) {
      throw new RoomNotFoundError(code);
    }

    const field = memberField(userId);
    if (!(field in hash)) {
      throw new MemberNotFoundError(code, userId);
    }

    if (userId === hash.hostId) {
      await this.redis.del([roomKey(code), lockKey(code)]);
      return {
        code,
        leftUserId: userId,
        closed: true,
        room: null,
      };
    }

    await this.redis.hDel(roomKey(code), field);
    delete hash[field];

    const remainingMembers = Object.keys(hash).some((key) =>
      key.startsWith(MEMBER_FIELD_PREFIX),
    );
    if (!remainingMembers) {
      await this.redis.del([roomKey(code), lockKey(code)]);
      return {
        code,
        leftUserId: userId,
        closed: true,
        room: null,
      };
    }

    await this.refreshExpiry(code);
    return {
      code,
      leftUserId: userId,
      closed: false,
      room: parseRoomHash(code, hash, this.ttlSeconds),
    };
  }
}
