import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { WebSocket } from "ws";
import { buildApp, startServer } from "../src/app.ts";
import type { ServerConfig } from "../src/config.ts";
import { createRedisConnection } from "../src/redis.ts";
import {
  RoomCodeCollisionError,
  RoomService,
  type RoomState,
} from "../src/roomService.ts";
import { FakeRedisServer } from "./helpers/fakeRedisServer.ts";

function makeTestConfig(
  redisUrl: string,
  overrides: Partial<ServerConfig> = {},
): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    redisUrl,
    redisRequired: true,
    redisConnectTimeoutMs: 1000,
    roomTtlSeconds: 60,
    ...overrides,
  };
}

async function getUnusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const address = srv.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function withTestRedis(
  fn: (redisUrl: string, fakeServer: FakeRedisServer | null) => Promise<void>,
): Promise<void> {
  if (process.env.TEST_REDIS_URL) {
    await fn(process.env.TEST_REDIS_URL, null);
    return;
  }
  const fake = new FakeRedisServer();
  const url = await fake.start();
  try {
    await fn(url, fake);
  } finally {
    await fake.stop();
  }
}

test("startup fails with a clear error when Redis is required but unavailable", async () => {
  const closedPort = await getUnusedPort();
  const config = makeTestConfig(`redis://127.0.0.1:${closedPort}`, {
    redisRequired: true,
    redisConnectTimeoutMs: 400,
  });

  await assert.rejects(
    () => startServer(config),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Failed to connect to required Redis/);
      return true;
    },
  );
});

test("/health reports ok and /ready reports 503 when Redis is unavailable", async () => {
  const fake = new FakeRedisServer();
  const redisUrl = await fake.start();
  const config = makeTestConfig(redisUrl);
  const started = await startServer(config);

  try {
    const healthUp = await started.app.inject({ method: "GET", url: "/health" });
    assert.equal(healthUp.statusCode, 200);
    assert.equal(healthUp.json().status, "ok");

    const readyUp = await started.app.inject({ method: "GET", url: "/ready" });
    assert.equal(readyUp.statusCode, 200);
    assert.deepEqual(readyUp.json(), { status: "ready", redis: "connected" });

    await started.redisHandle.disconnect();
    await fake.stop();

    const healthDown = await started.app.inject({ method: "GET", url: "/health" });
    assert.equal(healthDown.statusCode, 200);
    assert.equal(healthDown.json().status, "ok");

    const readyDown = await started.app.inject({ method: "GET", url: "/ready" });
    assert.equal(readyDown.statusCode, 503);
    assert.equal(readyDown.json().status, "not_ready");
    assert.equal(readyDown.json().redis, "unavailable");
  } finally {
    await started.stop();
  }
});

test("room create, join, invalid code rejection, and leave store host and member roles in Redis", async () => {
  await withTestRedis(async (redisUrl) => {
    const config = makeTestConfig(redisUrl);
    const started = await startServer(config);

    try {
      const createRes = await started.app.inject({
        method: "POST",
        url: "/rooms",
        payload: { hostId: "host-alice" },
      });
      assert.equal(createRes.statusCode, 201);
      const created = createRes.json() as RoomState;
      assert.match(created.code, /^[A-Z0-9]{6}$/);
      assert.equal(created.hostId, "host-alice");
      assert.deepEqual(created.members, [{ id: "host-alice", role: "host" }]);

      const invalidJoin = await started.app.inject({
        method: "POST",
        url: "/rooms/BAD999/join",
        payload: { userId: "viewer-bob" },
      });
      assert.equal(invalidJoin.statusCode, 404);
      assert.equal(invalidJoin.json().code, "ROOM_NOT_FOUND");

      const joinRes = await started.app.inject({
        method: "POST",
        url: `/rooms/${created.code.toLowerCase()}/join`,
        payload: { userId: "viewer-bob" },
      });
      assert.equal(joinRes.statusCode, 200);
      const joined = joinRes.json() as RoomState;
      assert.equal(joined.code, created.code);
      assert.deepEqual(joined.members, [
        { id: "host-alice", role: "host" },
        { id: "viewer-bob", role: "viewer" },
      ]);

      const storedHash = await started.redisHandle.client.hGetAll(
        `room:${created.code}`,
      );
      assert.equal(storedHash.hostId, "host-alice");
      assert.equal(storedHash["member:host-alice"], "host");
      assert.equal(storedHash["member:viewer-bob"], "viewer");

      const viewerLeave = await started.app.inject({
        method: "POST",
        url: `/rooms/${created.code}/leave`,
        payload: { userId: "viewer-bob" },
      });
      assert.equal(viewerLeave.statusCode, 200);
      assert.equal(viewerLeave.json().closed, false);
      assert.deepEqual(viewerLeave.json().room.members, [
        { id: "host-alice", role: "host" },
      ]);

      const missingMemberLeave = await started.app.inject({
        method: "POST",
        url: `/rooms/${created.code}/leave`,
        payload: { userId: "viewer-bob" },
      });
      assert.equal(missingMemberLeave.statusCode, 404);
      assert.equal(missingMemberLeave.json().code, "MEMBER_NOT_FOUND");

      const hostLeave = await started.app.inject({
        method: "POST",
        url: `/rooms/${created.code}/leave`,
        payload: { userId: "host-alice" },
      });
      assert.equal(hostLeave.statusCode, 200);
      assert.equal(hostLeave.json().closed, true);

      const getAfterHostLeave = await started.app.inject({
        method: "GET",
        url: `/rooms/${created.code}`,
      });
      assert.equal(getAfterHostLeave.statusCode, 404);
    } finally {
      await started.stop();
    }
  });
});

test("code collision triggers retry and generates another code", async () => {
  await withTestRedis(async (redisUrl) => {
    const config = makeTestConfig(redisUrl);
    const redisHandle = createRedisConnection(redisUrl, 1000);
    await redisHandle.connect();

    const candidates = ["ABC234", "ABC234", "XYZ789"];
    let cursor = 0;
    const roomService = new RoomService(redisHandle.client, {
      ttlSeconds: 60,
      maxCodeAttempts: 5,
      generateCode: () => candidates[cursor++] ?? "FALLBK",
    });

    const app = buildApp({
      config,
      redis: redisHandle.client,
      getLastRedisError: redisHandle.getLastError,
      roomService,
      logger: false,
    });

    try {
      const first = await app.inject({
        method: "POST",
        url: "/rooms",
        payload: { hostId: "host-1" },
      });
      assert.equal(first.statusCode, 201);
      assert.equal(first.json().code, "ABC234");

      const second = await app.inject({
        method: "POST",
        url: "/rooms",
        payload: { hostId: "host-2" },
      });
      assert.equal(second.statusCode, 201);
      assert.equal(second.json().code, "XYZ789");

      const exhaustedService = new RoomService(redisHandle.client, {
        ttlSeconds: 60,
        maxCodeAttempts: 2,
        generateCode: () => "ABC234",
      });
      await assert.rejects(
        () => exhaustedService.createRoom("host-3"),
        RoomCodeCollisionError,
      );
    } finally {
      await app.close();
      await redisHandle.disconnect();
    }
  });
});

test("room data expires in Redis after its TTL elapses", async () => {
  await withTestRedis(async (redisUrl) => {
    const config = makeTestConfig(redisUrl, { roomTtlSeconds: 1 });
    const started = await startServer(config);

    try {
      const createRes = await started.app.inject({
        method: "POST",
        url: "/rooms",
        payload: { hostId: "host-ttl" },
      });
      assert.equal(createRes.statusCode, 201);
      const { code } = createRes.json() as RoomState;

      const ttlBefore = await started.redisHandle.client.ttl(`room:${code}`);
      assert.ok(ttlBefore >= 1);

      await new Promise((resolve) => setTimeout(resolve, 1150));

      const joinAfterExpiry = await started.app.inject({
        method: "POST",
        url: `/rooms/${code}/join`,
        payload: { userId: "late-viewer" },
      });
      assert.equal(joinAfterExpiry.statusCode, 404);
      assert.equal(joinAfterExpiry.json().code, "ROOM_NOT_FOUND");
    } finally {
      await started.stop();
    }
  });
});

test("WebSocket /ws supports create_room, join_room, and leave_room events", async () => {
  await withTestRedis(async (redisUrl) => {
    const config = makeTestConfig(redisUrl);
    const started = await startServer(config);
    const wsUrl = started.address.replace(/^http/, "ws") + "/ws";

    const hostWs = new WebSocket(wsUrl);
    const viewerWs = new WebSocket(wsUrl);

    const nextMessage = (socket: WebSocket): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        socket.once("message", (data) => {
          resolve(JSON.parse(data.toString()) as Record<string, unknown>);
        });
        socket.once("error", reject);
      });

    try {
      await Promise.all([
        new Promise<void>((resolve) => hostWs.once("open", resolve)),
        new Promise<void>((resolve) => viewerWs.once("open", resolve)),
      ]);

      const hostCreatedPromise = nextMessage(hostWs);
      hostWs.send(JSON.stringify({ type: "create_room", hostId: "ws-host" }));
      const createdMsg = await hostCreatedPromise;
      assert.equal(createdMsg.type, "room_created");
      const createdRoom = createdMsg.room as RoomState;
      assert.match(createdRoom.code, /^[A-Z0-9]{6}$/);

      const viewerJoinedPromise = nextMessage(viewerWs);
      const hostBroadcastPromise = nextMessage(hostWs);
      viewerWs.send(
        JSON.stringify({
          type: "join_room",
          code: createdRoom.code,
          userId: "ws-viewer",
        }),
      );
      const joinedMsg = await viewerJoinedPromise;
      const broadcastMsg = await hostBroadcastPromise;
      assert.equal(joinedMsg.type, "room_joined");
      assert.equal(broadcastMsg.type, "member_joined");

      const viewerLeftPromise = nextMessage(viewerWs);
      viewerWs.send(
        JSON.stringify({
          type: "leave_room",
          code: createdRoom.code,
          userId: "ws-viewer",
        }),
      );
      const leftMsg = await viewerLeftPromise;
      assert.equal(leftMsg.type, "room_left");
      assert.equal(leftMsg.closed, false);
    } finally {
      hostWs.close();
      viewerWs.close();
      await started.stop();
    }
  });
});
