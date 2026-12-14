-- Extend user_service outbox table to support multi-target RabbitMQ routing (e.g., auth_queue, notification_queue)

ALTER TABLE outbox
  ADD COLUMN IF NOT EXISTS routing_target TEXT NOT NULL DEFAULT 'queue:auth_queue',
  ADD COLUMN IF NOT EXISTS routing_key TEXT NULL;
