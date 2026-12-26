import Fastify, { type FastifyInstance } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import type { ServerConfig } from "./config.ts";
import {
  checkRedisReady,
  createRedisConnection,
  type RedisClient,
  type RedisConnectionHandle,
} from "./redis.ts";
import {
  RoomService,
  RoomServiceError,
  type RoomState,
} from "./roomService.ts";

export interface BuildAppOptions {
  config: ServerConfig;
  redis: RedisClient | null;
  getLastRedisError?: () => string | null;
  roomService?: RoomService;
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
  | { type: "leave_room"; code?: unknown; userId?: unknown };

function sendWsJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function broadcastToRoom(
  roomSockets: Map<string, Set<WebSocket>>,
  code: string,
  sender: WebSocket,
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
  socket: WebSocket,
  code: string,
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
}

function removeSocketFromRoom(
  roomSockets: Map<string, Set<WebSocket>>,
  socketRooms: Map<WebSocket, Set<string>>,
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
}

function toErrorPayload(err: unknown): {
  statusCode: number;
  code: string;
  error: string;
} {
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
      return service.leaveRoom(
        request.params.code,
        request.body?.userId as string,
      );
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

  wss.on("connection", (ws: WebSocket) => {
    ws.on("message", async (rawData) => {
      let message: WsIncomingMessage;
      try {
        message = JSON.parse(rawData.toString()) as WsIncomingMessage;
      } catch {
        sendWsJson(ws, {
          type: "error",
          code: "INVALID_JSON",
          message: "WebSocket payload must be valid JSON",
        });
        return;
      }

      try {
        const service = await requireRoomService();

        if (message.type === "create_room") {
          const room: RoomState = await service.createRoom(
            message.hostId as string,
          );
          addSocketToRoom(roomSockets, socketRooms, ws, room.code);
          sendWsJson(ws, { type: "room_created", room });
          return;
        }

        if (message.type === "join_room") {
          const room = await service.joinRoom(
            message.code as string,
            message.userId as string,
          );
          addSocketToRoom(roomSockets, socketRooms, ws, room.code);
          sendWsJson(ws, { type: "room_joined", room });
          broadcastToRoom(roomSockets, room.code, ws, {
            type: "member_joined",
            code: room.code,
            userId: message.userId,
            room,
          });
          return;
        }

        if (message.type === "leave_room") {
          const result = await service.leaveRoom(
            message.code as string,
            message.userId as string,
          );
          removeSocketFromRoom(roomSockets, socketRooms, ws, result.code);
          sendWsJson(ws, {
            type: "room_left",
            code: result.code,
            leftUserId: result.leftUserId,
            closed: result.closed,
            room: result.room,
          });
          if (result.closed) {
            broadcastToRoom(roomSockets, result.code, ws, {
              type: "room_closed",
              code: result.code,
            });
            roomSockets.delete(result.code);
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
      async stop() {
        await app.close();
        await redisHandle.disconnect();
      },
    };
  } catch (err) {
    await app.close().catch(() => undefined);
    await redisHandle.disconnect().catch(() => undefined);
    throw err;
  }
}
