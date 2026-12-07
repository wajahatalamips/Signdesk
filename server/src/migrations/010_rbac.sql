-- Role-based access control.
--  * roles: built-in roles (key set, permissions kept in sync from code on startup) and custom
--    roles created by admins. Every user has exactly one role.
--  * teams: groups of users; documents can belong to a team.
--  * document_access / template_access: an item shared with a user or a team at a level.

CREATE TABLE roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key         text UNIQUE,                       -- built-in roles only (SUPER_ADMIN, ADMIN, ...)
  name        text NOT NULL,
  description text,
  permissions text[] NOT NULL DEFAULT '{}',
  is_system   boolean NOT NULL DEFAULT false,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX roles_name_idx ON roles (lower(name));

-- Placeholders: names, descriptions and permissions are filled in from code at startup.
INSERT INTO roles (key, name, is_system) VALUES
  ('SUPER_ADMIN', 'Super admin', true),
  ('ADMIN', 'Admin', true),
  ('AUDITOR', 'Auditor', true),
  ('MANAGER', 'Manager', true),
  ('SENDER', 'Sender', true),
  ('TEMPLATE_SENDER', 'Template sender', true),
  ('VIEWER', 'Viewer', true);

ALTER TABLE users ADD COLUMN role_id uuid REFERENCES roles(id);
-- Existing accounts: User -> Sender; Admin and Super admin keep their role.
UPDATE users u SET role_id = r.id FROM roles r
 WHERE r.key = CASE u.role WHEN 'USER' THEN 'SENDER' ELSE u.role END;
ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
ALTER TABLE users DROP COLUMN role;
CREATE INDEX users_role_idx ON users (role_id);

CREATE TABLE teams (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX teams_name_idx ON teams (lower(name));

CREATE TABLE team_members (
  team_id  uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX team_members_user_idx ON team_members (user_id);

-- The team a document belongs to: its members with team permissions see it without sharing.
ALTER TABLE documents ADD COLUMN team_id uuid REFERENCES teams(id) ON DELETE SET NULL;
CREATE INDEX documents_team_idx ON documents (team_id) WHERE team_id IS NOT NULL;

CREATE TABLE document_access (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  team_id     uuid REFERENCES teams(id) ON DELETE CASCADE,
  level       text NOT NULL CHECK (level IN ('view','edit','manage')),
  granted_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NULL) <> (team_id IS NULL))
);
CREATE UNIQUE INDEX document_access_user_idx ON document_access (document_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX document_access_team_idx ON document_access (document_id, team_id) WHERE team_id IS NOT NULL;
CREATE INDEX document_access_grantee_user_idx ON document_access (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX document_access_grantee_team_idx ON document_access (team_id) WHERE team_id IS NOT NULL;

CREATE TABLE template_access (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  team_id     uuid REFERENCES teams(id) ON DELETE CASCADE,
  level       text NOT NULL CHECK (level IN ('use','edit','manage')),
  granted_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NULL) <> (team_id IS NULL))
);
CREATE UNIQUE INDEX template_access_user_idx ON template_access (template_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX template_access_team_idx ON template_access (template_id, team_id) WHERE team_id IS NOT NULL;
CREATE INDEX template_access_grantee_user_idx ON template_access (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX template_access_grantee_team_idx ON template_access (team_id) WHERE team_id IS NOT NULL;
