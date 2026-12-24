-- Tomato Live: initial schema.
-- gen_random_uuid() is built in since Postgres 13.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,              -- null for eval-generated actors
  password_hash text,                     -- null for eval-generated actors
  lat           double precision,         -- restaurant location / customer default drop-off
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Rider-specific state. active_load counts orders the rider currently holds,
-- INCLUDING pending offers (a slot is reserved when the offer is made).
-- The CHECK makes over-capacity impossible even if application code is buggy.
CREATE TABLE riders (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity    int  NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_load int  NOT NULL DEFAULT 0,
  CONSTRAINT load_within_capacity CHECK (active_load >= 0 AND active_load <= capacity)
);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES users(id),
  rider_id         uuid REFERENCES users(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING'
                   CHECK (payment_status IN ('PENDING','PAID','FAILED')),
  items            jsonb NOT NULL DEFAULT '[]'::jsonb,
  total            numeric(10,2) NOT NULL CHECK (total >= 0),
  pickup_lat       double precision NOT NULL,
  pickup_lng       double precision NOT NULL,
  drop_lat         double precision NOT NULL,
  drop_lng         double precision NOT NULL,
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  cancel_reason    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  paid_at          timestamptz,
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  -- Idempotent creation: one order per (customer, Idempotency-Key).
  CONSTRAINT orders_idempotency UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX orders_customer_idx   ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_idx      ON orders (rider_id) WHERE rider_id IS NOT NULL;
CREATE INDEX orders_active_idx     ON orders (status) WHERE status NOT IN ('DELIVERED','CANCELLED');

-- Audit trail of every state change. Also feeds the AI support tools.
CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status text,
  to_status   text NOT NULL,
  actor_id    uuid,
  actor_role  text,
  note        text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, at);

-- Offers made to riders by the dispatcher.
CREATE TABLE offers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id    uuid NOT NULL REFERENCES users(id),
  status      text NOT NULL DEFAULT 'PENDING'
              CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','DECLINED','CANCELLED')),
  distance_km double precision,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  resolved_at timestamptz
);
-- The database-level guarantee against double assignment: at most ONE live
-- (pending or accepted) offer per order, no matter how many workers race.
CREATE UNIQUE INDEX offers_one_live_per_order ON offers (order_id)
  WHERE status IN ('PENDING', 'ACCEPTED');
CREATE INDEX offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';

-- The dispatch queue. One row per order waiting for a rider.
-- Workers claim rows with SELECT ... FOR UPDATE SKIP LOCKED.
CREATE TABLE dispatch_jobs (
  order_id   uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  run_at     timestamptz NOT NULL DEFAULT now(),
  attempts   int NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispatch_jobs_run_at_idx ON dispatch_jobs (run_at);

-- Payment webhook events. The provider's event id is the primary key, so a
-- replayed event can never be processed twice.
CREATE TABLE payment_events (
  event_id    text PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  amount      numeric(10,2),
  received_at timestamptz NOT NULL DEFAULT now()
);
