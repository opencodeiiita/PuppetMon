import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import {
  createActionRegistry,
  loadDefaultActionRegistry,
  type ApprovedAction,
} from "../src/actionRegistry.ts";
import { buildApp, startServer } from "../src/app.ts";
import type { ServerConfig } from "../src/config.ts";
import { createRedisConnection } from "../src/redis.ts";
import type { RoomState } from "../src/roomService.ts";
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
    maxWsPayloadBytes: 4096,
    maxChatMessageLength: 500,
    maxPollQuestionLength: 200,
    maxPollOptionLength: 100,
    actionRateLimitMax: 5,
    actionRateLimitWindowSeconds: 60,
    ...overrides,
  };
}

async function withTestRedis(
  fn: (redisUrl: string) => Promise<void>,
): Promise<void> {
  if (process.env.TEST_REDIS_URL) {
    await fn(process.env.TEST_REDIS_URL);
    return;
  }
  const fake = new FakeRedisServer();
  const url = await fake.start();
  try {
    await fn(url);
  } finally {
    await fake.stop();
  }
}

class WsTestClient {
  readonly ws: WebSocket;
  private readonly queue: Record<string, unknown>[] = [];
  private readonly waiters: Array<(msg: Record<string, unknown>) => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(parsed);
      } else {
        this.queue.push(parsed);
      }
    });
  }

  static async connect(url: string): Promise<WsTestClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    return new WsTestClient(ws);
  }

  send(payload: unknown): void {
    this.ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
  }

  nextMessage(timeoutMs = 3000): Promise<Record<string, unknown>> {
    const queued = this.queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMessage);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
      }, timeoutMs);

      const onMessage = (msg: Record<string, unknown>) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMessage);
    });
  }

  async nextMessages(count: number): Promise<Record<string, unknown>[]> {
    const results: Record<string, unknown>[] = [];
    for (let i = 0; i < count; i += 1) {
      results.push(await this.nextMessage());
    }
    return results;
  }

  close(): void {
    this.ws.close();
  }
}

function makeAction(id: string, cooldownSeconds: number): ApprovedAction {
  return {
    id,
    label: id,
    description: `Test action ${id}`,
    cooldownSeconds,
    durationSeconds: 5,
    packName: "Test Pack",
    romSha256: "a".repeat(64),
  };
}

test("closing a room over HTTP notifies WebSocket viewers and clears their membership", async () => {
  await withTestRedis(async (redisUrl) => {
    const started = await startServer(makeTestConfig(redisUrl));
    const viewer = await WsTestClient.connect(started.address.replace(/^http/, "ws") + "/ws");

    try {
      const created = await started.app.inject({
        method: "POST",
        url: "/rooms",
        payload: { hostId: "host" },
      });
      assert.equal(created.statusCode, 201);
      const { code } = created.json<RoomState>();
      viewer.send({ type: "join_room", code, userId: "viewer" });
      assert.equal((await viewer.nextMessage()).type, "room_joined");

      const leave = await started.app.inject({
        method: "POST",
        url: `/rooms/${code}/leave`,
        payload: { userId: "host" },
      });
      assert.equal(leave.statusCode, 200);
      assert.equal(leave.json().closed, true);
      assert.deepEqual(await viewer.nextMessage(), { type: "room_closed", code });

      viewer.send({ type: "chat:send", code, message: "Still here?" });
      assert.equal((await viewer.nextMessage()).code, "NOT_ROOM_MEMBER");
    } finally {
      viewer.close();
      await started.stop();
    }
  });
});

test("two clients in the same room can exchange chat messages and create/vote in polls", async () => {
  await withTestRedis(async (redisUrl) => {
    const started = await startServer(makeTestConfig(redisUrl));
    const wsUrl = started.address.replace(/^http/, "ws") + "/ws";
    const host = await WsTestClient.connect(wsUrl);
    const viewer = await WsTestClient.connect(wsUrl);

    try {
      host.send({ type: "create_room", hostId: "host-alice" });
      const created = await host.nextMessage();
      assert.equal(created.type, "room_created");
      const room = created.room as RoomState;

      viewer.send({ type: "join_room", code: room.code, userId: "viewer-bob" });
      const joined = await viewer.nextMessage();
      assert.equal(joined.type, "room_joined");
      const memberJoined = await host.nextMessage();
      assert.equal(memberJoined.type, "member_joined");

      // Chat exchange: host -> room, viewer -> room
      host.send({
        type: "chat:send",
        code: room.code,
        message: "Welcome to the run!",
      });
      const [hostChat1, viewerChat1] = await Promise.all([
        host.nextMessage(),
        viewer.nextMessage(),
      ]);
      assert.equal(hostChat1.type, "chat:message");
      assert.equal(viewerChat1.type, "chat:message");
      assert.equal(
        (viewerChat1.message as Record<string, unknown>).userId,
        "host-alice",
      );
      assert.equal(
        (viewerChat1.message as Record<string, unknown>).text,
        "Welcome to the run!",
      );

      viewer.send({
        type: "chat:send",
        code: room.code,
        message: "Ready to chaos!",
      });
      const [hostChat2, viewerChat2] = await Promise.all([
        host.nextMessage(),
        viewer.nextMessage(),
      ]);
      assert.equal(hostChat2.type, "chat:message");
      assert.equal(viewerChat2.type, "chat:message");
      assert.equal(
        (hostChat2.message as Record<string, unknown>).userId,
        "viewer-bob",
      );

      // Poll creation & voting by both members
      host.send({
        type: "poll:create",
        code: room.code,
        question: "Next effect to trigger?",
        options: ["Invert D-Pad", "Random Blocks"],
      });
      const [hostPollMsg, viewerPollMsg] = await Promise.all([
        host.nextMessage(),
        viewer.nextMessage(),
      ]);
      assert.equal(hostPollMsg.type, "poll:created");
      assert.equal(viewerPollMsg.type, "poll:created");
      const poll = hostPollMsg.poll as Record<string, unknown>;
      const pollId = poll.id as string;
      assert.equal(poll.question, "Next effect to trigger?");
      assert.equal(poll.totalVotes, 0);

      viewer.send({
        type: "poll:vote",
        code: room.code,
        pollId,
        optionIndex: 1,
      });
      const [hostVote1, viewerVote1] = await Promise.all([
        host.nextMessage(),
        viewer.nextMessage(),
      ]);
      assert.equal(hostVote1.type, "poll:updated");
      assert.equal(viewerVote1.type, "poll:updated");
      assert.equal((hostVote1.poll as Record<string, unknown>).totalVotes, 1);

      host.send({
        type: "poll:vote",
        code: room.code,
        pollId,
        optionIndex: 0,
      });
      const [hostVote2, viewerVote2] = await Promise.all([
        host.nextMessage(),
        viewer.nextMessage(),
      ]);
      assert.equal(hostVote2.type, "poll:updated");
      assert.equal(viewerVote2.type, "poll:updated");
      const finalPoll = viewerVote2.poll as {
        totalVotes: number;
        options: Array<{ index: number; text: string; votes: number }>;
      };
      assert.equal(finalPoll.totalVotes, 2);
      assert.equal(finalPoll.options[0].votes, 1);
      assert.equal(finalPoll.options[1].votes, 1);

      // Duplicate vote by the same member is rejected
      viewer.send({
        type: "poll:vote",
        code: room.code,
        pollId,
        optionIndex: 0,
      });
      const dupVoteErr = await viewer.nextMessage();
      assert.equal(dupVoteErr.type, "error");
      assert.equal(dupVoteErr.code, "ALREADY_VOTED");
    } finally {
      host.close();
      viewer.close();
      await started.stop();
    }
  });
});

test("non-members, spoofed identities, and users who left are rejected across chat, polls, and actions", async () => {
  await withTestRedis(async (redisUrl) => {
    const started = await startServer(makeTestConfig(redisUrl));
    const wsUrl = started.address.replace(/^http/, "ws") + "/ws";
    const host = await WsTestClient.connect(wsUrl);
    const viewer = await WsTestClient.connect(wsUrl);
    const outsider = await WsTestClient.connect(wsUrl);

    try {
      host.send({ type: "create_room", hostId: "host-1" });
      const room = (await host.nextMessage()).room as RoomState;

      viewer.send({ type: "join_room", code: room.code, userId: "viewer-1" });
      await viewer.nextMessage();
      await host.nextMessage();

      host.send({
        type: "poll:create",
        code: room.code,
        question: "Go left or right?",
        options: ["Left", "Right"],
      });
      const poll = (await host.nextMessage()).poll as { id: string };
      await viewer.nextMessage();

      // Outsider never joined -> rejected on chat, poll create, poll vote, action request
      outsider.send({ type: "chat:send", code: room.code, message: "sneak in" });
      assert.equal((await outsider.nextMessage()).code, "NOT_ROOM_MEMBER");

      outsider.send({
        type: "poll:create",
        code: room.code,
        question: "Fake poll?",
        options: ["A", "B"],
      });
      assert.equal((await outsider.nextMessage()).code, "NOT_ROOM_MEMBER");

      outsider.send({
        type: "poll:vote",
        code: room.code,
        pollId: poll.id,
        optionIndex: 0,
      });
      assert.equal((await outsider.nextMessage()).code, "NOT_ROOM_MEMBER");

      outsider.send({
        type: "action:request",
        code: room.code,
        actionId: "invert-dpad",
      });
      assert.equal((await outsider.nextMessage()).code, "NOT_ROOM_MEMBER");

      // Viewer tries to spoof host's userId -> rejected
      viewer.send({
        type: "chat:send",
        code: room.code,
        userId: "host-1",
        message: "I am the host",
      });
      assert.equal((await viewer.nextMessage()).code, "NOT_ROOM_MEMBER");

      // Viewer leaves via REST (bypassing WS leave_room) -> live Redis membership check still rejects!
      const leaveRes = await started.app.inject({
        method: "POST",
        url: `/rooms/${room.code}/leave`,
        payload: { userId: "viewer-1" },
      });
      assert.equal(leaveRes.statusCode, 200);

      viewer.send({
        type: "chat:send",
        code: room.code,
        message: "Still here?",
      });
      assert.equal((await viewer.nextMessage()).code, "NOT_ROOM_MEMBER");

      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "invert-dpad",
      });
      assert.equal((await viewer.nextMessage()).code, "NOT_ROOM_MEMBER");
    } finally {
      host.close();
      viewer.close();
      outsider.close();
      await started.stop();
    }
  });
});

test("invalid and oversized chat and poll payloads are rejected with clear errors", async () => {
  await withTestRedis(async (redisUrl) => {
    const started = await startServer(
      makeTestConfig(redisUrl, {
        maxWsPayloadBytes: 1024,
        maxChatMessageLength: 100,
        maxPollQuestionLength: 80,
        maxPollOptionLength: 40,
      }),
    );
    const wsUrl = started.address.replace(/^http/, "ws") + "/ws";
    const host = await WsTestClient.connect(wsUrl);

    try {
      host.send({ type: "create_room", hostId: "host-val" });
      const room = (await host.nextMessage()).room as RoomState;

      // Empty chat message
      host.send({ type: "chat:send", code: room.code, message: "   " });
      assert.equal((await host.nextMessage()).code, "INVALID_INPUT");

      // Oversized chat message (> 100 chars)
      host.send({ type: "chat:send", code: room.code, message: "a".repeat(101) });
      assert.equal((await host.nextMessage()).code, "PAYLOAD_TOO_LARGE");

      // Oversized raw WS frame (> 1024 bytes)
      host.send({ type: "chat:send", code: room.code, message: "x".repeat(2000) });
      assert.equal((await host.nextMessage()).code, "PAYLOAD_TOO_LARGE");

      // Poll with too few options
      host.send({
        type: "poll:create",
        code: room.code,
        question: "Only one?",
        options: ["Yes"],
      });
      assert.equal((await host.nextMessage()).code, "INVALID_INPUT");

      // Poll with duplicate options (case-insensitive)
      host.send({
        type: "poll:create",
        code: room.code,
        question: "Dupes?",
        options: ["Magikarp", "magikarp"],
      });
      assert.equal((await host.nextMessage()).code, "INVALID_INPUT");

      // Poll with oversized question
      host.send({
        type: "poll:create",
        code: room.code,
        question: "?".repeat(81),
        options: ["A", "B"],
      });
      assert.equal((await host.nextMessage()).code, "PAYLOAD_TOO_LARGE");

      // Poll with oversized option
      host.send({
        type: "poll:create",
        code: room.code,
        question: "Valid question?",
        options: ["A", "B".repeat(41)],
      });
      assert.equal((await host.nextMessage()).code, "PAYLOAD_TOO_LARGE");

      // Valid poll, then invalid vote optionIndex and unknown pollId
      host.send({
        type: "poll:create",
        code: room.code,
        question: "Pick one",
        options: ["One", "Two"],
      });
      const poll = (await host.nextMessage()).poll as { id: string };

      host.send({
        type: "poll:vote",
        code: room.code,
        pollId: poll.id,
        optionIndex: 5,
      });
      assert.equal((await host.nextMessage()).code, "INVALID_INPUT");

      host.send({
        type: "poll:vote",
        code: room.code,
        pollId: "non-existent-poll",
        optionIndex: 0,
      });
      assert.equal((await host.nextMessage()).code, "POLL_NOT_FOUND");
    } finally {
      host.close();
      await started.stop();
    }
  });
});

test("crowd action requests accept only allowlisted registry IDs and reject code, memory addresses, or arbitrary operations", async () => {
  await withTestRedis(async (redisUrl) => {
    const defaultRegistry = loadDefaultActionRegistry();
    assert.ok(defaultRegistry.has("invert-dpad"));
    assert.ok(defaultRegistry.has("random-blocks"));

    const started = await startServer(makeTestConfig(redisUrl));
    const wsUrl = started.address.replace(/^http/, "ws") + "/ws";
    const host = await WsTestClient.connect(wsUrl);
    const viewer = await WsTestClient.connect(wsUrl);

    try {
      host.send({ type: "create_room", hostId: "host-act" });
      const room = (await host.nextMessage()).room as RoomState;

      viewer.send({ type: "join_room", code: room.code, userId: "viewer-act" });
      await viewer.nextMessage();
      await host.nextMessage();

      // Accepted allowlisted action resolved from server registry
      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "invert-dpad",
      });
      const [hostAccepted, viewerAccepted] = await Promise.all([
        host.nextMessage(),
        viewer.nextMessage(),
      ]);
      assert.equal(hostAccepted.type, "action:accepted");
      assert.equal(viewerAccepted.type, "action:accepted");
      const action = viewerAccepted.action as ApprovedAction;
      assert.equal(action.id, "invert-dpad");
      assert.equal(action.label, "Invert D-Pad");
      assert.equal(action.cooldownSeconds, 30);

      // Unregistered action ID -> rejected
      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "teleport-to-credits",
      });
      const unknownErr = await viewer.nextMessage();
      assert.equal(unknownErr.type, "error");
      assert.equal(unknownErr.code, "UNKNOWN_ACTION");

      // Client-supplied memory address -> rejected
      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "boost-wram-counter",
        memoryAddress: "0xC000",
      });
      assert.equal((await viewer.nextMessage()).code, "FORBIDDEN_ACTION_PAYLOAD");

      // Client-supplied arbitrary operation -> rejected
      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "boost-wram-counter",
        operation: { type: "write8", address: 0xc000, value: 255 },
      });
      assert.equal((await viewer.nextMessage()).code, "FORBIDDEN_ACTION_PAYLOAD");

      // Client-supplied code/script -> rejected
      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "boost-wram-counter",
        script: "process.exit(1)",
      });
      assert.equal((await viewer.nextMessage()).code, "FORBIDDEN_ACTION_PAYLOAD");

      // Client-supplied code alongside roomCode -> rejected
      viewer.send({
        type: "action:request",
        roomCode: room.code,
        code: "eval('evil()')",
        actionId: "boost-wram-counter",
      });
      assert.equal((await viewer.nextMessage()).code, "FORBIDDEN_ACTION_PAYLOAD");

      // Expression / code-like actionId -> rejected
      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "0xC000; drop()",
      });
      assert.equal((await viewer.nextMessage()).code, "FORBIDDEN_ACTION_PAYLOAD");
    } finally {
      host.close();
      viewer.close();
      await started.stop();
    }
  });
});

test("atomic Redis cooldowns and per-user rate limits hold under simultaneous request bursts", async () => {
  await withTestRedis(async (redisUrl) => {
    const config = makeTestConfig(redisUrl, {
      actionRateLimitMax: 3,
      actionRateLimitWindowSeconds: 60,
    });
    const redisHandle = createRedisConnection(redisUrl, 1000);
    await redisHandle.connect();

    const customRegistry = createActionRegistry([
      makeAction("burst-a", 1),
      makeAction("burst-b", 10),
      makeAction("burst-c", 10),
      makeAction("burst-d", 10),
      makeAction("burst-e", 10),
      makeAction("burst-f", 10),
    ]);

    const app = buildApp({
      config,
      redis: redisHandle.client,
      getLastRedisError: redisHandle.getLastError,
      actionRegistry: customRegistry,
      logger: false,
    });
    const address = await app.listen({ host: config.host, port: 0 });
    const wsUrl = address.replace(/^http/, "ws") + "/ws";
    const client = await WsTestClient.connect(wsUrl);

    try {
      client.send({ type: "create_room", hostId: "burst-user" });
      const room = (await client.nextMessage()).room as RoomState;

      // 1) Simultaneous burst of 8 requests for the SAME action -> exactly 1 accepted, 7 ACTION_ON_COOLDOWN
      for (let i = 0; i < 8; i += 1) {
        client.send({
          type: "action:request",
          code: room.code,
          actionId: "burst-a",
        });
      }
      const cooldownBurst = await client.nextMessages(8);
      const acceptedA = cooldownBurst.filter((m) => m.type === "action:accepted");
      const cooldownErrors = cooldownBurst.filter(
        (m) => m.type === "error" && m.code === "ACTION_ON_COOLDOWN",
      );
      assert.equal(acceptedA.length, 1);
      assert.equal(cooldownErrors.length, 7);
      assert.ok(
        cooldownErrors.every(
          (m) => typeof m.retryAfterMs === "number" && m.retryAfterMs > 0,
        ),
      );
      // Cooldown rejections must NOT consume the user's rate-limit quota: remaining is still 2 of 3
      assert.equal(
        (acceptedA[0].rateLimit as { remaining: number }).remaining,
        2,
      );

      // 2) Simultaneous burst across 5 DISTINCT actions -> only 2 more accepted (total 3 = limit), 3 RATE_LIMITED
      for (const actionId of [
        "burst-b",
        "burst-c",
        "burst-d",
        "burst-e",
        "burst-f",
      ]) {
        client.send({
          type: "action:request",
          code: room.code,
          actionId,
        });
      }
      const rateBurst = await client.nextMessages(5);
      const acceptedDistinct = rateBurst.filter(
        (m) => m.type === "action:accepted",
      );
      const rateErrors = rateBurst.filter(
        (m) => m.type === "error" && m.code === "RATE_LIMITED",
      );
      assert.equal(acceptedDistinct.length, 2);
      assert.equal(rateErrors.length, 3);
      assert.ok(
        rateErrors.every(
          (m) => typeof m.retryAfterMs === "number" && m.retryAfterMs > 0,
        ),
      );

      // 3) Separate user in the same room has independent rate-limit quota,
      //    and after burst-a's 1s cooldown expires, can trigger burst-a cleanly.
      const viewer = await WsTestClient.connect(wsUrl);
      try {
        viewer.send({ type: "join_room", code: room.code, userId: "viewer-2" });
        await viewer.nextMessage();
        await client.nextMessage(); // member_joined

        await new Promise((resolve) => setTimeout(resolve, 1100));

        viewer.send({
          type: "action:request",
          code: room.code,
          actionId: "burst-a",
        });
        const afterCooldown = await viewer.nextMessage();
        assert.equal(afterCooldown.type, "action:accepted");
        assert.equal(
          (afterCooldown.action as ApprovedAction).id,
          "burst-a",
        );
      } finally {
        viewer.close();
      }
    } finally {
      client.close();
      await app.close();
      await redisHandle.disconnect();
    }
  });
});

test("simultaneous poll votes, cross-user action cooldown race, and closed-room events are handled atomically", async () => {
  await withTestRedis(async (redisUrl) => {
    const started = await startServer(makeTestConfig(redisUrl));
    const wsUrl = started.address.replace(/^http/, "ws") + "/ws";
    const host = await WsTestClient.connect(wsUrl);
    const viewer = await WsTestClient.connect(wsUrl);

    try {
      host.send({ type: "create_room", hostId: "race-host" });
      const room = (await host.nextMessage()).room as RoomState;

      viewer.send({ type: "join_room", code: room.code, userId: "race-viewer" });
      await viewer.nextMessage();
      await host.nextMessage();

      // 1) Simultaneous duplicate poll votes from the same user -> exactly 1 accepted, 4 ALREADY_VOTED
      host.send({
        type: "poll:create",
        code: room.code,
        question: "Atomic vote check?",
        options: ["Yes", "No"],
      });
      const poll = (await host.nextMessage()).poll as { id: string };
      await viewer.nextMessage();

      for (let i = 0; i < 5; i += 1) {
        viewer.send({
          type: "poll:vote",
          code: room.code,
          pollId: poll.id,
          optionIndex: i % 2,
        });
      }
      const voteResponses = await viewer.nextMessages(5);
      const acceptedVotes = voteResponses.filter((m) => m.type === "poll:updated");
      const dupVoteErrors = voteResponses.filter(
        (m) => m.type === "error" && m.code === "ALREADY_VOTED",
      );
      assert.equal(acceptedVotes.length, 1);
      assert.equal(dupVoteErrors.length, 4);
      assert.equal((acceptedVotes[0].poll as { totalVotes: number }).totalVotes, 1);
      // Drain the 1 broadcast poll:updated on host
      assert.equal((await host.nextMessage()).type, "poll:updated");

      // 2) Cross-user simultaneous action:request for the same action -> exactly 1 accepted, 1 ACTION_ON_COOLDOWN
      host.send({
        type: "action:request",
        code: room.code,
        actionId: "invert-dpad",
      });
      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "invert-dpad",
      });
      // Both clients receive the 1 broadcast action:accepted; the loser also receives 1 error.
      // Collect messages from both sides safely:
      const [h1, v1] = await Promise.all([host.nextMessage(), viewer.nextMessage()]);
      const firstBatch = [h1, v1];
      const hasErrorAlready = firstBatch.some((m) => m.type === "error");
      let loserError: Record<string, unknown> | undefined = firstBatch.find(
        (m) => m.type === "error",
      );
      if (!hasErrorAlready) {
        // Both got action:accepted first; identify the losing socket from the winning userId
        const loserSocket = h1.userId === "race-host" ? viewer : host;
        loserError = await loserSocket.nextMessage();
      } else {
        // The socket that got error first still receives the broadcast action:accepted
        const errorSocket = h1.type === "error" ? host : viewer;
        const broadcast = await errorSocket.nextMessage();
        assert.equal(broadcast.type, "action:accepted");
      }
      assert.equal(loserError?.type, "error");
      assert.equal(loserError?.code, "ACTION_ON_COOLDOWN");

      // 3) Host leaves and closes room -> viewer's subsequent chat and action requests are rejected
      host.send({ type: "leave_room", code: room.code, userId: "race-host" });
      await host.nextMessage(); // room_left
      const closedMsg = await viewer.nextMessage();
      assert.equal(closedMsg.type, "room_closed");

      viewer.send({ type: "chat:send", code: room.code, message: "anyone left?" });
      assert.equal((await viewer.nextMessage()).code, "NOT_ROOM_MEMBER");

      viewer.send({
        type: "action:request",
        code: room.code,
        actionId: "random-blocks",
      });
      assert.equal((await viewer.nextMessage()).code, "NOT_ROOM_MEMBER");
    } finally {
      host.close();
      viewer.close();
      await started.stop();
    }
  });
});
