/*
 * Variables inside a text field's value: "Issued to {{employee_name}} of {{department}}".
 *
 * The sender writes them while preparing the document; they are resolved against the signer's
 * employee record at the moment of signing, so what gets stamped into the PDF is the record as it
 * stood then, not as it stood when the template was built.
 *
 * An unknown name is rejected when the document or template is saved, never at signing time: a
 * signer should not meet an error that the sender could have been shown. A known name with no
 * value resolves to nothing, because an employee with no middle name is not an error.
 */
import { EMPLOYEE_FIELDS, cleanEmployeeValue } from './fieldTypes.js';

/**
 * name -> (context) => string | null.
 * Context: { employee, values, signDate, signerName, documentTitle }.
 *
 * `values` is a map of employee field type -> value, used by the editor's preview so that a made-up
 * profile ("a deliberately long name") can be shown without inventing an employee. It is consulted
 * first and only ever reaches a preview; a document being signed carries an `employee` instead.
 * Both go through the same resolver, so a preview cannot read differently from the real thing.
 */
export const VARIABLES = {
  ...Object.fromEntries(Object.entries(EMPLOYEE_FIELDS).map(([type, read]) =>
    [type.toLowerCase(), (c) => (c.values && type in c.values ? cleanEmployeeValue(c.values[type])
      : c.employee ? cleanEmployeeValue(read(c.employee)) : null)])),
  date: (c) => c.signDate ?? null,
  signer_name: (c) => c.signerName ?? null,
  document_title: (c) => c.documentTitle ?? null,
};

/*
 * Second names for the same value. A template written against one of these reads exactly as its
 * author typed it, and resolves to the same employee record field, so neither name can drift from
 * the other. They are offered in the palette alongside the primary names.
 */
const ALIASES = { job_title: 'designation', cnic_number: 'cnic', monthly_salary: 'salary_pkr' };
for (const [alias, target] of Object.entries(ALIASES)) VARIABLES[alias] = VARIABLES[target];

export const VARIABLE_NAMES = Object.keys(VARIABLES);

// Deliberately narrow, and a name must start with a letter, so that braces around a bare number
// in ordinary prose ("see clause {{3}}") are not read as a variable and reported as a bad one.
const TOKEN = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;

/** Every variable name written in the text, lowercased, in the order they appear (with repeats). */
export const variablesIn = (text) =>
  (typeof text === 'string' ? [...text.matchAll(TOKEN)].map((m) => m[1].toLowerCase()) : []);

/** The names in the text that aren't variables we know how to fill, deduplicated. */
export const unknownVariables = (text) =>
  [...new Set(variablesIn(text).filter((n) => !(n in VARIABLES)))];

/**
 * Fill the variables in. Returns null if nothing is left once empty ones are removed, so that a
 * field whose whole value was an unfillable variable stays blank rather than stamping whitespace.
 */
export function resolveVariables(text, context = {}) {
  if (typeof text !== 'string' || !text.includes('{{')) return text;
  const filled = text.replace(TOKEN, (whole, name) => {
    const read = VARIABLES[name.toLowerCase()];
    return read ? read(context) ?? '' : whole;   // an unknown name is left visible, not eaten
  });
  // Removing a variable leaves holes behind: a double space, a separator with nothing before it,
  // or two separators that have collapsed together ("Ali Raza,, Engineering").
  return filled
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([,;:])(\s*[,;:])+/g, '$1')
    .replace(/^[\s,;:.\u2013\u2014-]+|[\s,;:\u2013\u2014-]+$/g, '')
    .trim() || null;
}
