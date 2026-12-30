-- Monthly salary and work mode on the employee record, so {{salary_pkr}} and {{work_mode}} have
-- something real behind them. Both are optional: an organisation that doesn't put pay on paper
-- simply leaves the salary empty, and a variable with nothing behind it is removed from the
-- sentence rather than printed.
--
-- numeric, not a float: money that is rounded by binary floating point is money that is wrong.
ALTER TABLE employees ADD COLUMN monthly_salary numeric(14, 2) CHECK (monthly_salary >= 0);

-- Free text rather than an enum: "On-site", "Remote", "Hybrid" is one organisation's vocabulary,
-- and another's contract may say "Field" or "Rotational". The form suggests the common three.
ALTER TABLE employees ADD COLUMN work_mode text;
