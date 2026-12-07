-- default_value: text the sender fills in ahead of time (NAME, TEXT). The signer sees it pre-filled.
-- locked:        the signer cannot change default_value; the server stamps it as given.
ALTER TABLE fields ADD COLUMN default_value text, ADD COLUMN locked boolean NOT NULL DEFAULT false;
ALTER TABLE template_fields ADD COLUMN default_value text, ADD COLUMN locked boolean NOT NULL DEFAULT false;
