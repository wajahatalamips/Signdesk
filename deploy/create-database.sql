-- Run once as a PostgreSQL superuser (e.g. sudo -u postgres psql -f create-database.sql).
-- Replace CHANGE_ME with a strong password and store it only in the SignDesk env file / your password vault.
CREATE ROLE signdesk LOGIN PASSWORD 'CHANGE_ME';
-- SignDesk needs UTF8 (names and titles can be Urdu/Arabic); it refuses to start otherwise.
CREATE DATABASE signdesk OWNER signdesk ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C';
-- The app owns its database, so it creates its tables (and the pgcrypto extension) itself on start.
-- It needs no superuser rights and no access to any other database.
