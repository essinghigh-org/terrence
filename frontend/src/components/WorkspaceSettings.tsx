import { memo, useCallback, useEffect, useState } from "react";
import { Check, Search } from "lucide-react";
import type { JsonValue } from "../lib/json";
import { useUnsavedChangesWarning } from "@/lib/use-unsaved-changes";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/PageHeader";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { useAgentPools } from "@/hooks/useAgentPools";
import type { AgentPoolResource } from "@/hooks/useAgentPools";
import { fetchAllApiPages, fetchApi } from "@/lib/api";
import { cn } from "@/lib/utils";

type WorkspaceSettingsResource = {
  id: string;
  attributes: {
    name: string;
    description?: string | null;
    "auto-apply"?: boolean;
    "auto-apply-run-trigger"?: boolean;
    "agent-pool-id"?: string | null;
    "execution-mode"?: string;
    "global-remote-state"?: boolean;
    "iac-binary"?: string;
    "project-remote-state"?: boolean;
    "setting-overwrites"?: Readonly<Record<string, boolean>>;
    "structured-run-output-enabled"?: boolean;
    "terraform-version"?: string;
    "working-directory"?: string | null;
    permissions?: { "can-update"?: boolean };
    [key: string]: JsonValue;
  };
  relationships?: {
    project?: { data: { id: string; type: string } | null };
  };
};

type IacBinary = "tofu" | "terraform";
type ExecutionMode = "agent" | "local" | "remote";
type ExecutionModeSetting = ExecutionMode | "inherit";
type RemoteStateSharing = "global" | "project" | "specific";

type ProjectSettingsResource = {
  attributes?: {
    "default-execution-mode"?: string;
  };
};

type ProjectSettingsResponse = {
  data?: ProjectSettingsResource;
};

type WorkspaceSettingsUpdate = {
  name: string;
  description: string | null;
  "working-directory": string;
  "global-remote-state": boolean;
  "project-remote-state": boolean;
  "iac-binary"?: IacBinary;
  "terraform-version": string;
  "auto-apply": boolean;
  "auto-apply-run-trigger": boolean;
  "structured-run-output-enabled"?: boolean;
  "setting-overwrites": {
    "execution-mode": boolean;
    "agent-pool": boolean;
  };
  "execution-mode"?: ExecutionMode;
  "agent-pool-id"?: string;
};

function parseExecutionMode(value: string | undefined): ExecutionMode {
  return value === "agent" || value === "local" ? value : "remote";
}

function executionModeSetting(resource: WorkspaceSettingsResource): ExecutionModeSetting {
  return resource.attributes["setting-overwrites"]?.["execution-mode"] === true
    ? parseExecutionMode(resource.attributes["execution-mode"])
    : "inherit";
}

function agentPoolSetting(resource: WorkspaceSettingsResource): string {
  return resource.attributes["setting-overwrites"]?.["agent-pool"] === true
    ? (resource.attributes["agent-pool-id"] ?? "")
    : "";
}

type RemoteStateWorkspace = {
  id: string;
  attributes: {
    name: string;
  };
};

function snapshotSharing(savedSnapshot: WorkspaceSettingsResource): RemoteStateSharing {
  return savedSnapshot.attributes["global-remote-state"] === true
    ? "global"
    : savedSnapshot.attributes["project-remote-state"] === true
      ? "project"
      : "specific";
}

function explicitIacBinaryValue(value: unknown): "terraform" | "tofu" | null {
  if (value === "terraform") return "terraform";
  if (value === "tofu") return "tofu";
  return null;
}

function effectiveEngineLabel(
  executionMode: ExecutionMode,
  explicit: IacBinary | null,
  orgDefault: IacBinary | null,
): string {
  const agentPins = executionMode === "agent" && explicit === null;
  const binary = agentPins ? "terraform" : (explicit ?? orgDefault ?? "terraform");
  const source = agentPins
    ? "agent execution default"
    : explicit !== null
      ? "this workspace"
      : orgDefault !== null
        ? "organization default"
        : "built-in default";
  return `Effective engine: ${binary === "terraform" ? "Terraform" : "OpenTofu"} (${source}).`;
}

function agentPoolOptionsFor(agentPoolId: string, pools: readonly AgentPoolResource[]): readonly AgentPoolResource[] {
  if (agentPoolId === "" || pools.some((pool): boolean => pool.id === agentPoolId)) return pools;
  return [
    {
      id: agentPoolId,
      attributes: { name: `Configured pool (${agentPoolId})` },
    },
    ...pools,
  ];
}

type WorkspaceSettingsForm = Readonly<{
  name: string;
  description: string;
  iacBinary: IacBinary | null;
  terraformVersion: string;
  executionMode: ExecutionModeSetting;
  agentPoolId: string;
  workingDirectory: string;
  remoteStateSharing: RemoteStateSharing;
  autoApply: boolean;
  autoApplyRunTrigger: boolean;
  structuredRunOutputEnabled: boolean;
}>;

function formValues(workspace: WorkspaceSettingsResource): WorkspaceSettingsForm {
  const attrs = workspace.attributes;
  return {
    name: attrs.name,
    description: attrs.description ?? "",
    executionMode: executionModeSetting(workspace),
    agentPoolId: agentPoolSetting(workspace),
    iacBinary: explicitIacBinaryValue(attrs["iac-binary"]),
    terraformVersion: attrs["terraform-version"] ?? "latest",
    workingDirectory: attrs["working-directory"] ?? "",
    remoteStateSharing: snapshotSharing(workspace),
    autoApply: attrs["auto-apply"] === true,
    autoApplyRunTrigger: attrs["auto-apply-run-trigger"] === true,
    structuredRunOutputEnabled: attrs["structured-run-output-enabled"] ?? true,
  };
}

type EditSettings = (patch: Partial<WorkspaceSettingsForm>) => void;

function buildSettingsUpdate(
  form: WorkspaceSettingsForm,
  saved: WorkspaceSettingsForm,
  effectiveExecutionMode: ExecutionMode,
): WorkspaceSettingsUpdate {
  const description = form.description.trim();
  const version = form.terraformVersion.trim();
  const overridePool = effectiveExecutionMode === "agent" && form.agentPoolId !== "";
  const attributes: WorkspaceSettingsUpdate = {
    name: form.name.trim(),
    description: description === "" ? null : description,
    "working-directory": form.workingDirectory.trim(),
    "global-remote-state": form.remoteStateSharing === "global",
    "project-remote-state": form.remoteStateSharing === "project",
    "terraform-version": version === "" ? "latest" : version,
    "auto-apply": form.autoApply,
    "auto-apply-run-trigger": form.autoApplyRunTrigger,
    "setting-overwrites": {
      "execution-mode": form.executionMode !== "inherit",
      "agent-pool": overridePool,
    },
  };
  // The API can return an effective engine. Echoing it on unrelated edits pins
  // that value and silently stops following the organization default.
  if (form.iacBinary !== null && form.iacBinary !== saved.iacBinary) attributes["iac-binary"] = form.iacBinary;
  if (form.structuredRunOutputEnabled !== saved.structuredRunOutputEnabled)
    attributes["structured-run-output-enabled"] = form.structuredRunOutputEnabled;
  if (form.executionMode !== "inherit") attributes["execution-mode"] = form.executionMode;
  if (overridePool) attributes["agent-pool-id"] = form.agentPoolId;
  return attributes;
}

async function syncRemoteStateConsumers(
  workspaceId: string,
  consumerIds: ReadonlySet<string>,
  savedName: string | undefined,
  previousName: string,
): Promise<string | null> {
  try {
    await fetchApi(`/workspaces/${workspaceId}/relationships/remote-state-consumers`, {
      method: "PATCH",
      body: JSON.stringify({
        data: [...consumerIds].sort().map((id): { id: string; type: string } => ({ id, type: "workspaces" })),
      }),
    });
    return null;
  } catch (caught: unknown) {
    const detail = caught instanceof Error ? `: ${caught.message}` : ".";
    if (savedName === undefined) return `Could not update approved workspaces${detail}`;
    const message = `Workspace settings were saved, but approved workspaces could not be updated${detail}`;
    if (savedName !== previousName) {
      toast.add({
        title: "Approved workspaces not updated",
        description: message,
        type: "error",
      });
    }
    return message;
  }
}

type SectionProps = Readonly<{
  canUpdate: boolean;
  edit: EditSettings;
}>;

function GeneralSettingsSection({
  canUpdate,
  invalidName,
  form,
  edit,
}: SectionProps & { invalidName: boolean; form: WorkspaceSettingsForm }): React.JSX.Element {
  return (
    <SettingsSection title="General settings" description="The name appears in workspace URLs and CLI configuration.">
      <FieldGroup>
        <Field data-disabled={!canUpdate} data-invalid={invalidName}>
          <FieldLabel htmlFor="workspace-name">Name</FieldLabel>
          <Input
            id="workspace-name"
            name="workspace-name"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            required
            aria-invalid={invalidName}
            aria-describedby="workspace-name-hint"
            value={form.name}
            onInput={(event): void => {
              edit({ name: event.currentTarget.value });
            }}
            disabled={!canUpdate}
          />
          {invalidName ? (
            <FieldError id="workspace-name-hint">
              Enter a name using only letters, numbers, underscores or hyphens.
            </FieldError>
          ) : (
            <FieldDescription id="workspace-name-hint">Use letters, numbers, underscores or hyphens.</FieldDescription>
          )}
        </Field>
        <Field data-disabled={!canUpdate}>
          <FieldLabel htmlFor="workspace-description">Description</FieldLabel>
          <Textarea
            id="workspace-description"
            name="workspace-description"
            placeholder="What does this workspace manage?"
            autoComplete="off"
            rows={2}
            value={form.description}
            onInput={(event): void => {
              edit({ description: event.currentTarget.value });
            }}
            disabled={!canUpdate}
          />
        </Field>
      </FieldGroup>
    </SettingsSection>
  );
}

const MODE_DESCRIPTION = {
  local: "Run locally and store state in Terrence.",
  remote: "Terrence runs plans and applies on its workers.",
  agent: "Agents in the selected pool run plans and applies.",
};

const ExecutionSettingsSection = memo(function ExecutionSettingsSection({
  canUpdate,
  orgName,
  edit,
  projectMode,
  mode,
  orgDefault,
  inheritedEngine,
  ...form
}: SectionProps &
  Pick<
    WorkspaceSettingsForm,
    | "executionMode"
    | "iacBinary"
    | "agentPoolId"
    | "terraformVersion"
    | "workingDirectory"
    | "structuredRunOutputEnabled"
  > &
  Readonly<{
    orgName: string;
    projectMode: ExecutionMode;
    mode: ExecutionMode;
    orgDefault: IacBinary | null;
    inheritedEngine: boolean;
  }>): React.JSX.Element {
  const pools = useAgentPools(orgName, canUpdate && mode === "agent");
  const engine = form.iacBinary ?? (mode === "agent" ? "terraform" : orgDefault);
  return (
    <SettingsSection
      title="Execution"
      description="Choose where runs happen and which engine processes the configuration."
    >
      <FieldGroup>
        <div className={cn("grid gap-4", mode === "agent" && "@md/field-group:grid-cols-2")}>
          <Field data-disabled={!canUpdate} className="min-w-0">
            <FieldLabel htmlFor="workspace-execution-mode">Execution mode</FieldLabel>
            <Select
              id="workspace-execution-mode"
              name="execution-mode"
              value={form.executionMode}
              aria-describedby="workspace-mode-hint"
              onValueChange={(value: string): void => {
                const executionMode = value === "inherit" ? "inherit" : parseExecutionMode(value);
                const next = executionMode === "inherit" ? projectMode : executionMode;
                edit({ executionMode, agentPoolId: next === "agent" ? form.agentPoolId : "" });
              }}
              disabled={!canUpdate}
            >
              <SelectItem value="inherit">Project default ({projectMode})</SelectItem>
              <SelectItem value="remote">Remote</SelectItem>
              <SelectItem value="local">Local</SelectItem>
              <SelectItem value="agent">Agent</SelectItem>
            </Select>
            <FieldDescription id="workspace-mode-hint">{MODE_DESCRIPTION[mode]}</FieldDescription>
          </Field>
          {mode === "agent" && (
            <Field data-disabled={!canUpdate} className="min-w-0">
              <FieldLabel htmlFor="workspace-agent-pool">Agent pool</FieldLabel>
              <Select
                id="workspace-agent-pool"
                name="agent-pool"
                value={form.agentPoolId}
                onValueChange={(agentPoolId): void => {
                  edit({ agentPoolId });
                }}
                disabled={!canUpdate || pools.loading}
              >
                <SelectItem value="">Use project default</SelectItem>
                {agentPoolOptionsFor(form.agentPoolId, pools.pools).map(
                  (pool): React.JSX.Element => (
                    <SelectItem key={pool.id} value={pool.id}>
                      {pool.attributes.name}
                    </SelectItem>
                  ),
                )}
              </Select>
              {pools.loading && (
                <span className="text-sm text-muted-foreground" role="status">
                  Loading agent pools…
                </span>
              )}
              {pools.error !== "" && <FieldError>{pools.error}</FieldError>}
            </Field>
          )}
        </div>
        <div className="grid gap-4 @md/field-group:grid-cols-2">
          <Field data-disabled={!canUpdate} className="min-w-0">
            <FieldLabel htmlFor="workspace-iac-binary">Execution engine</FieldLabel>
            <Select
              id="workspace-iac-binary"
              name="iac-binary"
              value={form.iacBinary ?? ""}
              aria-describedby="workspace-engine-hint"
              onValueChange={(value): void => {
                edit({ iacBinary: explicitIacBinaryValue(value) });
              }}
              disabled={!canUpdate}
            >
              {inheritedEngine && <SelectItem value="">Use default</SelectItem>}
              <SelectItem value="tofu">OpenTofu</SelectItem>
              <SelectItem value="terraform">Terraform</SelectItem>
            </Select>
            <FieldDescription id="workspace-engine-hint">
              {effectiveEngineLabel(mode, form.iacBinary, orgDefault)}
            </FieldDescription>
          </Field>
          <Field data-disabled={!canUpdate} className="min-w-0">
            <FieldLabel htmlFor="workspace-terraform-version">Engine version</FieldLabel>
            <Input
              id="workspace-terraform-version"
              name="terraform-version"
              autoComplete="off"
              spellCheck={false}
              value={form.terraformVersion}
              aria-describedby="workspace-version-hint"
              onInput={(event): void => {
                edit({ terraformVersion: event.currentTarget.value });
              }}
              placeholder="latest or 1.9.3"
              disabled={!canUpdate}
            />
            <FieldDescription id="workspace-version-hint">Use latest or a version constraint.</FieldDescription>
          </Field>
        </div>
        {mode === "agent" && form.iacBinary === null && orgDefault === "tofu" && (
          <p className="rounded-lg bg-warning/10 p-3 text-sm text-warning-text">
            <span className="font-semibold">Agent runs will use Terraform.</span> Select OpenTofu here to use the
            organization’s preferred engine for agent runs.
          </p>
        )}
        <Field data-disabled={!canUpdate}>
          <FieldLabel htmlFor="workspace-working-directory">
            {engine === "tofu" ? "OpenTofu" : "Terraform"} working directory
          </FieldLabel>
          <Input
            id="workspace-working-directory"
            name="working-directory"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={form.workingDirectory}
            aria-describedby="workspace-directory-hint"
            onInput={(event): void => {
              edit({ workingDirectory: event.currentTarget.value });
            }}
            placeholder="environments/production"
            disabled={!canUpdate}
          />
          <FieldDescription id="workspace-directory-hint">
            Enter a relative path or leave blank to use the repository root.
          </FieldDescription>
        </Field>
        <Field orientation="horizontal" data-disabled={!canUpdate} className="gap-3">
          <Checkbox
            id="workspace-structured-run-output"
            checked={form.structuredRunOutputEnabled}
            aria-describedby="workspace-structured-run-output-hint"
            onCheckedChange={(structuredRunOutputEnabled: boolean): void => {
              edit({ structuredRunOutputEnabled });
            }}
            disabled={!canUpdate}
          />
          <FieldContent>
            <FieldLabel htmlFor="workspace-structured-run-output">Structured run output</FieldLabel>
            <FieldDescription id="workspace-structured-run-output-hint">
              Show resource changes for plans and applies when available. Turn off to show only text logs for all runs
              in this workspace.
            </FieldDescription>
          </FieldContent>
        </Field>
      </FieldGroup>
    </SettingsSection>
  );
});

type ApprovalList = Readonly<{
  status: "ready";
  workspaces: readonly RemoteStateWorkspace[];
  selected: ReadonlySet<string>;
  saved: ReadonlySet<string>;
}>;
type Approvals = ApprovalList | { status: "idle" | "loading" } | { status: "error"; message: string };
type SetApprovals = (next: ApprovalList) => void;

function approvalsChanged(list: Approvals): boolean {
  if (list.status !== "ready" || list.selected === list.saved) return false;
  if (list.selected.size !== list.saved.size) return true;
  for (const id of list.selected) if (!list.saved.has(id)) return true;
  return false;
}

async function loadApprovals(orgName: string, id: string, signal: AbortSignal): Promise<ApprovalList> {
  const [workspaces, consumers] = await Promise.all([
    fetchAllApiPages<RemoteStateWorkspace>(
      `/organizations/${encodeURIComponent(orgName)}/workspaces?page[size]=100&fields[workspaces]=name`,
      signal,
      { retryAttempts: 0 },
    ),
    fetchApi<{ data?: { id: string }[] }>(`/workspaces/${id}/relationships/remote-state-consumers`, { signal }),
  ]);
  if (!Array.isArray(consumers.data)) throw new Error("Missing approved workspace list.");
  const saved = new Set(consumers.data.map((item): string => item.id).filter((key): boolean => key !== ""));
  return {
    status: "ready",
    saved,
    selected: saved,
    workspaces: workspaces
      .filter((candidate): boolean => candidate.id !== id)
      .sort((left, right): number => {
        const byName = left.attributes.name.localeCompare(right.attributes.name);
        return byName === 0 ? left.id.localeCompare(right.id) : byName;
      }),
  };
}

const PAGE_SIZE = 40;

function ApprovedWorkspaces({
  list,
  setList,
}: Readonly<{ list: ApprovalList; setList: SetApprovals }>): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [onlySelected, setOnlySelected] = useState(false);
  const term = query.trim().toLowerCase();
  const matches =
    term === "" && !onlySelected
      ? list.workspaces
      : list.workspaces.filter(
          (item): boolean =>
            (!onlySelected || list.selected.has(item.id)) &&
            (item.attributes.name.toLowerCase().includes(term) || item.id.toLowerCase().includes(term)),
        );
  if (list.workspaces.length === 0) {
    return <p className="text-sm text-muted-foreground">There are no other workspaces in this organization.</p>;
  }
  return (
    <FieldSet className="min-w-0 gap-2">
      <FieldLegend variant="label" className="w-full">
        <span className="flex flex-wrap items-center justify-between gap-x-2">
          Approved workspaces
          <span className="font-normal text-muted-foreground" role="status">
            {list.selected.size} selected
          </span>
        </span>
      </FieldLegend>
      {list.workspaces.length > 5 && (
        <div className="flex flex-col gap-2 @md/field-group:flex-row">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              className="pl-9"
              placeholder="Search by name or ID"
              aria-label="Filter approved workspaces"
              value={query}
              onInput={(event): void => {
                setQuery(event.currentTarget.value);
                setLimit(PAGE_SIZE);
              }}
              onKeyDown={(event): void => {
                if (event.key === "Enter") event.preventDefault();
              }}
            />
          </div>
          <Button
            type="button"
            variant={onlySelected ? "secondary" : "outline"}
            aria-pressed={onlySelected}
            onClick={(): void => {
              setOnlySelected(!onlySelected);
              setLimit(PAGE_SIZE);
            }}
          >
            {onlySelected && <Check aria-hidden="true" />} Selected only
          </Button>
        </div>
      )}
      {matches.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No matching workspaces.
        </p>
      ) : (
        <div className="max-h-56 divide-y overflow-y-auto overscroll-contain rounded-lg border">
          {matches.slice(0, limit).map(
            (item): React.JSX.Element => (
              <Field
                key={item.id}
                orientation="horizontal"
                className="gap-3 px-3 hover:bg-muted/50 has-data-checked:bg-primary/5"
              >
                <Checkbox
                  id={`remote-state-consumer-${item.id}`}
                  checked={list.selected.has(item.id)}
                  onCheckedChange={(checked: boolean): void => {
                    const selected = new Set(list.selected);
                    if (checked) selected.add(item.id);
                    else selected.delete(item.id);
                    setList({ ...list, selected });
                  }}
                />
                <FieldLabel
                  htmlFor={`remote-state-consumer-${item.id}`}
                  className="min-w-0 cursor-pointer py-3 [overflow-wrap:anywhere]"
                >
                  {item.attributes.name}
                </FieldLabel>
              </Field>
            ),
          )}
          {matches.length > limit && (
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={(): void => {
                setLimit(limit + PAGE_SIZE);
              }}
            >
              Show more ({matches.length - limit} remaining)
            </Button>
          )}
        </div>
      )}
    </FieldSet>
  );
}

const RemoteStateSection = memo(function RemoteStateSection({
  canUpdate,
  sharing,
  edit,
  list,
  setList,
  retry,
}: SectionProps &
  Readonly<{
    sharing: RemoteStateSharing;
    list: Approvals;
    setList: SetApprovals;
    retry: () => void;
  }>): React.JSX.Element {
  return (
    <SettingsSection
      title="State sharing"
      description="Choose which workspaces can read outputs from this workspace’s state."
    >
      <FieldGroup className="gap-4">
        <Field data-disabled={!canUpdate} className="min-w-0">
          <FieldLabel htmlFor="workspace-remote-state-sharing">Remote state sharing</FieldLabel>
          <Select
            id="workspace-remote-state-sharing"
            name="remote-state-sharing"
            value={sharing}
            onValueChange={(value): void => {
              edit({ remoteStateSharing: value === "project" || value === "global" ? value : "specific" });
            }}
            disabled={!canUpdate}
          >
            <SelectItem value="specific">Selected workspaces</SelectItem>
            <SelectItem value="project">Entire project</SelectItem>
            <SelectItem value="global">Entire organization</SelectItem>
          </Select>
        </Field>
        {canUpdate && sharing === "specific" && (
          <>
            {list.status === "loading" && (
              <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner data-icon="inline-start" />
                Loading approved workspaces…
              </span>
            )}
            {list.status === "error" && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <FieldError>{list.message}</FieldError>
                <Button type="button" variant="outline" size="sm" onClick={retry}>
                  Try again
                </Button>
                <p className="w-full text-sm text-muted-foreground">
                  Saving other settings leaves the approved workspace list unchanged.
                </p>
              </div>
            )}
            {list.status === "ready" && <ApprovedWorkspaces list={list} setList={setList} />}
          </>
        )}
      </FieldGroup>
    </SettingsSection>
  );
});

function SettingsFormFooter({
  error,
  justSaved,
  saving,
  invalidName,
  dirty,
  onDiscard,
}: Readonly<{
  error: string;
  justSaved: boolean;
  saving: boolean;
  invalidName: boolean;
  dirty: boolean;
  onDiscard: () => void;
}>): React.JSX.Element {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-end gap-2",
        dirty && "sticky bottom-2 z-10 rounded-xl border bg-card p-3 shadow-sm",
      )}
    >
      {error !== "" && (
        <FieldError className="mr-auto min-w-0 max-h-32 overflow-auto [overflow-wrap:anywhere]">{error}</FieldError>
      )}
      <span
        role="status"
        className={cn("mr-auto text-sm text-muted-foreground max-sm:sr-only", (!dirty || error !== "") && "sr-only")}
      >
        {justSaved ? "Settings saved." : dirty ? "Unsaved changes" : ""}
      </span>
      {dirty && (
        <Button type="button" variant="ghost" disabled={saving} onClick={onDiscard}>
          Discard
        </Button>
      )}
      <Button type="submit" disabled={saving || invalidName || !dirty}>
        {saving && <Spinner data-icon="inline-start" />}
        {justSaved && <Check data-icon="inline-start" aria-hidden="true" />}
        {saving ? "Saving…" : justSaved ? "Saved" : "Save settings"}
      </Button>
    </div>
  );
}

const AutomaticApplySection = memo(function AutomaticApplySection({
  canUpdate,
  edit,
  ...form
}: SectionProps & Pick<WorkspaceSettingsForm, "autoApply" | "autoApplyRunTrigger">): React.JSX.Element {
  return (
    <SettingsSection title="Automatic apply" description="Allow successful plans to apply without manual approval.">
      <FieldGroup className="gap-4">
        <Field orientation="horizontal" data-disabled={!canUpdate} className="gap-3">
          <Checkbox
            id="workspace-auto-apply"
            checked={form.autoApply}
            onCheckedChange={(autoApply: boolean): void => {
              edit({ autoApply });
            }}
            disabled={!canUpdate}
          />
          <FieldContent>
            <FieldLabel htmlFor="workspace-auto-apply">Auto-apply API, UI, and VCS runs</FieldLabel>
            <FieldDescription>Includes runs started here or by a repository change.</FieldDescription>
          </FieldContent>
        </Field>
        <Field orientation="horizontal" data-disabled={!canUpdate} className="gap-3 border-t pt-4">
          <Checkbox
            id="workspace-auto-apply-run-trigger"
            checked={form.autoApplyRunTrigger}
            onCheckedChange={(autoApplyRunTrigger: boolean): void => {
              edit({ autoApplyRunTrigger });
            }}
            disabled={!canUpdate}
          />
          <FieldContent>
            <FieldLabel htmlFor="workspace-auto-apply-run-trigger">Auto-apply run-triggered runs</FieldLabel>
            <FieldDescription>Applies changes when an upstream workspace triggers a run.</FieldDescription>
          </FieldContent>
        </Field>
      </FieldGroup>
    </SettingsSection>
  );
});

function settingsChanged(form: WorkspaceSettingsForm, saved: WorkspaceSettingsForm): boolean {
  for (const key of Object.keys(saved) as (keyof WorkspaceSettingsForm)[]) {
    if (form[key] !== saved[key]) return true;
  }
  return false;
}

export function WorkspaceSettings({
  orgName,
  workspace,
  onSaved,
}: Readonly<{
  orgName: string;
  workspace: WorkspaceSettingsResource;
  onSaved: (workspace: WorkspaceSettingsResource) => void;
}>): React.JSX.Element {
  const canUpdate = workspace.attributes.permissions?.["can-update"] === true;
  const workspaceExecutionMode = parseExecutionMode(workspace.attributes["execution-mode"]);
  const [snapshot, setSnapshot] = useState((): WorkspaceSettingsForm => formValues(workspace));
  const [form, setForm] = useState(snapshot);
  const [projectExecutionMode, setProjectExecutionMode] = useState<ExecutionMode>(workspaceExecutionMode);
  const [orgDefaultIacBinary, setOrgDefaultIacBinary] = useState<IacBinary | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [list, setList] = useState<Approvals>({ status: "idle" });
  const [reload, setReload] = useState(0);

  const projectId = workspace.relationships?.project?.data?.id ?? "";
  const mode = form.executionMode === "inherit" ? projectExecutionMode : form.executionMode;

  const invalidName = !/^[A-Za-z0-9_-]+$/.test(form.name.trim());
  const specific = form.remoteStateSharing === "specific";
  const formDirty = settingsChanged(form, snapshot);
  const dirty = formDirty || (specific && approvalsChanged(list));
  useUnsavedChangesWarning(dirty);

  // Wait until the approval list is needed and retain it across mode switches.
  const loadList = canUpdate && (specific || list.status !== "idle");
  useEffect((): (() => void) | undefined => {
    if (!loadList) {
      setList((current): Approvals => (current.status === "idle" ? current : { status: "idle" }));
      return undefined;
    }
    const controller = new AbortController();
    setList({ status: "loading" });
    void loadApprovals(orgName, workspace.id, controller.signal)
      .then((result): void => {
        if (!controller.signal.aborted) setList(result);
      })
      .catch((caught: unknown): void => {
        if (controller.signal.aborted) return;
        const message =
          caught instanceof Error
            ? `Could not load approved workspaces: ${caught.message}`
            : "Could not load approved workspaces.";
        setList({ status: "error", message });
      });
    return (): void => {
      controller.abort();
    };
  }, [loadList, orgName, reload, workspace.id]);

  useEffect((): (() => void) => {
    const controller = new AbortController();
    setProjectExecutionMode(workspaceExecutionMode);
    if (projectId === "") {
      return (): void => {
        controller.abort();
      };
    }

    void fetchApi<ProjectSettingsResponse>(`/projects/${encodeURIComponent(projectId)}`, { signal: controller.signal })
      .then((response): void => {
        if (controller.signal.aborted) return;
        setProjectExecutionMode(parseExecutionMode(response.data?.attributes?.["default-execution-mode"]));
      })
      .catch((): void => {
        // The workspace's effective mode remains a safe fallback when the
        // project document cannot be read by the current principal.
      });

    return (): void => {
      controller.abort();
    };
  }, [projectId, workspace.id, workspaceExecutionMode]);

  useEffect((): (() => void) => {
    const controller = new AbortController();
    setOrgDefaultIacBinary(null);
    if (orgName === "" || snapshot.iacBinary !== null) {
      return (): void => {
        controller.abort();
      };
    }

    void fetchApi<{ data?: { attributes?: { "default-iac-binary"?: string } } }>(
      `/organizations/${encodeURIComponent(orgName)}`,
      { signal: controller.signal },
    )
      .then((response): void => {
        if (controller.signal.aborted) return;
        const value = response.data?.attributes?.["default-iac-binary"];
        setOrgDefaultIacBinary(value === "terraform" || value === "tofu" ? value : null);
      })
      .catch((): void => {
        // The effective engine falls back to the built-in default when the
        // organization document cannot be read by the current principal.
      });

    return (): void => {
      controller.abort();
    };
  }, [orgName, workspace.id, snapshot.iacBinary]);

  const edit = useCallback<EditSettings>((patch): void => {
    setSaved(false);
    setError("");
    setForm((current): WorkspaceSettingsForm => ({ ...current, ...patch }));
  }, []);

  const editList = useCallback<SetApprovals>((next): void => {
    setSaved(false);
    setError("");
    setList(next);
  }, []);
  const retry = useCallback((): void => {
    setReload((current): number => current + 1);
  }, []);

  const discard = (): void => {
    setForm(snapshot);
    if (list.status === "ready") setList({ ...list, selected: list.saved });
    setSaved(false);
    setError("");
  };

  const saveSettings = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (!canUpdate || invalidName || saving || !dirty) return;
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      let savedName: string | undefined;
      if (formDirty) {
        const attributes = buildSettingsUpdate(form, snapshot, mode);
        const response = await fetchApi<{ data: WorkspaceSettingsResource }>(`/workspaces/${workspace.id}`, {
          method: "PATCH",
          body: JSON.stringify({ data: { id: workspace.id, type: "workspaces", attributes } }),
        });
        onSaved(response.data);
        const synced = formValues(response.data);
        savedName = synced.name;
        setSnapshot(synced);
        setForm(synced);
      }

      // PATCH replaces the entire approval list. Replaying an unchanged list
      // here would overwrite concurrent updates from other administrators.
      if (specific && list.status === "ready" && approvalsChanged(list)) {
        const syncError = await syncRemoteStateConsumers(
          workspace.id,
          list.selected,
          savedName,
          workspace.attributes.name,
        );
        if (syncError !== null) {
          setError(syncError);
          return;
        }
        setList({ ...list, saved: list.selected });
      } else if (list.status === "ready") {
        setList({ ...list, selected: list.saved });
      }
      setSaved(true);
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "Failed to save workspace settings");
    } finally {
      setSaving(false);
    }
  };

  // Pass each section only its own fields. Even in large organizations a
  // keystroke in the description should never rebuild the approval controls.
  const sectionProps = { canUpdate, edit };
  return (
    <form onSubmit={saveSettings} noValidate className="space-y-5">
      {!canUpdate && (
        <p role="status" className="text-sm text-muted-foreground">
          You do not have permission to update this workspace.
        </p>
      )}
      <fieldset disabled={saving} className="min-w-0 space-y-5 [&_:focus]:scroll-mb-28">
        <GeneralSettingsSection {...sectionProps} form={form} invalidName={invalidName} />
        <ExecutionSettingsSection
          {...sectionProps}
          projectMode={projectExecutionMode}
          mode={mode}
          orgName={orgName}
          executionMode={form.executionMode}
          iacBinary={form.iacBinary}
          agentPoolId={form.agentPoolId}
          terraformVersion={form.terraformVersion}
          workingDirectory={form.workingDirectory}
          structuredRunOutputEnabled={form.structuredRunOutputEnabled}
          orgDefault={orgDefaultIacBinary}
          inheritedEngine={snapshot.iacBinary === null}
        />
        <RemoteStateSection
          {...sectionProps}
          list={list}
          setList={editList}
          sharing={form.remoteStateSharing}
          retry={retry}
        />
        <AutomaticApplySection
          {...sectionProps}
          autoApply={form.autoApply}
          autoApplyRunTrigger={form.autoApplyRunTrigger}
        />
      </fieldset>
      {canUpdate && (
        <SettingsFormFooter
          error={error}
          justSaved={saved && !dirty}
          saving={saving}
          invalidName={invalidName}
          dirty={dirty}
          onDiscard={discard}
        />
      )}
    </form>
  );
}
