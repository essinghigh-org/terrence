import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { ChevronDown, KeyRound, MailPlus, Plus, ShieldCheck, Trash2, UserMinus, Users } from "lucide-react";
import { fetchNavigationData } from "../lib/navigation-data";
import { ApiError, fetchApi } from "../lib/api";
import { isRecord, isString, isNumber } from "../lib/type-guards";
import { useUnsavedChangesWarning } from "../lib/use-unsaved-changes";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card";
import { Field, FieldGroup, FieldLabel, FieldDescription } from "../components/ui/field";
import { Select } from "../components/ui/select";
import { Checkbox } from "../components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table";
import { toast } from "../components/ui/toast";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import { Disclosure } from "../components/ui/disclosure";
import { ErrorPanel } from "../components/ui/error-panel";
import { FieldErrorList } from "../components/ui/field-error-list";
import { OrganizationCidrRanges } from "../components/OrganizationCidrRanges";
import { OrganizationTags } from "../components/OrganizationTags";
import { OrganizationSshKeys } from "../components/OrganizationSshKeys";
import { OrganizationApiTokens } from "../components/OrganizationApiTokens";
import { TeamApiTokensDialog } from "../components/TeamApiTokensDialog";
import { PageHeader, PageShell, SettingsSection } from "../components/PageHeader";
import type { JsonObject } from "@/lib/json";

type UserRef = Readonly<{ id: string }>;
type Team = Readonly<{
  id: string;
  attributes: JsonObject;
  relationships?: { users?: { data?: UserRef[] } };
}>;
type Role = Readonly<{
  id: string;
  attributes: { name: string; description?: string | null; permissions?: Record<string, boolean> };
}>;
type Membership = Readonly<{
  id: string;
  attributes: { email?: string | null; username?: string | null; role?: string; status?: string };
  relationships?: { user?: { data?: UserRef | null } };
}>;
type Permissions = Readonly<{
  "can-update"?: boolean;
  "can-destroy"?: boolean;
  "can-create-team"?: boolean;
  "can-manage-users"?: boolean;
  "can-update-organization-access"?: boolean;
}>;
type Organization = Readonly<{
  id: string;
  attributes: JsonObject & { name: string; permissions?: Permissions };
  relationships?: { "data-retention-policy"?: { data?: { id: string } | null } };
}>;
type OrganizationProps = Readonly<{ org: Organization; endpoint: string }>;

const tabNames = {
  general: "General",
  teams: "Teams",
  roles: "Roles",
  users: "Users",
  tags: "Tags",
  cidr: "IP allowlists",
  "ssh-keys": "SSH keys",
  "api-tokens": "API tokens",
};
type SettingsTab = keyof typeof tabNames;

function isSettingsTab(tab: string | null): tab is SettingsTab {
  return tab !== null && Object.hasOwn(tabNames, tab);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("The request failed. Try again.");
}

/** Keep the latest read for this mounted section. A slow retry must never replace a later edit. */
function useRead<T>(endpoint: string, read: (url: string, signal: AbortSignal) => Promise<T>) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const active = useRef<AbortController | null>(null);
  const refresh = useCallback(
    async (next?: { url: string; merge: (before: T, page: T) => T }): Promise<void> => {
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      setLoading(true);
      setError(null);
      try {
        const result = await read(next?.url ?? endpoint, controller.signal);
        if (!controller.signal.aborted)
          setValue((before) => (before !== null && next !== undefined ? next.merge(before, result) : result));
      } catch (caught: unknown) {
        if (!controller.signal.aborted) setError(asError(caught));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [endpoint, read],
  );
  useEffect(() => {
    void refresh();
    return () => active.current?.abort();
  }, [refresh]);
  return { value, setValue, error, loading, refresh };
}

function useSave() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function save<T>(request: () => Promise<T>, onSuccess: (value: T) => void, title: string): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const value = await request();
      if (!mounted.current) return;
      onSuccess(value);
      toast.add({ title, type: "success" });
    } catch (caught: unknown) {
      setError(asError(caught));
    } finally {
      setSaving(false);
    }
  }
  return { saving, error, save };
}

async function readOrganization(endpoint: string, signal: AbortSignal): Promise<Organization> {
  const { data } = await fetchNavigationData<{ data: Organization }>(endpoint, { signal });
  if (
    !isString(data.attributes.name) ||
    data.attributes.name !== decodeURIComponent(endpoint.slice(endpoint.lastIndexOf("/") + 1))
  ) {
    throw new Error("The returned organization does not match the requested name.");
  }
  return data;
}

export function OrganizationSettings(): React.JSX.Element {
  const { orgName = "" } = useParams<{ orgName: string }>();
  // Route parameters can change without a router remount. Never carry drafts, permissions,
  // pending confirmations or one-time API tokens between organizations.
  return <OrganizationScope key={orgName} orgName={orgName} />;
}

function organizationExternalId(org: Organization): string {
  const id = org.attributes["external-id"];
  return isString(id) ? id : "";
}

function OrganizationScope({ orgName }: Readonly<{ orgName: string }>): React.JSX.Element {
  const [search] = useSearchParams();
  const requested = search.get("tab");
  const tab = isSettingsTab(requested) ? requested : "general";
  const endpoint = `/organizations/${encodeURIComponent(orgName)}`;
  const { value: org, setValue, error, refresh } = useRead(endpoint, readOrganization);
  if (error !== null) {
    return (
      <PageShell variant="form">
        <ErrorPanel
          title="Could not load organization settings"
          error={error}
          onRetry={() => void refresh()}
          retryLabel="Try again"
        />
      </PageShell>
    );
  }
  if (org === null) {
    return (
      <PageShell role="status" aria-label="Loading organization settings" variant="form">
        <div className="h-9 w-full max-w-72 animate-pulse rounded bg-muted" />
        <div className="h-56 animate-pulse rounded-xl border bg-muted/50" />
        <div className="h-40 animate-pulse rounded-xl border bg-muted/50" />
      </PageShell>
    );
  }
  const id = organizationExternalId(org);
  return (
    <PageShell variant="form">
      <PageHeader
        breadcrumbs={[
          { label: "Dashboard", to: "/app" },
          { label: orgName, to: `/app/${encodeURIComponent(orgName)}` },
          { label: tabNames[tab] },
        ]}
        title="Organization Settings"
      />
      {tab === "general" && <GeneralSettings org={org} endpoint={endpoint} onSaved={setValue} />}
      {(tab === "teams" || tab === "users") && <Directory org={org} endpoint={endpoint} showTeams={tab === "teams"} />}
      {tab === "roles" && <Roles org={org} endpoint={endpoint} />}
      {tab === "cidr" && <OrganizationCidrRanges orgName={orgName} />}
      {tab === "tags" && <OrganizationTags orgName={orgName} />}
      {tab === "ssh-keys" && <OrganizationSshKeys orgName={orgName} />}
      {tab === "api-tokens" && (
        <OrganizationApiTokens
          orgId={id}
          orgName={orgName}
          canManage={org.attributes.permissions?.["can-update"] === true && id !== ""}
        />
      )}
    </PageShell>
  );
}

const executionModes = [
  ["remote", "Remote", "Run plans and applies on this Terrence server."],
  ["local", "Local", "Run on your machine and sync state with Terrence."],
  ["agent", "Agent", "Run in an agent pool connected to your network."],
] as const;

const advancedFlags = [
  [
    "aggregated-commit-status-enabled",
    "Aggregate status checks",
    "Send a single GitHub status for all workspace runs triggered by the same event.",
  ],
  [
    "send-passing-statuses-for-untriggered-speculative-plans",
    "Send passing statuses for unaffected pull requests",
    "Mark a pull request as passing when no file triggers match.",
  ],
  [
    "allow-force-delete-workspaces",
    "Workspace administrators can force delete workspaces",
    "Allow administrators to delete locked workspaces or workspaces with managed resources. Otherwise, only owners can do this.",
  ],
  ["stacks-enabled", "Stacks", "Allow project maintainers and owners to create stacks."],
  [
    "show-pre-releases",
    "Show Terraform pre-releases",
    "Include alpha, beta and release candidate versions when choosing a workspace engine.",
  ],
] as const;

function organizationDraft({ attributes }: Organization) {
  const version = attributes["default-terraform-version"];
  const mode = attributes["default-execution-mode"];
  const ttl = attributes["module-test-token-ttl"];
  return {
    name: attributes.name,
    email: isString(attributes["email"]) ? attributes["email"] : "",
    "default-iac-binary": attributes["default-iac-binary"] === "tofu" ? "tofu" : "terraform",
    "default-terraform-version": isString(version) ? version : "latest",
    "default-execution-mode": mode === "local" || mode === "agent" ? mode : "remote",
    "module-test-token-ttl": isNumber(ttl) ? ttl : 600,
    "aggregated-commit-status-enabled": attributes["aggregated-commit-status-enabled"] !== false,
    "send-passing-statuses-for-untriggered-speculative-plans":
      attributes["send-passing-statuses-for-untriggered-speculative-plans"] === true,
    "allow-force-delete-workspaces": attributes["allow-force-delete-workspaces"] === true,
    "stacks-enabled": attributes["stacks-enabled"] === true,
    "show-pre-releases": attributes["show-pre-releases"] === true,
  };
}

function GeneralSettings({
  org,
  endpoint,
  onSaved,
}: OrganizationProps & { onSaved: (org: Organization) => void }): React.JSX.Element {
  const navigate = useNavigate();
  const [draft, setDraft] = useState(() => organizationDraft(org));
  const { save, saving, error } = useSave();
  const writable = org.attributes.permissions?.["can-update"] === true;
  const disabled = saving || !writable;
  const renamed = draft.name.trim() !== org.attributes.name;
  const dirty = JSON.stringify(draft) !== JSON.stringify(organizationDraft(org));
  const [redirect, setRedirect] = useState("");
  const [policyDirty, setPolicyDirty] = useState(false);
  // A successful rename changes the current URL. Retire this form's navigation
  // guard before the PATCH finishes and restore it on failure.
  useUnsavedChangesWarning(dirty && !saving && redirect === "");
  const renameConflict = renamed && policyDirty;
  useEffect(() => {
    if (redirect !== "") void navigate(redirect);
  }, [redirect, navigate]);
  const submit = (event: React.SyntheticEvent): void => {
    event.preventDefault();
    if (disabled || renameConflict) return;
    const attributes = {
      ...draft,
      name: draft.name.trim(),
      email: draft.email.trim() === "" ? null : draft.email.trim(),
    };
    void save(
      async () =>
        fetchApi<{ data: Organization }>(endpoint, {
          method: "PATCH",
          body: JSON.stringify({ data: { attributes } }),
        }),
      ({ data }) => {
        setDraft(organizationDraft(data));
        onSaved(data);
        if (data.attributes.name !== org.attributes.name)
          setRedirect(`/app/${encodeURIComponent(data.attributes.name)}/settings`);
      },
      "Organization settings saved",
    );
  };
  return (
    <>
      <form className="space-y-6" onSubmit={submit}>
        {!writable && (
          <p className="text-sm text-muted-foreground">
            Organization owner access is required to change these settings.
          </p>
        )}
        <SettingsSection title="Organization" description="The name appears in workspace URLs and CLI configuration.">
          <FieldGroup className="grid gap-4 @xl/settings-section:grid-cols-2">
            <Field className="min-w-0">
              <FieldLabel htmlFor="org-name">Organization name</FieldLabel>
              <Input
                id="org-name"
                name="organization-name"
                autoComplete="off"
                spellCheck={false}
                value={draft.name}
                onInput={(event) => {
                  setDraft({ ...draft, name: event.currentTarget.value });
                }}
                disabled={disabled}
                required
              />
              {renamed && (
                <FieldDescription>
                  Update CLI configuration and links after renaming this organization.
                </FieldDescription>
              )}
            </Field>
            <Field className="min-w-0">
              <FieldLabel htmlFor="org-email">Notification email</FieldLabel>
              <Input
                id="org-email"
                name="notification-email"
                autoComplete="email"
                spellCheck={false}
                type="email"
                placeholder="admin@example.com"
                value={draft.email}
                onInput={(event) => {
                  setDraft({ ...draft, email: event.currentTarget.value });
                }}
                disabled={disabled}
              />
            </Field>
          </FieldGroup>
        </SettingsSection>
        <SettingsSection
          title="Workspace defaults"
          description="Choose the engine and where runs execute. You can override these defaults in a workspace."
        >
          <FieldGroup className="grid gap-4 @xl/settings-section:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="org-iac">Default engine</FieldLabel>
              <Select
                id="org-iac"
                name="default-iac-binary"
                value={draft["default-iac-binary"]}
                disabled={disabled}
                onValueChange={(value) => {
                  setDraft({ ...draft, "default-iac-binary": value });
                }}
              >
                <option value="tofu">OpenTofu</option>
                <option value="terraform">Terraform</option>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="org-version">Default engine version</FieldLabel>
              <Input
                id="org-version"
                name="terraform-version"
                autoComplete="off"
                spellCheck={false}
                placeholder="latest"
                required
                value={draft["default-terraform-version"]}
                disabled={disabled}
                onInput={(event) => {
                  setDraft({ ...draft, "default-terraform-version": event.currentTarget.value });
                }}
              />
            </Field>
          </FieldGroup>
          <fieldset className="mt-5 min-w-0">
            <legend className="mb-2 text-sm font-medium">Execution mode</legend>
            <div className="divide-y overflow-hidden rounded-lg border">
              {executionModes.map(([mode, name, description]) => (
                <label
                  key={mode}
                  className="flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm has-checked:bg-primary/5 has-disabled:cursor-default hover:bg-muted/50"
                >
                  <input
                    type="radio"
                    name="org-exec-mode"
                    className="size-4 shrink-0"
                    value={mode}
                    checked={draft["default-execution-mode"] === mode}
                    onChange={() => {
                      setDraft({ ...draft, "default-execution-mode": mode });
                    }}
                    disabled={disabled}
                  />
                  <span className="grid flex-1 gap-0.5 font-medium @3xl/settings-section:grid-cols-[5rem_1fr]">
                    {name}
                    <span className="font-normal text-muted-foreground">{description}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </SettingsSection>
        <Disclosure
          label={
            <>
              <span className="font-semibold">Advanced organization settings</span>
              <span className="mt-1 block font-normal text-muted-foreground">
                Module tests, Git status checks, deletion permissions, stacks and pre-releases
              </span>
            </>
          }
          className="rounded-xl"
          bodyClassName="divide-y px-5"
        >
          <Field className="py-4">
            <FieldLabel htmlFor="org-module-test-token-ttl">Module test token lifetime</FieldLabel>
            <Input
              id="org-module-test-token-ttl"
              name="module-test-token-ttl"
              className="max-w-48"
              type="number"
              min={300}
              max={1800}
              required
              value={draft["module-test-token-ttl"]}
              disabled={disabled}
              onInput={(event) => {
                setDraft({ ...draft, "module-test-token-ttl": Number(event.currentTarget.value) });
              }}
            />
            <FieldDescription>
              New private module tests receive an OIDC token valid for 300 to 1800 seconds.
            </FieldDescription>
          </Field>
          {advancedFlags.map(([field, label, description]) => {
            if (
              field === "send-passing-statuses-for-untriggered-speculative-plans" &&
              draft["aggregated-commit-status-enabled"]
            )
              return null;
            return (
              <label key={field} className="flex items-start gap-3 py-4 text-sm font-medium">
                <Checkbox
                  className="mt-0.5"
                  checked={draft[field]}
                  onCheckedChange={(checked) => {
                    setDraft({ ...draft, [field]: checked });
                  }}
                  disabled={disabled}
                />
                <span>
                  {label}
                  <span className="mt-1 block font-normal text-muted-foreground">{description}</span>
                </span>
              </label>
            );
          })}
        </Disclosure>
        <div className="flex flex-wrap items-center justify-end gap-3">
          <FieldErrorList error={error} className="mr-auto" />
          {dirty && (
            <Button
              variant="outline"
              disabled={disabled}
              onClick={() => {
                setDraft(organizationDraft(org));
              }}
            >
              Discard changes
            </Button>
          )}
          {renameConflict && (
            <p className="text-sm text-muted-foreground">Save or discard retention changes before renaming.</p>
          )}
          <Button type="submit" disabled={disabled || renameConflict}>
            {saving ? "Saving…" : "Save settings"}
          </Button>
        </div>
      </form>
      <RetentionSettings
        org={org}
        endpoint={endpoint}
        onDirty={setPolicyDirty}
        onSaved={(id) => {
          onSaved({ ...org, relationships: { ...org.relationships, "data-retention-policy": { data: { id } } } });
        }}
      />
      <DeleteOrganization org={org} endpoint={endpoint} hasDraft={dirty || policyDirty} />
    </>
  );
}

type Policy = { count: number; days: number };
type PolicyDocument = {
  data: {
    id: string;
    attributes: { "state-versions-count": number | null; "delete-older-than-n-days": number | null };
  };
};
const noLimits: Policy = { count: 0, days: 0 };

function policyValues({ data }: PolicyDocument): Policy {
  return {
    count: data.attributes["state-versions-count"] ?? 0,
    days: data.attributes["delete-older-than-n-days"] ?? 0,
  };
}

type RetentionEvents = Readonly<{ onDirty: (dirty: boolean) => void; onSaved: (id: string) => void }>;

function RetentionSettings({
  org,
  endpoint,
  onDirty,
  onSaved,
}: OrganizationProps & RetentionEvents): React.JSX.Element {
  const url = `${endpoint}/relationships/data-retention-policy`;
  const [initialRelation] = useState(org.relationships?.["data-retention-policy"]?.data);
  const load = useCallback(
    async (path: string, signal: AbortSignal): Promise<Policy> => {
      // A null relationship already tells us the organization has no policy.
      if (initialRelation === null) return noLimits;
      try {
        return policyValues(await fetchApi<PolicyDocument>(path, { signal }));
      } catch (caught: unknown) {
        // Older servers may omit the relationship and signal absence via 404.
        if (initialRelation === undefined && caught instanceof ApiError && caught.status === 404) return noLimits;
        throw caught;
      }
    },
    [initialRelation],
  );
  const { value, error, refresh } = useRead(url, load);
  if (error !== null)
    return <ErrorPanel title="Could not load the retention policy" error={error} onRetry={() => void refresh()} />;
  if (value === null)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading retention policy…
      </p>
    );
  return (
    <RetentionForm
      url={url}
      policy={value}
      onDirty={onDirty}
      onSaved={onSaved}
      canUpdate={org.attributes.permissions?.["can-update"] === true}
      orgName={org.attributes.name}
    />
  );
}

function RetentionForm({
  url,
  policy,
  onDirty,
  onSaved,
  canUpdate,
  orgName,
}: Readonly<{ url: string; policy: Policy; canUpdate: boolean; orgName: string }> &
  RetentionEvents): React.JSX.Element {
  const [saved, setSaved] = useState(policy);
  const [count, setCount] = useState(policy.count);
  const [days, setDays] = useState(policy.days);
  const [confirm, setConfirm] = useState(false);
  const { saving, save, error } = useSave();
  const dirty = saved.count !== count || saved.days !== days;
  const disabled = saving || !canUpdate;
  useUnsavedChangesWarning(dirty);
  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);
  function applyPolicy(): void {
    if (disabled || !dirty) return;
    // A null count preserves the previous limit on the server. Zero clears that rule.
    void save(
      async () =>
        fetchApi<PolicyDocument>(url, {
          method: "POST",
          body: JSON.stringify({
            data: {
              type: days > 0 ? "data-retention-policy-delete-olders" : "data-retention-policy-dont-deletes",
              attributes: { "state-versions-count": count, "delete-older-than-n-days": days > 0 ? days : null },
            },
          }),
        }),
      (result) => {
        const next = policyValues(result);
        onSaved(result.data.id);
        setSaved(next);
        setCount(next.count);
        setDays(next.days);
        setConfirm(false);
      },
      "Organization retention policy saved",
    );
  }
  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !disabled) setConfirm(true);
        }}
      >
        <SettingsSection
          title="Organization data retention"
          description="Workspaces can override these limits. Set either value to zero to disable that rule."
          footer={
            <>
              {dirty && (
                <Button
                  variant="outline"
                  disabled={disabled}
                  onClick={() => {
                    setCount(saved.count);
                    setDays(saved.days);
                  }}
                >
                  Discard retention changes
                </Button>
              )}
              <Button type="submit" disabled={disabled || !dirty}>
                {saving ? "Saving…" : "Save retention policy"}
              </Button>
            </>
          }
        >
          <FieldGroup className="grid gap-4 @xl/settings-section:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="org-retention-count">Keep state versions</FieldLabel>
              <Input
                id="org-retention-count"
                name="retention-count"
                type="number"
                min="0"
                required
                disabled={disabled}
                value={count}
                onInput={(event) => {
                  setCount(Number(event.currentTarget.value));
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="org-retention-days">Delete older than (days)</FieldLabel>
              <Input
                id="org-retention-days"
                name="retention-days"
                type="number"
                min="0"
                required
                disabled={disabled}
                value={days}
                onInput={(event) => {
                  setDays(Number(event.currentTarget.value));
                }}
              />
            </Field>
          </FieldGroup>
          <p className="mt-3 text-sm text-muted-foreground">
            State history expires when either limit is reached. The current state stays available. The age limit also
            applies to completed runs, logs and unused configurations.
          </p>
        </SettingsSection>
      </form>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        loading={saving}
        title="Apply retention policy?"
        description={
          <>
            Saving starts cleanup immediately across {orgName}.{" "}
            {count === 0 ? "No limit on state count." : `State history limit is ${count}.`}{" "}
            {days === 0 ? "No age limit." : `Age limit is ${days} days.`} Expired history may become unavailable.
            {error !== null && (
              <span role="alert" className="mt-2 block text-destructive">
                {error.message}
              </span>
            )}
          </>
        }
        confirmText="Apply policy"
        confirmVariant={days > 0 || count > 0 ? "destructive" : "default"}
        onConfirm={applyPolicy}
      />
    </>
  );
}

function DeleteOrganization({ org, endpoint, hasDraft }: OrganizationProps & { hasDraft: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const { save, error, saving } = useSave();
  const navigate = useNavigate();
  const allowed = org.attributes.permissions?.["can-destroy"] === true && !hasDraft;
  const name = org.attributes.name;
  return (
    <SettingsSection tone="danger" title="Delete organization" description="This action cannot be undone.">
      <p className="mb-4 text-sm">
        Permanently delete {name}, including its workspaces, runs, state versions, variables and configurations.
      </p>
      {hasDraft && (
        <p className="mb-3 text-sm text-muted-foreground">Save or discard changes before deleting the organization.</p>
      )}
      <Button
        variant="outline"
        disabled={!allowed}
        onClick={() => {
          setOpen(true);
        }}
        className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
      >
        <Trash2 aria-hidden="true" /> Delete Organization
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete Organization"
        description={
          <>
            Permanently delete <strong>{name}</strong>, all associated workspaces, state files, runs, variables and team
            memberships.{" "}
            {error !== null && (
              <span role="alert" className="mt-2 block text-destructive">
                {error.message}
              </span>
            )}
          </>
        }
        confirmText="Delete Organization"
        confirmVariant="destructive"
        requireCheckbox="I understand this permanently deletes the organization and all of its data."
        requireText={name}
        loading={saving}
        onConfirm={() => {
          if (allowed)
            void save(
              async () => fetchApi(endpoint, { method: "DELETE" }),
              () => {
                setOpen(false);
                void navigate("/app");
              },
              "Organization deleted",
            );
        }}
      />
    </SettingsSection>
  );
}

const orgPermissions = [
  "manage-workspaces",
  "manage-projects",
  "read-workspaces",
  "read-projects",
  "manage-vcs-settings",
  "manage-agent-pools",
  "manage-modules",
  "manage-providers",
  "manage-policies",
  "manage-run-tasks",
  "manage-policy-overrides",
  "delegate-policy-overrides",
  "manage-membership",
  "manage-teams",
  "manage-organization-access",
] as const;

type Grants = Readonly<Record<string, boolean>>;

function permissionLabel(permission: string): string {
  return permission
    .split("-")
    .map((word) => (word === "vcs" ? "VCS" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

function PermissionGrid({
  grants,
  disabled,
  team = false,
  onToggle,
}: Readonly<{
  grants: Grants;
  disabled: boolean;
  team?: boolean;
  onToggle: (next: Grants) => void;
}>): React.JSX.Element {
  const permissions = team ? [...orgPermissions, "access-secret-teams"] : orgPermissions;
  function toggle(permission: string, enabled: boolean): void {
    const next = { ...grants, [permission]: enabled };
    if (team) {
      if (permission === "manage-projects" && enabled) next["manage-workspaces"] = true;
      if (permission === "manage-workspaces" && !enabled) next["manage-projects"] = false;
      if (permission === "read-projects" && enabled) next["read-workspaces"] = true;
      if (permission === "read-workspaces" && !enabled) next["read-projects"] = false;
    }
    onToggle(next);
  }
  return (
    <div className="@container/grants">
      <div className="grid gap-x-4 @xl/grants:grid-cols-2 @4xl/grants:grid-cols-3">
        {permissions.map((permission) => (
          <label key={permission} className="flex min-h-9 items-center gap-2 py-1 text-sm">
            <Checkbox
              checked={grants[permission] === true}
              disabled={disabled}
              onCheckedChange={(checked) => {
                toggle(permission, checked);
              }}
            />
            {permissionLabel(permission)}
          </label>
        ))}
      </div>
    </div>
  );
}

type Collection<T> = { data: T[]; meta?: { pagination?: { "next-page"?: number | null } } };

async function readCollection<T>(url: string, signal: AbortSignal): Promise<Collection<T>> {
  const result = await fetchApi<Collection<T>>(url, { signal });
  if (!Array.isArray(result.data)) throw new Error("The server returned an invalid collection.");
  return result;
}

function useDirectoryPage<T extends { id: string }>(endpoint: string) {
  const read = useRead(endpoint, readCollection<T>);
  const next = read.value?.meta?.pagination?.["next-page"];
  const more = isNumber(next) && Number.isSafeInteger(next) && next > 1;
  const [appending, setAppending] = useState(false);
  function loadMore(): void {
    if (!more || read.loading) return;
    setAppending(true);
    void read.refresh({
      url: `${endpoint}?page[number]=${next}`,
      merge(previous, page) {
        const byId = new Map(previous.data.map((item) => [item.id, item]));
        for (const item of page.data) byId.set(item.id, item);
        return { ...page, data: Array.from(byId.values()) };
      },
    });
  }
  function refresh(): void {
    setAppending(false);
    void read.refresh();
  }
  function replace(item: T): void {
    read.setValue((previous) =>
      previous === null
        ? null
        : { ...previous, data: previous.data.map((existing) => (item.id === existing.id ? item : existing)) },
    );
  }
  return {
    data: read.value?.data ?? [],
    refresh,
    loading: read.loading && !appending,
    error: appending ? null : read.error,
    replace,
    more,
    loadMore,
    loadingMore: appending && read.loading,
    moreError: appending ? read.error : null,
  };
}

function LoadMore<T extends { id: string }>({
  page,
  label,
}: Readonly<{ page: ReturnType<typeof useDirectoryPage<T>>; label: string }>): React.JSX.Element | null {
  if (!page.more) return null;
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button variant="outline" size="sm" onClick={page.loadMore} disabled={page.loadingMore || page.loading}>
        {page.loadingMore ? "Loading…" : label}
      </Button>
      <FieldErrorList error={page.moreError} />
    </div>
  );
}

function Roles({ org, endpoint }: OrganizationProps): React.JSX.Element {
  const url = `${endpoint}/roles`;
  const { value, error, refresh, setValue } = useRead(url, readCollection<Role>);
  const allowed = org.attributes.permissions?.["can-update-organization-access"] === true;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [grants, setGrants] = useState<Grants>({});
  const create = useSave();
  const update = useSave();
  const creating = !allowed || create.saving;
  function submit(event: React.SyntheticEvent): void {
    event.preventDefault();
    if (creating || name.trim() === "") return;
    void create.save(
      async () =>
        fetchApi<{ data: Role }>(url, {
          method: "POST",
          body: JSON.stringify({
            data: {
              type: "organization-roles",
              attributes: {
                name: name.trim(),
                description: description.trim() === "" ? null : description.trim(),
                permissions: grants,
              },
            },
          }),
        }),
      ({ data }) => {
        setName("");
        setDescription("");
        setGrants({});
        setValue((current) => ({ data: [data, ...(current?.data ?? [])] }));
      },
      "Role created",
    );
  }
  function savePermission(role: Role, permissions: Grants): void {
    if (!allowed) return;
    void update.save(
      async () =>
        fetchApi<{ data: Role }>(`/organization-roles/${encodeURIComponent(role.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ data: { type: "organization-roles", attributes: { permissions } } }),
        }),
      ({ data }) => {
        setValue((current) => ({ data: (current?.data ?? []).map((row) => (role.id === row.id ? data : row)) }));
      },
      "Role permissions updated",
    );
  }
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Reusable roles</CardTitle>
          <CardDescription>
            Choose a role to review its permissions. Changes apply to all members who have that role.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {error !== null ? (
            <ErrorPanel title="Could not load organization roles" error={error} onRetry={() => void refresh()} />
          ) : value === null ? (
            <p role="status">Loading roles…</p>
          ) : value.data.length === 0 ? (
            <p className="text-muted-foreground">No reusable roles yet.</p>
          ) : (
            value.data.map((role) => (
              <Disclosure
                key={role.id}
                label={<span className="break-all">{role.attributes.name}</span>}
                bodyClassName="p-4"
              >
                <p className="mb-2 text-sm text-muted-foreground">
                  {role.attributes.description} Each permission saves immediately.
                </p>
                <PermissionGrid
                  grants={role.attributes.permissions ?? {}}
                  disabled={!allowed || update.saving}
                  onToggle={(next) => {
                    savePermission(role, next);
                  }}
                />
              </Disclosure>
            ))
          )}
          <FieldErrorList error={update.error} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Create a role</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="space-y-4">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="organization-role-name">Role name</FieldLabel>
                <Input
                  id="organization-role-name"
                  name="role-name"
                  autoComplete="off"
                  spellCheck={false}
                  value={name}
                  disabled={creating}
                  onInput={(event) => {
                    setName(event.currentTarget.value);
                  }}
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="organization-role-description">Description (optional)</FieldLabel>
                <Input
                  id="organization-role-description"
                  name="role-description"
                  autoComplete="off"
                  value={description}
                  disabled={creating}
                  onInput={(event) => {
                    setDescription(event.currentTarget.value);
                  }}
                />
              </Field>
            </FieldGroup>
            <PermissionGrid grants={grants} disabled={creating} onToggle={setGrants} />
            <FieldErrorList error={create.error} />
            <Button type="submit" disabled={creating || name.trim() === ""}>
              {create.saving ? "Creating…" : "Create role"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </>
  );
}

type TeamPage = ReturnType<typeof useDirectoryPage<Team>>;
type MemberPage = ReturnType<typeof useDirectoryPage<Membership>>;

function teamName(team: Team): string {
  const name = team.attributes["name"];
  return isString(name) ? name : team.id;
}

function userLabel(member: Membership): string {
  return member.attributes.email ?? member.attributes.username ?? member.id;
}

function Directory({ org, endpoint, showTeams }: OrganizationProps & { showTeams: boolean }): React.JSX.Element {
  const teams = useDirectoryPage<Team>(`${endpoint}/teams`);
  const members = useDirectoryPage<Membership>(`${endpoint}/organization-memberships`);
  const permissions = org.attributes.permissions ?? {};
  const [remove, setRemove] = useState<Membership | null>(null);
  const deletion = useSave();
  const canManage = permissions["can-manage-users"] === true;
  function refresh(): void {
    members.refresh();
    teams.refresh();
  }
  function removeMember(): void {
    if (!canManage || remove === null) return;
    void deletion.save(
      async () => fetchApi(`/organization-memberships/${encodeURIComponent(remove.id)}`, { method: "DELETE" }),
      () => {
        setRemove(null);
        refresh();
      },
      "Member removed",
    );
  }
  return (
    <>
      {showTeams && <Teams org={org} endpoint={endpoint} members={members} teams={teams} />}
      <Card>
        <CardHeader>
          <CardTitle>{showTeams ? "Organization members" : "Users"}</CardTitle>
          <CardDescription>Invite someone to {org.attributes.name} and optionally add them to a team.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {!showTeams && teams.error !== null && (
            <ErrorPanel
              title="Could not load teams"
              error={teams.error}
              onRetry={teams.refresh}
              retryLabel="Retry teams"
            />
          )}
          <InviteMember canManage={canManage} teams={teams} onInvited={refresh} endpoint={endpoint} />
          {!showTeams && <LoadMore page={teams} label="Load more teams" />}
          {members.error !== null ? (
            <ErrorPanel
              title="Could not load organization members"
              error={members.error}
              onRetry={members.refresh}
              retryLabel="Retry members"
            />
          ) : members.loading ? (
            <p role="status" className="text-muted-foreground">
              Loading organization members…
            </p>
          ) : members.data.length === 0 ? (
            <p className="border-t pt-5 text-muted-foreground">No organization members found.</p>
          ) : (
            <MemberTable members={members.data} canManage={canManage} onRemove={setRemove} />
          )}
          <LoadMore page={members} label="Load more members" />
        </CardContent>
      </Card>
      <ConfirmDialog
        open={remove !== null}
        onOpenChange={(open) => {
          if (!open) setRemove(null);
        }}
        title="Remove organization member?"
        description={
          <>
            Remove {remove === null ? "" : userLabel(remove)} from {org.attributes.name}? They will lose access to this
            organization.
            {deletion.error !== null && (
              <span role="alert" className="mt-2 block text-destructive">
                {deletion.error.message}
              </span>
            )}
          </>
        }
        confirmText="Remove member"
        loading={deletion.saving}
        onConfirm={removeMember}
      />
    </>
  );
}

function InviteMember({
  canManage,
  teams,
  endpoint,
  onInvited,
}: Readonly<{
  canManage: boolean;
  teams: TeamPage;
  endpoint: string;
  onInvited: () => void;
}>): React.JSX.Element {
  const [email, setEmail] = useState("");
  const [teamId, setTeamId] = useState("");
  const { saving, error, save } = useSave();
  const disabled = saving || !canManage;
  const selected = teams.data.some((team) => team.id === teamId) ? teamId : "";
  function invite(event: React.SyntheticEvent): void {
    event.preventDefault();
    if (disabled || email.trim() === "") return;
    // The server decides membership status. Existing accounts should be active immediately.
    const data = {
      type: "organization-memberships",
      attributes: { email: email.trim() },
      relationships: selected === "" ? undefined : { teams: { data: [{ type: "teams", id: selected }] } },
    };
    void save(
      async () => fetchApi(`${endpoint}/organization-memberships`, { method: "POST", body: JSON.stringify({ data }) }),
      () => {
        setEmail("");
        setTeamId("");
        onInvited();
      },
      "Invitation created",
    );
  }
  return (
    <form onSubmit={invite} className="@container/invite">
      <FieldGroup className="grid items-end gap-3 @xl/invite:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_auto]">
        <Field>
          <FieldLabel htmlFor="member-email">Email</FieldLabel>
          <Input
            id="member-email"
            name="member-email"
            autoComplete="email"
            type="email"
            spellCheck={false}
            value={email}
            onInput={(event) => {
              setEmail(event.currentTarget.value);
            }}
            disabled={disabled}
            required
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="member-team">Team</FieldLabel>
          <Select
            id="member-team"
            name="member-team"
            value={selected}
            onValueChange={setTeamId}
            disabled={disabled || teams.loading || teams.error !== null}
          >
            <option value="">No team</option>
            {teams.data.map((team) => (
              <option key={team.id} value={team.id}>
                {teamName(team)}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" disabled={disabled || email.trim() === ""}>
          <MailPlus aria-hidden="true" /> {saving ? "Inviting…" : "Invite"}
        </Button>
      </FieldGroup>
      <FieldErrorList error={error} />
    </form>
  );
}

function MemberTable({
  members,
  canManage,
  onRemove,
}: Readonly<{
  members: readonly Membership[];
  canManage: boolean;
  onRemove: (member: Membership) => void;
}>): React.JSX.Element {
  return (
    <div className="@container/roster">
      <Table aria-label="Organization members">
        <TableHeader>
          <TableRow>
            <TableHead className="pl-2">User</TableHead>
            <TableHead className="hidden @xl/roster:table-cell">Status</TableHead>
            <TableHead className="hidden @xl/roster:table-cell">Role</TableHead>
            <TableHead className="pr-2 text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {members.map((member) => {
            const { username, email, status, role } = member.attributes;
            return (
              <TableRow key={member.id}>
                <TableCell className="pl-2 whitespace-normal [overflow-wrap:anywhere]">
                  <span className="block font-medium">{username ?? email ?? member.id}</span>
                  {isString(username) && isString(email) && (
                    <span className="block text-xs text-muted-foreground">{email}</span>
                  )}
                  <span className="mt-1 block text-xs text-muted-foreground capitalize @xl/roster:hidden">
                    {status ?? "Unknown"} · {role ?? "Member"}
                  </span>
                </TableCell>
                <TableCell className="hidden @xl/roster:table-cell">
                  <Badge variant={status === "active" ? "secondary" : "outline"} className="capitalize">
                    {status ?? "Unknown"}
                  </Badge>
                </TableCell>
                <TableCell className="hidden capitalize @xl/roster:table-cell">{role ?? "member"}</TableCell>
                <TableCell className="w-16 pr-2 text-right">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${userLabel(member)}`}
                    disabled={!canManage}
                    onClick={() => {
                      onRemove(member);
                    }}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <UserMinus aria-hidden="true" />
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function Teams({
  org,
  endpoint,
  teams,
  members,
}: OrganizationProps & { teams: TeamPage; members: MemberPage }): React.JSX.Element {
  const [name, setName] = useState("");
  const [tokens, setTokens] = useState<Team | null>(null);
  const [editorId, setEditorId] = useState("");
  const { save, saving, error } = useSave();
  const permissions = org.attributes.permissions ?? {};
  const disabled = permissions["can-create-team"] !== true || saving;
  function createTeam(event: React.SyntheticEvent): void {
    event.preventDefault();
    if (disabled || name.trim() === "") return;
    void save(
      async () =>
        fetchApi(`${endpoint}/teams`, {
          method: "POST",
          body: JSON.stringify({ data: { attributes: { name: name.trim() } } }),
        }),
      () => {
        setName("");
        teams.refresh();
      },
      "Team created",
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Teams</CardTitle>
        <CardDescription>Manage access across the organization.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={createTeam} className="flex max-w-lg flex-col gap-2 sm:flex-row">
          <Input
            id="organization-team-name"
            name="team-name"
            autoComplete="off"
            spellCheck={false}
            aria-label="New team name"
            placeholder="New team name"
            value={name}
            onInput={(event) => {
              setName(event.currentTarget.value);
            }}
            disabled={disabled}
            required
          />
          <Button type="submit" disabled={disabled || name.trim() === ""}>
            <Plus aria-hidden="true" />
            {saving ? "Creating…" : "Create team"}
          </Button>
        </form>
        <FieldErrorList error={error} />
        {teams.error !== null ? (
          <ErrorPanel
            title="Could not load teams"
            error={teams.error}
            retryLabel="Retry teams"
            onRetry={teams.refresh}
          />
        ) : teams.loading ? (
          <p role="status" className="text-muted-foreground">
            Loading teams…
          </p>
        ) : teams.data.length === 0 ? (
          <p className="border-t pt-5 text-muted-foreground">No teams created yet.</p>
        ) : (
          <div className="divide-y border-t">
            {teams.data.map((team) => (
              <TeamRow
                key={team.id}
                team={team}
                members={members}
                permissions={permissions}
                editing={editorId === team.id}
                onToggle={() => {
                  setEditorId(editorId === team.id ? "" : team.id);
                }}
                onChange={teams.replace}
                onTokens={() => {
                  setTokens(team);
                }}
              />
            ))}
          </div>
        )}
        <LoadMore page={teams} label="Load more teams" />
        {tokens !== null && (
          <TeamApiTokensDialog
            teamId={tokens.id}
            teamName={teamName(tokens)}
            open
            onOpenChange={(open) => {
              if (!open) setTokens(null);
            }}
          />
        )}
      </CardContent>
    </Card>
  );
}

type TeamProps = Readonly<{ team: Team; onChange: (team: Team) => void }>;

function TeamRow({
  team,
  members,
  permissions,
  editing,
  onToggle,
  onChange,
  onTokens,
}: TeamProps & {
  members: MemberPage;
  permissions: Permissions;
  editing: boolean;
  onToggle: () => void;
  onTokens: () => void;
}): React.JSX.Element {
  const name = teamName(team);
  const count = team.attributes["users-count"];
  const flags = team.attributes["permissions"];
  const tokensAllowed = isRecord(flags) && flags["can-manage-tokens"] === true;
  const canEdit = permissions["can-update-organization-access"] === true && permissions["can-create-team"] === true;
  const canManage = permissions["can-manage-users"] === true;
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <Users className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0">
            <p className="[overflow-wrap:anywhere] font-semibold">{name}</p>
            <p className="text-xs text-muted-foreground">
              {team.attributes["visibility"] === "secret" ? "Secret" : "Visible"}
              {isNumber(count) && ` · ${count} ${count === 1 ? "member" : "members"}`}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            aria-label={`Manage API tokens for ${name}`}
            disabled={!tokensAllowed}
            onClick={onTokens}
          >
            <KeyRound aria-hidden="true" /> API tokens
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-expanded={editing}
            aria-label={canEdit || !canManage ? `Manage permissions for ${name}` : `Manage members of ${name}`}
            disabled={!canEdit && !canManage}
            onClick={onToggle}
          >
            {canEdit || !canManage ? "Permissions" : "Members"}
            <ChevronDown className={editing ? "rotate-180" : ""} aria-hidden="true" />
          </Button>
        </div>
      </div>
      {editing && (
        <div className="mb-4 divide-y rounded-lg border bg-muted/25 px-4">
          {canEdit && <TeamAccess team={team} onChange={onChange} onClose={onToggle} />}
          <TeamMembers team={team} onChange={onChange} members={members} canManage={canManage} />
        </div>
      )}
    </div>
  );
}

function teamGrants(team: Team): Grants {
  const raw = team.attributes["organization-access"];
  if (!isRecord(raw)) return {};
  return Object.fromEntries([...orgPermissions, "access-secret-teams"].map((key) => [key, raw[key] === true]));
}

function TeamAccess({ team, onChange, onClose }: TeamProps & { onClose: () => void }): React.JSX.Element {
  const [grants, setGrants] = useState(() => teamGrants(team));
  const [secret, setSecret] = useState(team.attributes["visibility"] === "secret");
  const [tokens, setTokens] = useState(team.attributes["allow-member-token-management"] === true);
  const { save, saving, error } = useSave();
  // The API merges permission keys. Avoid overwriting changes made by another owner
  // in fields that this editor did not touch.
  const original = teamGrants(team);
  const changes = Object.entries(grants).filter(([key, enabled]) => enabled !== (original[key] === true));
  const attributes = {
    ...(changes.length === 0 ? {} : { "organization-access": Object.fromEntries(changes) }),
    ...(secret === (team.attributes["visibility"] === "secret")
      ? {}
      : { visibility: secret ? "secret" : "organization" }),
    ...(tokens === (team.attributes["allow-member-token-management"] === true)
      ? {}
      : { "allow-member-token-management": tokens }),
  };
  const dirty = Object.keys(attributes).length > 0;
  useUnsavedChangesWarning(dirty);
  function submit(event: React.SyntheticEvent): void {
    event.preventDefault();
    if (!dirty) return;
    void save(
      async () =>
        fetchApi<{ data: Team }>(`/teams/${encodeURIComponent(team.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ data: { type: "teams", attributes } }),
        }),
      ({ data }) => {
        onChange(data);
        onClose();
      },
      "Team permissions saved",
    );
  }
  return (
    <form className="space-y-4 py-4" onSubmit={submit}>
      <fieldset>
        <legend className="mb-2 flex items-center gap-2 [overflow-wrap:anywhere] font-semibold">
          <ShieldCheck aria-hidden="true" className="size-4" />
          Team settings for {teamName(team)}
        </legend>
        <div className="space-y-3">
          <label className="flex items-start gap-2">
            <Checkbox className="mt-0.5" checked={secret} disabled={saving} onCheckedChange={setSecret} />
            <span>
              Secret team
              <span className="block text-muted-foreground">
                Only team members, owners and users with secret team access can see this team.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <Checkbox className="mt-0.5" checked={tokens} disabled={saving} onCheckedChange={setTokens} />
            <span>
              Team API tokens
              <span className="block text-muted-foreground">
                Allow members to create, view and revoke this team's API tokens.
              </span>
            </span>
          </label>
        </div>
      </fieldset>
      <fieldset className="border-t pt-2">
        <legend className="pr-3 font-semibold">Organization access</legend>
        <p className="mb-2 text-muted-foreground">
          Project permissions include the corresponding workspace permissions.
        </p>
        <PermissionGrid team grants={grants} disabled={saving} onToggle={setGrants} />
      </fieldset>
      <FieldErrorList error={error} />
      <div className="flex flex-col-reverse justify-end gap-2 sm:flex-row">
        <Button variant="outline" disabled={saving} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving || !dirty}>
          {saving ? "Saving…" : "Save permissions"}
        </Button>
      </div>
    </form>
  );
}

type TeamMember = Readonly<{ id: string; username: string; email: string | null }>;
type TeamDetail = {
  data: Team;
  included?: { id: string; type: string; attributes: { username?: string; email?: string | null } }[];
};

async function readRoster(url: string, signal: AbortSignal): Promise<TeamMember[]> {
  const detail = await fetchApi<TeamDetail>(url, { signal });
  const users = detail.data.relationships?.users?.data;
  if (!Array.isArray(users)) throw new Error("Team membership is unavailable.");
  const byId = new Map(
    detail.included?.filter((item) => item.type === "users").map((item) => [item.id, item.attributes]),
  );
  return users.map(({ id }) => ({ id, username: byId.get(id)?.username ?? id, email: byId.get(id)?.email ?? null }));
}

function TeamMembers({
  team,
  onChange,
  members,
  canManage,
}: TeamProps & { members: MemberPage; canManage: boolean }): React.JSX.Element {
  const endpoint = `/teams/${encodeURIComponent(team.id)}`;
  const roster = useRead(`${endpoint}?include=users`, readRoster);
  const { save, saving, error } = useSave();
  const [selected, setSelected] = useState("");
  const [remove, setRemove] = useState<TeamMember | null>(null);
  const current = new Set(roster.value?.map((user) => user.id));
  const choices = members.data.flatMap((membership) => {
    const id = membership.relationships?.user?.data?.id;
    if (id === undefined || current.has(id) || membership.attributes.status !== "active") return [];
    return [{ id, label: membership.attributes.username ?? userLabel(membership) }];
  });
  const canAdd = choices.some(({ id }) => selected === id);
  function changeRoster(id: string, method: "POST" | "DELETE"): void {
    if (!canManage || (method === "POST" && !canAdd)) return;
    void save(
      async () =>
        fetchApi(`${endpoint}/relationships/users`, {
          method,
          body: JSON.stringify({ data: [{ type: "users", id }] }),
        }),
      () => {
        setSelected("");
        setRemove(null);
        void roster.refresh();
        const count = current.size + (method === "POST" ? 1 : -1);
        onChange({ ...team, attributes: { ...team.attributes, "users-count": count } });
      },
      method === "POST" ? "Member added to team" : "Member removed from team",
    );
  }
  if (roster.error !== null)
    return (
      <ErrorPanel
        title="Could not load team members"
        error={roster.error}
        onRetry={() => void roster.refresh()}
        className="my-4"
      />
    );
  if (roster.value === null || roster.loading)
    return (
      <p className="py-4 text-muted-foreground" role="status">
        Loading team members…
      </p>
    );
  return (
    <div className="space-y-3 py-4">
      <p className="font-semibold">Members ({roster.value.length})</p>
      {canManage && (
        <div className="flex flex-wrap gap-2">
          <Select
            id={`team-${team.id}-member`}
            aria-label={`Add a member to ${teamName(team)}`}
            className="min-w-0 max-w-sm flex-1 basis-44"
            value={selected}
            disabled={saving || choices.length === 0}
            onValueChange={setSelected}
          >
            <option value="">{choices.length === 0 ? "No available members" : "Select user…"}</option>
            {choices.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </Select>
          <Button
            variant="outline"
            disabled={!canAdd || saving}
            onClick={() => {
              changeRoster(selected, "POST");
            }}
          >
            Add member
          </Button>
          <LoadMore page={members} label="Load more users" />
        </div>
      )}
      {remove === null && <FieldErrorList error={error} />}
      {roster.value.length === 0 ? (
        <p className="text-muted-foreground">No members in this team.</p>
      ) : (
        <ul className="divide-y">
          {roster.value.map((member) => (
            <li key={member.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium">{member.username}</span>
                <span className="block text-xs text-muted-foreground">{member.email}</span>
              </div>
              {canManage && (
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={saving}
                  aria-label={`Remove ${member.username} from ${teamName(team)}`}
                  onClick={() => {
                    setRemove(member);
                  }}
                >
                  <UserMinus aria-hidden="true" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={remove !== null}
        onOpenChange={(open) => {
          if (!open) setRemove(null);
        }}
        title="Remove team member?"
        description={
          <>
            Remove {remove?.username} from {teamName(team)}? Their organization membership stays active.
            {error !== null && (
              <span className="mt-2 block text-destructive" role="alert">
                {error.message}
              </span>
            )}
          </>
        }
        confirmText="Remove from team"
        loading={saving}
        onConfirm={() => {
          if (remove !== null) changeRoster(remove.id, "DELETE");
        }}
      />
    </div>
  );
}
