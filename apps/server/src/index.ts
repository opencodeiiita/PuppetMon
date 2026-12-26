import { startServer } from "./app.ts";
import { loadConfig } from "./config.ts";
import { redactRedisUrl } from "./redis.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const started = await startServer(config);

  console.log(
    `[server] listening at ${started.address} (redis=${redactRedisUrl(config.redisUrl)}, roomTtl=${config.roomTtlSeconds}s)`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down...`);
    try {
      await started.stop();
      process.exit(0);
    } catch (err) {
      console.error("[server] error during shutdown:", err);
      process.exit(1);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[server] startup failed: ${message}`);
  process.exit(1);
});
