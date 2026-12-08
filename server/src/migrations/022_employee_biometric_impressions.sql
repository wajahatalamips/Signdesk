-- Master copies of employee thumb/fingerprint images (reused on later agreements; updated on rescan).
CREATE TABLE employee_biometric_impressions (
  employee_id          uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  kind                 text NOT NULL CHECK (kind IN (
                         'THUMBPRINT', 'LEFT_THUMBPRINT', 'RIGHT_THUMBPRINT', 'FINGERPRINT'
                       )),
  value_file           text NOT NULL,
  image_sha256         text NOT NULL,
  image_width          integer,
  image_height         integer,
  capture_method       text NOT NULL DEFAULT 'scanner'
                         CHECK (capture_method IN ('scanner', 'upload')),
  device_model         text,
  device_serial        text,
  connector_id         uuid REFERENCES biometric_connectors(id) ON DELETE SET NULL,
  biometric_session_id uuid REFERENCES biometric_sessions(id) ON DELETE SET NULL,
  source_document_id   uuid REFERENCES documents(id) ON DELETE SET NULL,
  source_field_id      uuid REFERENCES fields(id) ON DELETE SET NULL,
  captured_at          timestamptz NOT NULL DEFAULT now(),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, kind)
);

CREATE INDEX employee_biometric_impressions_employee_idx
  ON employee_biometric_impressions (employee_id);