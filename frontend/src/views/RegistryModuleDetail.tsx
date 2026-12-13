import { Checkbox } from "../components/ui/checkbox";
import { RegistryArtifactTags } from "../components/RegistryArtifactTags";
import { EmptyState } from "../components/EmptyState";
import { AlertTriangle, Check, Copy, ExternalLink, RefreshCw, Settings2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Disclosure } from "../components/ui/disclosure";
import { MarkdownContent } from "../components/MarkdownContent";
import { PageHeader, PageShell } from "../components/PageHeader";
import { Badge } from "../components/ui/badge";
import { Button, buttonVariants } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { ConfirmDialog } from "../components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Select, SelectItem } from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { toast } from "../components/ui/toast";
import { fetchApi } from "../lib/api";
import {
  highestUsableRegistryVersion,
  registryModuleFromResource,
  registryModuleVersionFromResource,
  type RegistryModule,
  type RegistryModuleSection,
  type RegistryModuleVersion,
} from "../lib/registry";
import { cn, copyTextToClipboard, formatDateTime } from "../lib/utils";
import type { JsonValue } from "@/lib/json";

type DetailTab = "readme" | "inputs" | "outputs" | "dependencies" | "resources";
type Confirmation = "revoke" | "delete-version" | "delete-module" | null;

function publishingLabel(module: RegistryModule): string {
  if (module.publishingMechanism === "manual") return "Manual / API";
  return module.publishingWorkflow === "branch" ? "Branch-based" : "Tag-based";
}

function displayDefault(value: unknown): string {
  return value === undefined ? "Not published" : JSON.stringify(value);
}

function tabCounts(section: RegistryModuleSection | null): Readonly<{
  inputs: number;
  outputs: number;
  dependencies: number;
  resources: number;
}> {
  return {
    inputs: section?.inputs.length ?? 0,
    outputs: section?.outputs.length ?? 0,
    dependencies: (section?.providers.length ?? 0) + (section?.modules.length ?? 0),
    resources: section?.resources.length ?? 0,
  };
}

function revisionLabel(version: RegistryModuleVersion | null): string {
  return version?.tag ?? version?.branch ?? version?.commitSha?.slice(0, 12) ?? "Manual upload";
}

function buildUsageText(
  host: string,
  namespace: string,
  name: string,
  provider: string,
  section: RegistryModuleSection | null,
  selectedVersion: RegistryModuleVersion | null,
): string {
  if (selectedVersion?.status !== "ok" || selectedVersion.revoked) return "";
  const alias = name.replace(/[^A-Za-z0-9_]/g, "_");
  const path = section?.path ?? ".";
  const suffix = path === "." || path === "" ? "" : `//${path}`;
  const sourceAddress = `${host}/${namespace}/${name}/${provider}${suffix}`;
  return [
    `module ${JSON.stringify(alias)} {`,
    `  source  = ${JSON.stringify(sourceAddress.replace(/([$%])\{/gu, "$1$1{"))}`,
    `  version = ${JSON.stringify(selectedVersion.version)}`,
    ...(section?.inputs ?? [])
      .filter((input): boolean => input.required)
      .map((input): string => `  # ${input.name} = <${input.type}>`.replace(/[\r\n]+/gu, " ")),
    "}",
  ].join("\n");
}

function ModuleNotFound({
  error,
  orgName,
}: Readonly<{
  error: string | null;
  orgName: string;
}>): React.JSX.Element {
  return (
    <PageShell>
      <div role={error !== null ? "alert" : undefined}>
        <EmptyState
          illustration={error !== null ? "failed" : "lost"}
          title={error !== null ? "Module unavailable" : "Module not found"}
          description={error ?? "This module may have moved or been removed."}
        />
        <div className="text-center">
          <Link className={buttonVariants({ variant: "outline" })} to={`/app/${encodeURIComponent(orgName)}/registry`}>
            Back to registry
          </Link>
        </div>
      </div>
    </PageShell>
  );
}

function ModuleHeader({
  module,
  registryPath,
  namespace,
  name,
  provider,
  selectedVersion,
  busy,
  onResync,
  onOpenSettings,
  onAddVersion,
}: Readonly<{
  module: RegistryModule;
  registryPath: string;
  namespace: string;
  name: string;
  provider: string;
  selectedVersion: RegistryModuleVersion | null;
  busy: boolean;
  onResync: () => void;
  onOpenSettings: () => void;
  onAddVersion: () => void;
}>): React.JSX.Element {
  return (
    <div className="space-y-3">
      <PageHeader
        breadcrumbs={[{ label: "Registry modules", to: registryPath }, { label: name }]}
        title={name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <code className="mr-1 select-all [overflow-wrap:anywhere]">
              {namespace}/{name}/{provider}
            </code>
            <Badge variant="secondary">{publishingLabel(module)}</Badge>
            {selectedVersion !== null && selectedVersion.status !== "ok" && (
              <Badge variant="secondary">{selectedVersion.status}</Badge>
            )}
            {selectedVersion?.deprecated === true && <Badge variant="warning">Deprecated</Badge>}
            {selectedVersion?.revoked === true && <Badge variant="destructive">Revoked</Badge>}
          </span>
        }
        action={
          <div className="flex flex-wrap gap-2">
            {module.permissions.canResync && (
              <Button type="button" variant="outline" disabled={busy} onClick={onResync}>
                <RefreshCw aria-hidden="true" />
                Resync
              </Button>
            )}
            {module.permissions.canDelete && (
              <Button type="button" variant="outline" disabled={busy} onClick={onOpenSettings}>
                <Settings2 aria-hidden="true" />
                Settings
              </Button>
            )}
            {module.permissions.canDelete && module.publishingWorkflow !== "tag" && (
              <Button type="button" disabled={busy} onClick={onAddVersion}>
                Add version
              </Button>
            )}
          </div>
        }
      />
      {module.lastSyncError !== null && (
        <div
          role="alert"
          className="flex gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-foreground [overflow-wrap:anywhere]"
        >
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
          {module.lastSyncError}
        </div>
      )}
      {selectedVersion?.ingestError != null && (
        <div
          role="alert"
          className="flex gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-foreground [overflow-wrap:anywhere]"
        >
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
          {selectedVersion.ingestError}
        </div>
      )}
    </div>
  );
}

function VersionInfoCard({
  module,
  requested,
  versions,
  selectedVersion,
  onSelectVersion,
}: Readonly<{
  module: RegistryModule;
  requested: string | null;
  versions: readonly RegistryModuleVersion[];
  selectedVersion: RegistryModuleVersion | null;
  onSelectVersion: (version: string) => void;
}>): React.JSX.Element {
  return (
    <Card size="sm">
      <CardContent className="grid grid-cols-1 gap-4 [overflow-wrap:anywhere] @sm:grid-cols-2 @3xl:grid-cols-4">
        <div>
          <p className="text-xs text-muted-foreground">Version</p>
          <Select
            className="mt-1"
            aria-label="Select module version"
            disabled={versions.length === 0}
            value={selectedVersion?.version ?? ""}
            onValueChange={onSelectVersion}
          >
            {versions.length === 0 && <SelectItem value="">No versions</SelectItem>}
            {versions.map(
              (version): React.JSX.Element => (
                <SelectItem key={version.id} value={version.version}>
                  {version.version}
                  {version.revoked ? " · revoked" : version.deprecated ? " · deprecated" : ""}
                </SelectItem>
              ),
            )}
          </Select>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Published</p>
          <p className="mt-2 text-sm">{formatDateTime(selectedVersion?.publishedAt, "Not published")}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Revision</p>
          <p className="mt-2 truncate font-mono text-sm" title={selectedVersion?.commitSha ?? undefined}>
            {selectedVersion === null ? "—" : revisionLabel(selectedVersion)}
          </p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">Repository</p>
          {module.vcsRepo?.repositoryUrl != null ? (
            <a
              className="mt-2 inline-flex max-w-full items-center gap-1 text-sm text-primary hover:underline"
              href={module.vcsRepo.repositoryUrl}
              target="_blank"
              rel="noreferrer"
            >
              <span className="truncate">{module.vcsRepo.displayIdentifier ?? module.vcsRepo.identifier}</span>
              <ExternalLink aria-hidden="true" className="size-3 shrink-0" />
            </a>
          ) : (
            <p className="mt-2 text-sm">
              {module.publishingMechanism === "manual" ? "Terrence API" : "Repository pending"}
            </p>
          )}
        </div>
        {requested !== null && selectedVersion !== null && selectedVersion.version !== requested && (
          <p role="status" className="col-span-full text-sm text-warning-text">
            The requested version is unavailable. Showing {selectedVersion.version}.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function ReadmePanel({ section }: Readonly<{ section: RegistryModuleSection }>): React.JSX.Element {
  if (section.readme === "")
    return <p className="text-sm text-muted-foreground">No README was published for this section.</p>;
  return <MarkdownContent markdown={section.readme} />;
}

function InputsPanel({ section }: Readonly<{ section: RegistryModuleSection }>): React.JSX.Element {
  return (
    <div className="divide-y">
      {section.inputs.map(
        (input): React.JSX.Element => (
          <div className="space-y-2 py-4 first:pt-0 last:pb-0" key={input.name}>
            <h3 className="flex flex-wrap items-center gap-2 font-mono text-sm font-medium">
              {input.name}
              <Badge variant={input.required ? "default" : "outline"}>{input.required ? "Required" : "Optional"}</Badge>
              {input.sensitive && <Badge variant="outline">Sensitive</Badge>}
            </h3>
            {input.description !== null && <p className="text-sm text-muted-foreground">{input.description}</p>}
            <div className="grid gap-2 text-xs @md:grid-cols-2">
              <div>
                <span className="text-muted-foreground">Type</span>
                <pre className="mt-1 overflow-x-auto rounded bg-muted p-2">{input.type}</pre>
              </div>
              {!input.required && (
                <div>
                  <span className="text-muted-foreground">Default</span>
                  <pre className="mt-1 max-h-28 overflow-auto rounded bg-muted p-2">
                    {input.sensitive ? "Sensitive" : displayDefault(input.defaultValue)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        ),
      )}
    </div>
  );
}

function OutputsPanel({ section }: Readonly<{ section: RegistryModuleSection }>): React.JSX.Element {
  return (
    <div className="divide-y">
      {section.outputs.map(
        (output): React.JSX.Element => (
          <div key={output.name} className="space-y-1 py-4 first:pt-0 last:pb-0">
            <h3 className="flex flex-wrap items-center gap-2 font-mono text-sm font-medium">
              {output.name}
              {output.sensitive && <Badge variant="outline">Sensitive</Badge>}
            </h3>
            {output.description !== null && <p className="text-sm text-muted-foreground">{output.description}</p>}
          </div>
        ),
      )}
    </div>
  );
}

function DependenciesPanel({ section }: Readonly<{ section: RegistryModuleSection }>): React.JSX.Element {
  return (
    <div className="grid gap-4 @lg:grid-cols-2">
      <Card size="sm">
        <CardHeader>
          <CardTitle>Providers</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {section.providers.length === 0 ? (
            <p className="text-sm text-muted-foreground">No provider requirements.</p>
          ) : (
            section.providers.map(
              (dependency): React.JSX.Element => (
                <div key={dependency.name}>
                  <code>{dependency.source ?? dependency.name}</code>
                  <p className="text-xs text-muted-foreground">
                    {dependency.versionConstraint ?? "No version constraint"}
                  </p>
                </div>
              ),
            )
          )}
        </CardContent>
      </Card>
      <Card size="sm">
        <CardHeader>
          <CardTitle>Child modules</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {section.modules.length === 0 ? (
            <p className="text-sm text-muted-foreground">No child modules.</p>
          ) : (
            section.modules.map(
              (dependency): React.JSX.Element => (
                <div key={dependency.name}>
                  <code>{dependency.name}</code>
                  <p className="break-all text-xs text-muted-foreground">
                    {dependency.source ?? "Local source"}
                    {dependency.versionConstraint === null ? "" : ` · ${dependency.versionConstraint}`}
                  </p>
                </div>
              ),
            )
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function ResourcesPanel({ section }: Readonly<{ section: RegistryModuleSection }>): React.JSX.Element {
  return (
    <div className="divide-y">
      {section.resources.map(
        (resource): React.JSX.Element => (
          <div
            key={`${resource.mode}-${resource.type}-${resource.name}`}
            className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0"
          >
            <code className="text-sm">
              {resource.type}.{resource.name}
            </code>
            <Badge variant="outline">{resource.mode === "data" ? "Data source" : "Managed"}</Badge>
          </div>
        ),
      )}
    </div>
  );
}

function ModuleDocs({
  sections,
  section,
  onSectionPathChange,
  tabs,
  tab,
  onTabChange,
  onTabKeyDown,
}: Readonly<{
  sections: readonly RegistryModuleSection[];
  section: RegistryModuleSection | null;
  onSectionPathChange: (path: string) => void;
  tabs: readonly Readonly<{ id: DetailTab; label: string; count?: number }>[];
  tab: DetailTab;
  onTabChange: (next: DetailTab) => void;
  onTabKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => void;
}>): React.JSX.Element {
  const current = tabs.find((item): boolean => item.id === tab);
  return (
    <Card className="min-w-0 gap-4">
      {sections.length > 1 && (
        <CardContent>
          <Field>
            <FieldLabel htmlFor="module-section">Documentation section</FieldLabel>
            <Select id="module-section" value={section?.path ?? "."} onValueChange={onSectionPathChange}>
              {sections.map(
                (item): React.JSX.Element => (
                  <SelectItem value={item.path} key={item.path}>
                    {item.path === "."
                      ? "Root module"
                      : item.path.startsWith("modules/")
                        ? `Submodule · ${item.path.slice(8)}`
                        : `Example · ${item.path.slice(9)}`}
                  </SelectItem>
                ),
              )}
            </Select>
          </Field>
        </CardContent>
      )}
      <div role="tablist" aria-label="Module documentation" className="flex flex-wrap gap-1 border-b px-2">
        {tabs.map(
          (item, index): React.JSX.Element => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`docs-${item.id}`}
              aria-controls="module-docs"
              aria-selected={tab === item.id}
              tabIndex={tab === item.id ? 0 : -1}
              className={cn(
                "min-h-10 whitespace-nowrap border-b-2 px-2 pb-1 @xl:px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                tab === item.id
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              onClick={(): void => {
                onTabChange(item.id);
              }}
              onKeyDown={(event): void => {
                onTabKeyDown(event, index);
              }}
            >
              {item.label}
              {item.count === undefined ? "" : ` (${item.count})`}
            </button>
          ),
        )}
      </div>
      <CardContent
        role="tabpanel"
        id="module-docs"
        aria-labelledby={`docs-${tab}`}
        tabIndex={0}
        className="min-h-40 min-w-0 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {section === null ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No metadata</EmptyTitle>
              <EmptyDescription>This version has not produced registry documentation.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : current?.count === 0 ? (
          <p className="text-sm text-muted-foreground">No {current.label.toLowerCase()} in this section.</p>
        ) : tab === "readme" ? (
          <ReadmePanel section={section} />
        ) : tab === "inputs" ? (
          <InputsPanel section={section} />
        ) : tab === "outputs" ? (
          <OutputsPanel section={section} />
        ) : tab === "dependencies" ? (
          <DependenciesPanel section={section} />
        ) : (
          <ResourcesPanel section={section} />
        )}
      </CardContent>
    </Card>
  );
}

function ModuleAside({
  usage,
  tags,
  credentials,
  copied,
  onCopy,
  module,
  selectedVersion,
  busy,
  onMutate,
  onConfirmRequest,
}: Readonly<{
  usage: string;
  tags: React.ReactNode;
  credentials: string;
  copied: "config" | "credentials" | null;
  onCopy: (value: string, kind: "config" | "credentials") => void;
  module: RegistryModule;
  selectedVersion: RegistryModuleVersion | null;
  busy: boolean;
  onMutate: (operation: () => Promise<unknown>, success: string) => void;
  onConfirmRequest: (kind: Exclude<Confirmation, null>) => void;
}>): React.JSX.Element {
  return (
    <aside className="min-w-0 space-y-5">
      {usage !== "" && (
        <Card id="module-usage" tabIndex={-1} className="scroll-mt-4">
          <CardHeader>
            <CardTitle>Use this module</CardTitle>
            <CardDescription>Pin this version in Terraform or OpenTofu.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-code-background p-3 text-xs leading-5 text-code-foreground [overflow-wrap:anywhere]">
              <code>{usage}</code>
            </pre>
            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={(): void => {
                onCopy(usage, "config");
              }}
            >
              {copied === "config" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied === "config" ? "Copied" : "Copy configuration"}
            </Button>
          </CardContent>
        </Card>
      )}
      <Disclosure label="CLI credentials" bodyClassName="space-y-3 p-4 text-sm">
        <p className="text-muted-foreground">
          Use a personal API token locally. Terrence workers receive scoped credentials automatically.
        </p>
        <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">
          <code>{credentials}</code>
        </pre>
        <Button
          type="button"
          variant="outline"
          className="w-full"
          onClick={(): void => {
            onCopy(credentials, "credentials");
          }}
        >
          {copied === "credentials" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
          {copied === "credentials" ? "Copied" : "Copy credentials block"}
        </Button>
        <Link className="block text-center text-sm text-primary hover:underline" to="/app/account#api-tokens">
          Manage personal API tokens
        </Link>
      </Disclosure>
      {tags}
      {module.permissions.canDelete && (
        <Card>
          <CardHeader>
            <CardTitle>{selectedVersion === null ? "Manage module" : "Manage version"}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2">
            {selectedVersion !== null && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || selectedVersion.revoked}
                  onClick={(): void => {
                    onMutate(
                      async (): Promise<unknown> =>
                        await fetchApi(`/registry-module-versions/${selectedVersion.id}`, {
                          method: "PATCH",
                          body: JSON.stringify({
                            data: {
                              type: "registry-module-versions",
                              attributes: { deprecated: !selectedVersion.deprecated },
                            },
                          }),
                        }),
                      selectedVersion.deprecated ? "Deprecation reverted" : "Version deprecated",
                    );
                  }}
                >
                  {selectedVersion.deprecated ? "Revert deprecation" : "Deprecate"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={(): void => {
                    if (selectedVersion.revoked) {
                      onMutate(
                        async (): Promise<unknown> =>
                          await fetchApi(`/registry-module-versions/${selectedVersion.id}/actions/revert-revocation`, {
                            method: "POST",
                          }),
                        "Revocation reverted",
                      );
                    } else {
                      onConfirmRequest("revoke");
                    }
                  }}
                >
                  {selectedVersion.revoked ? "Revert revocation" : "Revoke"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || selectedVersion.status !== "ok"}
                  onClick={(): void => {
                    onMutate(
                      async (): Promise<unknown> =>
                        await fetchApi(
                          `/registry-modules/${module.id}/versions/${selectedVersion.version}/actions/test`,
                          {
                            method: "POST",
                          },
                        ),
                      "Module tests completed",
                    );
                  }}
                >
                  Run tests
                </Button>
                <Button
                  variant="outline"
                  className="text-destructive dark:text-foreground"
                  disabled={busy}
                  onClick={(): void => {
                    onConfirmRequest("delete-version");
                  }}
                >
                  Delete version
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              className="text-destructive dark:text-foreground"
              disabled={busy}
              onClick={(): void => {
                onConfirmRequest("delete-module");
              }}
            >
              Delete module
            </Button>
          </CardContent>
        </Card>
      )}
    </aside>
  );
}

function AddVersionDialog({
  module,
  error,
  open,
  busy,
  newVersion,
  pendingVersionId,
  onOpenChange,
  onNewVersionChange,
  onNewArchiveChange,
  onCancel,
  onPublish,
}: Readonly<{
  module: RegistryModule;
  error: string | null;
  open: boolean;
  busy: boolean;
  newVersion: string;
  pendingVersionId: string | null;
  onOpenChange: (open: boolean) => void;
  onNewVersionChange: (value: string) => void;
  onNewArchiveChange: (file: File | null) => void;
  onCancel: () => void;
  onPublish: () => void;
}>): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add module version</DialogTitle>
          <DialogDescription>
            {module.publishingMechanism === "manual"
              ? "Choose a version number and a .tar.gz module archive."
              : "Publish the current branch revision under a new version number."}
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="detail-new-version">Version</FieldLabel>
            <Input
              id="detail-new-version"
              value={newVersion}
              onChange={(event): void => {
                onNewVersionChange(event.target.value);
              }}
              placeholder="1.1.0"
              disabled={busy || pendingVersionId !== null}
            />
          </Field>
          {module.publishingMechanism === "manual" && (
            <Field>
              <FieldLabel htmlFor="detail-new-archive">Module archive</FieldLabel>
              <Input
                id="detail-new-archive"
                disabled={busy}
                type="file"
                accept=".tar.gz,application/gzip"
                onChange={(event): void => {
                  onNewArchiveChange(event.target.files?.[0] ?? null);
                }}
              />
            </Field>
          )}
        </FieldGroup>
        <FieldError>{error}</FieldError>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" disabled={busy} onClick={onPublish}>
            {busy ? "Publishing…" : pendingVersionId === null ? "Publish version" : "Retry upload"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SettingsDialog({
  module,
  error,
  open,
  busy,
  sourceDirectory,
  tagPrefix,
  ingressSubmodules,
  onIngressSubmodulesChange,
  onOpenChange,
  onSourceDirectoryChange,
  onTagPrefixChange,
  onSave,
}: Readonly<{
  module: RegistryModule;
  error: string | null;
  open: boolean;
  busy: boolean;
  sourceDirectory: string;
  tagPrefix: string;
  ingressSubmodules: boolean;
  onIngressSubmodulesChange: (value: boolean) => void;
  onOpenChange: (open: boolean) => void;
  onSourceDirectoryChange: (value: string) => void;
  onTagPrefixChange: (value: string) => void;
  onSave: () => void;
}>): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Publication settings</DialogTitle>
          <DialogDescription>
            Changes apply to future releases. The publishing workflow is fixed for this module.
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel>VCS connection</FieldLabel>
            <Input value={module.vcsRepo?.displayIdentifier ?? "Manual / API"} disabled />
          </Field>
          <Field>
            <FieldLabel htmlFor="detail-source-directory">Source directory</FieldLabel>
            <Input
              id="detail-source-directory"
              value={sourceDirectory}
              onChange={(event): void => {
                onSourceDirectoryChange(event.target.value);
              }}
              disabled={module.publishingMechanism !== "vcs"}
            />
          </Field>
          {module.vcsRepo?.repositoryUrl?.startsWith("https://dev.azure.com/") === true && (
            <Field>
              <label htmlFor="detail-submodules" className="flex items-center gap-2 text-sm">
                <Checkbox
                  id="detail-submodules"
                  checked={ingressSubmodules}
                  disabled={busy}
                  onCheckedChange={(checked): void => {
                    onIngressSubmodulesChange(checked);
                  }}
                />
                Include Azure DevOps Git submodules
              </label>
              <FieldDescription>
                Applies to future publications. Existing versions remain immutable. Only same-organization pinned
                commits are permitted.
              </FieldDescription>
            </Field>
          )}
          {module.publishingWorkflow === "tag" && (
            <Field>
              <FieldLabel htmlFor="detail-tag-prefix">Tag prefix</FieldLabel>
              <Input
                id="detail-tag-prefix"
                value={tagPrefix}
                onChange={(event): void => {
                  onTagPrefixChange(event.target.value);
                }}
              />
            </Field>
          )}
          <FieldDescription>
            Last successful sync: {formatDateTime(module.lastSuccessfulSyncAt, "Never")}
          </FieldDescription>
        </FieldGroup>
        <FieldError>{error}</FieldError>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={(): void => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button type="button" disabled={busy || module.publishingMechanism !== "vcs"} onClick={onSave}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ModuleConfirms({
  confirmation,
  name,
  version,
  busy,
  onClear,
  onConfirm,
}: Readonly<{
  confirmation: Confirmation;
  name: string;
  version: string;
  busy: boolean;
  onClear: () => void;
  onConfirm: () => Promise<void>;
}>): React.JSX.Element {
  return (
    <ConfirmDialog
      open={confirmation !== null}
      onOpenChange={(open): void => {
        if (!open) onClear();
      }}
      title={
        confirmation === "delete-module"
          ? "Delete module"
          : confirmation === "delete-version"
            ? "Delete version"
            : "Revoke version"
      }
      description={
        confirmation === "revoke"
          ? `Version ${version} of ${name} will no longer appear in Terraform version discovery or be available for download.`
          : confirmation === "delete-module"
            ? `This permanently removes ${name} and all its versions.`
            : `This permanently removes version ${version} of ${name}.`
      }
      requireText={confirmation === "delete-module" ? name : undefined}
      confirmText={confirmation === "revoke" ? "Revoke version" : "Delete"}
      onConfirm={onConfirm}
      loading={busy}
    />
  );
}

export function RegistryModuleDetail(): React.JSX.Element {
  const {
    orgName = "",
    namespace = "",
    name = "",
    provider = "",
  } = useParams<{
    orgName?: string;
    namespace?: string;
    name?: string;
    provider?: string;
  }>();
  const endpoint = `/organizations/${encodeURIComponent(orgName)}/registry-modules/private/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/${encodeURIComponent(provider)}`;
  return (
    <Module
      key={endpoint}
      endpoint={endpoint}
      orgName={orgName}
      namespace={namespace}
      name={name}
      provider={provider}
    />
  );
}

function Module({
  endpoint,
  orgName,
  namespace,
  name,
  provider,
}: Readonly<{
  endpoint: string;
  orgName: string;
  namespace: string;
  name: string;
  provider: string;
}>): React.JSX.Element {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [module, setModule] = useState<RegistryModule | null>(null);
  const [versions, setVersions] = useState<RegistryModuleVersion[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [tab, setTab] = useState<DetailTab>("readme");
  const [sectionPath, setSectionPath] = useState(".");
  const [copied, setCopied] = useState<"config" | "credentials" | null>(null);
  const copiedResetTimerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const [confirmation, setConfirmation] = useState<Confirmation>(null);
  const [addVersionOpen, setAddVersionOpen] = useState(false);
  const [newVersion, setNewVersion] = useState("");
  const [newArchive, setNewArchive] = useState<File | null>(null);
  const [pendingVersionId, setPendingVersionId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sourceDirectory, setSourceDirectory] = useState("");
  const [ingressSubmodules, setIngressSubmodules] = useState(false);
  const [tagPrefix, setTagPrefix] = useState("");
  const registryPath = `/app/${encodeURIComponent(orgName)}/registry`;

  useEffect((): (() => void) => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      if (copiedResetTimerRef.current !== undefined) window.clearTimeout(copiedResetTimerRef.current);
    };
  }, []);

  useEffect((): (() => void) => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchApi<{ data: JsonValue }>(endpoint, { signal: controller.signal })
      .then(async (response): Promise<void> => {
        controller.signal.throwIfAborted();
        const loadedModule = registryModuleFromResource(response.data);
        const versionResponse = await fetchApi<{ data?: unknown[] }>(
          `/registry-modules/${encodeURIComponent(loadedModule.id)}/versions`,
          {
            signal: controller.signal,
          },
        );
        controller.signal.throwIfAborted();
        const loadedVersions = Array.isArray(versionResponse.data)
          ? versionResponse.data.map(registryModuleVersionFromResource)
          : [];
        setModule(loadedModule);
        setVersions(loadedVersions);
        setSourceDirectory(loadedModule.vcsRepo?.sourceDirectory ?? "");
        setIngressSubmodules(loadedModule.vcsRepo?.ingressSubmodules === true);
        setTagPrefix(loadedModule.vcsRepo?.tagPrefix ?? "");
      })
      .catch((caught: unknown): void => {
        if (!controller.signal.aborted)
          setError(caught instanceof Error ? caught.message : "Module could not be loaded.");
      })
      .finally((): void => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return (): void => {
      controller.abort();
    };
  }, [endpoint, reload]);

  const requested = searchParams.get("version");
  const selectedVersion = useMemo(
    (): RegistryModuleVersion | null =>
      versions.find((version): boolean => version.version === requested) ??
      highestUsableRegistryVersion(versions) ??
      versions[0] ??
      null,
    [versions, requested],
  );
  useEffect((): void => {
    if (requested !== null || selectedVersion === null) return;
    const next = new URLSearchParams(searchParams);
    next.set("version", selectedVersion.version);
    setSearchParams(next, { replace: true });
  }, [requested, selectedVersion, searchParams, setSearchParams]);
  const metadata = selectedVersion?.metadata ?? null;
  const sections = useMemo(
    (): RegistryModuleSection[] => (metadata === null ? [] : [metadata, ...metadata.submodules, ...metadata.examples]),
    [metadata],
  );
  const section = sections.find((candidate): boolean => candidate.path === sectionPath) ?? sections[0] ?? null;
  const host = typeof window === "undefined" ? "terrence.example.com" : window.location.host;
  const usage = buildUsageText(host, namespace, name, provider, section, selectedVersion);
  const credentials = `credentials ${JSON.stringify(host)} {\n  token = "<TERRAFORM_API_TOKEN>"\n}`;

  const refresh = (): void => {
    setReload((value): number => value + 1);
  };
  const mutate = async (operation: () => Promise<unknown>, success: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      toast.add({ title: success, type: "success" });
      refresh();
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "The module could not be updated.");
    } finally {
      setBusy(false);
    }
  };

  const copy = async (value: string, kind: "config" | "credentials"): Promise<void> => {
    const didCopy = await copyTextToClipboard(value);
    if (!mountedRef.current) return;
    if (didCopy) {
      setCopied(kind);
      if (copiedResetTimerRef.current !== undefined) window.clearTimeout(copiedResetTimerRef.current);
      copiedResetTimerRef.current = window.setTimeout((): void => {
        copiedResetTimerRef.current = undefined;
        setCopied(null);
      }, 1500);
      return;
    }
    toast.add({
      title: `Could not copy ${kind === "config" ? "configuration" : "credentials"}`,
      type: "error",
    });
  };

  const updateSelectedVersion = (version: string): void => {
    const next = new URLSearchParams(searchParams);
    next.set("version", version);
    setSearchParams(next);
    setSectionPath(".");
  };

  /** Each button is a direct child of the documentation tablist. */
  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (offset === 0 && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const targetIndex =
      event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + offset + tabs.length) % tabs.length;
    const next = tabs[targetIndex];
    if (next === undefined) return;
    setTab(next.id);
    // SAFETY: the tab buttons are the only children of the tablist; the
    // sibling at the computed index is the button to focus.
    (event.currentTarget.parentElement?.children[targetIndex] as HTMLElement | undefined)?.focus();
  };

  const discardPendingVersion = (): void => {
    const versionId = pendingVersionId;
    setPendingVersionId(null);
    if (versionId !== null) {
      void fetchApi(`/registry-module-versions/${encodeURIComponent(versionId)}`, { method: "DELETE" }).catch(
        (): void => {
          return;
        },
      );
    }
  };

  const publishVersion = async (): Promise<void> => {
    if (module === null) return;
    if (newVersion.trim() === "") {
      setError("Enter a version number.");
      return;
    }
    if (module.publishingMechanism === "manual" && newArchive === null) {
      setError("Select a .tar.gz module archive.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let versionId = pendingVersionId;
      if (versionId === null) {
        // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
        const response = (await fetchApi(`/registry-modules/${encodeURIComponent(module.id)}/versions`, {
          method: "POST",
          body: JSON.stringify({
            data: { type: "registry-module-versions", attributes: { version: newVersion.trim() } },
          }),
        })) as { data: { id: string } };
        versionId = response.data.id;
        setPendingVersionId(versionId);
      }
      if (module.publishingMechanism === "manual") {
        // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
        const uploadResponse = (await fetchApi(`/registry-module-versions/${encodeURIComponent(versionId)}/upload`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: newArchive,
        })) as { data: { attributes?: { status?: string } } };
        if (uploadResponse.data.attributes?.status !== "ok")
          throw new Error("The uploaded module archive was not accepted.");
      }
      setPendingVersionId(null);
      setAddVersionOpen(false);
      setNewVersion("");
      setNewArchive(null);
      updateSelectedVersion(newVersion.trim());
      refresh();
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "Version publication failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmAction = async (): Promise<void> => {
    if (module === null) return;
    if (confirmation === "revoke" && selectedVersion !== null)
      await mutate(
        async (): Promise<unknown> =>
          await fetchApi(`/registry-module-versions/${selectedVersion.id}/actions/revoke`, { method: "POST" }),
        "Version revoked",
      );
    if (confirmation === "delete-version" && selectedVersion !== null)
      await mutate(
        async (): Promise<unknown> =>
          await fetchApi(`/registry-module-versions/${selectedVersion.id}`, { method: "DELETE" }),
        "Version deleted",
      );
    if (confirmation === "delete-module") {
      setBusy(true);
      try {
        await fetchApi(`/registry-modules/${encodeURIComponent(module.id)}`, { method: "DELETE" });
        await navigate(registryPath);
      } catch (caught: unknown) {
        setError(caught instanceof Error ? caught.message : "The module could not be deleted.");
      } finally {
        setBusy(false);
      }
    }
    setConfirmation(null);
  };

  const handleSaveSettings = (): void => {
    void mutate(async (): Promise<void> => {
      await fetchApi(endpoint, {
        method: "PATCH",
        body: JSON.stringify({
          data: {
            type: "registry-modules",
            attributes: {
              "source-directory": sourceDirectory,
              "tag-prefix": tagPrefix,
              "vcs-repo": { "ingress-submodules": ingressSubmodules },
            },
          },
        }),
      });
      setSettingsOpen(false);
    }, "Publication settings saved");
  };

  const handleAddVersionDialogChange = (open: boolean): void => {
    if (busy) return;
    setAddVersionOpen(open);
    setError(null);
    if (!open) {
      discardPendingVersion();
      setNewVersion("");
      setNewArchive(null);
    }
  };

  const handleCancelAddVersion = (): void => {
    discardPendingVersion();
    setAddVersionOpen(false);
    setError(null);
    setNewVersion("");
    setNewArchive(null);
  };

  if (loading)
    return (
      <PageShell>
        <div className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner />
          Loading module…
        </div>
      </PageShell>
    );
  if (module === null) return <ModuleNotFound error={error} orgName={orgName} />;

  const counts = tabCounts(section);
  const tabs: readonly Readonly<{ id: DetailTab; label: string; count?: number }>[] = [
    { id: "readme", label: "README" },
    { id: "inputs", label: "Inputs", count: counts.inputs },
    { id: "outputs", label: "Outputs", count: counts.outputs },
    { id: "dependencies", label: "Dependencies", count: counts.dependencies },
    { id: "resources", label: "Resources", count: counts.resources },
  ];

  return (
    <PageShell>
      <div className="space-y-6">
        <ModuleHeader
          module={module}
          registryPath={registryPath}
          namespace={namespace}
          name={name}
          provider={provider}
          selectedVersion={selectedVersion}
          busy={busy}
          onResync={(): void => {
            void mutate(
              async (): Promise<unknown> =>
                await fetchApi(`/registry-modules/${module.id}/actions/resync`, { method: "POST" }),
              "Registry synchronized",
            );
          }}
          onOpenSettings={(): void => {
            setError(null);
            setSettingsOpen(true);
          }}
          onAddVersion={(): void => {
            setError(null);
            setAddVersionOpen(true);
          }}
        />

        {!settingsOpen && !addVersionOpen && <FieldError>{error}</FieldError>}

        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="@container min-w-0 space-y-5">
            <VersionInfoCard
              module={module}
              requested={requested}
              versions={versions}
              selectedVersion={selectedVersion}
              onSelectVersion={updateSelectedVersion}
            />
            {usage !== "" && (
              <a href="#module-usage" className={buttonVariants({ variant: "outline", className: "w-full xl:hidden" })}>
                Use this module
              </a>
            )}
            <ModuleDocs
              sections={sections}
              section={section}
              onSectionPathChange={setSectionPath}
              tabs={tabs}
              tab={tab}
              onTabChange={setTab}
              onTabKeyDown={handleTabKeyDown}
            />
          </div>

          <ModuleAside
            tags={
              <RegistryArtifactTags
                key={module.id}
                kind="modules"
                artifactId={module.id}
                updatePath={endpoint}
                canManage={module.permissions.canDelete}
              />
            }
            usage={usage}
            credentials={credentials}
            copied={copied}
            onCopy={(value, kind): void => {
              void copy(value, kind);
            }}
            module={module}
            selectedVersion={selectedVersion}
            busy={busy}
            onMutate={(operation, success): void => {
              void mutate(operation, success);
            }}
            onConfirmRequest={setConfirmation}
          />
        </div>
      </div>

      <AddVersionDialog
        error={error}
        module={module}
        open={addVersionOpen}
        busy={busy}
        newVersion={newVersion}
        pendingVersionId={pendingVersionId}
        onOpenChange={handleAddVersionDialogChange}
        onNewVersionChange={setNewVersion}
        onNewArchiveChange={setNewArchive}
        onCancel={handleCancelAddVersion}
        onPublish={(): void => {
          void publishVersion();
        }}
      />
      <SettingsDialog
        error={error}
        module={module}
        open={settingsOpen}
        busy={busy}
        ingressSubmodules={ingressSubmodules}
        onIngressSubmodulesChange={setIngressSubmodules}
        sourceDirectory={sourceDirectory}
        tagPrefix={tagPrefix}
        onOpenChange={(open): void => {
          if (busy) return;
          setSettingsOpen(open);
          setError(null);
          if (!open) {
            setSourceDirectory(module.vcsRepo?.sourceDirectory ?? "");
            setIngressSubmodules(module.vcsRepo?.ingressSubmodules === true);
            setTagPrefix(module.vcsRepo?.tagPrefix ?? "");
          }
        }}
        onSourceDirectoryChange={setSourceDirectory}
        onTagPrefixChange={setTagPrefix}
        onSave={handleSaveSettings}
      />
      <ModuleConfirms
        confirmation={confirmation}
        name={name}
        version={selectedVersion?.version ?? ""}
        busy={busy}
        onClear={(): void => {
          setConfirmation(null);
        }}
        onConfirm={handleConfirmAction}
      />
    </PageShell>
  );
}
