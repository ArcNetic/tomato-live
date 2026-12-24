# Tomato Live: order dispatch and live tracking backend

Backend for a food-delivery platform. It takes orders, takes payment through a signed webhook, assigns the nearest free rider without ever double-assigning, and streams the rider's live position and ETA to the customer.

- **Live API:** _coming soon_
- **OpenAPI docs:** `/docs`
- **Stack:** Node 22, TypeScript, Fastify, zod, PostgreSQL (Neon), Redis (Upstash)

> Status: Day 1 is done: auth, orders, state machine, idempotency, payment webhook, test hooks. Dispatch, live tracking and AI support are in progress.

## Architecture

```
            ┌───────────────────────── one deployable ─────────────────────────┐
 HTTP ────▶ │ Order API ──(READY)──▶ dispatch_jobs (Postgres queue)            │
            │                              │ SKIP LOCKED                       │
 Rider ───▶ │ Location ingest ──▶ Redis GEO ◀── Dispatch worker (async)        │
 pings 5s   │                              │                                   │
 Customer ◀─│ Realtime gateway (SSE) ◀── Redis pub/sub ◀── status/location     │
            └──────────────────────────────────────────────────────────────────┘
```

| Module | Folder |
|---|---|
| Auth, roles, JWT | `src/auth` |
| Orders + state machine + idempotency | `src/orders` |
| Payment webhook (HMAC) | `src/payments` |
| Test hooks (`EVAL_MODE`) | `src/eval` |
| Single error format | `src/errors.ts`, `src/app.ts` |
| Schema | `migrations/001_init.sql` |

## Run locally

```bash
npm install
cp .env.example .env
npm run db:up        # Postgres :54329 + Redis :63799 in Docker
npm run dev          # http://localhost:3000, docs at /docs (migrations run on boot)
npm test             # integration tests against the local DB/Redis
```

## API summary

All errors use one format:

```json
{ "error": { "code": "INVALID_TRANSITION", "message": "Cannot move an order from PLACED to DELIVERED", "details": { } } }
```

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/register` | public | customer / restaurant / rider |
| POST | `/api/auth/login` | public | returns JWT |
| POST | `/api/orders` | customer | **`Idempotency-Key` header required** |
| GET | `/api/orders` | any | orders visible to the caller |
| GET | `/api/orders/:id` | owner, restaurant, rider, admin | includes `id`, `status`, `total` |
| POST | `/api/orders/:id/status` | per transition table | `{"status": "...", "reason"?}` |
| GET | `/api/orders/:id/events` | as above | status history |
| POST | `/api/payments/webhook` | payment provider | HMAC signed |
| POST | `/api/eval/actors` | test hook | only when `EVAL_MODE=true` |

### Order state machine

```
PLACED ──▶ ACCEPTED ──▶ READY ──▶ PICKED_UP ──▶ DELIVERED
   │           │          │
   └───────────┴──────────┴──▶ CANCELLED   (never after pickup)
```

| Transition | Allowed for |
|---|---|
| PLACED → ACCEPTED | owning restaurant, admin. **Only after payment succeeded.** |
| ACCEPTED → READY | owning restaurant, admin (queues dispatch) |
| READY → PICKED_UP | assigned rider, admin |
| PICKED_UP → DELIVERED | assigned rider, admin |
| PLACED / ACCEPTED → CANCELLED | customer, restaurant, admin |
| READY → CANCELLED | restaurant, admin |

Illegal transitions return `409 INVALID_TRANSITION`. Each transition locks the order row (`SELECT … FOR UPDATE`), so concurrent requests are serialised and only legal ones win.

### Idempotent order creation
`UNIQUE (customer_id, idempotency_key)`, plus `INSERT … ON CONFLICT DO NOTHING`:
- **Same key, same body:** returns the original order (`200`, `Idempotent-Replay: true`).
- **Same key, different body:** `422 IDEMPOTENCY_MISMATCH`.
- **Parallel duplicates:** the database constraint picks one winner.

### Payment webhook
`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`

1. **Raw bytes:** the HMAC is computed over the raw request bytes (a route-scoped raw-body parser) and compared with `timingSafeEqual`.
2. **Timestamp window:** the timestamp must be within 5 minutes, so old captured requests can't be replayed.
3. **Event-id dedupe:** the event `id` is the primary key of `payment_events` and is inserted in the same transaction as the effect, so a replay is never processed twice (`409 DUPLICATE_EVENT`).
4. **Amount check:** the amount must match the order total. A mismatch returns `422` and the event isn't recorded.

## Environment variables
See [.env.example](.env.example).
