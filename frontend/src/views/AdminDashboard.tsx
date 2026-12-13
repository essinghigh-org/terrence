import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Navigate, useOutletContext } from "react-router-dom";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { fetchApi } from "../lib/api";
import type { LayoutOutletContext } from "../components/Layout";
import { ErrorPanel } from "../components/ui/error-panel";
import { Spinner } from "../components/ui/spinner";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { toast } from "../components/ui/toast";
import { PageHeader, PageShell } from "../components/PageHeader";
import { SecurityOverview } from "./admin/security";
import { UsersAdmin } from "./admin/users";
import { AdminInventory } from "./admin/inventory";
import { RunsAdmin } from "./admin/runs";
import { VersionsAdmin } from "./admin/versions";
import { AuditAdmin } from "./admin/audit";
import type { AdminSection, DataItem } from "./admin/types";

const AuthenticationSettings = lazy(
  async (): Promise<{ default: () => React.JSX.Element }> => import("./admin/authentication-settings"),
);
const titles: Record<AdminSection, string> = {
  security: "Site overview",
  auth: "Authentication",
  audit: "Audit log",
  users: "Registered users",
  orgs: "Organizations",
  workspaces: "Workspaces",
  runs: "Run queue",
  versions: "Tool versions",
};
const collections = {
  audit: "audit-logs",
  users: "users",
  orgs: "organizations",
  workspaces: "workspaces",
  runs: "runs",
  versions: "terraform-versions",
};

function Loading(): React.JSX.Element {
  return (
    <p role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
      <Spinner /> Loading…
    </p>
  );
}

export function AdminDashboard({ section }: Readonly<{ section: AdminSection }>): React.JSX.Element {
  const { accountLoaded, siteAdmin } = useOutletContext<LayoutOutletContext>();
  const [revision, setRevision] = useState(0);
  if (!accountLoaded)
    return (
      <p role="status" className="p-8 text-sm text-muted-foreground">
        Checking site administration access…
      </p>
    );
  if (!siteAdmin) return <Navigate to="/app" replace />;
  const refresh = (): void => {
    setRevision((version): number => version + 1);
  };
  return (
    <PageShell variant={section === "auth" ? "form" : section === "security" ? "standard" : "wide"}>
      <PageHeader
        eyebrow="Site administration"
        title={titles[section]}
        action={
          <Button
            variant="outline"
            size="sm"
            aria-label="Refresh"
            title="Refresh"
            className="max-sm:size-10 max-sm:px-0"
            onClick={refresh}
          >
            <RefreshCw aria-hidden="true" />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
        }
      />
      {/* Only the active section holds data or secrets. Switching sections
          discards its state and unmounts any outstanding confirmation. */}
      {section === "auth" ? (
        <Suspense fallback={<Loading />}>
          <AuthenticationSettings key={revision} />
        </Suspense>
      ) : section === "security" ? (
        <SecurityOverview key={revision} onRetry={refresh} />
      ) : (
        <AdminCollection key={section} section={section} revision={revision} refresh={refresh} />
      )}
    </PageShell>
  );
}

type Collection = {
  data: DataItem[];
  meta?: {
    "queue-inspector"?: Record<string, unknown>;
    pagination?: { "total-pages": number; "total-count": number };
  };
};

function collectionPath(section: keyof typeof collections, page: number, query: string): string {
  const params = new URLSearchParams();
  if (page > 1) params.set("page[number]", String(page));
  if (query !== "") params.set("q", query);
  return `/api/v2/admin/${collections[section]}${params.size === 0 ? "" : "?" + params.toString()}`;
}

function AdminCollection({
  section,
  revision,
  refresh,
}: Readonly<{
  section: keyof typeof collections;
  revision: number;
  refresh: () => void;
}>): React.JSX.Element {
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const search = useCallback((value: string): void => {
    setPage(1);
    setQuery(value);
  }, []);
  const [rows, setRows] = useState<Collection | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const url = collectionPath(section, page, query);
  useEffect((): (() => void) => {
    const controller = new AbortController();
    const { signal } = controller;
    setError(null);
    setLoading(true);
    void fetchApi<Collection>(url, { signal })
      .then((response): void => {
        if (signal.aborted) return;
        if (!Array.isArray(response.data)) throw new Error("The server returned an invalid collection.");
        const last = response.meta?.pagination?.["total-pages"] ?? 1;
        if (page > last) {
          setPage(Math.max(last, 1));
          return;
        }
        setRows(response);
        setLoading(false);
      })
      .catch((cause: unknown): void => {
        if (signal.aborted) return;
        setError(cause instanceof Error ? cause : new Error("Could not load this list."));
        setLoading(false);
      });
    return (): void => {
      controller.abort();
    };
  }, [url, page, revision]);
  if (error !== null)
    return <ErrorPanel title={`Could not load ${titles[section].toLowerCase()}`} error={error} onRetry={refresh} />;
  if (rows === null) return <Loading />;
  const pagination = rows.meta?.pagination ?? { "total-pages": 1, "total-count": rows.data.length };
  const pages = pagination["total-pages"];
  return (
    <div className="space-y-4" aria-busy={loading}>
      {section === "users" ? (
        <UserDirectory
          users={rows.data}
          refresh={refresh}
          serverSearch={pages > 1 || query !== ""}
          query={query}
          onQuery={search}
          loading={loading}
        />
      ) : loading ? (
        <Loading />
      ) : section === "runs" ? (
        <RunQueue rows={rows} refresh={refresh} />
      ) : section === "versions" ? (
        <ToolVersions tfVersions={rows.data} refresh={refresh} />
      ) : section === "orgs" || section === "workspaces" ? (
        <AdminInventory items={rows.data} workspace={section === "workspaces"} />
      ) : (
        <AuditAdmin auditLogs={rows.data} />
      )}
      {pages > 1 && (
        <PageControls
          section={section}
          page={page}
          pages={pages}
          total={pagination["total-count"]}
          setPage={setPage}
          loading={loading}
        />
      )}
    </div>
  );
}

function PageControls({
  section,
  page,
  pages,
  total,
  setPage,
  loading,
}: Readonly<{
  section: AdminSection;
  page: number;
  pages: number;
  total: number;
  setPage: (page: number) => void;
  loading: boolean;
}>): React.JSX.Element {
  return (
    <nav aria-label={`${titles[section]} pages`} className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-muted-foreground tabular-nums" role="status">
        Page {page} of {pages} · {total} results
      </p>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={loading || page === 1}
          onClick={(): void => {
            setPage(page - 1);
          }}
        >
          <ChevronLeft aria-hidden="true" />
          Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={loading || page === pages}
          onClick={(): void => {
            setPage(page + 1);
          }}
        >
          Next
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    </nav>
  );
}

function RunQueue({ rows, refresh }: Readonly<{ rows: Collection; refresh: () => void }>): React.JSX.Element {
  const [pending, setPending] = useState<{ runId: string; force: boolean } | null>(null);
  const [canceling, setCanceling] = useState(false);
  const handleCancelRun = async (): Promise<void> => {
    if (pending === null || canceling) return;
    const { runId, force } = pending;
    setCanceling(true);
    try {
      await fetchApi(`/api/v2/admin/runs/${encodeURIComponent(runId)}/actions/${force ? "force-cancel" : "cancel"}`, {
        method: "POST",
      });
      refresh();
      toast.add({ title: force ? "Run force-canceled" : "Run canceled", type: "success" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error canceling run";
      toast.add({ title: "Could not cancel run", description: msg, type: "error" });
    } finally {
      setPending(null);
      setCanceling(false);
    }
  };

  const force = pending?.force === true;
  return (
    <>
      <RunsAdmin
        runs={rows.data}
        queueMeta={rows.meta?.["queue-inspector"] ?? null}
        handleCancelRun={(runId, forceCancel = false): void => {
          setPending({ runId, force: forceCancel });
        }}
      />
      <ConfirmDialog
        open={pending !== null}
        loading={canceling}
        title={force ? "Force cancel run?" : "Cancel run?"}
        description={
          <>
            Run <code className="break-all">{pending?.runId}</code> will stop.{" "}
            {force
              ? "Forcing a stop during an apply can leave changes outside state. Check the workspace before running again."
              : "Changes already applied will remain."}
          </>
        }
        confirmText={force ? "Force cancel" : "Cancel run"}
        cancelText="Keep running"
        onOpenChange={(open): void => {
          if (!open && !canceling) setPending(null);
        }}
        onConfirm={handleCancelRun}
      />
    </>
  );
}

function ToolVersions({
  tfVersions,
  refresh,
}: Readonly<{ tfVersions: DataItem[]; refresh: () => void }>): React.JSX.Element {
  const [newVersion, setNewVersion] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newSha, setNewSha] = useState("");
  const [saving, setSaving] = useState(false);
  const handleAddVersion = async (e: React.SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (saving || newVersion === "") return;
    setSaving(true);
    try {
      await fetchApi("/api/v2/admin/terraform-versions", {
        method: "POST",
        body: JSON.stringify({
          data: {
            attributes: {
              version: newVersion,
              url: newUrl !== "" ? newUrl : null,
              sha: newSha !== "" ? newSha : null,
            },
          },
        }),
      });
      setNewVersion("");
      setNewUrl("");
      setNewSha("");
      refresh();
      toast.add({ title: "Terraform version added", type: "success" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error adding version";
      toast.add({ title: "Could not add Terraform version", description: msg, type: "error" });
    } finally {
      setSaving(false);
    }
  };
  const [versionToDelete, setVersionToDelete] = useState<{ id: string; label: string } | null>(null);
  const handleDeleteVersion = async (id: string): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      await fetchApi(`/api/v2/admin/terraform-versions/${encodeURIComponent(id)}`, { method: "DELETE" });
      refresh();
      toast.add({ title: "Terraform version deleted", type: "success" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error deleting version";
      toast.add({ title: "Could not delete Terraform version", description: msg, type: "error" });
    } finally {
      setVersionToDelete(null);
      setSaving(false);
    }
  };

  return (
    <>
      <VersionsAdmin
        saving={saving}
        handleAddVersion={handleAddVersion}
        newVersion={newVersion}
        setNewVersion={setNewVersion}
        newUrl={newUrl}
        setNewUrl={setNewUrl}
        newSha={newSha}
        setNewSha={setNewSha}
        tfVersions={tfVersions}
        setVersionToDelete={setVersionToDelete}
      />
      <ConfirmDialog
        loading={saving}
        open={versionToDelete !== null}
        onOpenChange={(open): void => {
          if (!open && !saving) setVersionToDelete(null);
        }}
        title="Delete Terraform Version"
        description={`Permanently delete version "${versionToDelete?.label ?? ""}" from the registered binaries? This cannot be undone. Runs pinned to it will fail until a replacement version is registered.`}
        confirmText="Delete Version"
        confirmVariant="destructive"
        requireText={versionToDelete?.label}
        onConfirm={async (): Promise<void> => {
          if (versionToDelete !== null) {
            await handleDeleteVersion(versionToDelete.id);
          }
        }}
      />
    </>
  );
}

function UserDirectory({
  users,
  refresh,
  serverSearch,
  query,
  onQuery,
  loading,
}: Readonly<{
  users: DataItem[];
  refresh: () => void;
  serverSearch: boolean;
  query: string;
  onQuery: (value: string) => void;
  loading: boolean;
}>): React.JSX.Element {
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [deleteUserId, setDeleteUserId] = useState<{ id: string; label: string } | null>(null);
  const [newUsername, setNewUsername] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newIsAdmin, setNewIsAdmin] = useState(false);
  const [deletingUser, setDeletingUser] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [createUserError, setCreateUserError] = useState<string | null>(null);
  const resetCreateForm = (): void => {
    setNewUsername("");
    setNewEmail("");
    setNewPassword("");
    setNewIsAdmin(false);
    setCreateUserError(null);
  };
  const handleCreateUser = async (e: React.SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (creatingUser) return;
    const username = newUsername.trim();
    if (username === "" || newPassword.length < 10) {
      setCreateUserError("Username is required and password must be at least 10 characters.");
      return;
    }
    setCreatingUser(true);
    setCreateUserError(null);
    try {
      await fetchApi("/api/v2/admin/users", {
        method: "POST",
        body: JSON.stringify({
          data: {
            type: "users",
            attributes: {
              username,
              email: newEmail.trim() !== "" ? newEmail.trim() : null,
              password: newPassword,
              "is-site-admin": newIsAdmin,
            },
          },
        }),
      });
      setCreateDialogOpen(false);
      resetCreateForm();
      refresh();
      toast.add({ title: "User created", type: "success" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error creating user";
      setCreateUserError(msg);
    } finally {
      setCreatingUser(false);
    }
  };
  const handleDeleteUser = async (id: string): Promise<void> => {
    if (deletingUser) return;
    setDeletingUser(true);
    try {
      await fetchApi(`/api/v2/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" });
      setDeleteUserId(null);
      refresh();
      toast.add({ title: "User deleted", type: "success" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error deleting user";
      toast.add({ title: "Could not delete user", description: msg, type: "error" });
    } finally {
      setDeletingUser(false);
    }
  };

  return (
    <>
      <UsersAdmin
        users={users}
        setCreateDialogOpen={setCreateDialogOpen}
        setDeleteUserId={setDeleteUserId}
        loadAdminData={refresh}
        remote={serverSearch ? { query, onQuery, loading } : undefined}
      />
      {/* Create User Dialog */}
      <Dialog
        open={createDialogOpen}
        onOpenChange={(open: boolean): void => {
          if (!open && !creatingUser) {
            setCreateDialogOpen(false);
            resetCreateForm();
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Create New User</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreateUser} className="flex flex-col gap-4">
            {createUserError !== null && (
              <div
                role="alert"
                className="p-3 bg-destructive/10 border border-destructive/30 rounded-md text-destructive text-sm"
              >
                {createUserError}
              </div>
            )}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground/85" htmlFor="admin-new-username">
                Username *
              </label>
              <Input
                id="admin-new-username"
                name="username"
                autoComplete="username"
                spellCheck={false}
                placeholder="jdoe"
                value={newUsername}
                onChange={(e): void => {
                  setNewUsername(e.target.value);
                }}
                required
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground/85" htmlFor="admin-new-email">
                Email (optional)
              </label>
              <Input
                id="admin-new-email"
                name="email"
                type="email"
                autoComplete="email"
                placeholder="jdoe@example.com"
                value={newEmail}
                onChange={(e): void => {
                  setNewEmail(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground/85" htmlFor="admin-new-password">
                Password *
              </label>
              <Input
                id="admin-new-password"
                name="password"
                type="password"
                autoComplete="new-password"
                placeholder="At least 10 characters"
                value={newPassword}
                onChange={(e): void => {
                  setNewPassword(e.target.value);
                }}
                required
                minLength={10}
              />
            </div>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                id="new-user-site-admin"
                name="site-admin"
                type="checkbox"
                checked={newIsAdmin}
                onChange={(e): void => {
                  setNewIsAdmin(e.target.checked);
                }}
                className="size-4 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Grant site admin privileges"
              />
              Grant site admin privileges
            </label>
            {newIsAdmin && (
              <p className="text-sm text-warning-text">
                This account will be able to manage every organization, user and site setting.
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={(): void => {
                  setCreateDialogOpen(false);
                  resetCreateForm();
                }}
                disabled={creatingUser}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={creatingUser}>
                {creatingUser ? "Creating…" : "Create User"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {/* Delete User Confirmation */}
      <ConfirmDialog
        loading={deletingUser}
        open={deleteUserId !== null}
        onOpenChange={(open): void => {
          if (!open && !deletingUser) setDeleteUserId(null);
        }}
        title="Delete User"
        description={`Permanently delete user "${deleteUserId?.label ?? ""}"? This action cannot be undone. Access will be revoked. Existing audit events remain on file.`}
        confirmText="Delete User"
        confirmVariant="destructive"
        requireText={deleteUserId?.label}
        onConfirm={async (): Promise<void> => {
          if (deleteUserId !== null) {
            await handleDeleteUser(deleteUserId.id);
          }
        }}
      />
    </>
  );
}
