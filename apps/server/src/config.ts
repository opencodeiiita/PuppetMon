import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerConfig {
  host: string;
  port: number;
  logLevel: string;
  redisUrl: string;
  redisRequired: boolean;
  redisConnectTimeoutMs: number;
  roomTtlSeconds: number;
  actionRateLimitMax: number;
  actionRateLimitWindowSeconds: number;
}

const DEFAULT_PORT = 3001;
const DEFAULT_REDIS_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_ROOM_TTL_SECONDS = 7200;
const DEFAULT_ACTION_RATE_LIMIT_MAX = 5;
const DEFAULT_ACTION_RATE_LIMIT_WINDOW_SECONDS = 10;

function parsePositiveInt(
  rawValue: string | undefined,
  fallback: number,
  name: string,
): number {
  if (rawValue === undefined || rawValue.trim() === "") {
    return fallback;
  }
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, received "${rawValue}"`);
  }
  return parsed;
}

function parsePort(rawValue: string | undefined, fallback: number): number {
  if (rawValue === undefined || rawValue.trim() === "") {
    return fallback;
  }
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`PORT must be an integer between 0 and 65535, received "${rawValue}"`);
  }
  return parsed;
}

function parseBoolean(rawValue: string | undefined, fallback: boolean): boolean {
  if (rawValue === undefined || rawValue.trim() === "") {
    return fallback;
  }
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new Error(`REDIS_REQUIRED must be a boolean, received "${rawValue}"`);
}

function loadLocalEnvFile(): void {
  if (typeof process.loadEnvFile !== "function") {
    return;
  }
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), ".env"),
    resolve(moduleDir, "../.env"),
  ];
  for (const envPath of candidates) {
    if (existsSync(envPath)) {
      process.loadEnvFile(envPath);
      return;
    }
  }
}

/** Loads and validates server configuration from environment variables and local `.env`. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  if (env === process.env) {
    loadLocalEnvFile();
  }

  return {
    host: env.HOST?.trim() || "0.0.0.0",
    port: parsePort(env.PORT, DEFAULT_PORT),
    logLevel: env.LOG_LEVEL?.trim() || "info",
    redisUrl: env.REDIS_URL?.trim() || "redis://localhost:6379",
    redisRequired: parseBoolean(env.REDIS_REQUIRED, true),
    redisConnectTimeoutMs: parsePositiveInt(
      env.REDIS_CONNECT_TIMEOUT_MS,
      DEFAULT_REDIS_CONNECT_TIMEOUT_MS,
      "REDIS_CONNECT_TIMEOUT_MS",
    ),
    roomTtlSeconds: parsePositiveInt(
      env.ROOM_TTL_SECONDS,
      DEFAULT_ROOM_TTL_SECONDS,
      "ROOM_TTL_SECONDS",
    ),
    actionRateLimitMax: parsePositiveInt(
      env.ACTION_RATE_LIMIT_MAX,
      DEFAULT_ACTION_RATE_LIMIT_MAX,
      "ACTION_RATE_LIMIT_MAX",
    ),
    actionRateLimitWindowSeconds: parsePositiveInt(
      env.ACTION_RATE_LIMIT_WINDOW_SECONDS,
      DEFAULT_ACTION_RATE_LIMIT_WINDOW_SECONDS,
      "ACTION_RATE_LIMIT_WINDOW_SECONDS",
    ),
  };
}
