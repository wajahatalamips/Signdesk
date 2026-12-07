import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth.jsx';

export default function Layout() {
  const { user, logout, appName, isAdmin } = useAuth();
  const nav = useNavigate();
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand"><span className="brand-mark" />{appName}</Link>
        <nav className="topnav">
          <NavLink to="/" end>Documents</NavLink>
          <NavLink to="/templates">Templates</NavLink>
          <NavLink to="/contacts">Contacts</NavLink>
          <NavLink to="/account">My account</NavLink>
          {isAdmin && <NavLink to="/admin">Admin</NavLink>}
        </nav>
        <div className="spacer" />
        <span className="muted small hide-sm">{user?.email}{user?.role === 'SUPER_ADMIN' ? ' · Super admin' : user?.role === 'ADMIN' ? ' · Admin' : ''}</span>
        <button type="button" className="btn ghost small" onClick={async () => { await logout(); nav('/login'); }}>Sign out</button>
      </header>
      <main className="main"><Outlet /></main>
    </div>
  );
}

export function StatusBadge({ status, label }) {
  return <span className={`badge status-${status.toLowerCase()}`}>{label}</span>;
}
