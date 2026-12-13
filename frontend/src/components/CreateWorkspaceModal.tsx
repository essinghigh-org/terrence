import { memo, useEffect, useRef, useState } from "react";
import { FolderOpen, GitBranch, Layers3, Terminal, X } from "lucide-react";
import { Link } from "react-router-dom";
import { fetchApi } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem } from "@/components/ui/select";
import { loadOrganizationVcsConnections, type VcsConnection } from "@/components/WorkspaceVcs";
import { VcsRepoSelector } from "@/components/VcsRepoSelector";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Callout } from "@/components/ui/callout";
import { Checkbox } from "@/components/ui/checkbox";
import { Disclosure } from "@/components/ui/disclosure";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { HelpTooltip } from "@/components/ui/help-tooltip";
import { useAgentPools, type AgentPoolLoadState } from "@/hooks/useAgentPools";
import { isString } from "../lib/type-guards";

type CreateWorkspaceModalProps = {
  orgName: string;
  defaultIacBinary?: string;
  defaultTerraformVersion?: string;
  projects?: readonly WorkspaceProject[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (ws: Readonly<{ id: string; name: string }>) => void;
};

type WorkspaceProject = Readonly<{
  id: string;
  attributes: Readonly<{ name: string; "is-default"?: boolean; "default-execution-mode"?: string }>;
}>;

type VcsRepoOption = {
  identifier: string;
  name: string;
  owner?: string;
};

type Choices<T> = Readonly<{ items: T[]; status: "loading" | "ready" | "error" }>;

// Catalogs depend on the current engine or connection. Never expose choices
// from the previous request while the new one is in flight.
function useChoices<T>(key: string | undefined, load: (key: string, signal: AbortSignal) => Promise<T[]>): Choices<T> {
  const [result, setResult] = useState<Choices<T> & { key: string }>();
  useEffect((): (() => void) | undefined => {
    if (key === undefined) {
      setResult(undefined);
      return undefined;
    }
    const controller = new AbortController();
    void load(key, controller.signal)
      .then((items): void => {
        if (!controller.signal.aborted) setResult({ key, items, status: "ready" });
      })
      .catch((): void => {
        if (!controller.signal.aborted) setResult({ key, items: [], status: "error" });
      });
    return (): void => {
      controller.abort();
    };
  }, [key, load]);
  return result !== undefined && result.key === key
    ? result
    : { items: [], status: key === undefined ? "ready" : "loading" };
}

async function loadVersions(engine: string, signal: AbortSignal): Promise<string[]> {
  const { data } = await fetchApi<{ data?: unknown }>(`/available-versions?tool=${encodeURIComponent(engine)}`, {
    signal,
  });
  return Array.isArray(data) ? data.filter((v): v is string => isString(v) && v !== "" && v !== "latest") : [];
}

async function loadRepositories(path: string, signal: AbortSignal): Promise<VcsRepoOption[]> {
  const { data } = await fetchApi<{ data?: { attributes: VcsRepoOption }[] }>(path, { signal });
  return Array.isArray(data) ? data.map((repo) => repo.attributes) : [];
}

function executionModeHint(mode: string, project: WorkspaceProject | undefined, autoApply: boolean): string {
  const executionMode = mode === "inherit" ? project?.attributes["default-execution-mode"] : mode;
  if (executionMode === "local") {
    return "Run on your computer and store state in Terrence.";
  }
  if (executionMode === undefined) {
    return autoApply
      ? "Use project settings and apply remote plans automatically."
      : "Use project settings and review remote plans before applying.";
  }
  const runner = executionMode === "agent" ? "An agent" : "Terrence";
  return autoApply ? `${runner} applies changes automatically.` : `${runner} waits for approval before applying.`;
}

function VcsSourceFields({
  connection,
  onVcsConnectionChange,
  loading,
  connections,
  orgName,
  vcsIdentifier,
  onVcsIdentifierChange,
}: Readonly<{
  connection: VcsConnection | undefined;
  onVcsConnectionChange: (value: string) => void;
  loading: boolean;
  connections: Choices<VcsConnection>;
  orgName: string;
  vcsIdentifier: string;
  onVcsIdentifierChange: (value: string) => void;
}>): React.JSX.Element {
  const vcsConnectionValue = connection?.value ?? "";
  const repositories = useChoices(
    connection === undefined
      ? undefined
      : `/organizations/${encodeURIComponent(orgName)}/vcs-connections/${encodeURIComponent(connection.value)}/repositories`,
    loadRepositories,
  );
  return (
    <div className="grid gap-4">
      <div className="flex flex-col gap-2">
        <label htmlFor="vcs-connection" className="text-sm font-medium leading-none">
          VCS connection
        </label>
        <Select
          id="vcs-connection"
          name="vcs-connection"
          value={vcsConnectionValue}
          onValueChange={(next): void => {
            if (vcsConnectionValue !== "" && next !== vcsConnectionValue) onVcsIdentifierChange("");
            onVcsConnectionChange(next);
          }}
          disabled={loading || connections.status === "loading"}
        >
          <SelectItem value="">
            {connections.status === "loading" ? "Loading connections…" : "Select a connection"}
          </SelectItem>
          {connections.items.map(
            (connection: VcsConnection): React.JSX.Element => (
              <SelectItem key={connection.value} value={connection.value}>
                {connection.label}
              </SelectItem>
            ),
          )}
        </Select>
        {connections.status === "error" ? (
          <p role="alert" className="text-xs text-destructive">
            Registered VCS connections could not be loaded.
          </p>
        ) : connections.items.length === 0 && connections.status === "ready" ? (
          <p className="text-xs text-muted-foreground">
            No connections are set up yet.{" "}
            <Link
              to={`/app/${encodeURIComponent(orgName)}/settings?tab=vcs`}
              className="font-medium text-primary underline hover:no-underline"
            >
              Connect GitHub, GitLab, Bitbucket or Azure DevOps Services
            </Link>{" "}
            to run from a repository.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">
            Choose a connection first, then search repositories by organization or name.
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-1">
          <label
            htmlFor="vcs-identifier"
            className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
          >
            Repository Identifier
          </label>
          <HelpTooltip content="Select an accessible repository or type its path. Azure DevOps Services uses organization/project/_git/repository; other providers use organization/repository." />
        </div>

        {repositories.status === "error" && (
          <p role="alert" className="text-xs text-destructive">
            Could not load repositories. Check access in VCS settings or enter the path manually.
          </p>
        )}
        <VcsRepoSelector
          id="vcs-identifier"
          value={vcsIdentifier}
          onValueChange={onVcsIdentifierChange}
          repositories={repositories.items}
          loading={repositories.status === "loading"}
          disabled={loading}
          placeholder="organization/repository"
        />
      </div>
    </div>
  );
}

function WorkspaceSourceField({
  sourceType,
  onSourceChange,
  orgName,
  projectId,
  name,
}: Readonly<{
  sourceType: string;
  onSourceChange: (value: string) => void;
  orgName: string;
  projectId: string;
  name: string;
}>): React.JSX.Element {
  const SourceIcon = sourceType === "local" ? FolderOpen : sourceType === "vcs" ? GitBranch : Terminal;
  return (
    <div className="grid min-w-0 gap-1.5">
      <label htmlFor="source-type" className="text-sm font-medium">
        Workspace source
      </label>
      <div className="relative min-w-0">
        <SourceIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3 z-10 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Select
          id="source-type"
          className="pl-9"
          name="workspace-source"
          value={sourceType}
          onValueChange={onSourceChange}
        >
          <SelectItem value="tfe-api">CLI or CI pipeline</SelectItem>
          <SelectItem value="local">Directory on the server</SelectItem>
          <SelectItem value="vcs">Git repository</SelectItem>
        </Select>
      </div>
      {sourceType === "tfe-api" && (
        <p className="text-xs text-muted-foreground">Connect your CLI or pipeline after creating the workspace.</p>
      )}
      {sourceType === "local" && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Mount your configuration in the Terrence container at
          <code className="mt-1 block break-all rounded-md bg-muted px-2 py-1.5 font-mono text-foreground">
            /app/backend/storage/local/{orgName}/{projectId === "" ? "{project-id}" : projectId}/
            {name.trim() === "" ? "{name}" : name.trim()}
          </code>
          {projectId === "" && "Use the ID of your organization’s default project."}
        </p>
      )}
    </div>
  );
}

function AgentPoolFields({
  executionMode,
  agentPools,
  agentPoolId,
  onAgentPoolChange,
  orgName,
}: Readonly<{
  executionMode: string;
  agentPools: AgentPoolLoadState;
  agentPoolId: string;
  onAgentPoolChange: (value: string) => void;
  orgName: string;
}>): React.JSX.Element | null {
  if (executionMode !== "agent") return null;
  return (
    <>
      {agentPools.pools.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="create-agent-pool" className="text-sm font-medium">
            Agent pool
          </label>
          <Select id="create-agent-pool" value={agentPoolId} onValueChange={onAgentPoolChange}>
            <SelectItem value="">Choose an agent pool</SelectItem>
            {agentPools.pools.map((pool) => (
              <SelectItem key={pool.id} value={pool.id}>
                {pool.attributes.name}
              </SelectItem>
            ))}
          </Select>
        </div>
      )}
      {agentPools.loading && <p className="text-xs text-muted-foreground">Checking organization agent pools…</p>}
      {!agentPools.loading && agentPools.error !== "" && (
        <p role="alert" className="text-xs text-destructive">
          {agentPools.error}
        </p>
      )}
      {!agentPools.loading && agentPools.error === "" && agentPools.pools.length === 0 && (
        <Callout tone="warning" className="p-3 text-xs">
          <p>
            No agent pools are available.{" "}
            <Link
              to={`/app/${encodeURIComponent(orgName)}/settings?tab=agent-pools`}
              className="font-medium text-primary underline hover:no-underline"
            >
              Create a pool in organization settings
            </Link>
            , or choose server or local execution.
          </p>
        </Callout>
      )}
    </>
  );
}

function ExecutionModeFields({
  executionMode,
  onExecutionModeChange,
  agentPools,
  agentPoolId,
  onAgentPoolChange,
  orgName,
}: Readonly<{
  executionMode: string;
  onExecutionModeChange: (value: string) => void;
  agentPools: AgentPoolLoadState;
  agentPoolId: string;
  onAgentPoolChange: (value: string) => void;
  orgName: string;
}>): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor="exec-mode" className="text-sm font-medium">
        Execution mode
      </label>
      <Select id="exec-mode" name="execution-mode" value={executionMode} onValueChange={onExecutionModeChange}>
        <SelectItem value="inherit">Use project default</SelectItem>
        <SelectItem value="remote">Remote (Terrence)</SelectItem>
        <SelectItem value="agent">Agent pool</SelectItem>
        <SelectItem value="local">Local machine</SelectItem>
      </Select>
      {executionMode === "agent" && (
        <p className="text-xs text-muted-foreground">Runs wait for an agent pool to pick them up.</p>
      )}
      <AgentPoolFields
        executionMode={executionMode}
        agentPools={agentPools}
        agentPoolId={agentPoolId}
        onAgentPoolChange={onAgentPoolChange}
        orgName={orgName}
      />
    </div>
  );
}

// Avoid rebuilding both option lists on every keystroke in large organizations.
const ProjectField = memo(function ProjectField({
  projects,
  projectId,
  onProjectChange,
}: Readonly<{
  projects: readonly WorkspaceProject[];
  projectId: string;
  onProjectChange: (id: string) => void;
}>): React.JSX.Element | null {
  if (projects.length === 0 || (projects.length === 1 && projects[0]?.attributes["is-default"] === true)) return null;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <label htmlFor="workspace-project" className="text-sm font-medium">
        Project (optional)
      </label>
      <Select id="workspace-project" name="project" value={projectId} onValueChange={onProjectChange}>
        <SelectItem value="">Organization default</SelectItem>
        {projects
          .filter((project) => project.attributes["is-default"] !== true)
          .map(
            (project): React.JSX.Element => (
              <SelectItem key={project.id} value={project.id}>
                {project.attributes.name}
              </SelectItem>
            ),
          )}
      </Select>
    </div>
  );
});

const missingVersion = "Enter a version or constraint, or choose Latest available.";

function engineDefaults(binary?: string, version?: string) {
  const defaultEngine = binary === "tofu" ? "tofu" : "terraform";
  const configured = version?.trim() ?? "";
  // The other engine may not publish the same releases.
  const versionFor = (engine: string): string =>
    engine === defaultEngine && configured !== "" ? configured : "latest";
  return { defaultEngine, versionFor };
}

const EngineVersionFields = memo(function EngineVersionFields({
  terraformVersion,
  defaultVersion,
  onTerraformVersionChange,
  catalog,
}: Readonly<{
  terraformVersion: string;
  defaultVersion: string;
  onTerraformVersionChange: (value: string) => void;
  catalog: Choices<string>;
}>): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor="tf-version" className="text-sm font-medium">
        Engine version
      </label>
      <Select
        id="tf-version"
        name="terraform-version"
        value={terraformVersion}
        onValueChange={onTerraformVersionChange}
      >
        <SelectItem value="latest">Latest available</SelectItem>
        {defaultVersion !== "latest" && !catalog.items.includes(defaultVersion) && (
          <SelectItem value={defaultVersion}>{defaultVersion} (organization default)</SelectItem>
        )}
        <SelectItem value="custom">Custom…</SelectItem>
        {catalog.items.map(
          (version): React.JSX.Element => (
            <SelectItem key={version} value={version}>
              {version}
            </SelectItem>
          ),
        )}
      </Select>
      {terraformVersion !== "custom" && catalog.items.length === 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          {catalog.status === "loading"
            ? "Loading versions…"
            : "Version list unavailable. Choose Custom to pin a version."}
        </p>
      )}
    </div>
  );
});

function resolveVcsRepo(
  sourceType: string,
  vcsIdentifier: string,
  connection: VcsConnection | undefined,
):
  | {
      ok: true;
      vcsRepo: { identifier: string; "github-app-installation-id"?: string; "oauth-token-id"?: string } | undefined;
    }
  | { ok: false } {
  if (sourceType !== "vcs") return { ok: true, vcsRepo: undefined };
  const identifier = vcsIdentifier.trim();
  if (identifier === "" || connection === undefined) return { ok: false };
  return {
    ok: true,
    vcsRepo: {
      identifier,
      ...(connection.kind === "github-app"
        ? { "github-app-installation-id": connection.id }
        : { "oauth-token-id": connection.id }),
    },
  };
}

function buildCreatePayload(
  input: Readonly<{
    workspaceName: string;
    autoApply: boolean;
    executionMode: string;
    agentPoolId: string;
    iacBinary: string;
    normalizedVersion: string;
    sourceType: string;
    vcsRepo: { identifier: string; "github-app-installation-id"?: string; "oauth-token-id"?: string } | undefined;
    projectId: string;
  }>,
) {
  return {
    type: "workspaces",
    attributes: {
      name: input.workspaceName,
      "auto-apply": input.autoApply,
      "execution-mode": input.executionMode === "inherit" ? undefined : input.executionMode,
      "agent-pool-id": input.executionMode === "agent" ? input.agentPoolId : undefined,
      "iac-binary": input.iacBinary,
      "terraform-version": input.normalizedVersion,
      source: input.sourceType === "vcs" ? "tfe-api" : input.sourceType,
      "vcs-repo": input.vcsRepo,
    },
    relationships:
      input.projectId === "" ? undefined : { project: { data: { id: input.projectId, type: "projects" } } },
  };
}

export function CreateWorkspaceModal(props: Readonly<CreateWorkspaceModalProps>): React.JSX.Element {
  // Draft names, VCS connections and approval preferences belong to one organization.
  return <WorkspaceDialog key={props.orgName} {...props} />;
}

function WorkspaceDialog(props: Readonly<CreateWorkspaceModalProps>): React.JSX.Element {
  const { orgName, defaultIacBinary, defaultTerraformVersion, projects = [], open, onOpenChange, onCreated } = props;
  const { defaultEngine, versionFor } = engineDefaults(defaultIacBinary, defaultTerraformVersion);
  const defaultVersion = versionFor(defaultEngine);
  const runSettings = useRef<HTMLDivElement>(null);
  const draftName = useRef("");
  const customVersion = useRef<HTMLInputElement>(null);
  const [hasName, setHasName] = useState(false);
  const [pathName, setPathName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [autoApply, setAutoApply] = useState(false);
  const [iacBinary, setIacBinary] = useState(defaultEngine);
  const [terraformVersion, setTerraformVersion] = useState(defaultVersion);
  const [executionMode, setExecutionMode] = useState("inherit");
  const [agentPoolId, setAgentPoolId] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [vcsIdentifier, setVcsIdentifier] = useState("");
  const [vcsConnectionValue, setVcsConnectionValue] = useState("");
  const [sourceType, setSourceType] = useState("tfe-api");
  const versions = useChoices(open ? iacBinary : undefined, loadVersions);
  const connections = useChoices(open && sourceType === "vcs" ? orgName : undefined, loadOrganizationVcsConnections);
  const connection = connections.items.find((item) => item.value === vcsConnectionValue);
  const selectedProject = projects.find((project) =>
    projectId === "" ? project.attributes["is-default"] === true : project.id === projectId,
  );
  useEffect((): void => {
    if (!open) return;
    setIacBinary(defaultEngine);
    setTerraformVersion(defaultVersion);
  }, [defaultEngine, defaultVersion, open]);

  useEffect((): void => {
    if (open) {
      setProjectId("");
      setAgentPoolId("");
      setAutoApply(false);
      setSubmitError("");
    }
  }, [open]);

  // Issue #598: when agent execution is selected, surface whether any agent
  // pool can actually pick up runs before the workspace is created.
  const agentPools = useAgentPools(orgName, open && executionMode === "agent");

  // Keep typing local to the native input. Only validity changes and the live
  // directory preview need to re-render the rest of the dialog.
  const onNameInput = (event: React.SyntheticEvent<HTMLInputElement>): void => {
    const value = event.currentTarget.value;
    draftName.current = value;
    setHasName(value.trim() !== "");
    if (sourceType === "local") setPathName(value);
  };

  const handleSubmit = async (e: React.SyntheticEvent): Promise<void> => {
    e.preventDefault();
    const workspaceName = draftName.current.trim();
    if (loading) return;
    if (workspaceName === "") {
      setSubmitError("Give your workspace a name.");
      return;
    }
    const normalizedVersion =
      terraformVersion === "custom" ? (customVersion.current?.value.trim() ?? "") : terraformVersion;
    if (normalizedVersion === "") {
      setSubmitError(missingVersion);
      customVersion.current?.focus();
      return;
    }
    if (executionMode === "agent" && !agentPools.pools.some((pool) => pool.id === agentPoolId)) {
      setSubmitError("Choose an agent pool before creating the workspace.");
      return;
    }
    const vcs = resolveVcsRepo(sourceType, vcsIdentifier, connection);
    if (!vcs.ok) {
      setSubmitError("Choose a registered VCS connection and enter a repository identifier.");
      toast.add({ title: "Incomplete VCS connection", type: "error" });
      return;
    }
    setSubmitError("");
    setLoading(true);
    try {
      const res = await fetchApi<{ data: { id: string } }>(`/organizations/${encodeURIComponent(orgName)}/workspaces`, {
        method: "POST",
        body: JSON.stringify({
          data: buildCreatePayload({
            workspaceName,
            autoApply,
            executionMode,
            agentPoolId,
            iacBinary,
            normalizedVersion,
            sourceType,
            vcsRepo: vcs.vcsRepo,
            projectId,
          }),
        }),
      });
      onCreated({ id: res.data.id, name: workspaceName });
      onOpenChange(false);
      draftName.current = "";
      setHasName(false);
      setProjectId("");
      setAutoApply(false);
      setExecutionMode("inherit");
      setAgentPoolId("");
      setIacBinary(defaultEngine);
      setTerraformVersion(defaultVersion);
      setVcsIdentifier("");
      setVcsConnectionValue("");
      setSourceType("tfe-api");
      toast.add({ title: "Workspace created", type: "success" });
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : "Failed to create workspace";
      setSubmitError(errorMessage);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen): void => {
        if (!loading) onOpenChange(nextOpen);
      }}
    >
      <DialogContent hideClose className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-xl sm:p-0">
        <form
          onSubmit={handleSubmit}
          noValidate
          aria-busy={loading}
          className="flex min-h-0 flex-col"
          onChange={(): void => {
            setSubmitError("");
          }}
        >
          <div className="relative overflow-y-auto overscroll-contain">
            <DialogHeader className="flex-row items-start gap-3 space-y-0 px-4 pt-5 pr-10 text-left sm:px-6 sm:pt-6 sm:pr-12">
              <span className="hidden size-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary sm:grid">
                <Layers3 aria-hidden="true" className="size-5" />
              </span>
              <div className="min-w-0 space-y-1">
                <DialogTitle>New Workspace</DialogTitle>
                <DialogDescription className="[overflow-wrap:anywhere]">
                  Keep state and run history together in{" "}
                  <strong className="font-medium text-foreground">{orgName}</strong>.
                </DialogDescription>
              </div>
            </DialogHeader>
            <fieldset disabled={loading} className="grid min-w-0 gap-5 p-4 sm:p-6">
              <div className="flex flex-col gap-4 sm:flex-row">
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <label htmlFor="ws-name" className="text-sm font-medium">
                    Workspace name
                  </label>
                  <Input
                    id="ws-name"
                    name="workspace-name"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    defaultValue={draftName.current}
                    onChange={onNameInput}
                    onInput={onNameInput}
                    placeholder="home-network"
                  />
                </div>

                <ProjectField projects={projects} projectId={projectId} onProjectChange={setProjectId} />
              </div>

              <div className="grid min-w-0 gap-3">
                <WorkspaceSourceField
                  sourceType={sourceType}
                  onSourceChange={(next): void => {
                    setSourceType(next);
                    if (next === "local") setPathName(draftName.current);
                  }}
                  orgName={orgName}
                  projectId={selectedProject?.id ?? projectId}
                  name={pathName}
                />
                {sourceType === "vcs" && (
                  <VcsSourceFields
                    connection={connection}
                    onVcsConnectionChange={setVcsConnectionValue}
                    loading={loading}
                    connections={connections}
                    orgName={orgName}
                    vcsIdentifier={vcsIdentifier}
                    onVcsIdentifierChange={setVcsIdentifier}
                  />
                )}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex min-w-0 flex-col gap-1.5">
                  <label htmlFor="iac-tool" className="text-sm font-medium">
                    Execution engine
                  </label>
                  <Select
                    id="iac-tool"
                    name="iac-binary"
                    value={iacBinary}
                    onValueChange={(engine): void => {
                      if (engine === iacBinary) return;
                      setIacBinary(engine);
                      setTerraformVersion(versionFor(engine));
                    }}
                  >
                    <SelectItem value="tofu">OpenTofu</SelectItem>
                    <SelectItem value="terraform">Terraform</SelectItem>
                  </Select>
                </div>
                <EngineVersionFields
                  terraformVersion={terraformVersion}
                  defaultVersion={versionFor(iacBinary)}
                  onTerraformVersionChange={setTerraformVersion}
                  catalog={versions}
                />
                {terraformVersion === "custom" && (
                  <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                    <label htmlFor="tf-version-custom" className="text-sm font-medium">
                      Version or constraint
                    </label>
                    <Input
                      ref={customVersion}
                      id="tf-version-custom"
                      name="custom-terraform-version"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      required
                      aria-invalid={submitError === missingVersion}
                      aria-describedby={submitError === missingVersion ? "ws-submit-error" : undefined}
                      placeholder="1.9.3 or ~> 1.6"
                    />
                  </div>
                )}
              </div>
              <div ref={runSettings} className="min-w-0 scroll-mb-4">
                <Disclosure
                  onToggle={(expanded): void => {
                    if (expanded) runSettings.current?.scrollIntoView?.({ block: "nearest" });
                  }}
                  label={
                    <>
                      Run settings
                      <span role="status" className="mt-0.5 block text-xs font-normal text-muted-foreground">
                        {executionModeHint(executionMode, selectedProject, autoApply)}
                      </span>
                    </>
                  }
                  summaryClassName="px-3"
                  bodyClassName="grid gap-4 p-4"
                >
                  <ExecutionModeFields
                    executionMode={executionMode}
                    onExecutionModeChange={setExecutionMode}
                    agentPools={agentPools}
                    agentPoolId={agentPoolId}
                    onAgentPoolChange={setAgentPoolId}
                    orgName={orgName}
                  />
                  <div className="flex items-center gap-2.5">
                    <Checkbox id="auto-apply" checked={autoApply} onCheckedChange={setAutoApply} />
                    <label htmlFor="auto-apply" className="cursor-pointer text-sm font-medium">
                      Apply changes without manual approval
                    </label>
                  </div>
                </Disclosure>
              </div>
            </fieldset>
            <DialogClose
              disabled={loading}
              aria-label="Close"
              className="absolute right-1.5 top-1.5 grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:right-3 sm:top-3"
            >
              <X aria-hidden="true" className="size-4" />
            </DialogClose>
          </div>
          <div className="max-h-[45dvh] shrink-0 overflow-y-auto border-t bg-muted/30 px-4 py-3 sm:px-6 sm:py-4">
            {submitError !== "" && (
              <p id="ws-submit-error" role="alert" className="mb-3 text-sm text-destructive [overflow-wrap:anywhere]">
                {submitError}
              </p>
            )}
            <DialogFooter className="flex-row flex-wrap justify-end">
              <Button
                type="button"
                variant="ghost"
                disabled={loading}
                onClick={(): void => {
                  onOpenChange(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={loading || !hasName}>
                {loading && <Spinner data-icon="inline-start" />}
                Create Workspace
              </Button>
            </DialogFooter>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
