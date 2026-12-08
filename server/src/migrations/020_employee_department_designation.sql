-- FlowHCM DepartmentName and DesignationName.
ALTER TABLE employees ADD COLUMN department_name text;
ALTER TABLE employees ADD COLUMN designation_name text;