import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Copy, Pencil, Plus, Trash2, Settings2, Users, CalendarDays, Server, Layers } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { ErrorPanel } from "@/components/ui/error-panel";
import { EmptyState } from "@/components/EmptyState";
import { PageHeader, PageShell, SettingsSection } from "@/components/PageHeader";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ProjectWorkspaces } from "./ProjectWorkspaces";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/components/ui/toast";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { fetchApi, fetchAllApiPages } from "@/lib/api";
import { cn, copyTextToClipboard, formatDate } from "@/lib/utils";
import { useAgentPools } from "@/hooks/useAgentPools";
import type { AgentPoolResource } from "@/hooks/useAgentPools";
import { WorkspaceNotifications } from "@/components/WorkspaceNotifications";
import { fetchNavigationData, useNavigationSession } from "@/lib/navigation-data";
import { useUnsavedChangesWarning } from "@/lib/use-unsaved-changes";

export type ProjectSection = "overview" | "workspaces" | "settings" | "variable-sets" | "notifications";

type Project = Readonly<{
  id: string;
  attributes: Readonly<{
    name: string;
    description?: string | null;
    "is-default"?: boolean;
    "workspace-count"?: number;
    "team-count"?: number;
    "default-execution-mode"?: string;
    "setting-overwrites"?: Readonly<Record<string, boolean>>;
    "created-at"?: string;
    permissions?: Readonly<{ "can-update"?: boolean; "can-destroy"?: boolean }>;
  }>;
  relationships?: Readonly<{
    organization?: Readonly<{ data: Readonly<{ id: string }> }>;
    "default-agent-pool"?: Readonly<{ data?: Readonly<{ id: string }> | null }>;
  }>;
}>;

type ExecutionMode = "agent" | "local" | "remote";

function parseExecutionMode(value: string | undefined): ExecutionMode {
  return value === "agent" || value === "local" ? value : "remote";
}

function projectAgentPoolId(project: Project | null): string {
  return project?.relationships?.["default-agent-pool"]?.data?.id ?? "";
}

type Workspace = Readonly<{ id: string; attributes: Readonly<{ name: string }> }>;

type VariableSet = Readonly<{
  id: string;
  attributes: Readonly<{
    name: string;
    description?: string | null;
    "var-count"?: number;
    "workspace-count"?: number;
    "project-count"?: number;
    global?: boolean;
    "parent-project-id"?: string | null;
  }>;
}>;

const runStatusFilters = {
  attention: ["policy_soft_failed", "policy_hard_failed", "policy_override"],
  errored: ["errored"],
  running: ["pending", "fetching", "planning", "cost_estimating", "policy_checking", "applying"],
  "on-hold": ["planned", "planned_and_saved"],
  completed: ["applied", "planned_and_finished", "discarded", "canceled"],
};

async function fetchProjectData(
  orgName: string,
  projectId: string,
  section: ProjectSection,
  signal: AbortSignal,
): Promise<{ project: Project; workspaces: Workspace[]; varsets: VariableSet[] }> {
  const base = `/organizations/${encodeURIComponent(orgName)}`;
  const filter = `page%5Bsize%5D=100&filter%5Bproject%5D%5Bid%5D=${encodeURIComponent(projectId)}`;
  const [response, workspaces, varsets] = await Promise.all([
    fetchNavigationData<{ data?: Project }>(`/projects/${encodeURIComponent(projectId)}`, { signal }),
    // Only the exclusion editor needs the complete workspace list. The
    // other sections fetch a single visible page with current runs included.
    section === "notifications"
      ? fetchAllApiPages<Workspace>(`${base}/workspaces?${filter}&fields%5Bworkspaces%5D=name`, signal)
      : [],
    section === "variable-sets" ? fetchAllApiPages<VariableSet>(`${base}/varsets?${filter}`, signal) : [],
  ]);
  if (response.data?.id !== projectId) throw new Error("Project unavailable.");
  const owner = response.data.relationships?.organization?.data.id;
  if (owner !== undefined && owner !== orgName) throw new Error("This project belongs to another organization.");
  return { project: response.data, workspaces, varsets };
}

function ProjectMetadata({ project }: Readonly<{ project: Project }>): React.JSX.Element {
  const { description, "team-count": teams, "created-at": createdAt } = project.attributes;
  const execution =
    project.attributes["setting-overwrites"]?.["execution-mode"] === true
      ? project.attributes["default-execution-mode"]
      : "Organization default";
  return (
    <>
      {description != null && description !== "" && (
        <span className="mb-2 block [overflow-wrap:anywhere]">{description}</span>
      )}
      <span className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1">
          <code className="select-all font-mono [overflow-wrap:anywhere]">{project.id}</code>
          <CopyProjectId projectId={project.id} />
        </span>
        {teams !== undefined && (
          <span className="inline-flex items-center gap-1.5">
            <Users className="size-3.5" aria-hidden="true" />
            {teams} team{teams === 1 ? "" : "s"}
          </span>
        )}
        {execution !== undefined && (
          <span className="inline-flex items-center gap-1.5">
            <Server className="size-3.5" aria-hidden="true" />
            {execution === "Organization default"
              ? "Inherits execution mode"
              : `${execution[0]?.toUpperCase() ?? ""}${execution.slice(1)} execution`}
          </span>
        )}
        {createdAt !== undefined && (
          <span className="inline-flex items-center gap-1.5">
            <CalendarDays className="size-3.5" aria-hidden="true" />
            Created {formatDate(createdAt)}
          </span>
        )}
      </span>
    </>
  );
}

function ProjectHeader({
  project,
  orgPath,
  projectPath,
  canUpdate,
  activeSection,
  isSettings,
  onEditRequest,
}: Readonly<{
  project: Project | null;
  orgPath: string;
  projectPath: string;
  canUpdate: boolean;
  activeSection: ProjectSection;
  isSettings: boolean;
  onEditRequest: (project: Project) => void;
}>): React.JSX.Element {
  const title = project?.attributes.name ?? "Project";
  return (
    <PageHeader
      breadcrumbs={[
        { label: "Projects", to: `${orgPath}/projects` },
        ...(isSettings ? [{ label: title, to: projectPath }, { label: "Settings" }] : [{ label: title }]),
      ]}
      title={<span className="[overflow-wrap:anywhere]">{title}</span>}
      description={project === null ? undefined : <ProjectMetadata project={project} />}
      action={
        project === null ? undefined : activeSection === "settings" ? (
          <Link to={`${projectPath}/workspaces`} className={buttonVariants({ variant: "outline" })}>
            <Layers data-icon="inline-start" />
            View workspaces
          </Link>
        ) : (
          <div className="flex flex-wrap gap-2">
            {canUpdate && (
              <Button
                variant="outline"
                onClick={(): void => {
                  onEditRequest(project);
                }}
              >
                <Pencil data-icon="inline-start" />
                Edit project
              </Button>
            )}
            <Link to={`${projectPath}/settings`} className={buttonVariants({ variant: "outline" })}>
              <Settings2 data-icon="inline-start" />
              Settings
            </Link>
          </div>
        )
      }
    />
  );
}

function CopyProjectId({ projectId }: Readonly<{ projectId: string }>): React.JSX.Element {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label="Copy project ID"
      onClick={(): void => {
        void copyTextToClipboard(projectId).then((didCopy): void => {
          toast.add(
            didCopy
              ? { title: "Project ID copied", type: "success" }
              : { title: "Could not copy project ID", type: "error" },
          );
        });
      }}
    >
      <Copy aria-hidden="true" />
    </Button>
  );
}

function ProjectTabs({
  tabs,
  activeSection,
  isSettings,
  onSelect,
}: Readonly<{
  tabs: readonly { readonly id: ProjectSection; readonly label: string }[];
  activeSection: ProjectSection;
  isSettings: boolean;
  onSelect: (tabId: ProjectSection) => void;
}>): React.JSX.Element {
  return (
    <div className="border-b">
      <nav aria-label="Project sections" className="flex flex-wrap gap-x-6 gap-y-2">
        {tabs.map(
          (tab): React.JSX.Element => (
            <button
              type="button"
              key={tab.id}
              onClick={(): void => {
                onSelect(tab.id);
              }}
              aria-label={tab.label.toLowerCase()}
              aria-current={
                isSettings && tab.id === "settings" ? "page" : activeSection === tab.id ? "page" : undefined
              }
              className={cn(
                "rounded-sm border-b-2 pb-3 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                (isSettings && tab.id === "settings") || activeSection === tab.id
                  ? "border-primary text-primary"
                  : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ),
        )}
      </nav>
    </div>
  );
}

function ProjectVariableSets({
  orgPath,
  projectId,
  variableSets,
  onNew,
}: Readonly<{
  orgPath: string;
  projectId: string | undefined;
  variableSets: readonly VariableSet[];
  onNew: () => void;
}>): React.JSX.Element {
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="font-heading text-base font-semibold">Variable sets</h2>
        {variableSets.length > 0 && (
          <Button type="button" onClick={onNew}>
            <Plus data-icon="inline-start" />
            New variable set
          </Button>
        )}
      </CardHeader>
      <CardContent className="p-0">
        {variableSets.length === 0 ? (
          <EmptyState
            compact
            headingLevel="h3"
            title="No variable sets yet"
            description="Share Terraform and environment variables across workspaces in this project."
            actionLabel="New variable set"
            onAction={onNew}
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Variables</TableHead>
                <TableHead>Workspaces</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {variableSets.map(
                (vs): React.JSX.Element => (
                  <TableRow key={vs.id}>
                    <TableCell className="font-medium whitespace-normal [overflow-wrap:anywhere]">
                      <Link to={`${orgPath}/variable-sets`} className="text-primary hover:underline">
                        {vs.attributes.name}
                      </Link>
                    </TableCell>
                    <TableCell>
                      {vs.attributes["parent-project-id"] === projectId ? (
                        <Badge variant="secondary">This project</Badge>
                      ) : vs.attributes.global === true ? (
                        <Badge variant="outline">Global</Badge>
                      ) : (
                        <Badge variant="outline">Applied</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary">{vs.attributes["var-count"] ?? 0}</Badge>
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary">{vs.attributes["workspace-count"] ?? 0}</Badge>
                    </TableCell>
                  </TableRow>
                ),
              )}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function projectSettingsChanged(
  project: Project | null,
  name: string,
  description: string,
  overridden: boolean,
  mode: ExecutionMode,
  poolId: string,
): boolean {
  if (project === null) return false;
  const original = project.attributes;
  return (
    name !== original.name ||
    description !== (original.description ?? "") ||
    overridden !== (original["setting-overwrites"]?.["execution-mode"] === true) ||
    (overridden &&
      (mode !== parseExecutionMode(original["default-execution-mode"]) ||
        (mode === "agent" && poolId !== projectAgentPoolId(project))))
  );
}

function withConfiguredPool(pools: readonly AgentPoolResource[], id: string): readonly AgentPoolResource[] {
  if (id === "" || pools.some((pool): boolean => pool.id === id)) return pools;
  return [{ id, attributes: { name: `Configured pool (${id})` } }, ...pools];
}

function ProjectSettingsForm({
  project,
  name,
  onNameChange,
  description,
  onDescriptionChange,
  executionModeOverridden,
  onExecutionModeOverriddenChange,
  defaultExecutionMode,
  onDefaultExecutionModeChange,
  defaultAgentPoolId,
  onDefaultAgentPoolIdChange,
  agentPools,
  agentPoolsLoading,
  agentPoolsError,
  formError,
  saving,
  canUpdate,
  canDestroy,
  onSubmit,
  onDeleteRequest,
}: Readonly<{
  project: Project | null;
  name: string;
  onNameChange: (value: string) => void;
  description: string;
  onDescriptionChange: (value: string) => void;
  executionModeOverridden: boolean;
  onExecutionModeOverriddenChange: (overridden: boolean) => void;
  defaultExecutionMode: ExecutionMode;
  onDefaultExecutionModeChange: (mode: ExecutionMode) => void;
  defaultAgentPoolId: string;
  onDefaultAgentPoolIdChange: (value: string) => void;
  agentPools: readonly AgentPoolResource[];
  agentPoolsLoading: boolean;
  agentPoolsError: string;
  formError: string;
  saving: boolean;
  canUpdate: boolean;
  canDestroy: boolean;
  onSubmit: (event: React.SyntheticEvent) => Promise<void>;
  onDeleteRequest: () => void;
}>): React.JSX.Element {
  const dirty = projectSettingsChanged(
    project,
    name,
    description,
    executionModeOverridden,
    defaultExecutionMode,
    defaultAgentPoolId,
  );
  useUnsavedChangesWarning(dirty);
  const agentPoolOptions = withConfiguredPool(agentPools, defaultAgentPoolId);
  return (
    <div className="space-y-6">
      <form onSubmit={onSubmit}>
        <SettingsSection
          title="General settings"
          description={
            canUpdate
              ? "Workspaces inherit these settings unless they override them."
              : "You have read-only access to these settings."
          }
          footer={
            canUpdate && (
              <Button type="submit" disabled={saving}>
                {saving ? "Saving…" : "Save changes"}
              </Button>
            )
          }
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="project-edit-name">Project name</FieldLabel>
              <Input
                id="project-edit-name"
                disabled={!canUpdate}
                name="project-name"
                autoComplete="off"
                spellCheck={false}
                value={name}
                onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                  onNameChange(event.currentTarget.value);
                }}
                placeholder="my-project"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="project-edit-description">Project description (Optional)</FieldLabel>
              <Input
                id="project-edit-description"
                disabled={!canUpdate}
                name="project-description"
                autoComplete="off"
                spellCheck={false}
                value={description}
                onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                  onDescriptionChange(event.currentTarget.value);
                }}
                placeholder="What is this project for?"
              />
            </Field>
            <Field data-disabled={!canUpdate}>
              <FieldLabel htmlFor="project-default-execution-mode">Default execution mode</FieldLabel>
              <Select
                id="project-default-execution-mode"
                name="default-execution-mode"
                value={executionModeOverridden ? defaultExecutionMode : "inherit"}
                onValueChange={(value: string): void => {
                  if (value === "inherit") {
                    onExecutionModeOverriddenChange(false);
                    onDefaultAgentPoolIdChange("");
                    return;
                  }
                  const mode = parseExecutionMode(value);
                  onExecutionModeOverriddenChange(true);
                  onDefaultExecutionModeChange(mode);
                  if (mode !== "agent") onDefaultAgentPoolIdChange("");
                }}
                disabled={!canUpdate}
              >
                <SelectItem value="inherit">Use organization default</SelectItem>
                <SelectItem value="remote">Remote</SelectItem>
                <SelectItem value="local">Local</SelectItem>
                <SelectItem value="agent">Agent</SelectItem>
              </Select>
              <FieldDescription>
                Use the organization default, or override execution for workspaces in this project.
              </FieldDescription>
            </Field>
            {executionModeOverridden && defaultExecutionMode === "agent" && (
              <Field data-disabled={!canUpdate} data-invalid={formError !== "" && defaultAgentPoolId === ""}>
                <FieldLabel htmlFor="project-default-agent-pool">Default agent pool</FieldLabel>
                <Select
                  id="project-default-agent-pool"
                  name="default-agent-pool"
                  value={defaultAgentPoolId}
                  onValueChange={onDefaultAgentPoolIdChange}
                  disabled={!canUpdate || agentPoolsLoading}
                >
                  <SelectItem value="">Select an agent pool</SelectItem>
                  {agentPoolOptions.map(
                    (pool): React.JSX.Element => (
                      <SelectItem key={pool.id} value={pool.id}>
                        {pool.attributes.name}
                      </SelectItem>
                    ),
                  )}
                </Select>
                <FieldDescription>
                  Agent-mode workspaces use an available agent from this pool unless they override the pool.
                </FieldDescription>
                {agentPoolsLoading && <span className="text-xs text-muted-foreground">Loading agent pools…</span>}
                {agentPoolsError !== "" && <FieldError>{agentPoolsError}</FieldError>}
              </Field>
            )}
          </FieldGroup>
          {formError !== "" && <FieldError>{formError}</FieldError>}
        </SettingsSection>
      </form>
      {canDestroy && (
        <SettingsSection
          title="Delete project"
          tone="danger"
          description={
            dirty ? "Save your changes before deleting this project." : "This permanently removes the empty project."
          }
        >
          <Button type="button" disabled={dirty || saving} variant="destructive" onClick={onDeleteRequest}>
            <Trash2 data-icon="inline-start" />
            Delete project
          </Button>
        </SettingsSection>
      )}
    </div>
  );
}

function ProjectEditDialog({
  open,
  onOpenChange,
  name,
  onNameChange,
  description,
  onDescriptionChange,
  formError,
  saving,
  onSubmit,
  onCancel,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  onNameChange: (value: string) => void;
  description: string;
  onDescriptionChange: (value: string) => void;
  formError: string;
  saving: boolean;
  onSubmit: (event: React.SyntheticEvent) => Promise<void>;
  onCancel: () => void;
}>): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit project</DialogTitle>
          <DialogDescription>Update the project name or description.</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="project-edit-dialog-name">Name</FieldLabel>
              <Input
                id="project-edit-dialog-name"
                name="project-name"
                autoComplete="off"
                spellCheck={false}
                value={name}
                onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                  onNameChange(event.currentTarget.value);
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="project-edit-dialog-description">Description</FieldLabel>
              <Input
                id="project-edit-dialog-description"
                name="project-description"
                autoComplete="off"
                spellCheck={false}
                value={description}
                onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                  onDescriptionChange(event.currentTarget.value);
                }}
              />
            </Field>
          </FieldGroup>
          {formError !== "" && <FieldError>{formError}</FieldError>}
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ProjectDeleteConfirm({
  open,
  onOpenChange,
  projectName,
  deleting,
  onConfirm,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectName: string | undefined;
  deleting: boolean;
  onConfirm: () => Promise<void>;
}>): React.JSX.Element {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Delete project"
      description={`Permanently delete "${projectName ?? "this project"}"? Only empty projects can be deleted.`}
      confirmText="Delete project"
      confirmVariant="destructive"
      requireText={projectName}
      loading={deleting}
      onConfirm={onConfirm}
    />
  );
}

function ProjectCreateVsDialog({
  open,
  onOpenChange,
  projectName,
  vsName,
  onVsNameChange,
  vsDescription,
  onVsDescriptionChange,
  vsError,
  savingVs,
  onSubmit,
  onCancel,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectName: string | undefined;
  vsName: string;
  onVsNameChange: (value: string) => void;
  vsDescription: string;
  onVsDescriptionChange: (value: string) => void;
  vsError: string;
  savingVs: boolean;
  onSubmit: (event: React.SyntheticEvent) => Promise<void>;
  onCancel: () => void;
}>): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create a new project variable set</DialogTitle>
          <DialogDescription>
            This variable set is owned by {projectName ?? "this project"} and applies to its workspaces.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="project-vs-name">Name</FieldLabel>
              <Input
                id="project-vs-name"
                name="variable-set-name"
                autoComplete="off"
                spellCheck={false}
                value={vsName}
                onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                  onVsNameChange(event.currentTarget.value);
                }}
                placeholder="Shared project variables"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="project-vs-description">Description (Optional)</FieldLabel>
              <Input
                id="project-vs-description"
                name="variable-set-description"
                autoComplete="off"
                spellCheck={false}
                value={vsDescription}
                onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                  onVsDescriptionChange(event.currentTarget.value);
                }}
                placeholder="What is this variable set for?"
              />
            </Field>
          </FieldGroup>
          {vsError !== "" && <FieldError>{vsError}</FieldError>}
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={savingVs || vsName.trim() === ""}>
              {savingVs ? "Creating…" : "Create variable set"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function projectPermissions(project: Project | null): Readonly<{ canUpdate: boolean; canDestroy: boolean }> {
  const permissions = project?.attributes.permissions;
  return {
    canUpdate: permissions?.["can-update"] === true,
    canDestroy:
      permissions?.["can-destroy"] === true &&
      project?.attributes["is-default"] !== true &&
      (project?.attributes["workspace-count"] ?? 0) === 0,
  };
}

function workspaceSection(section: ProjectSection): section is "overview" | "workspaces" {
  return section === "overview" || section === "workspaces";
}

export function ProjectDetail({ section }: Readonly<{ section?: ProjectSection }>): React.JSX.Element {
  const { orgName = "", projectId = "" } = useParams<{ orgName: string; projectId: string }>();
  const session = useNavigationSession();
  const [embeddedSection, setEmbeddedSection] = useState<ProjectSection>("overview");
  const activeSection = section ?? embeddedSection;
  return (
    <ProjectPage
      key={JSON.stringify([session, orgName, projectId, activeSection])}
      orgName={orgName}
      projectId={projectId}
      activeSection={activeSection}
      embedded={section === undefined}
      setEmbeddedSection={setEmbeddedSection}
    />
  );
}

function ProjectPage({
  orgName,
  projectId,
  activeSection,
  embedded,
  setEmbeddedSection,
}: Readonly<{
  orgName: string;
  projectId: string;
  activeSection: ProjectSection;
  embedded: boolean;
  setEmbeddedSection: (section: ProjectSection) => void;
}>): React.JSX.Element {
  const navigate = useNavigate();
  const orgPath = `/app/${encodeURIComponent(orgName)}`;
  const projectPath = `${orgPath}/projects/${encodeURIComponent(projectId)}`;
  const projectSettingsPath = `${projectPath}/settings`;

  const [project, setProject] = useState<Project | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [variableSets, setVariableSets] = useState<VariableSet[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [revision, setRevision] = useState(0);

  // Edit dialog state
  const [editOpen, setEditOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [defaultExecutionMode, setDefaultExecutionMode] = useState<ExecutionMode>("remote");
  const [executionModeOverridden, setExecutionModeOverridden] = useState(false);
  const [defaultAgentPoolId, setDefaultAgentPoolId] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Create project variable set state
  const [createVsOpen, setCreateVsOpen] = useState(false);
  const [vsName, setVsName] = useState("");
  const [vsDescription, setVsDescription] = useState("");
  const [vsError, setVsError] = useState("");
  const [savingVs, setSavingVs] = useState(false);

  const loadFields = useCallback((loaded: Project): void => {
    setProject(loaded);
    setName(loaded.attributes.name);
    setDescription(loaded.attributes.description ?? "");
    setDefaultExecutionMode(parseExecutionMode(loaded.attributes["default-execution-mode"]));
    setExecutionModeOverridden(loaded.attributes["setting-overwrites"]?.["execution-mode"] === true);
    setDefaultAgentPoolId(projectAgentPoolId(loaded));
  }, []);

  useEffect((): (() => void) => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setLoadError(null);
    void fetchProjectData(orgName, projectId, activeSection, signal)
      .then(({ project: loaded, workspaces: choices, varsets }): void => {
        if (signal.aborted) return;
        loadFields(loaded);
        setWorkspaces(choices);
        setVariableSets(varsets);
      })
      .catch((error: unknown): void => {
        if (!signal.aborted) setLoadError(error instanceof Error ? error : new Error("Could not load project."));
      })
      .finally((): void => {
        if (!signal.aborted) setLoading(false);
      });
    return (): void => {
      controller.abort();
    };
  }, [orgName, projectId, activeSection, revision, loadFields]);

  const { canUpdate, canDestroy } = projectPermissions(project);
  const projectName = project?.attributes.name;
  const projectOverride = activeSection === "settings" && executionModeOverridden;
  const agentExecution = projectOverride && defaultExecutionMode === "agent";
  const agentPoolsState = useAgentPools(orgName, canUpdate && agentExecution);

  const saveProject = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (project === null || !canUpdate || saving) return;
    if (name.trim() === "") {
      setFormError("Name is required");
      return;
    }
    if (agentExecution && defaultAgentPoolId === "") {
      setFormError("Select an agent pool for agent execution mode");
      return;
    }
    setSaving(true);
    setFormError("");
    try {
      const response = await fetchApi<{ data: Project }>(`/projects/${encodeURIComponent(projectId)}`, {
        method: "PATCH",
        body: JSON.stringify({
          data: {
            id: projectId,
            type: "projects",
            attributes: {
              name: name.trim(),
              description: description.trim() === "" ? null : description.trim(),
              ...(activeSection === "settings"
                ? {
                    "default-execution-mode": defaultExecutionMode,
                    "setting-overwrites": { "execution-mode": executionModeOverridden },
                  }
                : {}),
            },
            relationships: projectOverride
              ? {
                  "default-agent-pool": {
                    data: agentExecution ? { id: defaultAgentPoolId, type: "agent-pools" } : null,
                  },
                }
              : {},
          },
        }),
      });
      const savedProject = response.data;
      loadFields({
        ...savedProject,
        attributes: { ...savedProject.attributes, permissions: project.attributes.permissions ?? {} },
      });
      setEditOpen(false);
      toast.add({ title: "Project updated", type: "success" });
    } catch (error: unknown) {
      setFormError(error instanceof Error ? error.message : "Failed to save project");
    } finally {
      setSaving(false);
    }
  };

  const deleteProject = async (): Promise<void> => {
    if (!canDestroy || deleting) return;
    setDeleting(true);
    try {
      await fetchApi(`/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
      toast.add({ title: "Project deleted", type: "success" });
      void navigate(`${orgPath}/projects`);
    } catch (error: unknown) {
      toast.add({
        title: "Could not delete project",
        description: error instanceof Error ? error.message : "Unknown error",
        type: "error",
      });
      setDeleteOpen(false);
    } finally {
      setDeleting(false);
    }
  };

  const createVariableSet = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (savingVs || vsName.trim() === "") return;
    setSavingVs(true);
    setVsError("");
    try {
      // SAFETY: the endpoint contract returns { data: VariableSet } on success.
      const response = (await fetchApi(`/organizations/${encodeURIComponent(orgName)}/varsets`, {
        method: "POST",
        body: JSON.stringify({
          data: {
            type: "varsets",
            attributes: {
              name: vsName.trim(),
              description: vsDescription.trim() !== "" ? vsDescription.trim() : null,
              "parent-project-id": projectId,
            },
          },
        }),
      })) as { data?: VariableSet };
      const created = response.data;
      if (created !== undefined) {
        setVariableSets((current: VariableSet[]): VariableSet[] =>
          [...current, created].sort((a, b): number => a.attributes.name.localeCompare(b.attributes.name)),
        );
      }
      setCreateVsOpen(false);
      setVsName("");
      setVsDescription("");
      toast.add({ title: "Project variable set created", type: "success" });
    } catch (error: unknown) {
      setVsError(error instanceof Error ? error.message : "Failed to create variable set");
    } finally {
      setSavingVs(false);
    }
  };

  const handleSelectTab = (tabId: ProjectSection): void => {
    setEmbeddedSection(tabId);
    const target =
      tabId === "overview" ? projectPath : tabId === "workspaces" ? `${projectPath}/workspaces` : projectSettingsPath;
    void navigate(target);
  };

  const handleEditRequest = (editingProject: Project): void => {
    setName(editingProject.attributes.name);
    setDescription(editingProject.attributes.description ?? "");
    setFormError("");
    setEditOpen(true);
  };

  const handleNewVariableSet = (): void => {
    setVsName("");
    setVsDescription("");
    setVsError("");
    setCreateVsOpen(true);
  };

  const tabs: readonly { readonly id: ProjectSection; readonly label: string }[] = [
    { id: "overview", label: "Overview" },
    { id: "workspaces", label: "Workspaces" },
    { id: "settings", label: "Settings" },
  ];
  const isSettings = !workspaceSection(activeSection);

  // Settings sections are forms, so they take the narrower form measure —
  // the same rule WorkspaceDetail follows, so the two detail pages don't
  // disagree about how wide a settings form should be.
  return (
    <PageShell variant={isSettings ? "form" : "wide"}>
      <ProjectHeader
        project={project}
        orgPath={orgPath}
        projectPath={projectPath}
        canUpdate={canUpdate}
        activeSection={activeSection}
        isSettings={isSettings}
        onEditRequest={handleEditRequest}
      />

      {embedded && (
        <ProjectTabs tabs={tabs} activeSection={activeSection} isSettings={isSettings} onSelect={handleSelectTab} />
      )}

      <div>
        {loading ? (
          <Spinner className="mx-auto my-12" />
        ) : loadError !== null ? (
          <ErrorPanel
            title="Could not load project"
            error={loadError}
            onRetry={(): void => {
              setRevision(revision + 1);
            }}
          />
        ) : workspaceSection(activeSection) ? (
          <Card className="pb-0">
            <CardHeader className="flex flex-row flex-wrap items-center gap-2">
              <h2 className="font-heading text-base font-semibold">Workspaces</h2>
              {project?.attributes["workspace-count"] !== undefined && (
                <Badge variant="secondary">{project.attributes["workspace-count"]}</Badge>
              )}
            </CardHeader>
            <ProjectWorkspaces mode={activeSection} orgName={orgName} projectId={projectId} />
          </Card>
        ) : activeSection === "notifications" ? (
          <WorkspaceNotifications projectId={projectId} projectWorkspaces={workspaces} />
        ) : activeSection === "variable-sets" ? (
          <ProjectVariableSets
            orgPath={orgPath}
            projectId={projectId}
            variableSets={variableSets}
            onNew={handleNewVariableSet}
          />
        ) : (
          <ProjectSettingsForm
            project={project}
            name={name}
            onNameChange={setName}
            description={description}
            onDescriptionChange={setDescription}
            executionModeOverridden={executionModeOverridden}
            onExecutionModeOverriddenChange={setExecutionModeOverridden}
            defaultExecutionMode={defaultExecutionMode}
            onDefaultExecutionModeChange={setDefaultExecutionMode}
            defaultAgentPoolId={defaultAgentPoolId}
            onDefaultAgentPoolIdChange={setDefaultAgentPoolId}
            agentPools={agentPoolsState.pools}
            agentPoolsLoading={agentPoolsState.loading}
            agentPoolsError={agentPoolsState.error}
            formError={formError}
            saving={saving}
            canUpdate={canUpdate}
            canDestroy={canDestroy}
            onSubmit={saveProject}
            onDeleteRequest={(): void => {
              setDeleteOpen(true);
            }}
          />
        )}
      </div>

      <ProjectEditDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        name={name}
        onNameChange={setName}
        description={description}
        onDescriptionChange={setDescription}
        formError={formError}
        saving={saving}
        onSubmit={saveProject}
        onCancel={(): void => {
          setEditOpen(false);
        }}
      />

      <ProjectDeleteConfirm
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        projectName={projectName}
        deleting={deleting}
        onConfirm={deleteProject}
      />

      <ProjectCreateVsDialog
        open={createVsOpen}
        onOpenChange={setCreateVsOpen}
        projectName={projectName}
        vsName={vsName}
        onVsNameChange={setVsName}
        vsDescription={vsDescription}
        onVsDescriptionChange={setVsDescription}
        vsError={vsError}
        savingVs={savingVs}
        onSubmit={createVariableSet}
        onCancel={(): void => {
          setCreateVsOpen(false);
        }}
      />
    </PageShell>
  );
}

/** @public Compatibility export retained for route and test consumers. */
export const projectRunStatusFilters = runStatusFilters;
