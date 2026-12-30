import net from "node:net";

interface StoredEntry {
  type: "string" | "hash";
  value: string | Map<string, string>;
  expiresAtMs: number | null;
}

function encodeSimpleString(value: string): Buffer {
  return Buffer.from(`+${value}\r\n`, "utf8");
}

function encodeError(message: string): Buffer {
  return Buffer.from(`-${message}\r\n`, "utf8");
}

function encodeInteger(value: number): Buffer {
  return Buffer.from(`:${value}\r\n`, "utf8");
}

function encodeBulkString(value: string | null): Buffer {
  if (value === null) {
    return Buffer.from("$-1\r\n", "utf8");
  }
  const body = Buffer.from(value, "utf8");
  return Buffer.concat([
    Buffer.from(`$${body.length}\r\n`, "utf8"),
    body,
    Buffer.from("\r\n", "utf8"),
  ]);
}

function encodeArray(items: (string | null)[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${items.length}\r\n`, "utf8")];
  for (const item of items) {
    parts.push(encodeBulkString(item));
  }
  return Buffer.concat(parts);
}

interface ParseResult {
  args: string[];
  bytesConsumed: number;
}

function tryParseRespArray(buffer: Buffer): ParseResult | null {
  if (buffer.length === 0) {
    return null;
  }

  if (buffer[0] !== 42) {
    const lineEnd = buffer.indexOf("\r\n");
    if (lineEnd === -1) {
      return null;
    }
    const line = buffer.subarray(0, lineEnd).toString("utf8").trim();
    return {
      args: line ? line.split(/\s+/) : [],
      bytesConsumed: lineEnd + 2,
    };
  }

  const firstCrlf = buffer.indexOf("\r\n");
  if (firstCrlf === -1) {
    return null;
  }
  const count = Number(buffer.subarray(1, firstCrlf).toString("utf8"));
  if (!Number.isInteger(count) || count < 0) {
    throw new Error("Invalid RESP array length");
  }

  let offset = firstCrlf + 2;
  const args: string[] = [];

  for (let i = 0; i < count; i += 1) {
    if (offset >= buffer.length || buffer[offset] !== 36) {
      return null;
    }
    const lenCrlf = buffer.indexOf("\r\n", offset);
    if (lenCrlf === -1) {
      return null;
    }
    const byteLen = Number(buffer.subarray(offset + 1, lenCrlf).toString("utf8"));
    const dataStart = lenCrlf + 2;
    const dataEnd = dataStart + byteLen;
    if (dataEnd + 2 > buffer.length) {
      return null;
    }
    args.push(buffer.subarray(dataStart, dataEnd).toString("utf8"));
    offset = dataEnd + 2;
  }

  return { args, bytesConsumed: offset };
}

/**
 * Lightweight in-process RESP2 TCP server for testing `redis` client behavior
 * (connection failure, PING, SET NX EX, hashes, and real key TTL expiry).
 */
export class FakeRedisServer {
  private readonly store = new Map<string, StoredEntry>();
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;
  private listeningPort = 0;

  constructor() {
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      let pending = Buffer.alloc(0);

      socket.on("data", (chunk: Buffer | string) => {
        const chunkBuffer =
          typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        pending = Buffer.concat([pending, chunkBuffer]);
        while (pending.length > 0) {
          const parsed = tryParseRespArray(pending);
          if (!parsed) {
            break;
          }
          pending = pending.subarray(parsed.bytesConsumed);
          if (parsed.args.length === 0) {
            continue;
          }
          const response = this.execute(parsed.args);
          if (!socket.destroyed) {
            socket.write(response);
          }
          if (parsed.args[0].toUpperCase() === "QUIT") {
            socket.end();
          }
        }
      });

      socket.on("close", () => {
        this.sockets.delete(socket);
      });
    });
  }

  get url(): string {
    return `redis://127.0.0.1:${this.listeningPort}`;
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server.address();
        if (address && typeof address === "object") {
          this.listeningPort = address.port;
        }
        resolve();
      });
    });
    return this.url;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  getRawEntry(key: string): StoredEntry | undefined {
    return this.getEntry(key);
  }

  private getEntry(key: string): StoredEntry | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAtMs !== null && Date.now() >= entry.expiresAtMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  private execute(args: string[]): Buffer {
    const cmd = args[0].toUpperCase();

    switch (cmd) {
      case "PING":
        return args[1] ? encodeBulkString(args[1]) : encodeSimpleString("PONG");
      case "QUIT":
        return encodeSimpleString("OK");
      case "CLIENT":
        return encodeSimpleString("OK");
      case "HELLO":
        return encodeError("ERR unknown command 'HELLO'");
      case "GET": {
        const entry = this.getEntry(args[1]);
        if (!entry || entry.type !== "string") {
          return encodeBulkString(null);
        }
        return encodeBulkString(entry.value as string);
      }
      case "INCR":
        return this.handleIncr(args[1]);
      case "SET":
        return this.handleSet(args.slice(1));
      case "HSET":
        return this.handleHSet(args.slice(1));
      case "HGET": {
        const entry = this.getEntry(args[1]);
        if (!entry || entry.type !== "hash") {
          return encodeBulkString(null);
        }
        return encodeBulkString((entry.value as Map<string, string>).get(args[2]) ?? null);
      }
      case "HGETALL": {
        const entry = this.getEntry(args[1]);
        if (!entry || entry.type !== "hash") {
          return encodeArray([]);
        }
        const pairs: string[] = [];
        for (const [field, val] of (entry.value as Map<string, string>).entries()) {
          pairs.push(field, val);
        }
        return encodeArray(pairs);
      }
      case "HDEL": {
        const entry = this.getEntry(args[1]);
        if (!entry || entry.type !== "hash") {
          return encodeInteger(0);
        }
        const map = entry.value as Map<string, string>;
        let removed = 0;
        for (const field of args.slice(2)) {
          if (map.delete(field)) {
            removed += 1;
          }
        }
        if (map.size === 0) {
          this.store.delete(args[1]);
        }
        return encodeInteger(removed);
      }
      case "DEL": {
        let deleted = 0;
        for (const key of args.slice(1)) {
          if (this.getEntry(key)) {
            this.store.delete(key);
            deleted += 1;
          }
        }
        return encodeInteger(deleted);
      }
      case "EXPIRE": {
        const entry = this.getEntry(args[1]);
        if (!entry) {
          return encodeInteger(0);
        }
        const seconds = Number(args[2]);
        if (seconds <= 0) {
          this.store.delete(args[1]);
        } else {
          entry.expiresAtMs = Date.now() + seconds * 1000;
        }
        return encodeInteger(1);
      }
      case "TTL": {
        const entry = this.getEntry(args[1]);
        if (!entry) {
          return encodeInteger(-2);
        }
        if (entry.expiresAtMs === null) {
          return encodeInteger(-1);
        }
        return encodeInteger(
          Math.max(0, Math.ceil((entry.expiresAtMs - Date.now()) / 1000)),
        );
      }
      default:
        return encodeError(`ERR unknown command '${cmd}'`);
    }
  }

  private handleSet(args: string[]): Buffer {
    const [key, value, ...rest] = args;
    let onlyIfAbsent = false;
    let onlyIfPresent = false;
    let expiresAtMs: number | null = null;

    for (let i = 0; i < rest.length; i += 1) {
      const flag = rest[i].toUpperCase();
      if (flag === "NX") {
        onlyIfAbsent = true;
      } else if (flag === "XX") {
        onlyIfPresent = true;
      } else if (flag === "EX") {
        expiresAtMs = Date.now() + Number(rest[i + 1]) * 1000;
        i += 1;
      } else if (flag === "PX") {
        expiresAtMs = Date.now() + Number(rest[i + 1]);
        i += 1;
      }
    }

    const existing = this.getEntry(key);
    if (onlyIfAbsent && existing) {
      return encodeBulkString(null);
    }
    if (onlyIfPresent && !existing) {
      return encodeBulkString(null);
    }

    this.store.set(key, { type: "string", value, expiresAtMs });
    return encodeSimpleString("OK");
  }

  private handleHSet(args: string[]): Buffer {
    const [key, ...pairs] = args;
    let entry = this.getEntry(key);
    if (!entry) {
      entry = { type: "hash", value: new Map<string, string>(), expiresAtMs: null };
      this.store.set(key, entry);
    }
    if (entry.type !== "hash") {
      return encodeError("WRONGTYPE Operation against a key holding the wrong kind of value");
    }

    const map = entry.value as Map<string, string>;
    let added = 0;
    for (let i = 0; i < pairs.length; i += 2) {
      const field = pairs[i];
      const val = pairs[i + 1] ?? "";
      if (!map.has(field)) {
        added += 1;
      }
      map.set(field, val);
    }
    return encodeInteger(added);
  }

  private handleIncr(key: string): Buffer {
    const entry = this.getEntry(key);
    if (!entry) {
      this.store.set(key, { type: "string", value: "1", expiresAtMs: null });
      return encodeInteger(1);
    }
    if (entry.type !== "string") {
      return encodeError("WRONGTYPE Operation against a key holding the wrong kind of value");
    }
    const raw = entry.value as string;
    if (!/^-?\d+$/.test(raw)) {
      return encodeError("ERR value is not an integer or out of range");
    }
    const next = Number(raw) + 1;
    if (!Number.isSafeInteger(next)) {
      return encodeError("ERR value is not an integer or out of range");
    }
    entry.value = String(next);
    return encodeInteger(next);
  }
}
