-- Roles: USER (default), ADMIN (manages regular users), SUPER_ADMIN (manages everyone, including admins).
ALTER TABLE users
  ADD COLUMN role text NOT NULL DEFAULT 'USER' CHECK (role IN ('USER','ADMIN','SUPER_ADMIN')),
  ADD COLUMN disabled_at timestamptz,
  ADD COLUMN last_login_at timestamptz,
  -- Bumped to sign the user out everywhere (password change/reset, disable).
  ADD COLUMN session_version integer NOT NULL DEFAULT 1;
