-- Signature / initials images a user has saved to their account for reuse.
CREATE TABLE user_signatures (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('SIGNATURE','INITIALS')),
  file        text NOT NULL,
  method      text NOT NULL DEFAULT 'draw' CHECK (method IN ('draw','type')),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);
