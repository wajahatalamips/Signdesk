import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { searchEmployees } from '../lib/employees.js';

/*
 * "Preview as" — fill the employee fields on the page with a real employee's details so you can
 * see whether long names, departments and designations actually fit the boxes you drew, before
 * anyone is asked to sign. Nothing here changes the document: it is a view of the editor only.
 *
 * The two built-in profiles are fit tests, not people: a short name and a deliberately long one,
 * so a layout can be checked against the worst case even when the employee list is empty.
 */

export const FIT_PROFILES = {
  __short__: {
    label: 'Short Name (Ali Raza)',
    values: {
      EMPLOYEE_ID: '7', EMPLOYEE_CODE: 'EMP-7', EMPLOYEE_NAME: 'Ali Raza', FATHER_NAME: 'Raza Ali',
      CNIC: '35202-1111111-1', EMAIL: 'ali@example.com', DEPARTMENT: 'HR', DESIGNATION: 'Officer',
      JOINING_DATE: '2027-01-01', SALARY_PKR: '95,000', WORK_MODE: 'On-site',
    },
  },
  __long__: {
    label: 'Long Name (Muhammad Abdul Rahman Siddiqui)',
    values: {
      EMPLOYEE_ID: '104857', EMPLOYEE_CODE: 'APEX-ENG-104857', EMPLOYEE_NAME: 'Muhammad Abdul Rahman Siddiqui',
      FATHER_NAME: 'Muhammad Abdul Ghafoor Siddiqui', CNIC: '35202-9876543-1',
      EMAIL: 'muhammad.abdulrahman.siddiqui@apextechnologies.com.pk',
      DEPARTMENT: 'Platform Engineering & Reliability', DESIGNATION: 'Principal Distributed Systems Architect',
      JOINING_DATE: '2027-01-04', SALARY_PKR: '1,250,000', WORK_MODE: 'Hybrid (3 days in office)',
    },
  },
};

/** Picker + value loader. Calls onChange({ key, label, values }) or onChange(null) when off. */
export default function PreviewAs({ value, onChange, inline = false }) {
  const [employees, setEmployees] = useState([]);
  const [error, setError] = useState('');

  useEffect(() => {
    searchEmployees('', 50).then((d) => setEmployees(d.employees)).catch(() => setEmployees([]));
  }, []);

  const pick = async (key) => {
    setError('');
    if (!key) return onChange(null);
    if (FIT_PROFILES[key]) return onChange({ key, label: FIT_PROFILES[key].label, values: FIT_PROFILES[key].values });
    const emp = employees.find((e) => e.id === key);
    try {
      const d = await api(`/employee-lookup/${key}/values`);
      onChange({ key, label: emp?.fullName || 'Employee', values: d.values || {} });
    } catch (e) {
      setError(e.message);
      onChange(null);
    }
  };

  return (
    <div className={`preview-as ${inline ? 'inline' : ''}`}>
      <label className="field-label inline-label">Preview As:
        <select className="input" value={value?.key || ''} onChange={(e) => pick(e.target.value)}>
          <option value="">Off — show field names</option>
          {Object.entries(FIT_PROFILES).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
          {employees.length > 0 && (
            <optgroup label="Employees">
              {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName} ({e.employeeCode})</option>)}
            </optgroup>
          )}
        </select>
      </label>
      {error && <span className="muted small">{error}</span>}
    </div>
  );
}
