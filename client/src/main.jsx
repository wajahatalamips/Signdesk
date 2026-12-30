import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, RequireAuth, RequireAdmin } from './auth.jsx';
import Layout from './components/Layout.jsx';
import { LoginPage, RegisterPage, ForgotPasswordPage, ResetPasswordPage } from './pages/AuthPages.jsx';
import HrDashboard from './pages/HrDashboard.jsx';
import Dashboard from './pages/Dashboard.jsx';
import DocumentEditor from './pages/DocumentEditor.jsx';
import DocumentDetail from './pages/DocumentDetail.jsx';
import SignPage from './pages/SignPage.jsx';
import MySignature from './pages/MySignature.jsx';
import AdminPage from './pages/AdminPage.jsx';
import Contacts from './pages/Contacts.jsx';
import Templates from './pages/Templates.jsx';
import TemplateUse from './pages/TemplateUse.jsx';
import TemplateBulk from './pages/TemplateBulk.jsx';
import Employees from './pages/Employees.jsx';
import SignerApp from './pages/SignerApp.jsx';
import './styles.css';
import { installResponsiveTables } from './lib/responsiveTables.js';

installResponsiveTables();

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/s/:token" element={<SignPage />} />
          <Route path="/app" element={<SignerApp />} />
          <Route element={<RequireAuth><Layout /></RequireAuth>}>
            <Route index element={<HrDashboard />} />
            <Route path="/requests" element={<Dashboard />} />
            <Route path="/documents/:id/edit" element={<DocumentEditor key="document" />} />
            <Route path="/documents/:id" element={<DocumentDetail />} />
            <Route path="/contacts" element={<Contacts />} />
            <Route path="/templates" element={<Templates />} />
            <Route path="/templates/:id/edit" element={<DocumentEditor mode="template" key="template" />} />
            <Route path="/templates/:id/use" element={<TemplateUse />} />
            <Route path="/templates/:id/bulk" element={<TemplateBulk />} />
            <Route path="/employees" element={<Employees />} />
            <Route path="/account" element={<MySignature />} />
            <Route path="/my-signature" element={<Navigate to="/account" replace />} />
            <Route path="/admin" element={<RequireAdmin><AdminPage /></RequireAdmin>} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
