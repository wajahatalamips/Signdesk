/*
 * A preview of how the server will stamp a text field.
 *
 * The server (services/pdf.js) keeps the chosen font size unless the text would run past the
 * field's right edge, then steps down by 0.5 pt until it fits or reaches the field's floor.
 * This mirrors that loop so the editor can show what a real value will look like before anyone
 * signs. Widths are measured with the browser's Helvetica, which is close to the Helvetica the
 * PDF is stamped with but not identical, so treat the result as a good estimate rather than a
 * guarantee — the fitted size can be half a point out either way.
 */
import { FONT_MIN_DEFAULT } from '../fields.js';

let ctx;
function measure(text, pt) {
  if (!ctx) ctx = document.createElement('canvas').getContext('2d');
  ctx.font = `${pt}pt Helvetica, Arial, sans-serif`;
  return ctx.measureText(text).width;
}

/**
 * What the server would do with `text` in a field `widthPt` x `heightPt` points.
 * Returns { size, overflows }: the font size in points, and whether the text still runs past
 * the edge at that size (the server lets it overflow rather than shrink below the floor).
 */
export function fitTextSize(text, { widthPt, heightPt, fontSize = null, fontMin = null }) {
  const floor = Math.max(FONT_MIN_DEFAULT, fontMin || FONT_MIN_DEFAULT);
  let size = fontSize || Math.min(14, heightPt * 0.7);
  if (size < floor) size = floor;
  const inner = widthPt - 2;
  if (!text) return { size, overflows: false };
  while (size > floor && measure(text, size) > inner) size -= 0.5;
  return { size: Math.round(size * 2) / 2, overflows: measure(text, size) > inner };
}
