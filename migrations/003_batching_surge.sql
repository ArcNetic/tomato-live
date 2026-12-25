-- Why a rider was chosen. Written on the offer, copied to the order when accepted.
ALTER TABLE offers ADD COLUMN batched_with uuid REFERENCES orders(id);
ALTER TABLE offers ADD COLUMN surge_multiplier numeric(3,1) NOT NULL DEFAULT 1.0;
ALTER TABLE orders ADD COLUMN batched_with uuid REFERENCES orders(id);
ALTER TABLE orders ADD COLUMN surge_multiplier numeric(3,1) NOT NULL DEFAULT 1.0;
