# Puppet Mon Server (`@puppet-mon/server`)

Fastify + Redis server for health/readiness probes and room lifecycle management (create, join, leave, code collision retry, and TTL expiration) over HTTP and WebSocket.

## Prerequisites

- Node.js `>=22.12.0`
- Redis running locally (unless `REDIS_REQUIRED=false` or `TEST_REDIS_URL` is provided)

## Local Configuration

Copy the environment template and adjust values as needed (do not commit `.env` or real credentials):

```sh
cp apps/server/.env.example apps/server/.env
```

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind host |
| `PORT` | `3001` | HTTP/WebSocket listen port |
| `LOG_LEVEL` | `info` | Fastify log level |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `REDIS_REQUIRED` | `true` | Fail startup and return `503` on `/ready` if Redis is unavailable |
| `REDIS_CONNECT_TIMEOUT_MS` | `5000` | Startup Redis connection timeout in milliseconds |
| `ROOM_TTL_SECONDS` | `7200` | Sliding Redis TTL for active rooms in seconds |
| `ACTION_RATE_LIMIT_MAX` | `5` | Maximum crowd action requests per user per rate-limit window |
| `ACTION_RATE_LIMIT_WINDOW_SECONDS` | `10` | Sliding window duration in seconds for per-user action rate limits |

## Local Commands

Run from the repository root:

```sh
# Install dependencies
npm install

# Start a local Redis instance (example with Docker)
docker run -d --name puppet-mon-redis -p 6379:6379 redis:7-alpine

# Start the server
npm --workspace @puppet-mon/server run start

# Start in watch mode for development
npm --workspace @puppet-mon/server run dev

# Run tests, typecheck, and lint
npm --workspace @puppet-mon/server run test
npm --workspace @puppet-mon/server run typecheck
npm --workspace @puppet-mon/server run lint
```

By default, `npm --workspace @puppet-mon/server run test` runs against an in-process RESP2 TCP server so tests execute without external dependencies; set `TEST_REDIS_URL=redis://127.0.0.1:6379` to run the same suite against a live Redis instance.

## Endpoints & WebSocket Events

- `GET /health` — Liveness probe (`200 OK`, `{ "status": "ok", ... }`)
- `GET /ready` — Readiness probe (`200 OK` when Redis responds `PONG`, `503 Service Unavailable` when required Redis is down)
- `POST /rooms` — Body: `{ "hostId": "..." }` → `201 Created` with a 6-character `code`
- `GET /rooms/:code` — Fetch current room state (`hostId`, `members`, `expiresInSeconds`)
- `POST /rooms/:code/join` — Body: `{ "userId": "..." }` → `200 OK` or `404 ROOM_NOT_FOUND`
- `POST /rooms/:code/leave` — Body: `{ "userId": "..." }` → removes viewer or closes room if host leaves
- `WS /ws` — JSON events: `create_room`, `join_room`, `leave_room`, `chat:send`, `poll:create`, `poll:vote`, `action:request`
