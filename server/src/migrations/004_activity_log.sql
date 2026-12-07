-- System-wide log of account and administration events (document events live in audit_events).
CREATE TABLE activity_log (
  id            bigserial PRIMARY KEY,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor         text NOT NULL,            -- "Name <email>" at the time, kept even if the user is deleted
  action        text NOT NULL,
  target_type   text,                     -- 'user' | 'document'
  target_id     text,
  target_label  text,
  ip            text,
  user_agent    text,
  details       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_log_created_idx ON activity_log (created_at DESC);
CREATE INDEX activity_log_actor_idx ON activity_log (actor_user_id, created_at DESC);
