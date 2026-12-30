import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth.jsx';

/*
 * App shell: a fixed left sidebar with the navigation, a header bar carrying the current page's
 * title and one line about it, and the page below.
 *
 * Below 860px the sidebar slides in over the page instead, and the header grows a menu button —
 * see --topbar-h in styles.css, which is the header's height, so full-height pages like the
 * editor size themselves correctly.
 *
 * The signing pages (/s/:token) and the signer app (/app) are routed outside this shell.
 */

const Icon = ({ d }) => (
  <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);

const ICONS = {
  dashboard: 'M3 12h4l3 8 4-16 3 8h4',
  requests: 'M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z',
  documents: 'M8 7v8a2 2 0 002 2h6M8 7V5a2 2 0 012-2h4.586a1 1 0 01.707.293l4.414 4.414a1 1 0 01.293.707V15a2 2 0 01-2 2h-2M8 7H6a2 2 0 00-2 2v10a2 2 0 002 2h8a2 2 0 002-2v-2',
  employees: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z',
  contacts: 'M16 4h2a2 2 0 012 2v14a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h2m2-2h4a1 1 0 011 1v2a1 1 0 01-1 1h-4a1 1 0 01-1-1V3a1 1 0 011-1z',
  account: 'M5.121 17.804A13 13 0 0112 16c2.5 0 4.847.655 6.879 1.804M15 10a3 3 0 11-6 0 3 3 0 016 0zm6 2a9 9 0 11-18 0 9 9 0 0118 0z',
  admin: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z',
};

/*
 * What the header says on each route. A page with a title of its own (a document, an employee)
 * replaces this from inside with <PageMeta>; everything else is covered here, so an ordinary list
 * page carries no heading markup at all.
 */
const ROUTE_META = [
  [/^\/$/, 'HR Dashboard', 'Onboarding agreements and signing progress across the organisation'],
  [/^\/requests$/, 'Signing Requests', 'Agreements out for signature, and where each one has got to'],
  [/^\/templates$/, 'Department Templates', 'Create, duplicate and manage reusable agreements per department'],
  [/^\/templates\/[^/]+\/edit$/, 'Template Builder Studio', 'Place variables and biometric fields on the document, then save it for reuse'],
  [/^\/templates\/[^/]+\/use$/, 'Assign Agreement', 'Pick the people who will sign this document and create their links'],
  [/^\/templates\/[^/]+\/bulk$/, 'Bulk Assign Agreement', 'Send the same agreement to many people at once, one request each'],
  [/^\/documents\/[^/]+\/edit$/, 'Document Builder', 'Place variables and biometric fields, then create the signing links'],
  [/^\/employees$/, 'Employees & Tracker', 'Inspect signed and pending agreements, and start a biometric signing'],
  [/^\/employees\/[^/]+$/, 'Employee Record', 'Details on file and every agreement this person has signed'],
  [/^\/contacts$/, 'Contacts', 'People you send documents to, so you need not retype their details'],
  [/^\/account$/, 'My Account', 'Your sign-in details, saved signature and sessions'],
  [/^\/admin/, 'Administration', 'People, roles, document types and the organisation-wide activity log'],
];

const metaFor = (path) => {
  const hit = ROUTE_META.find(([re]) => re.test(path));
  return hit ? { title: hit[1], subtitle: hit[2] } : { title: '', subtitle: '' };
};

const ShellContext = createContext(null);

/**
 * Set the header's title and one-line description from inside a page, for a page whose heading
 * isn't knowable from the URL. Renders nothing.
 */
export function PageMeta({ title, subtitle }) {
  const shell = useContext(ShellContext);
  const set = shell?.setOverride;
  useEffect(() => {
    if (!set) return undefined;
    set({ title, subtitle });
    return () => set(null);
  }, [set, title, subtitle]);
  return null;
}

/**
 * Report how many things a list holds, for the badge beside its sidebar entry. Counts are pushed
 * by the pages rather than fetched by the shell, so the sidebar costs no extra requests and can
 * never show a number the viewer isn't allowed to see. They are remembered for the session.
 */
export function useNavCount(key, value) {
  const shell = useContext(ShellContext);
  const set = shell?.setCount;
  useEffect(() => {
    if (set && typeof value === 'number') set(key, value);
  }, [set, key, value]);
}

const COUNT_STORE = 'signdesk.navCounts';
const readCounts = () => {
  try { return JSON.parse(sessionStorage.getItem(COUNT_STORE) || '{}'); } catch { return {}; }
};

const initials = (email) => (email || '?').slice(0, 2).toUpperCase();

/** A sidebar entry, with its count on the right once the page behind it has been loaded. */
const NavItem = ({ to, icon, children, count, tone, end }) => (
  <NavLink to={to} end={end}>
    <span className="nav-label"><Icon d={icon} />{children}</span>
    {typeof count === 'number' && count > 0 && <span className={`nav-count ${tone || ''}`}>{count}</span>}
  </NavLink>
);

export default function Layout() {
  const { user, logout, appName, isAdmin, can, canAny } = useAuth();
  const nav = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [override, setOverride] = useState(null);
  const [counts, setCounts] = useState(readCounts);

  useEffect(() => { setMenuOpen(false); }, [location.pathname]);   // close the drawer after navigating

  // Esc closes the drawer, so a keyboard user is never trapped behind the backdrop.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  const shell = useMemo(() => ({
    setOverride,
    setCount: (key, value) => setCounts((c) => {
      if (c[key] === value) return c;
      const next = { ...c, [key]: value };
      try { sessionStorage.setItem(COUNT_STORE, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    }),
  }), []);

  const route = metaFor(location.pathname);
  const head = override || route;

  return (
    <ShellContext.Provider value={shell}>
      <div className={`app ${menuOpen ? 'menu-open' : ''}`}>
        <div className="sidebar-backdrop" onClick={() => setMenuOpen(false)} aria-hidden="true" />

        <aside className="sidebar" id="app-sidebar">
          <div className="sidebar-brand">
            <Link to="/" className="brand">
              <span className="brand-mark" />
              <span className="brand-text">
                <span className="brand-name">{appName}<span className="brand-chip">Bio</span></span>
                <span className="brand-tag">Enterprise E-Sign Suite</span>
              </span>
            </Link>
            <button type="button" className="icon-btn sidebar-close" aria-label="Close menu" onClick={() => setMenuOpen(false)}>✕</button>
          </div>

          <nav className="sidebar-nav" aria-label="Main">
            <p className="sidebar-section">Workspace</p>
            <NavItem to="/" end icon={ICONS.dashboard}>HR Dashboard</NavItem>
            <NavItem to="/requests" icon={ICONS.requests} count={counts.pending} tone="warn">Signing Requests</NavItem>
            {canAny('templates.create', 'documents.create_from_template') && (
              <NavItem to="/templates" icon={ICONS.documents} count={counts.templates}>Department Templates</NavItem>
            )}
            {canAny('employees.view', 'employees.manage') && (
              <NavItem to="/employees" icon={ICONS.employees} count={counts.employees}>Employees &amp; Tracker</NavItem>
            )}
            {can('contacts.manage') && <NavItem to="/contacts" icon={ICONS.contacts} count={counts.contacts}>Contacts</NavItem>}

            <p className="sidebar-section">You</p>
            <NavItem to="/account" icon={ICONS.account}>My Account</NavItem>
            {isAdmin && <NavItem to="/admin" icon={ICONS.admin}>Administration</NavItem>}

            <div className="sidebar-status">
              <p className="sidebar-section">Security Status</p>
              <div className="status-card">
                <p className="status-line"><span className="status-dot" aria-hidden="true" />Document Seal Ready</p>
                <p className="status-note">Every completed PDF is sealed and carries a certificate of completion, backed by a SHA-256 audit chain.</p>
              </div>
            </div>
          </nav>

          <div className="sidebar-foot">
            <div className="sidebar-user">
              <span className="sidebar-avatar" aria-hidden="true">{initials(user?.email)}</span>
              <div className="sidebar-user-text">
                <span className="sidebar-user-email" title={user?.email}>{user?.email}</span>
                {user?.role?.name && <span className="sidebar-user-role">{user.role.name}</span>}
              </div>
            </div>
            <button type="button" className="btn ghost small block" onClick={async () => { await logout(); nav('/login'); }}>Sign out</button>
          </div>
        </aside>

        <div className="app-body">
          <header className="topbar">
            <button type="button" className="nav-toggle" aria-label="Open menu" aria-expanded={menuOpen} aria-controls="app-sidebar"
              onClick={() => setMenuOpen(true)}>☰</button>
            {head.title ? (
              <div className="topbar-head">
                <h1 className="topbar-title">{head.title}</h1>
                {head.subtitle && <p className="topbar-sub">{head.subtitle}</p>}
              </div>
            ) : (
              <Link to="/" className="brand brand-compact"><span className="brand-mark" />{appName}</Link>
            )}
          </header>
          <main className="main"><Outlet /></main>
        </div>
      </div>
    </ShellContext.Provider>
  );
}

export function StatusBadge({ status, label }) {
  return <span className={`badge status-${status.toLowerCase()}`}>{label}</span>;
}
