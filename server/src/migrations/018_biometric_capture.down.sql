-- Reverses 018_biometric_capture.sql. Fingerprint images already stamped into fields stay.
ALTER TABLE fields DROP COLUMN IF EXISTS biometric_session_id;
ALTER TABLE template_fields DROP COLUMN IF EXISTS capture_policy;
ALTER TABLE fields DROP COLUMN IF EXISTS capture_policy;
DROP TABLE IF EXISTS biometric_sessions;
DROP TABLE IF EXISTS biometric_connectors;
