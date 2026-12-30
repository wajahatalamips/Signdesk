import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { config } from '../config.js';
import { resolveVariables } from './variables.js';

/*
 * Composed templates: turn the agreement text someone typed in the studio into an A4 PDF.
 *
 * Everything downstream of this file — field placement, stamping, the completion certificate, the
 * seal — works on a PDF and doesn't care where it came from. So a composed template is rendered to
 * PDF the moment it is saved, and rendered again, with the signer's own values filled in, when a
 * document is created from it. From then on it is an ordinary document.
 */

const A4 = { w: 595.28, h: 841.89 };
const MARGIN = 56;
const INDIGO = rgb(0.31, 0.275, 0.898);  // #4f46e5
const INK = rgb(0.059, 0.09, 0.165);     // #0f172a
const BODY_INK = rgb(0.2, 0.255, 0.333); // #334155
const MUTED = rgb(0.58, 0.64, 0.72);
const HAIRLINE = rgb(0.89, 0.91, 0.94);

// The standard 14 fonts only cover WinAnsi. Replace the handful of characters people actually
// paste from Word so a curly quote never blanks a clause.
const TYPOGRAPHIC = { '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u2013': '-', '\u2014': '--', '\u2026': '...', '\u00a0': ' ', '\u2022': '-' };
// Newlines are kept: they are the paragraph breaks, and this runs over the whole body before it
// is split into lines. Everything else outside WinAnsi becomes a question mark rather than nothing,
// so a character that could not be drawn is visible instead of silently dropped from a clause.
const safe = (s) => String(s ?? '').replace(/[\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00a0\u2022]/g, (c) => TYPOGRAPHIC[c]).replace(/[^\n\x20-\x7E\xA0-\xFF]/g, '?');

/** Break one paragraph into lines that fit `maxW`, splitting a word that is too long on its own. */
function wrap(text, font, size, maxW) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxW) { line = next; continue; }
    if (line) lines.push(line);
    if (font.widthOfTextAtSize(word, size) <= maxW) { line = word; continue; }
    // A single unbroken run (a long URL, a pasted ID) — cut it where it stops fitting.
    let chunk = '';
    for (const ch of word) {
      if (font.widthOfTextAtSize(chunk + ch, size) > maxW && chunk) { lines.push(chunk); chunk = ch; } else chunk += ch;
    }
    line = chunk;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

/**
 * Render a composed template to an A4 PDF.
 *
 * `context` (optional) fills {{variables}} from an employee record; without one the braces are
 * left on the page, which is what the studio's own preview PDF should show.
 * `minPages` pads the result with blank pages, so re-rendering a template for a particular signer
 * can never come out shorter than the layout the fields were placed on.
 */
export async function composeTemplatePdf({ title, department, category, body, version }, { context = null, minPages = 1 } = {}) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const maxW = A4.w - MARGIN * 2;

  let page;
  let y = 0;
  const newPage = () => { page = pdf.addPage([A4.w, A4.h]); y = A4.h - MARGIN; };
  const ensure = (h) => { if (y - h < MARGIN + 28) newPage(); };
  const draw = (s, { size, f = font, color = BODY_INK, lead = 1.55, x = MARGIN } = {}) => {
    for (const line of wrap(safe(s), f, size, maxW)) {
      ensure(size * lead);
      page.drawText(line, { x, y: y - size, size, font: f, color });
      y -= size * lead;
    }
  };

  newPage();

  // Masthead: the department chip and category the library filters on, so the paper says the same
  // thing the list said.
  const chip = [department, category].filter(Boolean).map((s) => safe(s).toUpperCase()).join('  \u00b7  ');
  if (chip) {
    page.drawText(chip, { x: MARGIN, y: y - 8, size: 8, font: bold, color: INDIGO });
    y -= 22;
  }
  draw(title || 'Untitled', { size: 20, f: bold, color: INK, lead: 1.3 });
  y -= 8;
  page.drawLine({ start: { x: MARGIN, y }, end: { x: A4.w - MARGIN, y }, thickness: 0.75, color: HAIRLINE });
  y -= 26;

  // The body. A blank line starts a new paragraph; a line that is short and ends without a full
  // stop is treated as a heading, which is how people actually type clause titles.
  const text = context ? resolveVariables(body || '', context) ?? '' : (body || '');
  const paragraphs = safe(text).replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const para of paragraphs) {
    for (const raw of para.split('\n')) {
      const line = raw.trim();
      if (!line) { y -= 6; continue; }
      const heading = line.length <= 70 && !/[.;:,]$/.test(line) && /^[0-9A-Z]/.test(line) && para.split('\n').length > 1;
      draw(line, heading ? { size: 11.5, f: bold, color: INK, lead: 1.7 } : { size: 10.5 });
    }
    y -= 10;
  }

  while (pdf.getPageCount() < minPages) pdf.addPage([A4.w, A4.h]);

  // Foot of every page: what this is and which revision, so a printed copy can be traced back.
  const mark = safe(`${config.appName}${version ? ` \u00b7 v${version}` : ''}`);
  const pages = pdf.getPages();
  for (const [i, p] of pages.entries()) {
    p.drawText(mark, { x: MARGIN, y: 30, size: 7.5, font, color: MUTED });
    const n = `${i + 1} / ${pages.length}`;
    p.drawText(n, { x: A4.w - MARGIN - font.widthOfTextAtSize(n, 7.5), y: 30, size: 7.5, font, color: MUTED });
  }

  return { buf: Buffer.from(await pdf.save()), pageCount: pdf.getPageCount() };
}

/** The body a brand-new composed template starts with, so the studio opens on something real. */
export const STARTER_BODY = (title) => [
  `This agreement confirms the terms set out below for {{employee_name}} ({{employee_code}}), ` +
  `{{designation}} in the {{department}} department, with effect from {{date}}.`,
  '',
  '1. Scope',
  `${title || 'This agreement'} applies to the person named above for the duration of their employment, ` +
  'unless replaced by a later agreement signed by both parties.',
  '',
  '2. Acknowledgement',
  'By signing below, {{employee_name}} confirms that they have read and understood this agreement.',
].join('\n');
