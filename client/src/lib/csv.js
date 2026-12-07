/** Parse CSV text (RFC 4180: quoted fields, "" escapes, CRLF/LF). Returns an array of rows (arrays of strings). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  // Excel in some locales writes ';' or tabs; pick whichever the header line uses most.
  const firstLine = s.split(/\r?\n/, 1)[0];
  const delim = [',', ';', '\t'].reduce((best, d) => (firstLine.split(d).length > firstLine.split(best).length ? d : best), ',');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const HEADER_ALIASES = {
  name: ['name', 'full name', 'fullname', 'contact name'],
  email: ['email', 'e-mail', 'email address', 'mail'],
  phone: ['phone', 'phone number', 'mobile', 'cell', 'contact number'],
  company: ['company', 'organization', 'organisation', 'company name'],
  jobTitle: ['jobtitle', 'job title', 'title', 'designation', 'position', 'role'],
};

/**
 * Turn CSV rows into contact objects using the header row.
 * Throws if the Name or Email column is missing.
 */
export function rowsToContacts(rows) {
  if (!rows.length) throw new Error('The file is empty');
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = {};
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const idx = header.findIndex((h) => aliases.includes(h));
    if (idx >= 0) col[key] = idx;
  }
  if (col.name === undefined || col.email === undefined) {
    throw new Error('The first row must contain "Name" and "Email" column headings');
  }
  return rows.slice(1).map((r) => {
    const out = {};
    for (const [key, idx] of Object.entries(col)) out[key] = (r[idx] ?? '').trim();
    return out;
  });
}

export const SAMPLE_CSV = 'Name,Email,Phone,Company,JobTitle\r\nAyesha Siddiqui,ayesha@example.com,+92 300 1234567,Example Ltd,Manager\r\n';
