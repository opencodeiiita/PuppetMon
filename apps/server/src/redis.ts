import { createClient } from "redis";

export interface RedisSetOptions {
  condition?: "NX" | "XX";
  expiration?: {
    type: "EX" | "PX";
    value: number;
  };
}

export interface RedisClient {
  readonly isOpen: boolean;
  readonly isReady: boolean;
  connect(): Promise<unknown>;
  quit(): Promise<unknown>;
  close?(): Promise<unknown>;
  ping(): Promise<string>;
  set(key: string, value: string, options?: RedisSetOptions): Promise<string | null>;
  get(key: string): Promise<string | null>;
  incr(key: string): Promise<number>;
  hGet(key: string, field: string): Promise<string | null>;
  hSet(key: string, values: Record<string, string>): Promise<number>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hDel(key: string, field: string): Promise<number>;
  del(keys: string | string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<number | boolean>;
  ttl(key: string): Promise<number>;
}

export interface RedisReadinessResult {
  ready: boolean;
  error?: string;
}

/** Redacts userinfo credentials from a Redis URL for safe log/error messages. */
export function redactRedisUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = "***";
    }
    if (parsed.username) {
      parsed.username = "***";
    }
    return parsed.toString();
  } catch {
    return "<invalid-redis-url>";
  }
}

export interface RedisConnectionHandle {
  client: RedisClient;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getLastError(): string | null;
}

/** Creates a Redis client wrapper with bounded startup connection and error tracking. */
export function createRedisConnection(
  redisUrl: string,
  connectTimeoutMs: number,
): RedisConnectionHandle {
  let lastError: string | null = null;

  const rawClient = createClient({
    url: redisUrl,
    socket: {
      connectTimeout: connectTimeoutMs,
      reconnectStrategy(retries) {
        if (retries > 5) {
          return false;
        }
        return Math.min(retries * 200, 1000);
      },
    },
  });

  rawClient.on("error", (err: unknown) => {
    lastError = err instanceof Error ? err.message : String(err);
  });

  const client = rawClient as unknown as RedisClient;

  async function disconnect(): Promise<void> {
    if (!rawClient.isOpen) {
      return;
    }
    try {
      await rawClient.quit();
    } catch {
      rawClient.destroy();
    }
  }

  async function connect(): Promise<void> {
    const safeUrl = redactRedisUrl(redisUrl);
    let timer: NodeJS.Timeout | undefined;

    try {
      const connectAndPing = (async () => {
        await rawClient.connect();
        await rawClient.ping();
      })();

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${connectTimeoutMs}ms`));
        }, connectTimeoutMs);
      });

      await Promise.race([connectAndPing, timeoutPromise]);
      lastError = null;
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : lastError ?? "Unknown Redis error";
      rawClient.destroy();
      throw new Error(`Failed to connect to required Redis at ${safeUrl}: ${reason}`);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  return {
    client,
    connect,
    disconnect,
    getLastError: () => lastError,
  };
}

/** Verifies whether the Redis client is currently connected and responsive. */
export async function checkRedisReady(
  client: RedisClient | null,
  lastError?: string | null,
): Promise<RedisReadinessResult> {
  if (!client || !client.isOpen) {
    return {
      ready: false,
      error: lastError ?? "Redis client is not connected",
    };
  }

  try {
    const pong = await client.ping();
    if (pong !== "PONG") {
      return {
        ready: false,
        error: `Unexpected Redis PING response: ${pong}`,
      };
    }
    return { ready: true };
  } catch (err) {
    return {
      ready: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
