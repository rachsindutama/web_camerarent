import { Suspense, lazy } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from '@/components/layout/AppShell';
import { UnifiedCatalogShell } from '@/components/layout/UnifiedCatalogShell';
import {
  GuestOnlyGuard,
  RequireAuth,
  RoleGuard,
  getDefaultRouteForRole,
} from '@/components/layout/RoleGuard';
import { useAuth } from '@/hooks/useAuth';
import { usePlatformSettings } from '@/hooks/usePlatformSettings';

const RegisterPage = lazy(() =>
  import('@/features/auth/RegisterPage').then((m) => ({ default: m.RegisterPage }))
);
const KycOnboardingPage = lazy(() =>
  import('@/features/auth/KycOnboardingPage').then((m) => ({ default: m.KycOnboardingPage }))
);
const BlacklistNoticePage = lazy(() =>
  import('@/features/auth/BlacklistNoticePage').then((m) => ({ default: m.BlacklistNoticePage }))
);
const TenantsPage = lazy(() =>
  import('@/features/superadmin/TenantsPage').then((m) => ({ default: m.TenantsPage }))
);
const SettingsPage = lazy(() =>
  import('@/features/superadmin/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const DatabasePage = lazy(() =>
  import('@/features/superadmin/DatabasePage').then((m) => ({ default: m.DatabasePage }))
);
const InventoryPage = lazy(() =>
  import('@/features/inventory/InventoryPage').then((m) => ({ default: m.InventoryPage }))
);
const BundlesPage = lazy(() =>
  import('@/features/inventory/BundlesPage').then((m) => ({ default: m.BundlesPage }))
);
const MyBookingsPage = lazy(() =>
  import('@/features/bookings/MyBookingsPage').then((m) => ({ default: m.MyBookingsPage }))
);
const AdminBookingsPage = lazy(() =>
  import('@/features/bookings/AdminBookingsPage').then((m) => ({ default: m.AdminBookingsPage }))
);
const LogisticsPage = lazy(() =>
  import('@/features/logistics/LogisticsPage').then((m) => ({ default: m.LogisticsPage }))
);
const FinancePage = lazy(() =>
  import('@/features/finance/FinancePage').then((m) => ({ default: m.FinancePage }))
);
const StaffPage = lazy(() =>
  import('@/features/staff/StaffPage').then((m) => ({ default: m.StaffPage }))
);
const MembersPage = lazy(() =>
  import('@/features/members/MembersPage').then((m) => ({ default: m.MembersPage }))
);
const ChatPage = lazy(() =>
  import('@/features/chat/ChatPage').then((m) => ({ default: m.ChatPage }))
);

function RouteLoadingFallback() {
  return (
    <div className="flex min-h-[260px] items-center justify-center">
      <div className="rounded-md border border-zinc-200 bg-white px-4 py-2 font-mono text-[11px] uppercase tracking-wider text-zinc-500">
        Loading workspace...
      </div>
    </div>
  );
}

function SettingsBootstrap() {
  usePlatformSettings();
  return null;
}

function LoginRedirect() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  params.set('auth', 'login');
  return <Navigate to={`/?${params.toString()}`} replace />;
}

function RootRedirect() {
  const { userProfile, firebaseUser, needsRegistration, loading } = useAuth();
  if (loading) return null;
  if (firebaseUser && (!userProfile || needsRegistration)) {
    return <Navigate to="/register" replace />;
  }
  if (!firebaseUser || !userProfile) return <Navigate to="/" replace />;
  return <Navigate to={getDefaultRouteForRole(userProfile.role)} replace />;
}

export function App() {
  return (
    <BrowserRouter>
      <SettingsBootstrap />
      <Suspense fallback={<RouteLoadingFallback />}>
        <Routes>
          {/* Unified Gear Catalog at root "/" — works seamlessly for Guests, Renters, Admin & Superadmin */}
          <Route path="/" element={<UnifiedCatalogShell />} />
          <Route path="/catalog" element={<Navigate to="/" replace />} />

          {/* Guest-only routes */}
          <Route element={<GuestOnlyGuard />}>
            <Route path="/login" element={<LoginRedirect />} />
            <Route path="/register" element={<RegisterPage />} />
          </Route>

          {/* Authenticated & registered routes */}
          <Route element={<RequireAuth />}>
            <Route path="/blacklisted" element={<BlacklistNoticePage />} />

            <Route element={<AppShell />}>
              {/* Superadmin governance routes */}
              <Route element={<RoleGuard allowedRoles={['superadmin']} />}>
                <Route path="/superadmin/tenants" element={<TenantsPage />} />
                <Route
                  path="/superadmin/blacklist"
                  element={<Navigate to="/admin/members" replace />}
                />
                <Route
                  path="/superadmin/gmv"
                  element={<Navigate to="/superadmin/tenants" replace />}
                />
                <Route path="/superadmin/settings" element={<SettingsPage />} />
                <Route path="/superadmin/database" element={<DatabasePage />} />
              </Route>

              {/* Branch operational routes (Superadmin + Admin + Staff) */}
              <Route element={<RoleGuard allowedRoles={['superadmin', 'admin', 'staff']} />}>
                <Route path="/admin/inventory" element={<InventoryPage />} />
                <Route path="/admin/bundles" element={<BundlesPage />} />
                <Route path="/admin/bookings" element={<AdminBookingsPage />} />
                <Route path="/admin/logistics" element={<LogisticsPage />} />
                <Route path="/admin/inspections" element={<Navigate to="/admin/bookings" replace />} />
                <Route path="/admin/chat" element={<ChatPage mode="admin" />} />
              </Route>

              {/* Branch management routes (Superadmin + Admin only) */}
              <Route element={<RoleGuard allowedRoles={['superadmin', 'admin']} />}>
                <Route path="/admin/finance" element={<FinancePage />} />
                <Route path="/admin/staff" element={<StaffPage />} />
                <Route path="/admin/members" element={<MembersPage />} />
              </Route>

              {/* Renter portal routes (strictly role === 'user') */}
              <Route element={<RoleGuard allowedRoles={['user']} />}>
                <Route path="/bookings" element={<MyBookingsPage />} />
                <Route path="/kyc" element={<KycOnboardingPage />} />
                <Route path="/chat" element={<ChatPage mode="user" />} />
              </Route>
            </Route>
          </Route>

          {/* Fallback */}
          <Route path="*" element={<RootRedirect />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}

export default App;
