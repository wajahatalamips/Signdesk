-- Live fingerprint capture with a registered Windows connector (ZKTeco ZK9500).
-- Rollback: 018_biometric_capture.down.sql (npm run db:rollback -- 018_biometric_capture).

-- A connector is the SignDesk Connector app on one PC. It proves its requests with an HMAC key
-- issued at registration (stored encrypted with the server's biometric key).
CREATE TABLE biometric_connectors (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL,
  secret_enc          bytea NOT NULL,
  created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  revoked_at          timestamptz,
  last_seen_at        timestamptz,
  last_ip             text,
  last_device_model   text,
  last_device_serial  text
);

-- One capture attempt for one fingerprint field, bound to the signer, the document (and its
-- SHA-256), the field, the connector, a single-use capture token and expiry times.
-- The image is kept encrypted only until the signer submits (or the session ends), then removed.
CREATE TABLE biometric_sessions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id         uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  recipient_id        uuid NOT NULL REFERENCES recipients(id) ON DELETE CASCADE,
  field_id            uuid NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  connector_id        uuid NOT NULL REFERENCES biometric_connectors(id) ON DELETE CASCADE,
  document_sha256     text NOT NULL,
  token_hash          text NOT NULL UNIQUE,          -- sha256 of the capture token; the token is never stored
  status              text NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING','CAPTURED','CONSUMED','CANCELLED','EXPIRED','FAILED')),
  consent_text        text NOT NULL,
  consent_at          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  capture_expires_at  timestamptz NOT NULL,          -- the connector must deliver the image before this
  expires_at          timestamptz NOT NULL,          -- the signer must submit before this
  captured_at         timestamptz,
  consumed_at         timestamptz,
  image_enc           bytea,                         -- AES-256-GCM; NULL once consumed, cancelled, failed or expired
  image_sha256        text,
  image_width         integer,
  image_height        integer,
  device_model        text,
  device_serial       text,
  error               text,
  ip                  text,
  user_agent          text
);
CREATE INDEX biometric_sessions_field_idx ON biometric_sessions (field_id, status);
CREATE INDEX biometric_sessions_purge_idx ON biometric_sessions (expires_at) WHERE image_enc IS NOT NULL;
CREATE INDEX biometric_sessions_created_idx ON biometric_sessions (created_at);

-- 'scanner': the field only accepts a live capture from a registered connector (no photo/upload).
ALTER TABLE fields ADD COLUMN capture_policy text CHECK (capture_policy IN ('scanner'));
ALTER TABLE template_fields ADD COLUMN capture_policy text CHECK (capture_policy IN ('scanner'));
-- Which capture filled a fingerprint field (provenance; the metadata is also in value_meta).
ALTER TABLE fields ADD COLUMN biometric_session_id uuid REFERENCES biometric_sessions(id) ON DELETE SET NULL;
