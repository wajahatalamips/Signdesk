CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           text NOT NULL,
  name            text NOT NULL,
  password_hash   text NOT NULL,
  reset_token_hash    text,
  reset_token_expires timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_idx ON users (lower(email));

-- DRAFT: being prepared; SENT: links active; COMPLETED: all signed and sealed;
-- DECLINED: a signer declined; VOIDED: cancelled by owner.
CREATE TABLE documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title           text NOT NULL,
  status          text NOT NULL DEFAULT 'DRAFT'
                  CHECK (status IN ('DRAFT','SENT','COMPLETED','DECLINED','VOIDED')),
  signing_order   boolean NOT NULL DEFAULT false,
  page_count      integer NOT NULL,
  original_file   text NOT NULL,
  original_sha256 text NOT NULL,
  final_file      text,
  final_sha256    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  completed_at    timestamptz
);
CREATE INDEX documents_owner_idx ON documents (owner_id, created_at DESC);

CREATE TABLE recipients (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  name            text NOT NULL,
  email           text,
  sort_order      integer NOT NULL DEFAULT 1,
  color           text NOT NULL DEFAULT '#2563eb',
  -- Signing links are capability URLs; the token is random 256-bit.
  token           text UNIQUE,
  access_code_hash text,
  status          text NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','VIEWED','SIGNED','DECLINED')),
  viewed_at       timestamptz,
  signed_at       timestamptz,
  signer_ip       text,
  signer_user_agent text,
  decline_reason  text
);
CREATE INDEX recipients_document_idx ON recipients (document_id, sort_order);

CREATE TABLE fields (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  recipient_id    uuid NOT NULL REFERENCES recipients(id) ON DELETE CASCADE,
  type            text NOT NULL
                  CHECK (type IN ('SIGNATURE','INITIALS','THUMBPRINT','DATE','NAME','TEXT','CHECKBOX')),
  page            integer NOT NULL,           -- 0-based
  -- Position and size as fractions (0..1) of the page, origin top-left.
  x               double precision NOT NULL,
  y               double precision NOT NULL,
  width           double precision NOT NULL,
  height          double precision NOT NULL,
  required        boolean NOT NULL DEFAULT true,
  label           text,
  value_text      text,                       -- TEXT/NAME/DATE/CHECKBOX values
  value_file      text,                       -- stored PNG for SIGNATURE/INITIALS/THUMBPRINT
  value_meta      jsonb,                      -- e.g. capture device info for thumbprints
  filled_at       timestamptz
);
CREATE INDEX fields_document_idx ON fields (document_id);

-- Append-only audit log; each row stores a hash chained to the previous row of the same document.
CREATE TABLE audit_events (
  id              bigserial PRIMARY KEY,
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  recipient_id    uuid REFERENCES recipients(id) ON DELETE SET NULL,
  actor           text NOT NULL,             -- display name/email of who did it
  action          text NOT NULL,
  ip              text,
  user_agent      text,
  details         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  prev_hash       text,
  hash            text NOT NULL
);
CREATE INDEX audit_document_idx ON audit_events (document_id, id);
