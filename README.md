# Tomato Live: order dispatch and live tracking backend

[![CI](https://github.com/ArcNetic/tomato-live/actions/workflows/ci.yml/badge.svg)](https://github.com/ArcNetic/tomato-live/actions/workflows/ci.yml)

Backend for a food-delivery platform. It takes orders, takes payment through a signed webhook, assigns the nearest free rider without ever double-assigning, and streams the rider's live position and ETA to the customer.

- **Live API:** https://tomato-live-sg.onrender.com
- **OpenAPI docs:** https://tomato-live-sg.onrender.com/docs
- **Stack:** Node 24, TypeScript, Fastify, zod, PostgreSQL (Neon), Redis (Upstash), Google Gemini (AI support)
- **Design:** [ARCHITECTURE.md](ARCHITECTURE.md) has the diagrams, data model and trade-offs

## Feature status

| Requirement | Status | Where |
|---|---|---|
| M1 Auth, roles, validation, one error format | Done, live | `src/auth`, `src/errors.ts` |
| M2 State machine, idempotent order creation | Done, live | `src/orders` |
| M3 Rider locations, offline after 60 s | Done, live | `src/riders/location.ts` |
| M4 Race-safe dispatch with 30 s offers | Done, live | `src/dispatch` |
| M5 Live tracking (SSE) with ETA | Done, live | `src/tracking` |
| M6 Signed payment webhook | Done, live | `src/payments` |
| M7 AI support, delay reasons for ops | Done, live | `src/support` |
| G1 Integration tests for dispatch races | Done | `test/dispatch.test.ts` |
| G2 Simulator | Done | `scripts/simulate.ts` |
| Bonus: batching, surge-aware assignment, rate limiting | Done, live | `src/dispatch/strategy.ts`, `src/lib/rateLimit.ts` |

Known limits: the ETA uses straight-line distance and an average speed, not real roads or traffic. A payment that arrives for a cancelled order is recorded, but there is no refund flow.

## Test logins

These work on the live API and locally. The password is `tomato-demo-2026` for all of them.

| Role | Email |
|---|---|
| Customer | `customer@tomato.demo` |
| Restaurant | `restaurant@tomato.demo` |
| Rider | `rider@tomato.demo` |

```bash
curl -X POST https://tomato-live-sg.onrender.com/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"customer@tomato.demo","password":"tomato-demo-2026"}'
```

`POST /api/eval/actors` creates as many fresh riders, restaurants and customers as you need, with tokens. There is no public admin login, because an admin can change every order. Locally the admin is `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env`.

## Code layout

| Module | Folder |
|---|---|
| Auth, roles, JWT | `src/auth` |
| Orders + state machine + idempotency | `src/orders` |
| Payment webhook (HMAC) | `src/payments` |
| Rider locations, nearest-rider search | `src/riders` |
| Live tracking (SSE), ETA | `src/tracking` |
| AI support, delay classification | `src/support` |
| Dispatch worker, offers, accept / expire | `src/dispatch` |
| Load simulator | `scripts/simulate.ts` |
| Test hooks (`EVAL_MODE`) | `src/eval` |
| Single error format | `src/errors.ts`, `src/app.ts` |
| Schema | `migrations/` |

## Run locally

```bash
npm install          # Node 22 or newer, and Docker
cp .env.example .env
npm run db:up        # Postgres :54329 + Redis :63799 in Docker
npm run dev          # http://localhost:3000, docs at /docs (migrations run on boot)
npm test             # integration tests against the local DB/Redis
npm run simulate     # 200 orders, 100 moving riders (server must be running)
npm run simulate -- --base https://tomato-live-sg.onrender.com --orders 300 --duration 120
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
| GET | `/api/orders/:id/track` | as above | live SSE stream, see [Live tracking](#live-tracking) |
| POST | `/api/riders/:id/location` | that rider | ping every 5 s: `{"lat": 19.07, "lng": 72.87}` |
| GET | `/api/riders/:id` | that rider, admin | online, last position, load |
| GET | `/api/riders/nearby?lat=&lng=` | restaurant, admin | online riders, nearest first |
| GET | `/api/riders/:id/offers` | that rider | `{"offers": [{"offer_id", "order_id"}]}` |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider | no body; late accept is `409 OFFER_EXPIRED` |
| POST | `/api/riders/:id/offers/:offerId/decline` | that rider | moves on immediately |
| GET | `/api/surge?lat=&lng=` | any | surge level around a point |
| POST | `/api/admin/orders/:id/redispatch` | admin | search again after the dispatcher gave up |
| POST | `/api/support/ask` | customer, or anyone who can view the order | `{"order_id": "...", "question": "Where is my order?"}` |
| GET | `/api/orders/:id/delay` | as above | late or not, and why |
| GET | `/api/ops/delays` | admin, restaurant (own orders) | delayed active orders grouped by reason |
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

Illegal transitions return `409 INVALID_TRANSITION`. Each transition locks the order row (`SELECT … FOR NO KEY UPDATE`), so concurrent requests are serialised and only legal ones win.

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

### Example: from order to delivery

```
POST /api/eval/actors                       {"riders":3,"restaurants":1,"customers":1,"near":{"lat":19.076,"lng":72.8777},"rider_capacity":2}
POST /api/orders                            {"restaurant_id":"<id>","items":[{"name":"Paneer roll","qty":2,"price":120}]}   customer token, Idempotency-Key
POST /api/payments/webhook                  {"id":"evt_1","type":"payment.succeeded","data":{"order_id":"<id>","amount":240}}   X-Signature
POST /api/orders/<id>/status                {"status":"ACCEPTED"}, then {"status":"READY"}      restaurant token
POST /api/riders/<id>/location              {"lat":19.0761,"lng":72.8775}                       rider token, every 5 s
GET  /api/riders/<id>/offers                                                                    rider token
POST /api/riders/<id>/offers/<offer>/accept                                                     rider token
POST /api/orders/<id>/status                {"status":"PICKED_UP"}, then {"status":"DELIVERED"} rider token
```

### Rider locations
- A ping is one Redis pipeline (one round trip): `GEOADD` for the position, `ZADD` for the last-seen time, `HSET` for the last known position. Nothing is written to Postgres.
- Every ping overwrites the previous one, so storage is one entry per rider however often they ping.
- **Offline after 60 s:** each nearest-rider search first drops riders whose last ping is older than 60 s, in the same atomic Lua script. No background sweeper is needed.
- **Scaling out:** API instances are stateless, and the GEO key can be split by city or zone.

### Dispatch
1. READY writes a row to `dispatch_jobs` in the same transaction as the status change, and nudges the worker. The HTTP request never dispatches.
2. The worker claims the job with `FOR NO KEY UPDATE SKIP LOCKED`, finds online riders within 5 km (then 8, then 12), and picks the nearest one with a free slot (see [Batching and surge](#batching-and-surge) for the exceptions).
3. In one transaction it reserves the rider's slot, creates a 30 s offer and removes the job.
4. No accept in 30 s: the offer expires, the slot is released and the order goes to the next rider. After 10 minutes without a rider the order is left for ops (`redispatch`).

**Why an order can't go to two riders, or a rider go over capacity:**

| Layer | Mechanism |
|---|---|
| Queue | `SKIP LOCKED`: one worker per order |
| Conditional updates | accept needs `status = 'PENDING' AND expires_at > now`; reserving needs `active_load < capacity` |
| Constraints | unique index: one live offer per order; CHECK: `active_load <= capacity` |

**Measured on the live deployment** (`npm run simulate`, 300 orders, 100 riders, 2 minutes): 300 delivered, 0 double assignments, 0 riders over capacity, READY to accepted in 1.0 to 1.6 s median (p95 1.8 to 3.9 s) over three runs, including the riders' 1 s polling interval.

**One failing order:** if dispatching an order throws, only that order is moved back 5 s in the queue. The others carry on.

**Late accept:** accept and expire both require `status = 'PENDING'`, so only one can succeed. A late rider gets `409 OFFER_EXPIRED`.

### Batching and surge

The rules are pure functions in `src/dispatch/strategy.ts`.

**Batching:** if a free rider is already on the way to collect one order, a second order on the same route goes to them instead of to the nearest rider, when all of these hold:

| Rule | Normal | In a surge |
|---|---|---|
| The two restaurants are close together | ≤ 1 km | ≤ 1.5 km |
| Extra ride compared with the longer order alone | ≤ 1.5 km | ≤ 3 km |
| The rider is barely further away than the nearest one | ≤ 1 km | ≤ 2 km |

The accepted order shows the other one in `batched_with_order_id`. A rider who let an offer expire is not picked again through batching. The ETA counts the other order's stops (see [Live tracking](#live-tracking)).

**Surge:** the zone is within 5 km of the restaurant. It is in surge when more than 2 orders are waiting and there are at least 1.5 of them per free rider slot. Dispatch then searches 12 km at once instead of widening step by step, and accepts longer batching detours. Orders carry a `surge_multiplier` from 1.0 to 2.0, and `GET /api/surge?lat=&lng=` shows the level at any point.

### Rate limiting

| Endpoint | Limit per minute |
|---|---|
| Everything by default | 6,000 per user (`RATE_LIMIT_PER_MIN`), or per IP without a valid token |
| `POST /api/support/ask` | 20 per user |
| `POST /api/auth/login` | 20 per IP |
| `POST /api/auth/register` | 60 per IP |
| `/health`, the signed payment webhook, the test hook | none |

Over the limit is `429 RATE_LIMITED` with `retry-after`; every limited response has `x-ratelimit-*` headers. Limits are per user because many riders can share one IP. Tokens are verified before they are counted, so invented user ids don't help.

### Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream. Send the JWT in the `Authorization` header, or as `?token=<jwt>` (browsers' `EventSource` can't set headers).

```bash
curl -N -H "Authorization: Bearer <customer token>" https://tomato-live-sg.onrender.com/api/orders/<id>/track
```
```js
const es = new EventSource(`/api/orders/${id}/track?token=${jwt}`);
es.addEventListener('location', (e) => console.log(JSON.parse(e.data)));
```

| Event | Sent when |
|---|---|
| `snapshot` | on connect: the full current state |
| `payment` | the payment result arrives |
| `status` | the order status changes |
| `assigned` | a rider accepts the order |
| `location` | the assigned rider pings (every 5 s) |
| `eta` | the ETA in minutes changed with no other event, for example while cooking, or when the rider takes or delivers another order |

Every event carries the same complete JSON, so a client only ever needs the latest one:

```
id: 1766650000000
event: location
data: {"type":"location","order_id":"...","status":"PICKED_UP","payment_status":"PAID","rider_id":"...",
       "rider_location":{"lat":19.0761,"lng":72.8775,"at":"2025-12-25T08:00:00.000Z"},
       "eta_seconds":412,"eta_minutes":7,"eta_at":"2025-12-25T08:06:52.000Z","distance_km":2.29}
```
(`data` is a single line on the wire.) The stream ends after `DELIVERED` or `CANCELLED`. A `: ping` comment every 15 s keeps proxies from closing it.

- **How it works:** pings and status changes are published to Redis channels, and each stream listens to its order and to its assigned rider. One Redis connection serves all streams, and it works across several API instances.
- **Nothing is missed on connect:** the stream subscribes before it reads the snapshot.
- **ETA:** straight-line distance × 1.3 at 20 km/h. Before pickup it covers rider → restaurant → customer plus one minute to collect the food. Before a rider is assigned it adds the remaining cooking time and 7 minutes to find a rider. It always includes 30 s at the door.
- **ETA with several orders:** the rider's other active orders count too, whether batched or not. The estimate assumes the rider always goes to the nearest next stop, and adds the ride and the time for each stop before this customer. When another order of the same rider changes, open streams are told through a Redis channel, so pings never cause a database read.
- `GET /api/orders/:id` returns the same `rider_location` and ETA for clients that poll.

### AI support

`POST /api/support/ask` answers "where is my order?" and "why is it late?" from live order data.

```json
{
  "answer": "Your order is PICKED_UP, which means the rider has your food and is on the way to you. It is expected at 5:33 pm IST.",
  "order_id": "...", "order_status": "PICKED_UP", "delay_reason": "ON_TIME", "is_late": false, "minutes_late": 0,
  "eta_minutes": 7, "tools_used": ["get_order", "get_rider_location"], "answered_by": "llm"
}
```
Without `order_id`, an id inside the question is used, or else the customer's latest order.

**How it avoids inventing a status:**
1. **A tool call is forced first** (`get_order`, `get_rider_location`, `get_order_timeline`, `get_delay_analysis`), so the model never answers without data.
2. **Tools take no arguments.** They are bound to the one order the caller may see, so no prompt can reach another customer's order.
3. **The answer is checked before it is sent.** It must name the real status and no other, and every number of minutes, distance and clock time must appear in a tool result.
4. **Fallback:** an answer that fails the check, or a model that is down or rate-limited, is replaced by an answer built directly from the data (`answered_by: "template"`).
5. `order_status` and `delay_reason` come from the database and rules, never from the model.

**Delay reasons** are rules over the order's timestamps, so the same order always gets the same reason. The stage that overran the most is the cause: `PAYMENT_PENDING`, `PAYMENT_FAILED`, `RESTAURANT_NOT_ACCEPTED`, `RESTAURANT_SLOW`, `NO_RIDER_AVAILABLE`, `RIDERS_NOT_RESPONDING`, `RIDER_SLOW_PICKUP`, `RIDER_OFFLINE`, `IN_TRANSIT_DELAY`, `LONGER_THAN_ESTIMATED` or `ON_TIME`.

## Environment variables
See [.env.example](.env.example).

## AI usage log

**Tool:** Claude Code, used throughout the project.

| Area | How AI was used |
|---|---|
| Planning | Summarised the brief and drafted the build plan |
| Code, tests and docs | Written by the AI, working step by step from my instructions |
| Debugging and review | Found and fixed deploy, latency, ETA and dispatch problems |
| Live checks | Wrote and ran the scripts and load simulations |

**My part:** I chose the stack and hosting, decided that the restaurant accepts only after payment, set up the accounts, secrets and uptime monitor, and directed and approved each stage.

The product itself uses Google Gemini for `/api/support/ask`.
