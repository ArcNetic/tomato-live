# Architecture

Tomato Live is one deployable with clear modules: an order API, an asynchronous dispatch worker, rider location ingestion and a realtime gateway. PostgreSQL holds everything that must not be lost. Redis holds what is fast-changing and replaceable.

## Diagram

```mermaid
flowchart LR
  C[Customer]
  S[Restaurant]
  R[Rider]
  P[Payment provider]
  subgraph app [One Node.js process]
    API[Order API]
    WH[Payment webhook]
    LOC[Location ingest]
    W[Dispatch worker]
    RT[Realtime gateway, SSE]
    AI[AI support]
  end
  PG[(PostgreSQL)]
  RD[(Redis)]
  G[Gemini]

  C -->|place order| API
  S -->|ACCEPTED, READY| API
  P -->|signed event| WH
  R -->|ping every 5 s| LOC
  R -->|accept offer| API
  API -->|orders, dispatch_jobs| PG
  WH -->|payment_events| PG
  LOC -->|GEO, last seen, publish| RD
  W -->|claim job, create offer| PG
  W -->|nearest riders| RD
  API -->|publish status| RD
  RD -->|subscribe| RT
  RT -->|location, status, ETA| C
  C -->|where is my order?| AI
  AI --> PG
  AI --> G
```

## An order from READY to assigned

```mermaid
sequenceDiagram
  participant S as Restaurant
  participant A as API
  participant DB as PostgreSQL
  participant W as Dispatch worker
  participant X as Redis
  participant R as Rider
  S->>A: status READY
  A->>DB: update order + insert dispatch_job (one transaction)
  A-->>S: 200
  A-)W: wake up
  W->>DB: claim job (FOR NO KEY UPDATE SKIP LOCKED)
  W->>X: online riders nearby, nearest first
  W->>DB: reserve rider slot + create 30 s offer + delete job (same transaction)
  R->>A: GET offers, then accept
  A->>DB: lock order, accept only if PENDING and not expired
  A-->>R: 200, or 409 OFFER_EXPIRED
  Note over W,DB: Not accepted in 30 s: offer expires, slot is released, job is queued again
```

The HTTP request never dispatches. The queue row is written in the same transaction as the status change, so a READY order can't be forgotten if the process stops. The wake-up is only a nudge: on start the worker looks at the queue anyway.

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o{ orders : "places, cooks, delivers"
  orders ||--o{ order_events : "history"
  orders ||--o{ offers : "offered as"
  users ||--o{ offers : "receives"
  orders ||--o| dispatch_jobs : "waits in"
  orders ||--o{ payment_events : "paid by"

  users {
    uuid id PK
    text role
    text email UK
    float lat
    float lng
  }
  riders {
    uuid user_id PK
    int capacity
    int active_load "CHECK 0..capacity"
  }
  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK
    text status
    text payment_status
    numeric total
    text idempotency_key "UNIQUE with customer_id"
    timestamptz dispatch_deadline
  }
  offers {
    uuid id PK
    uuid order_id FK "one live offer per order"
    uuid rider_id FK
    text status
    timestamptz expires_at
  }
  dispatch_jobs {
    uuid order_id PK
    timestamptz run_at
    int attempts
  }
  payment_events {
    text event_id PK
    uuid order_id FK
    text type
    numeric amount
  }
  order_events {
    bigint id PK
    uuid order_id FK
    text from_status
    text to_status
  }
```

Four rules are enforced by the database itself, so they hold even if application code has a bug:

| Rule | Constraint |
|---|---|
| Never two riders for one order | partial unique index `offers_one_live_per_order` on `offers(order_id)` where status is PENDING or ACCEPTED |
| Never more than a rider's capacity | `CHECK (active_load >= 0 AND active_load <= capacity)` |
| No duplicate orders | `UNIQUE (customer_id, idempotency_key)` |
| No payment event processed twice | `payment_events.event_id` is the primary key |

Redis keys:

| Key | Type | Content |
|---|---|---|
| `riders:geo` | GEO set | position of each online rider |
| `riders:last_seen` | sorted set | time of each rider's last ping |
| `riders:last_ping` | hash | last known position, kept after going offline |
| `order:<id>` | pub/sub | status changes |
| `rider:<id>:location`, `rider:<id>:orders` | pub/sub | pings, and changes to any of the rider's orders |

## Concurrency

- **Claiming:** `SKIP LOCKED` gives each job to one worker. Others move on instead of waiting.
- **Reserving:** the rider's slot is taken when the offer is made, with `UPDATE ... WHERE active_load < capacity`. Accepting therefore can't overload a rider.
- **Accept against expiry:** both lock the order row first and both need `status = 'PENDING'`, so exactly one succeeds. A late accept gets `409 OFFER_EXPIRED`.
- **No deadlocks between them:** accept, expiry, decline, cancel and dispatch all lock the order before the rider. The order lock is `FOR NO KEY UPDATE`, so an offer that only refers to the order (`batched_with`) doesn't wait for it.
- **A failing order** is moved back 5 s in the queue and can't block the others.

## Trade-offs

| Choice | Why | What it costs |
|---|---|---|
| Queue in PostgreSQL, not Redis or Kafka | the job is saved in the same transaction as the status change, and there is one less service to run | lower peak throughput than a dedicated queue; 50,000 orders a day is under one per second on average |
| Positions only in Redis | a ping is one in-memory round trip and overwrites the last one | no position history, and positions are lost if Redis loses its data, until the next ping 5 s later |
| SSE, not WebSocket | data only flows to the customer, over plain HTTP with automatic reconnect | browsers can't set headers on it, so the token may go in the URL; it is redacted from our logs |
| One process for API and worker | simple to deploy on a free tier; `SKIP LOCKED` already allows several workers | the API and the worker share CPU. A worker in its own process would need its wake-up sent through Redis, since that signal is in-process today |
| Reserve the slot when offering | accepting is simple and can't fail on capacity | a slot is blocked for up to 30 s by a rider who doesn't answer |
| ETA from distance and average speed | no paid map service, and easy to check | ignores real roads and traffic |
| Rate-limit counters in memory | no extra Redis commands | with several instances each would count separately |
| Rules decide the delay reason, not the LLM | the same order always gets the same reason | new reasons need code |

## Failure behaviour

| Failure | What happens |
|---|---|
| Process stops in the middle of dispatch | the transaction rolls back, the job is still queued and is picked up on restart |
| Redis is down | orders, payments and accepting offers don't depend on it. Pings, new offers and live updates wait or fail until it returns; queued orders are retried |
| PostgreSQL closes a connection | the pool replaces it, and a request that was using it fails |
| Gemini is down or rate-limited | the second model is tried, then a template answer is built from the same data |

## Scaling further

- **Location writes:** 100 riders at one ping per 5 s is 20 writes a second. Beyond one Redis node, split `riders:geo` by city; a search only needs its own area.
- **API and tracking:** instances hold no order state, and pub/sub delivers a ping received by one instance to a customer connected to another.
- **Dispatch:** run more workers. The database constraints stay the referee.
