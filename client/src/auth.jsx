import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { api } from './api.js';

const AuthContext = createContext(null);

// Permissions that open the Admin page (same list as the server).
export const ADMIN_PAGE_PERMISSIONS = ['users.manage', 'teams.manage', 'roles.manage', 'activity.view_all', 'documents.view_all', 'document_types.manage', 'connectors.manage'];

export function AuthProvider({ children }) {
  const [user, setUser] = useState(undefined); // undefined = loading, null = signed out
  const [appName, setAppName] = useState('SignDesk');
  const [allowSignup, setAllowSignup] = useState(true);
  const [flowhcmConfigured, setFlowhcmConfigured] = useState(false);

  useEffect(() => {
    api('/auth/me').then((d) => setUser(d.user)).catch(() => setUser(null));
    api('/config').then((c) => {
      setAppName(c.appName);
      setAllowSignup(c.allowSignup !== false);
      setFlowhcmConfigured(!!c.flowhcmConfigured);
      document.title = c.appName;
    }).catch(() => {});
  }, []);

  const login = useCallback(async (email, password) => {
    const d = await api('/auth/login', { method: 'POST', body: { email, password } });
    setUser(d.user);
  }, []);
  const register = useCallback(async (name, email, password) => {
    const d = await api('/auth/register', { method: 'POST', body: { name, email, password } });
    setUser(d.user);
  }, []);
  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    setUser(null);
  }, []);

  // What the user's role allows. The server checks every action again; this only decides what to show.
  const can = useCallback((perm) => !!user?.permissions?.includes(perm), [user]);
  const canAny = useCallback((...perms) => perms.some((p) => user?.permissions?.includes(p)), [user]);

  return (
    <AuthContext.Provider value={{
      user, setUser, login, register, logout, appName, allowSignup, flowhcmConfigured, can, canAny,
      isAdmin: canAny(...ADMIN_PAGE_PERMISSIONS),
      isSuperAdmin: user?.role?.key === 'SUPER_ADMIN',
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);

export function RequireAuth({ children }) {
  const { user } = useAuth();
  const loc = useLocation();
  if (user === undefined) return <div className="center-page"><div className="spinner" /></div>;
  if (!user) return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  return children;
}

export function RequireAdmin({ children }) {
  const { isAdmin } = useAuth();
  if (!isAdmin) return <Navigate to="/" replace />;
  return children;
}
