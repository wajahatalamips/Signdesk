import { config } from '../config.js';
import { query } from '../db.js';
import { badRequest } from '../http.js';

/**
 * FlowHCM IPS integration (same flow as the IPS Postman collection):
 *  1) POST IntegrationLogin  body { email, password, Token }  →  informations[0].myToken
 *  2) POST GetEmployeeList   header Token: <myToken>
 *                            Accept + Content-Type: application/json
 *                            body { email, password, Token }  →  employeesGetRequest[[...]]
 *
 * If IntegrationLogin fails, FLOWHCM_AUTH_TOKEN (Postman "Token" header) is used instead.
 */

/** Format raw CNIC digits as 12345-1234567-1; returns null if not 13 digits. */
export function formatCnic(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!/^\d{13}$/.test(digits)) return null;
  return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
}

/** Parse FlowHCM date values like "10/May/2017" (or ISO) to YYYY-MM-DD, else null. */
export function parseFlowhcmDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const m = /^(\d{1,2})\/([A-Za-z]{3,})\/(\d{4})$/.exec(s);
  if (m) {
    const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
    const mon = months[m[2].slice(0, 3).toLowerCase()];
    const day = Number(m[1]);
    const year = Number(m[3]);
    if (mon && day >= 1 && day <= 31 && year >= 1900 && year <= 2100) {
      return `${String(year).padStart(4, '0')}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

export function flowhcmConfigured() {
  const { loginUrl, employeesUrl, email, password, token, authToken } = config.flowhcm;
  // Need credentials + either login URL or a ready auth header token.
  return !!(employeesUrl && email && password && token && (loginUrl || authToken));
}

function credentialsBody() {
  const { email, password, token } = config.flowhcm;
  return { email, password, Token: token };
}

async function postJson(url, { headers = {}, body } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }
  return { res, data, text };
}

function flowhcmError(data, text, fallback) {
  return data?.message || data?.Message || data?.error || fallback || text?.slice(0, 200) || 'FlowHCM request failed';
}

/** "FlowHCM <step> failed (HTTP 500): <FlowHCM's message>", also written to the server log with FlowHCM's full reply. */
function stepError(step, res, data, text, fallback) {
  console.warn(`[flowhcm] ${step} → HTTP ${res.status}: ${(text || '').slice(0, 500)}`);
  const msg = flowhcmError(data, text, fallback);
  const detail = data?.ExceptionMessage || data?.MessageDetail || '';
  return `FlowHCM ${step} failed (HTTP ${res.status}): ${msg}${detail && detail !== msg ? ` ${detail}` : ''}`;
}

/** Step 1 — IntegrationLogin → myToken. */
async function login() {
  const { loginUrl } = config.flowhcm;
  if (!loginUrl) throw new Error('FLOWHCM_LOGIN_URL is not set');
  const { res, data, text } = await postJson(loginUrl, { body: credentialsBody() });
  if (!res.ok || (data.code != null && Number(data.code) !== 200)) {
    throw new Error(stepError('IntegrationLogin', res, data, text, 'login rejected'));
  }
  const myToken = data?.informations?.[0]?.myToken;
  if (!myToken) throw new Error(flowhcmError(data, text, 'FlowHCM login did not return a token'));
  return myToken;
}

/** Resolve auth header: prefer fresh login, fall back to FLOWHCM_AUTH_TOKEN. */
async function resolveAuthToken() {
  let loginError = null;
  if (config.flowhcm.loginUrl) {
    try {
      return await login();
    } catch (e) {
      loginError = e;
      console.warn('[flowhcm] IntegrationLogin failed:', e.message);
    }
  }
  if (config.flowhcm.authToken) {
    console.warn('[flowhcm] Using FLOWHCM_AUTH_TOKEN fallback');
    return config.flowhcm.authToken;
  }
  throw badRequest(
    loginError?.message
      || 'FlowHCM login failed and FLOWHCM_AUTH_TOKEN is not set. Copy the Token header from Postman into server/.env',
  );
}

/** Step 2 — GetEmployeeList with header Token = myToken (capital T, as in Postman). */
async function fetchEmployees(authToken) {
  const { employeesUrl } = config.flowhcm;
  const { res, data, text } = await postJson(employeesUrl, {
    headers: { Token: authToken },
    body: credentialsBody(),
  });
  if (!res.ok) {
    throw badRequest(stepError('GetEmployeeList', res, data, text, 'request failed'));
  }
  const nested = data?.employeesGetRequest;
  if (!Array.isArray(nested)) {
    throw badRequest(stepError('GetEmployeeList', res, data, text, 'unexpected response (no employeesGetRequest list)'));
  }
  // API wraps the list as [[ {...}, {...} ]]
  return nested.flat().filter((row) => row && typeof row === 'object');
}

/** Map FlowHCM IsUserActive (1/0) → active/inactive. */
export function mapFlowhcmStatus(value) {
  const n = Number(value);
  if (n === 0) return 'inactive';
  return 'active';
}

/** Map one FlowHCM row → employees columns. Skips invalid rows. */
export function mapFlowhcmEmployee(row) {
  const employeeCode = String(row.EmployeeRefNo ?? '').trim();
  // Prefer AccountTitle as requested; fall back to EmployeeName when blank.
  const fullName = String(row.AccountTitle || row.EmployeeName || '').trim();
  const fatherName = String(row.FatherName || '').trim() || null;
  const cnic = formatCnic(row.CnicNo);
  const emailRaw = String(row.Email || '').trim().toLowerCase();
  const email = emailRaw && emailRaw.includes('@') ? emailRaw : null;
  const status = mapFlowhcmStatus(row.IsUserActive);
  const departmentName = String(row.DepartmentName || '').trim() || null;
  const designationName = String(row.DesignationName || '').trim() || null;
  const joiningDate = parseFlowhcmDate(row.JoiningDate);
  if (!employeeCode || !fullName || !cnic) return null;
  return { employeeCode, fullName, fatherName, cnic, email, status, departmentName, designationName, joiningDate };
}

/**
 * Pull employees from FlowHCM and upsert into employees by employee_code.
 * Returns counts: { fetched, created, updated, skipped, errors }.
 */
export async function syncEmployeesFromFlowhcm({ createdBy } = {}) {
  if (!flowhcmConfigured()) {
    throw badRequest('FlowHCM is not configured. Set FLOWHCM_* in server/.env');
  }
  const authToken = await resolveAuthToken();
  const rows = await fetchEmployees(authToken);

  const result = { fetched: rows.length, created: 0, updated: 0, skipped: 0, errors: [] };

  for (const row of rows) {
    const mapped = mapFlowhcmEmployee(row);
    if (!mapped) {
      result.skipped += 1;
      continue;
    }
    try {
      const { rows: existing } = await query(
        'SELECT id FROM employees WHERE lower(employee_code) = lower($1)',
        [mapped.employeeCode],
      );
      if (existing[0]) {
        await query(
          `UPDATE employees
              SET full_name = $2, father_name = $3, cnic = $4, email = $5, status = $6,
                  department_name = $7, designation_name = $8, joining_date = $9, updated_at = now()
            WHERE id = $1`,
          [existing[0].id, mapped.fullName, mapped.fatherName, mapped.cnic, mapped.email, mapped.status,
            mapped.departmentName, mapped.designationName, mapped.joiningDate],
        );
        result.updated += 1;
      } else {
        await query(
          `INSERT INTO employees (employee_code, full_name, father_name, cnic, email, status, department_name, designation_name, joining_date, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [mapped.employeeCode, mapped.fullName, mapped.fatherName, mapped.cnic, mapped.email, mapped.status,
            mapped.departmentName, mapped.designationName, mapped.joiningDate, createdBy || null],
        );
        result.created += 1;
      }
    } catch (e) {
      result.skipped += 1;
      if (result.errors.length < 20) {
        result.errors.push({
          employeeCode: mapped.employeeCode,
          message: e.code === '23505' ? 'Duplicate CNIC or code' : (e.message || 'Save failed'),
        });
      }
    }
  }

  return result;
}
