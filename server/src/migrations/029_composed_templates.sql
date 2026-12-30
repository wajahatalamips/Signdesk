-- Composed templates: a template whose document is written here rather than uploaded.
--
-- Until now a template was always a PDF someone had already made. The studio lets a user type the
-- agreement itself, with {{variables}} inline, and SignDesk renders the PDF. Both kinds live in the
-- same table and behave identically from the field layout down: the only difference is where the
-- page under the fields comes from, so 'upload' keeps every existing template working unchanged.
ALTER TABLE templates ADD COLUMN kind text NOT NULL DEFAULT 'upload'
  CHECK (kind IN ('upload', 'composed'));

-- The agreement text for a composed template. Rendered to PDF on every save, and rendered again
-- with the signer's own values when a document is created, so the page a signer reads names them.
ALTER TABLE templates ADD COLUMN body text;

-- A short label for the template library ("Agreement", "Policy", "Onboarding"). Free text, and
-- separate from type_id: a type drives behaviour, a category is only how the shelf is sorted.
ALTER TABLE templates ADD COLUMN category text;

-- Which proofs this agreement is meant to collect. These are the sender's intent, recorded on the
-- template so the studio can warn when the field layout doesn't match what was asked for. They do
-- not themselves prove anything: only a field that was actually filled in does that.
ALTER TABLE templates ADD COLUMN require_liveness boolean NOT NULL DEFAULT false;
ALTER TABLE templates ADD COLUMN require_thumb boolean NOT NULL DEFAULT false;
ALTER TABLE templates ADD COLUMN require_sig boolean NOT NULL DEFAULT true;
