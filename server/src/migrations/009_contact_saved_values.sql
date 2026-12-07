-- Details a signer filled in (signature, initials, name, labelled text fields), saved on the
-- sender's contact for that signer and filled in automatically on the next document sent to
-- that contact. Thumbprints are never saved: they are captured fresh for every document.
CREATE TABLE contact_saved_values (
  contact_id          uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  kind                text NOT NULL CHECK (kind IN ('SIGNATURE','INITIALS','NAME','TEXT')),
  label_key           text NOT NULL DEFAULT '',  -- normalised field label for TEXT, '' otherwise
  label               text,                      -- the label as the signer saw it
  value_text          text,
  value_file          text,                      -- PNG for SIGNATURE / INITIALS (own copy, not the document's)
  method              text,                      -- draw / type, for signatures
  source_document_id  uuid REFERENCES documents(id) ON DELETE SET NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, kind, label_key)
);
