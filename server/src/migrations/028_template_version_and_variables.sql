-- Template versioning. Every change to a template's roles or fields bumps its version, and each
-- document records the version it was created from, so a signed agreement can always be traced
-- back to the exact layout that was in front of the signer.
ALTER TABLE templates ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version >= 1);

-- An optional owning department, for filtering a large template library. This is deliberately
-- separate from document_types: a type says what the paper is (offer letter, NDA), a department
-- says whose paper it is. Free text rather than a reference to departments, because a template
-- can belong to a function that has no employees attached to it.
ALTER TABLE templates ADD COLUMN department text;

ALTER TABLE documents ADD COLUMN template_version integer;
