import { useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams, Navigate } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';

function AuthShell({ title, subtitle, children, footer }) {
  const { appName } = useAuth();
  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="brand big"><span className="brand-mark" />{appName}</div>
        <h1>{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
        {children}
        {footer && <div className="auth-foot">{footer}</div>}
      </div>
    </div>
  );
}

function useSubmit(fn) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const onSubmit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await fn(new FormData(e.currentTarget));
    } catch (err) {
      setError(err.body?.details?.[0]?.message || err.message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, onSubmit };
}

export function LoginPage() {
  const { user, login, allowSignup } = useAuth();
  const nav = useNavigate();
  const loc = useLocation();
  const { busy, error, onSubmit } = useSubmit(async (f) => {
    await login(f.get('email'), f.get('password'));
    nav(loc.state?.from || '/', { replace: true });
  });
  if (user) return <Navigate to="/" replace />;
  return (
    <AuthShell title="Sign in" footer={allowSignup ? <>New here? <Link to="/register">Create an account</Link></> : null}>
      <form onSubmit={onSubmit} className="form">
        <label className="field-label">Email<input className="input" name="email" type="email" autoComplete="email" required autoFocus /></label>
        <label className="field-label">Password<input className="input" name="password" type="password" autoComplete="current-password" required /></label>
        {error && <div className="alert error">{error}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <Link to="/forgot-password" className="small">Forgot your password?</Link>
      </form>
    </AuthShell>
  );
}

export function RegisterPage() {
  const { user, register, allowSignup } = useAuth();
  const nav = useNavigate();
  const { busy, error, onSubmit } = useSubmit(async (f) => {
    await register(f.get('name'), f.get('email'), f.get('password'));
    nav('/', { replace: true });
  });
  if (user) return <Navigate to="/" replace />;
  if (!allowSignup) {
    return (
      <AuthShell title="Sign-up is closed" footer={<Link to="/login">Back to sign in</Link>}>
        <p className="muted">Accounts are created by an administrator. Ask them to set one up for you.</p>
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Create your account" footer={<>Already have an account? <Link to="/login">Sign in</Link></>}>
      <form onSubmit={onSubmit} className="form">
        <label className="field-label">Full name<input className="input" name="name" autoComplete="name" required autoFocus maxLength={120} /></label>
        <label className="field-label">Email<input className="input" name="email" type="email" autoComplete="email" required /></label>
        <label className="field-label">Password<input className="input" name="password" type="password" autoComplete="new-password" minLength={8} required /></label>
        <p className="muted small">At least 8 characters.</p>
        {error && <div className="alert error">{error}</div>}
        <button className="btn primary block" disabled={busy}>{busy ? 'Creating…' : 'Create account'}</button>
      </form>
    </AuthShell>
  );
}

export function ForgotPasswordPage() {
  const [sent, setSent] = useState(false);
  const { busy, error, onSubmit } = useSubmit(async (f) => {
    await api('/auth/forgot', { method: 'POST', body: { email: f.get('email') } });
    setSent(true);
  });
  return (
    <AuthShell title="Reset your password" footer={<Link to="/login">Back to sign in</Link>}>
      {sent ? (
        <div className="alert success">If an account exists for that email, a reset link is on its way. It expires in one hour.</div>
      ) : (
        <form onSubmit={onSubmit} className="form">
          <label className="field-label">Email<input className="input" name="email" type="email" required autoFocus /></label>
          {error && <div className="alert error">{error}</div>}
          <button className="btn primary block" disabled={busy}>Send reset link</button>
        </form>
      )}
    </AuthShell>
  );
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const { setUser } = useAuth();
  const nav = useNavigate();
  const { busy, error, onSubmit } = useSubmit(async (f) => {
    if (f.get('password') !== f.get('confirm')) throw new Error('Passwords do not match');
    const d = await api('/auth/reset', { method: 'POST', body: { token: params.get('token') || '', password: f.get('password') } });
    setUser(d.user);
    nav('/', { replace: true });
  });
  return (
    <AuthShell title="Choose a new password">
      <form onSubmit={onSubmit} className="form">
        <label className="field-label">New password<input className="input" name="password" type="password" minLength={8} required autoFocus autoComplete="new-password" /></label>
        <label className="field-label">Confirm password<input className="input" name="confirm" type="password" minLength={8} required autoComplete="new-password" /></label>
        {error && <div className="alert error">{error}</div>}
        <button className="btn primary block" disabled={busy}>Save password</button>
      </form>
    </AuthShell>
  );
}
