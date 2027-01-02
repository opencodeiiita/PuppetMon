import Fastify, { type FastifyInstance } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import {
  loadDefaultActionRegistry,
  type ActionRegistry,
} from "./actionRegistry.ts";
import {
  DEFAULT_MAX_WS_PAYLOAD_BYTES,
  type ServerConfig,
} from "./config.ts";
import {
  checkRedisReady,
  createRedisConnection,
  type RedisClient,
  type RedisConnectionHandle,
} from "./redis.ts";
import {
  ActionThrottleError,
  RoomInteractionService,
} from "./roomInteractionService.ts";
import {
  NotRoomMemberError,
  RoomService,
  RoomServiceError,
  RoomValidationError,
  type RoomState,
} from "./roomService.ts";

export interface BuildAppOptions {
  config: ServerConfig;
  redis: RedisClient | null;
  getLastRedisError?: () => string | null;
  roomService?: RoomService;
  actionRegistry?: ActionRegistry;
  roomInteractionService?: RoomInteractionService;
  logger?: boolean;
}

interface CreateRoomBody {
  hostId?: unknown;
}

interface JoinOrLeaveBody {
  userId?: unknown;
}

interface CodeParams {
  code: string;
}

type WsIncomingMessage =
  | { type: "create_room"; hostId?: unknown }
  | { type: "join_room"; code?: unknown; userId?: unknown }
  | { type: "leave_room"; code?: unknown; userId?: unknown }
  | {
      type: "chat:send";
      code?: unknown;
      roomCode?: unknown;
      userId?: unknown;
      message?: unknown;
      text?: unknown;
    }
  | {
      type: "poll:create";
      code?: unknown;
      roomCode?: unknown;
      userId?: unknown;
      question?: unknown;
      options?: unknown;
    }
  | {
      type: "poll:vote";
      code?: unknown;
      roomCode?: unknown;
      userId?: unknown;
      pollId?: unknown;
      optionIndex?: unknown;
    }
  | ({
      type: "action:request";
      code?: unknown;
      roomCode?: unknown;
      userId?: unknown;
      actionId?: unknown;
    } & Record<string, unknown>);

function sendWsJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(
  roomSockets: Map<string, Set<WebSocket>>,
  code: string,
  sender: WebSocket | null,
  payload: unknown,
): void {
  const sockets = roomSockets.get(code);
  if (!sockets) {
    return;
  }
  for (const client of sockets) {
    if (client !== sender) {
      sendWsJson(client, payload);
    }
  }
}

function addSocketToRoom(
  roomSockets: Map<string, Set<WebSocket>>,
  socketRooms: Map<WebSocket, Set<string>>,
  socketMembers: Map<WebSocket, Map<string, string>>,
  socket: WebSocket,
  code: string,
  userId: string,
): void {
  let members = roomSockets.get(code);
  if (!members) {
    members = new Set();
    roomSockets.set(code, members);
  }
  members.add(socket);

  let joined = socketRooms.get(socket);
  if (!joined) {
    joined = new Set();
    socketRooms.set(socket, joined);
  }
  joined.add(code);

  let identities = socketMembers.get(socket);
  if (!identities) {
    identities = new Map();
    socketMembers.set(socket, identities);
  }
  identities.set(code, userId);
}

function removeSocketFromRoom(
  roomSockets: Map<string, Set<WebSocket>>,
  socketRooms: Map<WebSocket, Set<string>>,
  socketMembers: Map<WebSocket, Map<string, string>>,
  socket: WebSocket,
  code: string,
): void {
  const members = roomSockets.get(code);
  if (members) {
    members.delete(socket);
    if (members.size === 0) {
      roomSockets.delete(code);
    }
  }
  socketRooms.get(socket)?.delete(code);
  socketMembers.get(socket)?.delete(code);
}

function clearClosedRoomSockets(
  roomSockets: Map<string, Set<WebSocket>>,
  socketRooms: Map<WebSocket, Set<string>>,
  socketMembers: Map<WebSocket, Map<string, string>>,
  code: string,
): void {
  const sockets = roomSockets.get(code);
  if (sockets) {
    for (const client of sockets) {
      socketRooms.get(client)?.delete(code);
      socketMembers.get(client)?.delete(code);
    }
  }
  roomSockets.delete(code);
}

function resolveSocketMember(
  socketMembers: Map<WebSocket, Map<string, string>>,
  socket: WebSocket,
  rawCode: unknown,
  rawUserId: unknown,
): { code: string; userId: string } {
  if (typeof rawCode !== "string" || rawCode.trim() === "") {
    throw new RoomValidationError("Room code must be a 6-character string");
  }
  const normalizedCode = rawCode.trim().toUpperCase();
  const boundUserId = socketMembers.get(socket)?.get(normalizedCode);

  if (!boundUserId) {
    const label =
      typeof rawUserId === "string" && rawUserId.trim()
        ? rawUserId.trim()
        : "unknown";
    throw new NotRoomMemberError(normalizedCode, label);
  }

  if (rawUserId !== undefined) {
    if (typeof rawUserId !== "string" || rawUserId.trim() === "") {
      throw new RoomValidationError("userId must be a non-empty string");
    }
    if (rawUserId.trim() !== boundUserId) {
      throw new NotRoomMemberError(normalizedCode, rawUserId.trim());
    }
  }

  return { code: normalizedCode, userId: boundUserId };
}

function toErrorPayload(err: unknown): {
  statusCode: number;
  code: string;
  error: string;
  retryAfterMs?: number;
} {
  if (err instanceof ActionThrottleError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      error: err.message,
      retryAfterMs: err.retryAfterMs,
    };
  }
  if (err instanceof RoomServiceError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      error: err.message,
    };
  }
  const message = err instanceof Error ? err.message : "Internal server error";
  return {
    statusCode: 500,
    code: "INTERNAL_ERROR",
    error: message,
  };
}

/** Builds the Fastify server with health, readiness, room REST endpoints, and `/ws`. */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { config, redis, getLastRedisError } = options;

  const app = Fastify({
    logger:
      options.logger ??
      (process.env.NODE_ENV === "test" ? false : { level: config.logLevel }),
  });

  const roomService =
    options.roomService ??
    (redis
      ? new RoomService(redis, { ttlSeconds: config.roomTtlSeconds })
      : null);

  const actionRegistry = options.actionRegistry ?? loadDefaultActionRegistry();

  const roomInteractionService =
    options.roomInteractionService ??
    (redis && roomService
      ? new RoomInteractionService(redis, roomService, actionRegistry, {
          roomTtlSeconds: config.roomTtlSeconds,
          maxChatMessageLength: config.maxChatMessageLength,
          maxPollQuestionLength: config.maxPollQuestionLength,
          maxPollOptionLength: config.maxPollOptionLength,
          actionRateLimitMax: config.actionRateLimitMax,
          actionRateLimitWindowSeconds: config.actionRateLimitWindowSeconds,
        })
      : null);

  const maxWsPayloadBytes =
    config.maxWsPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES;

  async function requireRoomService(): Promise<RoomService> {
    if (!roomService) {
      throw new RoomServiceError(
        "Redis is unavailable",
        503,
        "REDIS_UNAVAILABLE",
      );
    }
    const readiness = await checkRedisReady(redis, getLastRedisError?.());
    if (!readiness.ready) {
      throw new RoomServiceError(
        readiness.error ?? "Redis is unavailable",
        503,
        "REDIS_UNAVAILABLE",
      );
    }
    return roomService;
  }

  async function requireInteractionService(): Promise<RoomInteractionService> {
    await requireRoomService();
    if (!roomInteractionService) {
      throw new RoomServiceError(
        "Redis is unavailable",
        503,
        "REDIS_UNAVAILABLE",
      );
    }
    return roomInteractionService;
  }

  app.get("/health", async () => {
    return {
      status: "ok",
      service: "@puppet-mon/server",
      uptimeSeconds: Math.round(process.uptime()),
    };
  });

  app.get("/ready", async (_request, reply) => {
    const readiness = await checkRedisReady(redis, getLastRedisError?.());
    if (readiness.ready) {
      return reply.code(200).send({
        status: "ready",
        redis: "connected",
      });
    }

    if (!config.redisRequired) {
      return reply.code(200).send({
        status: "ready",
        redis: "optional_unavailable",
        error: readiness.error,
      });
    }

    return reply.code(503).send({
      status: "not_ready",
      redis: "unavailable",
      error: readiness.error,
    });
  });

  app.post<{ Body: CreateRoomBody }>("/rooms", async (request, reply) => {
    const service = await requireRoomService();
    const room = await service.createRoom(request.body?.hostId as string);
    return reply.code(201).send(room);
  });

  app.get<{ Params: CodeParams }>("/rooms/:code", async (request) => {
    const service = await requireRoomService();
    return service.getRoom(request.params.code);
  });

  app.post<{ Params: CodeParams; Body: JoinOrLeaveBody }>(
    "/rooms/:code/join",
    async (request) => {
      const service = await requireRoomService();
      return service.joinRoom(
        request.params.code,
        request.body?.userId as string,
      );
    },
  );

  app.post<{ Params: CodeParams; Body: JoinOrLeaveBody }>(
    "/rooms/:code/leave",
    async (request) => {
      const service = await requireRoomService();
      const result = await service.leaveRoom(
        request.params.code,
        request.body?.userId as string,
      );
      if (result.closed) {
        notifyRoomClosed(result.code);
      }
      return result;
    },
  );

  app.setErrorHandler((err, _request, reply) => {
    const payload = toErrorPayload(err);
    return reply.code(payload.statusCode).send({
      error: payload.error,
      code: payload.code,
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  const roomSockets = new Map<string, Set<WebSocket>>();
  const socketRooms = new Map<WebSocket, Set<string>>();
  const socketMembers = new Map<WebSocket, Map<string, string>>();

  function notifyRoomClosed(code: string): void {
    broadcastToRoom(roomSockets, code, null, { type: "room_closed", code });
    clearClosedRoomSockets(roomSockets, socketRooms, socketMembers, code);
  }

  app.server.on("upgrade", (request, socket, head) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname !== "/ws") {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  function getRawByteLength(data: unknown): number {
    if (Buffer.isBuffer(data)) {
      return data.byteLength;
    }
    if (Array.isArray(data)) {
      return data.reduce(
        (sum, chunk) => sum + (Buffer.isBuffer(chunk) ? chunk.byteLength : 0),
        0,
      );
    }
    if (data instanceof ArrayBuffer) {
      return data.byteLength;
    }
    return Buffer.byteLength(String(data), "utf8");
  }

  wss.on("connection", (ws: WebSocket) => {
    ws.on("message", async (rawData) => {
      if (getRawByteLength(rawData) > maxWsPayloadBytes) {
        sendWsJson(ws, {
          type: "error",
          code: "PAYLOAD_TOO_LARGE",
          message: `WebSocket payload exceeds maximum size of ${maxWsPayloadBytes} bytes`,
        });
        return;
      }
      const rawText = rawData.toString();

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        sendWsJson(ws, {
          type: "error",
          code: "INVALID_JSON",
          message: "WebSocket payload must be valid JSON",
        });
        return;
      }

      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        sendWsJson(ws, {
          type: "error",
          code: "INVALID_INPUT",
          message: "WebSocket payload must be a JSON object",
        });
        return;
      }

      const message = parsed as WsIncomingMessage;

      try {
        const service = await requireRoomService();

        if (message.type === "create_room") {
          const room: RoomState = await service.createRoom(
            message.hostId as string,
          );
          addSocketToRoom(
            roomSockets,
            socketRooms,
            socketMembers,
            ws,
            room.code,
            room.hostId,
          );
          sendWsJson(ws, { type: "room_created", room });
          return;
        }

        if (message.type === "join_room") {
          const room = await service.joinRoom(
            message.code as string,
            message.userId as string,
          );
          const joinedUserId = String(message.userId).trim();
          addSocketToRoom(
            roomSockets,
            socketRooms,
            socketMembers,
            ws,
            room.code,
            joinedUserId,
          );
          sendWsJson(ws, { type: "room_joined", room });
          broadcastToRoom(roomSockets, room.code, ws, {
            type: "member_joined",
            code: room.code,
            userId: joinedUserId,
            room,
          });
          return;
        }

        if (message.type === "leave_room") {
          const result = await service.leaveRoom(
            message.code as string,
            message.userId as string,
          );
          removeSocketFromRoom(
            roomSockets,
            socketRooms,
            socketMembers,
            ws,
            result.code,
          );
          sendWsJson(ws, {
            type: "room_left",
            code: result.code,
            leftUserId: result.leftUserId,
            closed: result.closed,
            room: result.room,
          });
          if (result.closed) {
            notifyRoomClosed(result.code);
          } else {
            broadcastToRoom(roomSockets, result.code, ws, {
              type: "member_left",
              code: result.code,
              leftUserId: result.leftUserId,
              room: result.room,
            });
          }
          return;
        }

        if (message.type === "chat:send") {
          const interactions = await requireInteractionService();
          const { code, userId } = resolveSocketMember(
            socketMembers,
            ws,
            message.code ?? message.roomCode,
            message.userId,
          );
          const chatMessage = await interactions.sendChat(
            code,
            userId,
            message.message ?? message.text,
          );
          broadcastToRoom(roomSockets, code, null, {
            type: "chat:message",
            code,
            message: chatMessage,
          });
          return;
        }

        if (message.type === "poll:create") {
          const interactions = await requireInteractionService();
          const { code, userId } = resolveSocketMember(
            socketMembers,
            ws,
            message.code ?? message.roomCode,
            message.userId,
          );
          const poll = await interactions.createPoll(
            code,
            userId,
            message.question,
            message.options,
          );
          broadcastToRoom(roomSockets, code, null, {
            type: "poll:created",
            code,
            poll,
          });
          return;
        }

        if (message.type === "poll:vote") {
          const interactions = await requireInteractionService();
          const { code, userId } = resolveSocketMember(
            socketMembers,
            ws,
            message.code ?? message.roomCode,
            message.userId,
          );
          const result = await interactions.votePoll(
            code,
            userId,
            message.pollId,
            message.optionIndex,
          );
          broadcastToRoom(roomSockets, code, null, {
            type: "poll:updated",
            code,
            poll: result.poll,
            vote: result.vote,
          });
          return;
        }

        if (message.type === "action:request") {
          const interactions = await requireInteractionService();
          const rawRoomCode =
            "roomCode" in message && message.roomCode !== undefined
              ? message.roomCode
              : message.code;
          const { code, userId } = resolveSocketMember(
            socketMembers,
            ws,
            rawRoomCode,
            message.userId,
          );
          const accepted = await interactions.requestAction(
            code,
            userId,
            message,
          );
          broadcastToRoom(roomSockets, code, null, {
            type: "action:accepted",
            code,
            requestId: accepted.requestId,
            userId: accepted.userId,
            action: accepted.action,
            cooldownMs: accepted.cooldownMs,
            rateLimit: accepted.rateLimit,
            createdAt: accepted.createdAt,
          });
          return;
        }

        sendWsJson(ws, {
          type: "error",
          code: "UNKNOWN_EVENT",
          message: "Unsupported WebSocket event type",
        });
      } catch (err) {
        const payload = toErrorPayload(err);
        sendWsJson(ws, {
          type: "error",
          code: payload.code,
          message: payload.error,
          ...(payload.retryAfterMs !== undefined
            ? { retryAfterMs: payload.retryAfterMs }
            : {}),
        });
      }
    });

    ws.on("close", () => {
      const joined = socketRooms.get(ws);
      if (joined) {
        for (const code of joined) {
          const members = roomSockets.get(code);
          members?.delete(ws);
          if (members?.size === 0) {
            roomSockets.delete(code);
          }
        }
      }
      socketRooms.delete(ws);
      socketMembers.delete(ws);
    });
  });

  app.addHook("onClose", async () => {
    for (const client of wss.clients) {
      client.close();
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  });

  return app;
}

export interface StartedServer {
  app: FastifyInstance;
  address: string;
  redisHandle: RedisConnectionHandle;
  stop(): Promise<void>;
}

/** Connects to Redis (failing clearly if required and unavailable) and starts Fastify. */
export async function startServer(
  config: ServerConfig,
): Promise<StartedServer> {
  const redisHandle = createRedisConnection(
    config.redisUrl,
    config.redisConnectTimeoutMs,
  );

  let redisClient: RedisClient | null = redisHandle.client;
  try {
    await redisHandle.connect();
  } catch (err) {
    if (config.redisRequired) {
      throw err;
    }
    redisClient = null;
  }

  const app = buildApp({
    config,
    redis: redisClient,
    getLastRedisError: redisHandle.getLastError,
  });

  try {
    const address = await app.listen({
      host: config.host,
      port: config.port,
    });

    return {
      app,
      address,
      redisHandle,
      async stop(): Promise<void> {
        await app.close();
        await redisHandle.disconnect();
      },
    };
  } catch (err) {
    await app.close();
    await redisHandle.disconnect();
    throw err;
  }
}
