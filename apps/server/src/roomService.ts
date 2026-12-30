import { randomInt, randomUUID } from "node:crypto";
import {
  loadDefaultActionRegistry,
  type ActionRegistry,
} from "./actionRegistry.ts";
import type { RedisClient } from "./redis.ts";

export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_LENGTH = 6;
export const DEFAULT_MAX_CODE_ATTEMPTS = 10;
export const MAX_CHAT_MESSAGE_LENGTH = 500;
export const MAX_POLL_QUESTION_LENGTH = 200;
export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 6;
export const MAX_POLL_OPTION_LENGTH = 80;
export const DEFAULT_ACTION_RATE_LIMIT_MAX = 5;
export const DEFAULT_ACTION_RATE_LIMIT_WINDOW_SECONDS = 10;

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

export interface ChatMessage {
  id: string;
  code: string;
  userId: string;
  text: string;
  createdAt: string;
}

export interface PollState {
  id: string;
  code: string;
  createdBy: string;
  question: string;
  options: string[];
  counts: number[];
  totalVotes: number;
  createdAt: string;
}

interface StoredPollRecord {
  id: string;
  code: string;
  createdBy: string;
  question: string;
  options: string[];
  createdAt: string;
}

export interface CrowdActionReceipt {
  id: string;
  code: string;
  userId: string;
  actionId: string;
  label: string;
  operationType: string;
  duration: number;
  cooldown: number;
  requestedAt: string;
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

export class NotRoomMemberError extends RoomServiceError {
  constructor(roomCode: string, userId: string) {
    super(
      `User "${userId}" is not a member of room "${roomCode}"`,
      403,
      "NOT_ROOM_MEMBER",
    );
  }
}

export class PollNotFoundError extends RoomServiceError {
  constructor(roomCode: string, pollId: string) {
    super(
      `Poll "${pollId}" was not found in room "${roomCode}"`,
      404,
      "POLL_NOT_FOUND",
    );
  }
}

export class PollVoteConflictError extends RoomServiceError {
  constructor(pollId: string, userId: string) {
    super(
      `User "${userId}" has already voted in poll "${pollId}"`,
      409,
      "ALREADY_VOTED",
    );
  }
}

export class UnknownActionError extends RoomServiceError {
  constructor(actionId: string) {
    super(
      `Action "${actionId}" is not in the approved server registry`,
      400,
      "UNKNOWN_ACTION",
    );
  }
}

export class ActionRateLimitError extends RoomServiceError {
  readonly retryAfterSeconds: number;

  constructor(limit: number, windowSeconds: number, retryAfterSeconds: number) {
    super(
      `Action rate limit exceeded (max ${limit} per ${windowSeconds}s; retry in ${retryAfterSeconds}s)`,
      429,
      "RATE_LIMITED",
    );
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class ActionCooldownError extends RoomServiceError {
  readonly retryAfterSeconds: number;

  constructor(actionId: string, retryAfterSeconds: number) {
    super(
      `Action "${actionId}" is on cooldown (retry in ${retryAfterSeconds}s)`,
      429,
      "COOLDOWN_ACTIVE",
    );
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface RoomServiceOptions {
  ttlSeconds: number;
  maxCodeAttempts?: number;
  generateCode?: () => string;
  actionRegistry?: ActionRegistry;
  actionRateLimitMax?: number;
  actionRateLimitWindowSeconds?: number;
}

function roomKey(code: string): string {
  return `room:${code}`;
}

function lockKey(code: string): string {
  return `room:lock:${code}`;
}

function roomPollsKey(code: string): string {
  return `room:polls:${code}`;
}

function pollVoteLockKey(code: string, pollId: string, userId: string): string {
  return `room:poll_vote:${code}:${pollId}:${userId}`;
}

function pollOptionCountKey(code: string, pollId: string, optionIndex: number): string {
  return `room:poll_count:${code}:${pollId}:${optionIndex}`;
}

function actionRateLimitKey(code: string, userId: string): string {
  return `room:rate:action:${code}:${userId}`;
}

function actionCooldownKey(code: string, actionId: string): string {
  return `room:cooldown:action:${code}:${actionId}`;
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
  private readonly actionRegistry: ActionRegistry;
  private readonly actionRateLimitMax: number;
  private readonly actionRateLimitWindowSeconds: number;

  constructor(redis: RedisClient, options: RoomServiceOptions) {
    this.redis = redis;
    this.ttlSeconds = options.ttlSeconds;
    this.maxCodeAttempts = options.maxCodeAttempts ?? DEFAULT_MAX_CODE_ATTEMPTS;
    this.codeGenerator = options.generateCode ?? generateRoomCode;
    this.actionRegistry = options.actionRegistry ?? loadDefaultActionRegistry();
    this.actionRateLimitMax =
      options.actionRateLimitMax ?? DEFAULT_ACTION_RATE_LIMIT_MAX;
    this.actionRateLimitWindowSeconds =
      options.actionRateLimitWindowSeconds ??
      DEFAULT_ACTION_RATE_LIMIT_WINDOW_SECONDS;
  }

  private async refreshExpiry(code: string): Promise<void> {
    await Promise.all([
      this.redis.expire(roomKey(code), this.ttlSeconds),
      this.redis.expire(lockKey(code), this.ttlSeconds),
    ]);
  }

  private async requireMember(code: string, userId: string): Promise<void> {
    const hash = await this.redis.hGetAll(roomKey(code));
    if (Object.keys(hash).length === 0 || !hash.hostId) {
      throw new RoomNotFoundError(code);
    }
    if (!(memberField(userId) in hash)) {
      throw new NotRoomMemberError(code, userId);
    }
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

  /** Validates and creates a chat message from a current room member. */
  async sendChatMessage(
    rawCode: string,
    rawUserId: string,
    rawText: unknown,
  ): Promise<ChatMessage> {
    const code = normalizeRoomCode(rawCode);
    const userId = validateUserId(rawUserId, "userId");
    if (typeof rawText !== "string") {
      throw new RoomValidationError("Chat message text must be a string");
    }
    const text = rawText.trim();
    if (!text) {
      throw new RoomValidationError("Chat message text must not be empty");
    }
    if (text.length > MAX_CHAT_MESSAGE_LENGTH) {
      throw new RoomValidationError(
        `Chat message text must be at most ${MAX_CHAT_MESSAGE_LENGTH} characters`,
      );
    }

    await this.requireMember(code, userId);
    await this.refreshExpiry(code);

    return {
      id: randomUUID(),
      code,
      userId,
      text,
      createdAt: new Date().toISOString(),
    };
  }

  /** Validates and persists a room poll created by a current room member. */
  async createPoll(
    rawCode: string,
    rawUserId: string,
    rawQuestion: unknown,
    rawOptions: unknown,
  ): Promise<PollState> {
    const code = normalizeRoomCode(rawCode);
    const userId = validateUserId(rawUserId, "userId");

    if (typeof rawQuestion !== "string") {
      throw new RoomValidationError("Poll question must be a string");
    }
    const question = rawQuestion.trim();
    if (!question) {
      throw new RoomValidationError("Poll question must not be empty");
    }
    if (question.length > MAX_POLL_QUESTION_LENGTH) {
      throw new RoomValidationError(
        `Poll question must be at most ${MAX_POLL_QUESTION_LENGTH} characters`,
      );
    }

    if (!Array.isArray(rawOptions)) {
      throw new RoomValidationError("Poll options must be an array");
    }
    if (
      rawOptions.length < MIN_POLL_OPTIONS ||
      rawOptions.length > MAX_POLL_OPTIONS
    ) {
      throw new RoomValidationError(
        `Poll must have between ${MIN_POLL_OPTIONS} and ${MAX_POLL_OPTIONS} options`,
      );
    }

    const seen = new Set<string>();
    const options: string[] = [];
    for (const rawOption of rawOptions) {
      if (typeof rawOption !== "string") {
        throw new RoomValidationError("Each poll option must be a string");
      }
      const option = rawOption.trim();
      if (!option) {
        throw new RoomValidationError("Poll options must not be empty");
      }
      if (option.length > MAX_POLL_OPTION_LENGTH) {
        throw new RoomValidationError(
          `Poll option must be at most ${MAX_POLL_OPTION_LENGTH} characters`,
        );
      }
      const dedupeKey = option.toLowerCase();
      if (seen.has(dedupeKey)) {
        throw new RoomValidationError("Poll options must be unique");
      }
      seen.add(dedupeKey);
      options.push(option);
    }

    await this.requireMember(code, userId);

    const record: StoredPollRecord = {
      id: randomUUID(),
      code,
      createdBy: userId,
      question,
      options,
      createdAt: new Date().toISOString(),
    };

    await this.redis.hSet(roomPollsKey(code), {
      [record.id]: JSON.stringify(record),
    });
    await Promise.all([
      this.redis.expire(roomPollsKey(code), this.ttlSeconds),
      this.refreshExpiry(code),
    ]);

    return {
      ...record,
      counts: options.map(() => 0),
      totalVotes: 0,
    };
  }

  /** Atomically records a single vote for an active room poll from a room member. */
  async votePoll(
    rawCode: string,
    rawUserId: string,
    rawPollId: unknown,
    rawOptionIndex: unknown,
  ): Promise<PollState> {
    const code = normalizeRoomCode(rawCode);
    const userId = validateUserId(rawUserId, "userId");
    if (typeof rawPollId !== "string" || !rawPollId.trim()) {
      throw new RoomValidationError("pollId must be a non-empty string");
    }
    const pollId = rawPollId.trim();
    if (typeof rawOptionIndex !== "number" || !Number.isInteger(rawOptionIndex)) {
      throw new RoomValidationError("optionIndex must be an integer");
    }

    await this.requireMember(code, userId);

    const rawPoll = await this.redis.hGet(roomPollsKey(code), pollId);
    if (!rawPoll) {
      throw new PollNotFoundError(code, pollId);
    }

    const record = JSON.parse(rawPoll) as StoredPollRecord;
    if (rawOptionIndex < 0 || rawOptionIndex >= record.options.length) {
      throw new RoomValidationError(
        `optionIndex must be between 0 and ${record.options.length - 1}`,
      );
    }

    const voteClaimed = await this.redis.set(
      pollVoteLockKey(code, pollId, userId),
      String(rawOptionIndex),
      {
        condition: "NX",
        expiration: { type: "EX", value: this.ttlSeconds },
      },
    );
    if (voteClaimed !== "OK") {
      throw new PollVoteConflictError(pollId, userId);
    }

    const countKey = pollOptionCountKey(code, pollId, rawOptionIndex);
    await this.redis.incr(countKey);
    await Promise.all([
      this.redis.expire(countKey, this.ttlSeconds),
      this.redis.expire(roomPollsKey(code), this.ttlSeconds),
      this.refreshExpiry(code),
    ]);

    const rawCounts = await Promise.all(
      record.options.map((_option, idx) =>
        this.redis.get(pollOptionCountKey(code, pollId, idx)),
      ),
    );
    const counts = rawCounts.map((val) => (val ? Number(val) : 0));
    const totalVotes = counts.reduce((sum, n) => sum + n, 0);

    return {
      ...record,
      counts,
      totalVotes,
    };
  }

  /**
   * Resolves an allowlisted crowd action from the server registry and enforces
   * per-user rate limits and per-action cooldowns atomically in Redis.
   */
  async requestAction(
    rawCode: string,
    rawUserId: string,
    rawActionId: unknown,
  ): Promise<CrowdActionReceipt> {
    const code = normalizeRoomCode(rawCode);
    const userId = validateUserId(rawUserId, "userId");
    if (typeof rawActionId !== "string" || !rawActionId.trim()) {
      throw new RoomValidationError("actionId must be a non-empty string");
    }
    const actionId = rawActionId.trim();
    if (actionId.length > 64) {
      throw new RoomValidationError("actionId must be at most 64 characters");
    }

    await this.requireMember(code, userId);

    const approved = this.actionRegistry.get(actionId);
    if (!approved) {
      throw new UnknownActionError(actionId);
    }

    const rateKey = actionRateLimitKey(code, userId);
    const requestCount = await this.redis.incr(rateKey);
    if (requestCount === 1) {
      await this.redis.expire(rateKey, this.actionRateLimitWindowSeconds);
    } else {
      const existingTtl = await this.redis.ttl(rateKey);
      if (existingTtl === -1) {
        await this.redis.expire(rateKey, this.actionRateLimitWindowSeconds);
      }
    }

    if (requestCount > this.actionRateLimitMax) {
      const retryAfter = await this.redis.ttl(rateKey);
      throw new ActionRateLimitError(
        this.actionRateLimitMax,
        this.actionRateLimitWindowSeconds,
        Math.max(1, retryAfter),
      );
    }

    if (approved.cooldown > 0) {
      const cooldownKey = actionCooldownKey(code, approved.id);
      const acquired = await this.redis.set(cooldownKey, userId, {
        condition: "NX",
        expiration: { type: "EX", value: approved.cooldown },
      });
      if (acquired !== "OK") {
        const retryAfter = await this.redis.ttl(cooldownKey);
        throw new ActionCooldownError(approved.id, Math.max(1, retryAfter));
      }
    }

    await this.refreshExpiry(code);

    return {
      id: randomUUID(),
      code,
      userId,
      actionId: approved.id,
      label: approved.label,
      operationType: approved.operationType,
      duration: approved.duration,
      cooldown: approved.cooldown,
      requestedAt: new Date().toISOString(),
    };
  }
}
