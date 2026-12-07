import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth.jsx';

export default function Layout() {
  const { user, logout, appName, isAdmin, can, canAny } = useAuth();
  const nav = useNavigate();
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand"><span className="brand-mark" />{appName}</Link>
        <nav className="topnav">
          <NavLink to="/" end>Signing requests</NavLink>
          {canAny('templates.create', 'documents.create_from_template') && <NavLink to="/templates">Documents</NavLink>}
          {canAny('employees.view', 'employees.manage') && <NavLink to="/employees">Employees</NavLink>}
          {can('contacts.manage') && <NavLink to="/contacts">Contacts</NavLink>}
          <NavLink to="/account">My account</NavLink>
          {isAdmin && <NavLink to="/admin">Admin</NavLink>}
        </nav>
        <div className="spacer" />
        <span className="muted small hide-sm">{user?.email}{user?.role?.name ? ` · ${user.role.name}` : ''}</span>
        <button type="button" className="btn ghost small" onClick={async () => { await logout(); nav('/login'); }}>Sign out</button>
      </header>
      <main className="main"><Outlet /></main>
    </div>
  );
}

export function StatusBadge({ status, label }) {
  return <span className={`badge status-${status.toLowerCase()}`}>{label}</span>;
}
