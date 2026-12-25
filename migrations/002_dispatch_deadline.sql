-- The dispatcher stops looking for a rider after this time and leaves the
-- order for ops, so abandoned orders can't take riders from fresh ones forever.
ALTER TABLE orders ADD COLUMN dispatch_deadline timestamptz;

UPDATE orders SET dispatch_deadline = ready_at + interval '10 minutes'
WHERE status = 'READY' AND ready_at IS NOT NULL;
