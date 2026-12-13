import { useState, useEffect } from "react";
import { fetchApi } from "../../lib/api";
import { MoreHorizontal, Plus, Search } from "lucide-react";
import { Card, CardContent, CardHeader } from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { toast } from "../../components/ui/toast";
import { ConfirmDialog } from "../../components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table";
import { type DataItem } from "./types";

type UserAction = { id: string; label: string; path: string; title: string; description: string };

function UserEditDialog({
  editingUser,
  resetUser,
  username,
  email,
  password,
  confirmation,
  saving,
  error,
  onUsernameChange,
  onEmailChange,
  onPasswordChange,
  onConfirmationChange,
  onClose,
  onSubmit,
  onOpenChange,
}: Readonly<{
  editingUser: DataItem | null;
  resetUser: DataItem | null;
  username: string;
  email: string;
  password: string;
  confirmation: string;
  saving: boolean;
  error: string;
  onUsernameChange: (value: string) => void;
  onEmailChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onConfirmationChange: (value: string) => void;
  onClose: () => void;
  onSubmit: (event: React.SyntheticEvent) => Promise<void>;
  onOpenChange: (open: boolean) => void;
}>): React.JSX.Element {
  return (
    <Dialog open={editingUser !== null || resetUser !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {resetUser !== null ? `Reset password for ${resetUser.attributes.username ?? resetUser.id}` : "Edit user"}
          </DialogTitle>
          <DialogDescription>
            {resetUser !== null
              ? "Set a temporary password and share it securely. This signs the user out, revokes their API tokens, and requires a new password at next sign-in. Their MFA remains enabled."
              : "Update the account name and email address. Changing the email requires it to be verified again."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="space-y-4">
          {resetUser !== null ? (
            <>
              <div className="space-y-2">
                <label htmlFor="admin-reset-password" className="text-sm font-medium">
                  Temporary password
                </label>
                <Input
                  id="admin-reset-password"
                  name="new-password"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={password}
                  onInput={(event): void => {
                    onPasswordChange(event.currentTarget.value);
                  }}
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="admin-reset-confirmation" className="text-sm font-medium">
                  Confirm temporary password
                </label>
                <Input
                  id="admin-reset-confirmation"
                  name="password-confirmation"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirmation}
                  onInput={(event): void => {
                    onConfirmationChange(event.currentTarget.value);
                  }}
                />
              </div>
            </>
          ) : (
            <>
              <div className="space-y-2">
                <label htmlFor="admin-edit-username" className="text-sm font-medium">
                  Username
                </label>
                <Input
                  id="admin-edit-username"
                  name="username"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  value={username}
                  onInput={(event): void => {
                    onUsernameChange(event.currentTarget.value);
                  }}
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="admin-edit-email" className="text-sm font-medium">
                  Email (optional)
                </label>
                <Input
                  id="admin-edit-email"
                  name="email"
                  type="email"
                  autoComplete="off"
                  spellCheck={false}
                  value={email}
                  onInput={(event): void => {
                    onEmailChange(event.currentTarget.value);
                  }}
                />
              </div>
            </>
          )}
          {error !== "" && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Spinner data-icon="inline-start" />}
              {resetUser !== null ? "Reset password" : "Save changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type RemoteSearch = Readonly<{ query: string; onQuery: (value: string) => void; loading: boolean }>;

function useDirectorySearch(
  users: DataItem[],
  remote: RemoteSearch | undefined,
): Readonly<{
  search: string;
  setSearch: (value: string) => void;
  pending: boolean;
  visibleUsers: DataItem[];
  needle: string;
}> {
  const [search, setSearch] = useState(remote?.query ?? "");
  const needle = search.trim().toLowerCase();
  // A complete page can be searched immediately. Larger installations
  // search the entire directory on the server, never only the visible page.
  const onQuery = remote?.onQuery;
  const query = remote?.query;
  const pending = remote?.loading === true || (query !== undefined && query !== search.trim());
  useEffect((): (() => void) | undefined => {
    const next = search.trim();
    if (onQuery === undefined || query === next) return;
    const timer = window.setTimeout((): void => {
      onQuery(next);
    }, 180);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [onQuery, query, search]);
  const visibleUsers =
    remote !== undefined
      ? users
      : users.filter((user): boolean =>
          `${user.attributes.username ?? ""} ${user.attributes.email ?? ""}`.toLowerCase().includes(needle),
        );

  return { search, setSearch, pending, visibleUsers, needle };
}

export function UsersAdmin(
  props: Readonly<{
    users: DataItem[];
    setCreateDialogOpen: React.Dispatch<React.SetStateAction<boolean>>;
    setDeleteUserId: React.Dispatch<React.SetStateAction<{ id: string; label: string } | null>>;
    loadAdminData: () => void | Promise<void>;
    remote?: RemoteSearch | undefined;
  }>,
): React.JSX.Element {
  const { users, setCreateDialogOpen, setDeleteUserId, loadAdminData, remote } = props;
  const [editingUser, setEditingUser] = useState<DataItem | null>(null);
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [resetUser, setResetUser] = useState<DataItem | null>(null);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pendingAction, setPendingAction] = useState<UserAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { search, setSearch, pending, visibleUsers, needle } = useDirectorySearch(users, remote);

  const closeForm = (): void => {
    setEditingUser(null);
    setResetUser(null);
    setPassword("");
    setConfirmation("");
    setError("");
  };

  const saveUser = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    const target = resetUser ?? editingUser;
    if (target === null) return;
    if (resetUser !== null && password !== confirmation) {
      setError("Passwords do not match.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await fetchApi(
        `/api/v2/admin/users/${encodeURIComponent(target.id)}${resetUser !== null ? "/actions/reset_password" : ""}`,
        {
          method: resetUser !== null ? "POST" : "PATCH",
          body: JSON.stringify({
            data: {
              type: "users",
              attributes:
                resetUser !== null
                  ? { password, "password-confirmation": confirmation }
                  : { username: username.trim(), email: email.trim() === "" ? null : email.trim() },
            },
          }),
        },
      );
      toast.add({
        title: resetUser !== null ? "Password reset. Share the temporary password securely." : "User updated",
        type: "success",
      });
      closeForm();
      await loadAdminData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not update this user. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const confirmAction = async (): Promise<void> => {
    if (pendingAction === null || saving) return;
    setSaving(true);
    setError("");
    try {
      await fetchApi(`/api/v2/admin/users/${encodeURIComponent(pendingAction.id)}/actions/${pendingAction.path}`, {
        method: "POST",
      });
      toast.add({ title: `${pendingAction.label} updated`, type: "success" });
      setPendingAction(null);
      await loadAdminData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not update this user. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="@container">
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative min-w-0 max-w-md flex-1 basis-56">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              name="user-search"
              type="search"
              autoComplete="off"
              aria-label="Search users"
              placeholder="Search by name or email…"
              className="pl-9"
              value={search}
              onInput={(event): void => {
                setSearch(event.currentTarget.value);
              }}
            />
          </div>
          <Button
            size="sm"
            onClick={(): void => {
              setCreateDialogOpen(true);
            }}
          >
            <Plus data-icon="inline-start" />
            Create user
          </Button>
        </CardHeader>
        <CardContent className="space-y-4 px-0">
          <div className="border-y">
            <Table scrollLabel="User directory" className="@max-2xl:block">
              <TableHeader className="@max-2xl:sr-only">
                <TableRow>
                  <TableHead>User</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="@max-2xl:block">
                {pending ? (
                  <TableRow>
                    <TableCell colSpan={4} className="py-8 text-center">
                      <span role="status">Loading accounts…</span>
                    </TableCell>
                  </TableRow>
                ) : visibleUsers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                      {needle === "" ? "No users found." : "No users match your search."}
                      {needle !== "" && (
                        <Button
                          variant="link"
                          onClick={(): void => {
                            setSearch("");
                          }}
                        >
                          Clear search
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ) : (
                  visibleUsers.map((user): React.JSX.Element => {
                    const label = user.attributes.username ?? user.id;
                    const admin = user.attributes["is-site-admin"] === true;
                    const suspended = user.attributes["is-suspended"] === true;
                    return (
                      <TableRow
                        key={user.id}
                        className="@max-2xl:grid @max-2xl:grid-cols-[minmax(0,1fr)_auto] @max-2xl:items-center @max-2xl:gap-2 @max-2xl:p-4 @max-2xl:*:p-0"
                      >
                        <TableCell className="@2xl:min-w-40 @max-2xl:col-span-2">
                          <div className="font-medium break-all whitespace-normal">{label}</div>
                          <div className="text-xs text-muted-foreground break-all whitespace-normal">
                            {user.attributes.email ?? "No email address"}
                          </div>
                        </TableCell>
                        <TableCell>
                          {admin ? "Site admin" : user.attributes["is-site-auditor"] === true ? "Site auditor" : "User"}
                        </TableCell>
                        <TableCell>
                          <span className={suspended ? "text-destructive" : "text-muted-foreground"}>
                            {suspended ? "Suspended" : "Active"}
                          </span>
                          {user.attributes["must-change-password"] === true && (
                            <p className="mt-1 whitespace-normal text-xs text-muted-foreground">
                              Password change required
                            </p>
                          )}
                        </TableCell>
                        <TableCell className="@max-2xl:col-span-2">
                          <div className="flex flex-wrap items-center justify-end gap-1 @max-2xl:justify-start">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={(): void => {
                                setError("");
                                setUsername(label);
                                setEmail(user.attributes.email ?? "");
                                setEditingUser(user);
                              }}
                            >
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={user.attributes["can-reset-password"] === false}
                              title={
                                user.attributes["can-reset-password"] === false
                                  ? "Password managed by an identity provider"
                                  : undefined
                              }
                              onClick={(): void => {
                                setError("");
                                setPassword("");
                                setConfirmation("");
                                setResetUser(user);
                              }}
                            >
                              Reset password
                            </Button>
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                render={
                                  <Button size="icon-sm" variant="ghost" aria-label={`More actions for ${label}`}>
                                    <MoreHorizontal aria-hidden="true" />
                                  </Button>
                                }
                              />
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={(): void => {
                                    setError("");
                                    setPendingAction({
                                      id: user.id,
                                      label,
                                      path: admin ? "revoke_admin" : "grant_admin",
                                      title: admin ? "Remove site-admin access?" : "Grant site-admin access?",
                                      description: admin
                                        ? `${label} will lose access to instance-wide settings and user administration.`
                                        : `${label} will be able to manage every organization, user, and instance setting.`,
                                    });
                                  }}
                                >
                                  {admin ? "Demote" : "Promote"}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onClick={(): void => {
                                    setError("");
                                    setPendingAction({
                                      id: user.id,
                                      label,
                                      path: suspended ? "unsuspend" : "suspend",
                                      title: suspended ? "Restore access?" : "Suspend this user?",
                                      description: suspended
                                        ? `${label} will be able to sign in again.`
                                        : `${label} will be signed out and their API tokens revoked. You can restore access later.`,
                                    });
                                  }}
                                >
                                  {suspended ? "Unsuspend" : "Suspend"}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onClick={(): void => {
                                    setError("");
                                    setPendingAction({
                                      id: user.id,
                                      label,
                                      path: "disable_two_factor",
                                      title: "Reset multi-factor authentication?",
                                      description: `This removes the authenticator for ${label}. They will need to enroll MFA again.`,
                                    });
                                  }}
                                >
                                  Reset MFA
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  className="text-destructive"
                                  onClick={(): void => {
                                    setDeleteUserId({ id: user.id, label });
                                  }}
                                >
                                  Delete user
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
          <p className="px-(--card-spacing) text-sm text-muted-foreground">
            Add users to an organization to grant workspace access. Site admins can manage every organization.
          </p>
        </CardContent>
      </Card>
      <UserEditDialog
        editingUser={editingUser}
        resetUser={resetUser}
        username={username}
        email={email}
        password={password}
        confirmation={confirmation}
        saving={saving}
        error={error}
        onUsernameChange={(value: string): void => {
          setUsername(value);
        }}
        onEmailChange={(value: string): void => {
          setEmail(value);
        }}
        onPasswordChange={(value: string): void => {
          setPassword(value);
        }}
        onConfirmationChange={(value: string): void => {
          setConfirmation(value);
        }}
        onClose={closeForm}
        onSubmit={saveUser}
        onOpenChange={(open): void => {
          if (!open && !saving) closeForm();
        }}
      />
      <ConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(open): void => {
          if (!open && !saving) {
            setPendingAction(null);
            setError("");
          }
        }}
        title={pendingAction?.title ?? "Update user?"}
        description={
          <>
            {pendingAction?.description}
            {error !== "" && (
              <span role="alert" className="mt-2 block text-destructive">
                {error}
              </span>
            )}
          </>
        }
        confirmText="Confirm change"
        loading={saving}
        onConfirm={confirmAction}
      />
    </div>
  );
}
