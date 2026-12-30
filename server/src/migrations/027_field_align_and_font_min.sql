-- Text fields: horizontal alignment inside the field box, and a legibility floor for
-- the automatic shrink-to-fit. font_size caps the size; font_min stops the shrinking.
-- Text that still does not fit at font_min overflows the box rather than being clipped.
ALTER TABLE fields ADD COLUMN align text NOT NULL DEFAULT 'left'
  CHECK (align IN ('left', 'center', 'right'));
ALTER TABLE fields ADD COLUMN font_min real
  CHECK (font_min IS NULL OR font_min BETWEEN 4 AND 72);

ALTER TABLE template_fields ADD COLUMN align text NOT NULL DEFAULT 'left'
  CHECK (align IN ('left', 'center', 'right'));
ALTER TABLE template_fields ADD COLUMN font_min real
  CHECK (font_min IS NULL OR font_min BETWEEN 4 AND 72);
