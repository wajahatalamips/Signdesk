-- Employees picked as signers in the document editor or when using a template: they sign only in the
-- SignDesk Signer app (CNIC + a staff member's access code), never through a link on its own.
-- Agreements uploaded from the Employees page keep signer_app_only = false (their links work as before).
ALTER TABLE recipients ADD COLUMN signer_app_only boolean NOT NULL DEFAULT false;
