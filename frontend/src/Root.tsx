import { SitePresentationProvider } from "./components/SitePresentation";
import { Suspense, useEffect, type JSX, type ReactNode } from "react";
import { AuthenticatedApp, NotFound } from "./lib/app-views";
import { createRoutesFromElements, useRoutes, Route, Navigate, useNavigate, useLocation } from "react-router-dom";
import { Login } from "./views/Login";
import { Register } from "./views/Register";
import { Spinner } from "./components/ui/spinner";
import {
  AUTH_CHANGED_EVENT,
  AUTH_EXPIRED_EVENT,
  consumeAuthExpiry,
  expireAuthSession,
  getAuthToken,
  getAuthTokenExpiry,
  isRefreshableSession,
} from "./lib/api";
import { loginPathWithReturnTo } from "./lib/return-to";
import { useNavigationSession } from "./lib/navigation-data";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Toaster, toast } from "./components/ui/toast";
import { useDisplayTimezone } from "./lib/useDisplayTimezone";

function RouteFallback(): JSX.Element {
  return (
    <div className="flex justify-center py-24">
      <Spinner className="size-6" />
    </div>
  );
}

export function ProtectedRoute({ children }: Readonly<{ readonly children?: ReactNode }>): JSX.Element {
  // Unmount authenticated views as soon as logout clears the access token,
  // before the server finishes revoking the refresh cookie.
  useNavigationSession();
  const token = getAuthToken();
  const location = useLocation();
  if (token === null || token === "") {
    // Carry the intended destination through the sign-in round-trip so deep
    // links (and redirects like email verification) survive authentication.
    // Verification outcome flags ride along at the top level too, because
    // Login reads its own query string, not the encoded returnTo.
    const incoming = new URLSearchParams(location.search);
    const extra: Record<string, string> = {};
    for (const key of ["email-verified", "email-verification"]) {
      const value = incoming.get(key);
      if (value !== null) extra[key] = value;
    }
    return <Navigate replace to={loginPathWithReturnTo(location.pathname, location.search, location.hash, extra)} />;
  }
  return <>{children}</>;
}

export function AuthSessionManager(): null {
  const navigate = useNavigate();
  const location = useLocation();

  useEffect((): (() => void) => {
    let expiryTimer: number | undefined;

    const notifyAndSignIn = (): void => {
      if (consumeAuthExpiry()) {
        toast.add({
          title: "Session expired",
          description: "Sign in again to continue.",
          type: "warning",
        });
      }
      // Preserve the expired-from destination (issue #738) so re-sign-in
      // returns to the run, registry version or settings form in view.
      // Only /app destinations are carried; the helper falls back to the
      // plain login for anything else. Restoration is a GET navigation, so
      // a prior write is never replayed.
      void navigate(loginPathWithReturnTo(location.pathname, location.search, location.hash), { replace: true });
    };

    const scheduleExpiry = (): void => {
      if (expiryTimer !== undefined) window.clearTimeout(expiryTimer);
      if (isRefreshableSession()) return;
      const expiresAt = getAuthTokenExpiry();
      if (expiresAt === null) return;
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        expireAuthSession();
        return;
      }
      expiryTimer = window.setTimeout(scheduleExpiry, Math.min(remaining, 2_147_000_000));
    };

    window.addEventListener(AUTH_EXPIRED_EVENT, notifyAndSignIn);
    window.addEventListener(AUTH_CHANGED_EVENT, scheduleExpiry);
    scheduleExpiry();
    if (consumeAuthExpiry()) {
      toast.add({
        title: "Session expired",
        description: "Sign in again to continue.",
        type: "warning",
      });
    }

    return (): void => {
      if (expiryTimer !== undefined) window.clearTimeout(expiryTimer);
      window.removeEventListener(AUTH_EXPIRED_EVENT, notifyAndSignIn);
      window.removeEventListener(AUTH_CHANGED_EVENT, scheduleExpiry);
    };
  }, [navigate, location]);

  return null;
}

const routes = createRoutesFromElements(
  <>
    <Route path="/login" element={<Login />} />
    <Route path="/register" element={<Register />} />
    <Route path="/" element={<Navigate to="/app" replace />} />
    <Route
      path="/app/*"
      element={
        <ProtectedRoute>
          <AuthenticatedApp />
        </ProtectedRoute>
      }
    />
    <Route path="*" element={<NotFound />} />
  </>,
);

function AppRoutes(): JSX.Element | null {
  return useRoutes(routes);
}

function Root(): JSX.Element {
  useDisplayTimezone();

  return (
    <SitePresentationProvider>
      <ErrorBoundary>
        <AuthSessionManager />
        <Suspense fallback={<RouteFallback />}>
          <AppRoutes />
          <Toaster />
        </Suspense>
      </ErrorBoundary>
    </SitePresentationProvider>
  );
}

export default Root;
