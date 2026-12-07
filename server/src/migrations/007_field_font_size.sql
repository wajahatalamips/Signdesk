-- Optional font size (PDF points) for text-like fields (NAME, DATE, TEXT). NULL = automatic.
ALTER TABLE fields ADD COLUMN font_size real CHECK (font_size IS NULL OR font_size BETWEEN 4 AND 72);
ALTER TABLE template_fields ADD COLUMN font_size real CHECK (font_size IS NULL OR font_size BETWEEN 4 AND 72);
