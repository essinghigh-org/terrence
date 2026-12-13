import { useEffect, useState } from "react";
import { useOrganizationPermissions } from "@/hooks/useOrganizationPermissions";
import { useNavigationSession } from "@/lib/navigation-data";
import { Link, useParams } from "react-router-dom";
import { fetchApi, fetchAllApiPages } from "../lib/api";
import { Breadcrumbs, type BreadcrumbItem } from "../components/Breadcrumbs";
import { PageShell } from "../components/PageHeader";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from "../components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../components/ui/dialog";
import { Spinner } from "../components/ui/spinner";
import { Badge } from "../components/ui/badge";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Checkbox } from "../components/ui/checkbox";
import { Select, SelectItem } from "../components/ui/select";
import { toast } from "../components/ui/toast";
import { GitBranch, Plus, Tags, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";

import { PolicyMembers } from "./PolicyMembers";
import { updateRelationship } from "./policy-api";

type PolicySetRelationships = {
  organization?: { data?: { id: string } };
  workspaces?: { data?: { id: string; type: string }[] };
  projects?: { data?: { id: string; type: string }[] };
  "workspace-exclusions"?: { data?: { id: string; type: string }[] };
};

type TagSelector = {
  "tag-key": string;
  "tag-value": string | null;
  "is-exclude": boolean;
};

type PolicySet = {
  id: string;
  attributes: {
    name: string;
    description?: string | null;
    kind?: string;
    "policy-tool-version"?: string | null;
    "tag-selector-matching-logic"?: "any" | "all" | null;
    global?: boolean;
    overridable?: boolean;
    "policy-update-patterns"?: string[];
    "policies-path"?: string | null;
    "vcs-repo"?: { identifier?: string; branch?: string | null } | null;
    "allows-managed-policies"?: boolean;
    "tag-selectors"?: TagSelector[];
  };
  relationships?: PolicySetRelationships;
};

type Param = {
  id: string;
  attributes: {
    key: string;
    value?: string | null;
    sensitive?: boolean;
    hcl?: boolean;
  };
};

type Workspace = {
  id: string;
  attributes: { name: string };
  relationships?: { project?: { data: { id: string } | null } };
};

type Project = { id: string; attributes: { name: string } };

type Tab = "overview" | "tags" | "policies" | "attachments" | "parameters" | "vcs";

async function fetchPolicySet(orgName: string, setId: string, signal: AbortSignal): Promise<PolicySet> {
  const { data: policySet } = await fetchApi<{ data: PolicySet }>(`/policy-sets/${encodeURIComponent(setId)}`, {
    signal,
  });
  const owner = policySet.relationships?.organization?.data?.id;
  if (policySet.id !== setId || (owner !== undefined && owner !== orgName)) {
    throw new Error("Policy set not found in this organization.");
  }
  return policySet;
}

function hasSupportedPolicyEditor(kind: string): kind is "opa" | "sentinel" {
  return kind === "opa" || kind === "sentinel";
}

function PolicyEngineNotice({ policySet }: Readonly<{ policySet: PolicySet }>): React.JSX.Element | null {
  const kind = policySet.attributes.kind ?? "sentinel";
  if (hasSupportedPolicyEditor(kind)) return null;
  const native = kind === "tfpolicy";
  return (
    <div
      role={native ? "note" : "alert"}
      className={cn("rounded-md border p-4 text-sm", !native && "border-destructive")}
    >
      <p className="font-medium">
        {native ? "Terraform policy requires a configured native runtime" : "Unsupported policy engine"}
      </p>
      <p>
        {native
          ? "Native execution is opt-in for hosted runs and capable agents. It requires a pinned strict Terraform 1.17.1 runtime, an operator-supplied plugin and a ready policy archive. Unconfigured hosts, legacy agents and Stack deployments remain blocked."
          : "This policy set's configuration is stored for API compatibility. Terrence cannot evaluate these policies; affected runs are blocked rather than treated as passing."}
      </p>
      {native && <p>This page does not verify runtime readiness. Native policy-set parameters are unsupported.</p>}
      {native && policySet.attributes["policy-tool-version"] === "managed" && (
        <p>
          Managed selection requires a repository-root .tfpolicy-version file containing an exact version or latest. The
          resolved version must match the installed plugin pin.
        </p>
      )}
      <p>The Sentinel and OPA policy editors do not apply.</p>
      <p>Configured version: {policySet.attributes["policy-tool-version"] ?? "Not specified"}</p>
      {native && (
        <Link to="/app/docs/tfpolicy-runtime" className="underline underline-offset-4">
          Native runtime setup and limits
        </Link>
      )}
    </div>
  );
}

function policySetDerived(policySet: PolicySet): Readonly<{
  policyKind: string;
  matchingLogic: "any" | "all" | null;
  isVcsBacked: boolean;
  isGlobal: boolean;
  attachedWorkspaceIds: string[];
  attachedProjectIds: string[];
  attachedExclusionIds: string[];
  vcsRepoBranch: string | null | undefined;
  updatePatternsText: string;
  tagSelectors: TagSelector[];
}> {
  const attrs = policySet.attributes;
  const relationship = policySet.relationships ?? {};
  return {
    policyKind: attrs.kind ?? "sentinel",
    matchingLogic: attrs["tag-selector-matching-logic"] === undefined ? "any" : attrs["tag-selector-matching-logic"],
    isVcsBacked: attrs["vcs-repo"] !== null && attrs["vcs-repo"] !== undefined,
    isGlobal: attrs.global === true,
    attachedWorkspaceIds: (relationship.workspaces?.data ?? []).map((r): string => r.id),
    attachedProjectIds: (relationship.projects?.data ?? []).map((r): string => r.id),
    attachedExclusionIds: (relationship["workspace-exclusions"]?.data ?? []).map((r): string => r.id),
    vcsRepoBranch: attrs["vcs-repo"]?.branch,
    updatePatternsText: (attrs["policy-update-patterns"] ?? []).join(", "),
    tagSelectors: policySet.attributes["tag-selectors"] ?? [],
  };
}

function PolicySetHeader({
  policySet,
  orgPath,
  isGlobal,
  isVcsBacked,
}: Readonly<{
  policySet: PolicySet;
  orgPath: string;
  isGlobal: boolean;
  isVcsBacked: boolean;
}>): React.JSX.Element {
  const attrs = policySet.attributes;
  const crumbs: readonly BreadcrumbItem[] = [
    { label: "Policy sets", to: `${orgPath}/settings/policy-sets` },
    { label: attrs.name },
  ];
  return (
    <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-6">
      <div className="min-w-0">
        <Breadcrumbs items={crumbs} />
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 text-balance text-3xl font-bold tracking-tight text-foreground [overflow-wrap:anywhere]">
            {attrs.name}
          </h1>
          <Badge variant="outline">{(attrs.kind ?? "sentinel").toUpperCase()}</Badge>
          {isGlobal && <Badge>Global</Badge>}
          {isVcsBacked && (
            <Badge variant="secondary">
              <GitBranch className="size-3 mr-1" />
              VCS
            </Badge>
          )}
        </div>
        <p className="mt-1 max-w-3xl text-pretty text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {attrs.description ?? "No description provided."}
        </p>
      </div>
    </header>
  );
}

function PolicySetTabs({
  tabs,
  activeTab,
  onSelect,
}: Readonly<{
  tabs: readonly { id: Tab; label: string }[];
  activeTab: Tab;
  onSelect: (tab: Tab) => void;
}>): React.JSX.Element {
  return (
    <div className="flex flex-wrap gap-x-6 gap-y-2 border-b">
      {tabs.map(
        (tab): React.JSX.Element => (
          <button
            type="button"
            key={tab.id}
            onClick={(): void => {
              onSelect(tab.id);
            }}
            aria-current={activeTab === tab.id ? "page" : undefined}
            className={cn(
              "rounded-sm border-b-2 pb-3 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeTab === tab.id
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </button>
        ),
      )}
    </div>
  );
}

function OverviewTab({
  overName,
  onOverNameInput,
  overDescription,
  onOverDescriptionInput,
  overGlobal,
  onOverGlobalChange,
  overOverridable,
  onOverOverridableChange,
  canManage,
  overviewDirty,
  savingOverview,
  onSave,
  onCancel,
}: Readonly<{
  overName: string;
  onOverNameInput: (value: string) => void;
  overDescription: string;
  onOverDescriptionInput: (value: string) => void;
  overGlobal: boolean;
  onOverGlobalChange: (checked: boolean) => void;
  overOverridable: boolean;
  onOverOverridableChange: (checked: boolean) => void;
  canManage: boolean;
  overviewDirty: boolean;
  savingOverview: boolean;
  onSave: () => void;
  onCancel: () => void;
}>): React.JSX.Element {
  return (
    <Card>
      <CardHeader>
        <CardTitle>General</CardTitle>
        <CardDescription>Configure the policy set name, description, and default behavior.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <label htmlFor="ps-name" className="text-sm font-medium">
            Name
          </label>
          <Input
            id="ps-name"
            name="policy-set-name"
            autoComplete="off"
            spellCheck={false}
            value={overName}
            disabled={!canManage}
            onInput={(e): void => {
              onOverNameInput(e.currentTarget.value);
            }}
          />
        </div>
        <div className="space-y-2">
          <label htmlFor="ps-desc" className="text-sm font-medium">
            Description
          </label>
          <Textarea
            id="ps-desc"
            name="policy-set-description"
            autoComplete="off"
            spellCheck={false}
            rows={3}
            disabled={!canManage}
            value={overDescription}
            onInput={(e): void => {
              onOverDescriptionInput(e.currentTarget.value);
            }}
          />
        </div>
        <div className="flex flex-col gap-3">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={overGlobal}
              disabled={!canManage}
              onCheckedChange={(c: boolean | "indeterminate"): void => {
                onOverGlobalChange(c === true);
              }}
            />
            Apply to all workspaces (global policy set)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={overOverridable}
              disabled={!canManage}
              onCheckedChange={(c: boolean | "indeterminate"): void => {
                onOverOverridableChange(c === true);
              }}
            />
            Allow policy overrides
          </label>
        </div>
        {canManage && (
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={!overviewDirty || savingOverview} onClick={onCancel}>
              Cancel
            </Button>
            <Button disabled={!overviewDirty || savingOverview || overName.trim() === ""} onClick={onSave}>
              {savingOverview && <Spinner data-icon="inline-start" className="size-4" />}
              {savingOverview ? "Saving changes…" : "Save changes"}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function TagsTab({
  tagSelectors,
  matchingLogic,
  onMatchingLogicChange,
  isVcsBacked,
  canManage,
  savingSelector,
  selectorKey,
  onSelectorKeyInput,
  selectorValue,
  onSelectorValueInput,
  selectorExclude,
  onSelectorExcludeChange,
  selectorError,
  onAddSubmit,
  onRemoveSelector,
}: Readonly<{
  tagSelectors: readonly TagSelector[];
  matchingLogic: "any" | "all" | null;
  onMatchingLogicChange: (value: "any" | "all" | null) => void;
  isVcsBacked: boolean;
  canManage: boolean;
  savingSelector: boolean;
  selectorKey: string;
  onSelectorKeyInput: (value: string) => void;
  selectorValue: string;
  onSelectorValueInput: (value: string) => void;
  selectorExclude: boolean;
  onSelectorExcludeChange: (checked: boolean) => void;
  selectorError: string;
  onAddSubmit: (event: React.SyntheticEvent) => Promise<void>;
  onRemoveSelector: (selector: TagSelector) => void;
}>): React.JSX.Element {
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Tag selectors</CardTitle>
          <CardDescription>
            Match workspace tags, including inherited project tags. The matching mode applies separately to include and
            exclude selectors. Matching excludes take precedence over global, direct, and tag-based inclusion.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <label htmlFor="tag-matching-logic" className="text-sm font-medium">
              Tag matching mode
            </label>
            <Select
              id="tag-matching-logic"
              value={matchingLogic ?? "disabled"}
              disabled={!canManage || savingSelector}
              onValueChange={(value): void => {
                if (value === "any" || value === "all" || value === "disabled")
                  onMatchingLogicChange(value === "disabled" ? null : value);
              }}
            >
              <SelectItem value="any">Match any selector</SelectItem>
              <SelectItem value="all">Match all selectors</SelectItem>
              <SelectItem value="disabled">Disable tag-based scoping</SelectItem>
            </Select>
            <p className="text-sm text-muted-foreground">
              {matchingLogic === null
                ? "Tag selectors are ignored. Global scope and direct attachments still apply."
                : matchingLogic === "all"
                  ? "All include selectors must match to include a workspace; all exclude selectors must match to exclude it."
                  : "Any include selector can include a workspace; any exclude selector can exclude it."}
            </p>
            {selectorError !== "" && (
              <p role="alert" className="text-sm text-destructive">
                {selectorError}
              </p>
            )}
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Tag key</TableHead>
                <TableHead>Tag value</TableHead>
                <TableHead>Behavior</TableHead>
                {canManage && <TableHead className="w-16 text-right">Actions</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {tagSelectors.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={canManage ? 4 : 3} className="h-24 text-center text-muted-foreground">
                    <div className="flex flex-col items-center gap-2">
                      <Tags className="size-8 text-muted-foreground/60" />
                      {isVcsBacked
                        ? "Tag selectors are managed from the connected version control repository."
                        : "No tag selectors yet. Add one to target specific workspaces."}
                    </div>
                  </TableCell>
                </TableRow>
              ) : (
                tagSelectors.map(
                  (selector, index): React.JSX.Element => (
                    <TableRow
                      key={`${selector["tag-key"]}-${selector["tag-value"] ?? "*"}-${selector["is-exclude"]}-${index}`}
                    >
                      <TableCell className="font-medium">{selector["tag-key"]}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {selector["tag-value"] ?? <em>key-only</em>}
                      </TableCell>
                      <TableCell>
                        <Badge variant={selector["is-exclude"] ? "destructive" : "secondary"}>
                          {selector["is-exclude"] ? "Exclude" : "Include"}
                        </Badge>
                      </TableCell>
                      {canManage && (
                        <TableCell className="text-right">
                          <div className="flex justify-end">
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive hover:text-destructive"
                              disabled={savingSelector}
                              onClick={(): void => {
                                onRemoveSelector(selector);
                              }}
                            >
                              <Trash2 className="size-3.5 mr-1" />
                            </Button>
                          </div>
                        </TableCell>
                      )}
                    </TableRow>
                  ),
                )
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {canManage && (
        <Card>
          <CardHeader>
            <CardTitle>Add tag selector</CardTitle>
            <CardDescription>Target resources by their workspace or project tags.</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={(e): void => {
                void onAddSubmit(e);
              }}
              className="space-y-4"
            >
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-2">
                  <label htmlFor="selector-key" className="text-sm font-medium">
                    Tag key <span className="text-destructive">*</span>
                  </label>
                  <Input
                    id="selector-key"
                    name="tag-selector-key"
                    autoComplete="off"
                    spellCheck={false}
                    required
                    value={selectorKey}
                    onInput={(e): void => {
                      onSelectorKeyInput(e.currentTarget.value);
                    }}
                    placeholder="environment"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="selector-value" className="text-sm font-medium">
                    Tag value
                  </label>
                  <Input
                    id="selector-value"
                    name="tag-selector-value"
                    autoComplete="off"
                    spellCheck={false}
                    value={selectorValue}
                    onInput={(e): void => {
                      onSelectorValueInput(e.currentTarget.value);
                    }}
                    placeholder="production"
                  />
                  <p className="text-xs text-muted-foreground">
                    Leave empty to match only a key-only tag, not arbitrary values.
                  </p>
                </div>
                <div className="space-y-2">
                  <span className="text-sm font-medium">Behavior</span>
                  <label className="flex h-9 items-center gap-2 text-sm">
                    <Checkbox
                      checked={selectorExclude}
                      onCheckedChange={(c: boolean | "indeterminate"): void => {
                        onSelectorExcludeChange(c === true);
                      }}
                    />
                    Exclude matching resources
                  </label>
                </div>
              </div>

              <div className="flex justify-end">
                <Button type="submit" disabled={savingSelector || selectorKey.trim() === ""}>
                  {savingSelector && <Spinner data-icon="inline-start" className="size-4" />}
                  {!savingSelector && <Plus className="size-4 mr-1.5" />}
                  {savingSelector ? "Adding selector…" : "Add selector"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function AttachmentsTab({
  isGlobal,
  attachedWorkspaceIds,
  attachedExclusionIds,
  attachedProjectIds,
  workspaces,
  projects,
  canManage,
  onManageWorkspaces,
  onManageProjects,
}: Readonly<{
  isGlobal: boolean;
  attachedWorkspaceIds: readonly string[];
  attachedExclusionIds: readonly string[];
  attachedProjectIds: readonly string[];
  workspaces: readonly Workspace[];
  projects: readonly Project[];
  canManage: boolean;
  onManageWorkspaces: () => void;
  onManageProjects: () => void;
}>): React.JSX.Element {
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>Workspaces {isGlobal && "and exclusions"}</CardTitle>
            <CardDescription>
              {isGlobal
                ? "Exclude specific workspaces from this global policy set."
                : "Apply this policy set to specific workspaces directly."}
            </CardDescription>
          </div>
          {canManage && (
            <Button variant="outline" onClick={onManageWorkspaces}>
              {isGlobal ? "Edit exclusions" : "Manage workspaces"}
            </Button>
          )}
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Workspace</TableHead>
                <TableHead>Mode</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isGlobal ? (
                attachedExclusionIds.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={2} className="h-16 text-center text-muted-foreground">
                      This global policy set applies to every workspace.
                    </TableCell>
                  </TableRow>
                ) : (
                  attachedExclusionIds.map(
                    (id): React.JSX.Element => (
                      <TableRow key={id}>
                        <TableCell>{workspaces.find((w): boolean => w.id === id)?.attributes.name ?? id}</TableCell>
                        <TableCell>
                          <Badge variant="secondary">Excluded</Badge>
                        </TableCell>
                      </TableRow>
                    ),
                  )
                )
              ) : attachedWorkspaceIds.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={2} className="h-16 text-center text-muted-foreground">
                    No workspaces attached.
                  </TableCell>
                </TableRow>
              ) : (
                attachedWorkspaceIds.map(
                  (id): React.JSX.Element => (
                    <TableRow key={id}>
                      <TableCell>{workspaces.find((w): boolean => w.id === id)?.attributes.name ?? id}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">Attached</Badge>
                      </TableCell>
                    </TableRow>
                  ),
                )
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>Projects</CardTitle>
            <CardDescription>Apply this policy set to all workspaces in a project.</CardDescription>
          </div>
          {canManage && (
            <Button variant="outline" onClick={onManageProjects}>
              Manage projects
            </Button>
          )}
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Project</TableHead>
                <TableHead>Mode</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {attachedProjectIds.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={2} className="h-16 text-center text-muted-foreground">
                    No projects attached.
                  </TableCell>
                </TableRow>
              ) : (
                attachedProjectIds.map(
                  (id): React.JSX.Element => (
                    <TableRow key={id}>
                      <TableCell>{projects.find((p): boolean => p.id === id)?.attributes.name ?? id}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">Attached</Badge>
                      </TableCell>
                    </TableRow>
                  ),
                )
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}

function ParametersTab({
  params,
  canManage,
  onAddParam,
  onEditParam,
  onDeleteRequest,
}: Readonly<{
  params: readonly Param[];
  canManage: boolean;
  onAddParam: () => void;
  onEditParam: (param: Param) => void;
  onDeleteRequest: (param: Param) => void;
}>): React.JSX.Element {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle>Parameters</CardTitle>
          <CardDescription>Variables exposed to the Sentinel policies in this set at evaluation time.</CardDescription>
        </div>
        {canManage && (
          <Button variant="outline" onClick={onAddParam}>
            <Plus className="mr-1.5 size-4" /> Add parameter
          </Button>
        )}
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Key</TableHead>
              <TableHead>Value</TableHead>
              <TableHead>Type</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {params.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="h-24 text-center text-muted-foreground">
                  No parameters defined.
                </TableCell>
              </TableRow>
            ) : (
              params.map(
                (p): React.JSX.Element => (
                  <TableRow key={p.id}>
                    <TableCell className="font-mono text-sm font-medium">{p.attributes.key}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {p.attributes.sensitive === true ? "Messages-redacted" : (p.attributes.value ?? "")}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{p.attributes.hcl === true ? "HCL" : "Plain"}</Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      {canManage && (
                        <div className="flex justify-end gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={(): void => {
                              onEditParam(p);
                            }}
                          >
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive"
                            onClick={(): void => {
                              onDeleteRequest(p);
                            }}
                          >
                            <Trash2 className="size-3.5 mr-1" />
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ),
              )
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function VcsTab({
  orgPath,
  policySet,
  isVcsBacked,
  vcsRepoBranch,
  updatePatternsText,
}: Readonly<{
  orgPath: string;
  policySet: PolicySet;
  isVcsBacked: boolean;
  vcsRepoBranch: string | null | undefined;
  updatePatternsText: string;
}>): React.JSX.Element {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Version control</CardTitle>
        <CardDescription>
          {isVcsBacked
            ? "This policy set is synced from a version control repository."
            : "No version control repository is connected."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {isVcsBacked ? (
          <>
            <div className="flex items-center gap-2">
              <GitBranch className="size-4 text-primary" />
              <code>{policySet.attributes["vcs-repo"]?.identifier}</code>
            </div>
            {vcsRepoBranch != null && (
              <p className="text-muted-foreground">
                Branch: <code>{vcsRepoBranch}</code>
              </p>
            )}
            {policySet.attributes["policies-path"] != null && (
              <p className="text-muted-foreground">
                Policies path: <code>{policySet.attributes["policies-path"]}</code>
              </p>
            )}
            <p className="text-muted-foreground">
              Update patterns:{" "}
              <code className="break-all">{updatePatternsText === "" ? "All" : updatePatternsText}</code>
            </p>
            <p className="text-xs text-muted-foreground">
              Policy source and versions are managed in the repository. Direct edits are not supported here.
            </p>
          </>
        ) : (
          <p className="text-muted-foreground">
            To manage policies from a repository, create a policy set with a connection from the{" "}
            <Link to={`${orgPath}/settings/vcs`} className="text-primary hover:underline">
              VCS providers
            </Link>{" "}
            page.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function ParamDialog({
  open,
  onClose,
  savingParam,
  editingNull,
  paramKey,
  onParamKeyInput,
  paramValue,
  onParamValueInput,
  paramHcl,
  onParamHclChange,
  paramSensitive,
  onParamSensitiveChange,
  paramFormError,
  onSubmit,
}: Readonly<{
  open: boolean;
  onClose: () => void;
  savingParam: boolean;
  editingNull: boolean;
  paramKey: string;
  onParamKeyInput: (value: string) => void;
  paramValue: string;
  onParamValueInput: (value: string) => void;
  paramHcl: boolean;
  onParamHclChange: (checked: boolean) => void;
  paramSensitive: boolean;
  onParamSensitiveChange: (checked: boolean) => void;
  paramFormError: string;
  onSubmit: (event: React.SyntheticEvent) => Promise<void>;
}>): React.JSX.Element {
  return (
    <Dialog
      open={open}
      onOpenChange={(dialogOpen: boolean): void => {
        if (!dialogOpen && !savingParam) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[520px]">
        <form onSubmit={onSubmit} noValidate>
          <DialogHeader>
            <DialogTitle>{editingNull ? "Add parameter" : "Edit parameter"}</DialogTitle>
            <DialogDescription>Expose a variable to the Sentinel policies in this set.</DialogDescription>
          </DialogHeader>
          {paramFormError !== "" && (
            <div role="alert" className="rounded bg-destructive/15 p-3 text-xs font-medium text-destructive">
              {paramFormError}
            </div>
          )}
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="policy-param-key">
                Key
              </label>
              <Input
                id="policy-param-key"
                name="key"
                value={paramKey}
                onInput={(e): void => {
                  onParamKeyInput(e.currentTarget.value);
                }}
                placeholder="allowed_cidrs"
                required
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="policy-param-value">
                Value
              </label>
              <Textarea
                id="policy-param-value"
                name="value"
                autoComplete="off"
                spellCheck={false}
                rows={3}
                value={paramValue}
                onInput={(e): void => {
                  onParamValueInput(e.currentTarget.value);
                }}
                className="font-mono text-sm"
              />
            </div>
            <div className="flex flex-col gap-3">
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={paramHcl}
                  onCheckedChange={(c: boolean | "indeterminate"): void => {
                    onParamHclChange(c === true);
                  }}
                />{" "}
                Parse value as HCL
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={paramSensitive}
                  onCheckedChange={(c: boolean | "indeterminate"): void => {
                    onParamSensitiveChange(c === true);
                  }}
                />{" "}
                Sensitive value
              </label>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={savingParam} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={savingParam || paramKey.trim() === ""}>
              {savingParam && <Spinner data-icon="inline-start" className="size-4" />}
              {savingParam ? "Saving parameter…" : editingNull ? "Add parameter" : "Save changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AttachDialog({
  workspaceOpen,
  projectOpen,
  onClose,
  savingAttach,
  attachKind,
  isGlobal,
  workspaces,
  projects,
  selectedWorkspaces,
  selectedProjects,
  onToggle,
  onSave,
}: Readonly<{
  workspaceOpen: boolean;
  projectOpen: boolean;
  onClose: () => void;
  savingAttach: boolean;
  attachKind: "workspaces" | "projects";
  isGlobal: boolean;
  workspaces: readonly Workspace[];
  projects: readonly Project[];
  selectedWorkspaces: ReadonlySet<string>;
  selectedProjects: ReadonlySet<string>;
  onToggle: (kind: "workspaces" | "projects", id: string, checked: boolean) => void;
  onSave: () => void;
}>): React.JSX.Element {
  const items = attachKind === "workspaces" ? workspaces : projects;
  return (
    <Dialog
      open={workspaceOpen || projectOpen}
      onOpenChange={(dialogOpen: boolean): void => {
        if (!dialogOpen && !savingAttach) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>
            {attachKind === "projects"
              ? "Manage projects"
              : isGlobal
                ? "Edit workspace exclusions"
                : "Manage workspaces"}
          </DialogTitle>
          <DialogDescription>
            {attachKind === "projects"
              ? "Select the projects this policy set applies to."
              : isGlobal
                ? "Exclude workspaces from this global policy set."
                : "Select the workspaces this policy set applies to directly."}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[420px] space-y-1 overflow-y-auto py-3">
          {items.length === 0 ? (
            <p className="text-sm text-muted-foreground">No {attachKind} in this organization.</p>
          ) : (
            items.map((item): React.JSX.Element => {
              const id = item.id;
              const selected = attachKind === "workspaces" ? selectedWorkspaces.has(id) : selectedProjects.has(id);
              return (
                <label key={id} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted">
                  <Checkbox
                    checked={selected}
                    onCheckedChange={(checked: boolean | "indeterminate"): void => {
                      onToggle(attachKind, id, checked === true);
                    }}
                  />
                  <span className="truncate">{item.attributes.name}</span>
                </label>
              );
            })
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={savingAttach} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={savingAttach} onClick={onSave}>
            {savingAttach && <Spinner data-icon="inline-start" className="size-4" />}
            {savingAttach ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PolicySetDetail({ section = "overview" }: Readonly<{ section?: Tab }>): React.JSX.Element {
  const { orgName = "", policySetId: setId = "" } = useParams<{ orgName: string; policySetId: string }>();
  const session = useNavigationSession();
  const [retry, setRetry] = useState(0);
  return (
    <PolicySetPage
      key={JSON.stringify([session, orgName, setId, section, retry])}
      orgName={orgName}
      setId={setId}
      section={section}
      retryAccess={(): void => {
        setRetry((n): number => n + 1);
      }}
    />
  );
}

function PolicySetStatus({
  loading,
  access,
  error,
  reload,
  retryAccess,
}: Readonly<{
  loading: boolean;
  access: ReturnType<typeof useOrganizationPermissions>;
  error: string;
  reload: () => void;
  retryAccess: () => void;
}>): React.JSX.Element {
  if (loading || (!access.loaded && access.error === null)) {
    return (
      <PageShell variant="standard">
        <div role="status" aria-label="Loading policy set" className="flex flex-col gap-5">
          <div className="h-3 w-40 animate-pulse rounded bg-muted" />
          <div className="h-10 w-80 max-w-full animate-pulse rounded bg-muted" />
          <div className="h-24 animate-pulse rounded-md border bg-muted/50" />
          <div className="h-64 animate-pulse rounded-md border bg-muted/50" />
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell variant="standard">
      <div
        role="alert"
        className="rounded-md border border-destructive/30 bg-destructive/10 p-5 text-sm text-destructive"
      >
        <p className="font-medium">{access.error ?? (error !== "" ? error : "Policy set not found")}</p>
        <Button className="mt-3" variant="outline" onClick={access.error === null ? reload : retryAccess}>
          Try again
        </Button>
      </div>
    </PageShell>
  );
}

function PolicySetPage({
  orgName,
  setId,
  section,
  retryAccess,
}: Readonly<{ orgName: string; setId: string; section: Tab; retryAccess: () => void }>): React.JSX.Element {
  const orgPath = `/app/${encodeURIComponent(orgName)}`;
  const [activeTab, setActiveTab] = useState<Tab>(section);
  const access = useOrganizationPermissions(orgName);
  const canManage = access.has("can-manage-policies");
  const [policySet, setPolicySet] = useState<PolicySet | null>(null);
  const [params, setParams] = useState<Param[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [loadNonce, setLoadNonce] = useState(0);

  const [overviewDirty, setOverviewDirty] = useState(false);
  const [overName, setOverName] = useState("");
  const [overDescription, setOverDescription] = useState("");
  const [overGlobal, setOverGlobal] = useState(false);
  const [overOverridable, setOverOverridable] = useState(false);
  const [savingOverview, setSavingOverview] = useState(false);

  const [attachWorkspaceOpen, setAttachWorkspaceOpen] = useState(false);
  const [attachProjectOpen, setAttachProjectOpen] = useState(false);
  const [selectedWorkspaces, setSelectedWorkspaces] = useState<Set<string>>(new Set());
  const [selectedProjects, setSelectedProjects] = useState<Set<string>>(new Set());
  const [savingAttach, setSavingAttach] = useState(false);
  const [attachKind, setAttachKind] = useState<"workspaces" | "projects">("workspaces");

  const [selectorKey, setSelectorKey] = useState("");
  const [selectorValue, setSelectorValue] = useState("");
  const [selectorExclude, setSelectorExclude] = useState(false);
  const [selectorError, setSelectorError] = useState("");
  const [savingSelector, setSavingSelector] = useState(false);

  const [paramDialogOpen, setParamDialogOpen] = useState(false);
  const [editingParam, setEditingParam] = useState<Param | null>(null);
  const [paramFormError, setParamFormError] = useState("");
  const [paramKey, setParamKey] = useState("");
  const [paramValue, setParamValue] = useState("");
  const [paramHcl, setParamHcl] = useState(false);
  const [paramSensitive, setParamSensitive] = useState(false);
  const [savingParam, setSavingParam] = useState(false);
  const [paramToDelete, setParamToDelete] = useState<Param | null>(null);

  const reload = (): void => {
    setLoadNonce((n): number => n + 1);
  };

  useEffect((): (() => void) => {
    const controller = new AbortController();
    setPolicySet(null);
    setParams([]);
    setLoading(true);
    setError("");
    const load = async (): Promise<void> => {
      try {
        const data = await fetchPolicySet(orgName, setId, controller.signal);
        if (controller.signal.aborted) return;
        setPolicySet(data);
        setOverName(data.attributes.name);
        setOverDescription(data.attributes.description ?? "");
        setOverGlobal(data.attributes.global === true);
        setOverOverridable(data.attributes.overridable === true);
      } catch (err: unknown) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load policy set");
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    };
    void load();
    return (): void => {
      controller.abort();
    };
  }, [orgName, setId, loadNonce]);

  useEffect((): (() => void) | undefined => {
    if (activeTab !== "parameters" || policySet === null || !access.loaded) return undefined;
    const controller = new AbortController();
    void fetchAllApiPages<Param>(`/api/v2/policy-sets/${encodeURIComponent(setId)}/parameters`, controller.signal)
      .then((data): void => {
        if (!controller.signal.aborted) setParams(data);
      })
      .catch((reason: unknown): void => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : "Failed to load parameters");
      });
    return (): void => {
      controller.abort();
    };
  }, [activeTab, setId, policySet, access.loaded]);

  useEffect((): (() => void) | undefined => {
    if (activeTab !== "attachments" || policySet === null || !access.loaded) return undefined;
    const controller = new AbortController();
    const o = orgName;
    void Promise.allSettled([
      fetchAllApiPages<Workspace>(
        `/organizations/${encodeURIComponent(o)}/workspaces?page[size]=100&fields[workspaces]=name`,
        controller.signal,
      ),
      fetchAllApiPages<Project>(`/organizations/${encodeURIComponent(o)}/projects?page[size]=100`, controller.signal),
    ]).then(([wsResult, projResult]): void => {
      if (controller.signal.aborted) return;
      setWorkspaces(wsResult.status === "fulfilled" ? wsResult.value : []);
      setProjects(projResult.status === "fulfilled" ? projResult.value : []);
    });
    return (): void => {
      controller.abort();
    };
  }, [activeTab, orgName, policySet, access.loaded]);

  if (loading || !access.loaded || policySet === null) {
    return (
      <PolicySetStatus loading={loading} access={access} error={error} reload={reload} retryAccess={retryAccess} />
    );
  }

  const derived = policySetDerived(policySet);
  const policyKind = derived.policyKind;
  const attachedWorkspaceIds = derived.attachedWorkspaceIds;
  const attachedProjectIds = derived.attachedProjectIds;
  const attachedExclusionIds = derived.attachedExclusionIds;
  const isVcsBacked = derived.isVcsBacked;
  const isGlobal = derived.isGlobal;
  const vcsRepoBranch = derived.vcsRepoBranch;
  const updatePatternsText = derived.updatePatternsText;
  const tagSelectors = derived.tagSelectors;

  const handleAttachToggle = (kind: "workspaces" | "projects", id: string, checked: boolean): void => {
    const apply = (prev: Set<string>): Set<string> => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    };
    if (kind === "workspaces") setSelectedWorkspaces(apply);
    else setSelectedProjects(apply);
  };

  const handleCloseAttach = (): void => {
    setAttachWorkspaceOpen(false);
    setAttachProjectOpen(false);
  };

  async function saveRelationTargets(): Promise<void> {
    if (!canManage || policySet === null) return;
    setSavingAttach(true);
    // Global policy sets edit workspace EXCLUSIONS, not attachments.
    const relationshipKind = attachKind === "workspaces" && isGlobal ? "workspace-exclusions" : attachKind;
    const endpoint = `/api/v2/policy-sets/${encodeURIComponent(setId)}/relationships/${relationshipKind}`;
    try {
      const targetingWorkspaces = attachKind === "workspaces";
      const current = new Set(
        targetingWorkspaces ? (isGlobal ? attachedExclusionIds : attachedWorkspaceIds) : attachedProjectIds,
      );
      const selected = targetingWorkspaces ? selectedWorkspaces : selectedProjects;
      const additions = [...selected].filter((id): boolean => !current.has(id));
      const removals = [...current].filter((id): boolean => !selected.has(id));
      if (additions.length > 0) await updateRelationship(endpoint, "POST", attachKind, additions);
      if (removals.length > 0) await updateRelationship(endpoint, "DELETE", attachKind, removals);
      setAttachWorkspaceOpen(false);
      setAttachProjectOpen(false);
      toast.add({ title: `Policy set ${attachKind} updated`, type: "success" });
      reload();
    } catch (err: unknown) {
      toast.add({ title: err instanceof Error ? err.message : "Failed to update targets", type: "error" });
    } finally {
      setSavingAttach(false);
    }
  }

  const addTagSelector = async (e: React.SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (!canManage) return;
    const key = selectorKey.trim();
    if (key === "") {
      setSelectorError("Tag key is required.");
      return;
    }
    const duplicate = tagSelectors.some(
      (selector): boolean =>
        selector["tag-key"] === key &&
        selector["tag-value"] === (selectorValue.trim() === "" ? null : selectorValue.trim()) &&
        selector["is-exclude"] === selectorExclude,
    );
    if (duplicate) {
      setSelectorError("That tag selector already exists.");
      return;
    }
    setSavingSelector(true);
    setSelectorError("");
    try {
      await fetchApi(`/api/v2/policy-sets/${encodeURIComponent(setId)}/tag-selectors`, {
        method: "POST",
        body: JSON.stringify({
          data: [
            {
              "tag-key": key,
              "tag-value": selectorValue.trim() === "" ? null : selectorValue.trim(),
              "is-exclude": selectorExclude,
            },
          ],
        }),
      });
      setSelectorKey("");
      setSelectorValue("");
      setSelectorExclude(false);
      reload();
    } catch (err: unknown) {
      setSelectorError(err instanceof Error ? err.message : "Failed to add tag selector.");
    } finally {
      setSavingSelector(false);
    }
  };

  const removeTagSelector = async (selector: TagSelector): Promise<void> => {
    if (!canManage) return;
    setSavingSelector(true);
    setSelectorError("");
    try {
      await fetchApi(`/api/v2/policy-sets/${encodeURIComponent(setId)}/tag-selectors`, {
        method: "DELETE",
        body: JSON.stringify({
          data: [
            {
              "tag-key": selector["tag-key"],
              "tag-value": selector["tag-value"],
              "is-exclude": selector["is-exclude"],
            },
          ],
        }),
      });
      reload();
    } catch (err: unknown) {
      setSelectorError(err instanceof Error ? err.message : "Failed to remove tag selector.");
    } finally {
      setSavingSelector(false);
    }
  };

  const tabs: readonly { id: Tab; label: string }[] = [
    { id: "overview", label: "Overview" },
    { id: "tags", label: "Tag selectors" },
    { id: "policies", label: "Policies" },
    { id: "attachments", label: "Attachments" },
    { id: "parameters", label: "Parameters" },
    { id: "vcs", label: "VCS" },
  ];

  return (
    <PageShell variant="standard">
      <PolicySetHeader policySet={policySet} orgPath={orgPath} isGlobal={isGlobal} isVcsBacked={isVcsBacked} />

      <PolicyEngineNotice policySet={policySet} />

      <PolicySetTabs tabs={tabs} activeTab={activeTab} onSelect={setActiveTab} />

      {error !== "" && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-destructive/15 p-4 text-sm font-medium text-destructive"
        >
          <span>{error}</span>
          <Button type="button" size="sm" variant="outline" onClick={reload}>
            Try again
          </Button>
        </div>
      )}

      {activeTab === "overview" && (
        <OverviewTab
          overName={overName}
          onOverNameInput={(value: string): void => {
            setOverName(value);
            setOverviewDirty(true);
          }}
          overDescription={overDescription}
          onOverDescriptionInput={(value: string): void => {
            setOverDescription(value);
            setOverviewDirty(true);
          }}
          overGlobal={overGlobal}
          onOverGlobalChange={(checked: boolean): void => {
            setOverGlobal(checked);
            setOverviewDirty(true);
          }}
          overOverridable={overOverridable}
          onOverOverridableChange={(checked: boolean): void => {
            setOverOverridable(checked);
            setOverviewDirty(true);
          }}
          canManage={canManage}
          overviewDirty={overviewDirty}
          savingOverview={savingOverview}
          onSave={(): void => {
            void updateOverview();
          }}
          onCancel={reload}
        />
      )}

      {activeTab === "tags" && (
        <TagsTab
          tagSelectors={tagSelectors}
          matchingLogic={derived.matchingLogic}
          onMatchingLogicChange={(value): void => {
            void updateMatchingLogic(value);
          }}
          isVcsBacked={isVcsBacked}
          canManage={canManage}
          savingSelector={savingSelector}
          selectorKey={selectorKey}
          onSelectorKeyInput={setSelectorKey}
          selectorValue={selectorValue}
          onSelectorValueInput={setSelectorValue}
          selectorExclude={selectorExclude}
          onSelectorExcludeChange={setSelectorExclude}
          selectorError={selectorError}
          onAddSubmit={addTagSelector}
          onRemoveSelector={(selector: TagSelector): void => {
            void removeTagSelector(selector);
          }}
        />
      )}

      {activeTab === "policies" && hasSupportedPolicyEditor(policyKind) && (
        <PolicyMembers
          orgName={orgName}
          setId={setId}
          setName={policySet.attributes.name}
          kind={policyKind}
          isVcsBacked={isVcsBacked}
          canManage={canManage}
          allowsManaged={policySet.attributes["allows-managed-policies"]}
        />
      )}

      {activeTab === "attachments" && (
        <AttachmentsTab
          isGlobal={isGlobal}
          attachedWorkspaceIds={attachedWorkspaceIds}
          attachedExclusionIds={attachedExclusionIds}
          attachedProjectIds={attachedProjectIds}
          workspaces={workspaces}
          projects={projects}
          canManage={canManage}
          onManageWorkspaces={openWorkspacePicker}
          onManageProjects={openProjectPicker}
        />
      )}

      {activeTab === "parameters" && (
        <ParametersTab
          params={params}
          canManage={canManage}
          onAddParam={openCreateParam}
          onEditParam={openEditParam}
          onDeleteRequest={setParamToDelete}
        />
      )}

      {activeTab === "vcs" && (
        <VcsTab
          orgPath={orgPath}
          policySet={policySet}
          isVcsBacked={isVcsBacked}
          vcsRepoBranch={vcsRepoBranch}
          updatePatternsText={updatePatternsText}
        />
      )}

      <ParamDialog
        open={paramDialogOpen}
        onClose={(): void => {
          setParamDialogOpen(false);
        }}
        savingParam={savingParam}
        editingNull={editingParam === null}
        paramKey={paramKey}
        onParamKeyInput={setParamKey}
        paramValue={paramValue}
        onParamValueInput={setParamValue}
        paramHcl={paramHcl}
        onParamHclChange={setParamHcl}
        paramSensitive={paramSensitive}
        onParamSensitiveChange={setParamSensitive}
        paramFormError={paramFormError}
        onSubmit={submitParam}
      />

      <AttachDialog
        workspaceOpen={attachWorkspaceOpen}
        projectOpen={attachProjectOpen}
        onClose={handleCloseAttach}
        savingAttach={savingAttach}
        attachKind={attachKind}
        isGlobal={isGlobal}
        workspaces={workspaces}
        projects={projects}
        selectedWorkspaces={selectedWorkspaces}
        selectedProjects={selectedProjects}
        onToggle={handleAttachToggle}
        onSave={(): void => {
          void saveRelationTargets();
        }}
      />

      <ConfirmDialog
        open={paramToDelete !== null}
        onOpenChange={(dialogOpen: boolean): void => {
          if (!dialogOpen) setParamToDelete(null);
        }}
        title="Delete parameter"
        description={`Delete parameter "${paramToDelete?.attributes.key ?? ""}"?`}
        confirmText="Delete parameter"
        confirmVariant="destructive"
        onConfirm={async (): Promise<void> => {
          if (paramToDelete !== null) await deleteParam(paramToDelete);
        }}
      />
    </PageShell>
  );

  async function updateMatchingLogic(value: "any" | "all" | null): Promise<void> {
    if (!canManage) return;
    setSavingSelector(true);
    setSelectorError("");
    try {
      await fetchApi(`/api/v2/policy-sets/${encodeURIComponent(setId)}`, {
        method: "PATCH",
        body: JSON.stringify({ data: { type: "policy-sets", attributes: { "tag-selector-matching-logic": value } } }),
      });
      reload();
    } catch (err: unknown) {
      setSelectorError(err instanceof Error ? err.message : "Failed to update tag matching mode.");
    } finally {
      setSavingSelector(false);
    }
  }

  async function updateOverview(): Promise<void> {
    if (!canManage || policySet === null) return;
    setSavingOverview(true);
    try {
      // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
      const response = (await fetchApi(`/api/v2/policy-sets/${encodeURIComponent(setId)}`, {
        method: "PATCH",
        body: JSON.stringify({
          data: {
            type: "policy-sets",
            attributes: {
              name: overName.trim(),
              description: overDescription.trim() === "" ? null : overDescription.trim(),
              global: overGlobal,
              overridable: overOverridable,
            },
          },
        }),
      })) as { data: PolicySet };
      setPolicySet((prev): PolicySet | null =>
        prev === null ? prev : { ...prev, attributes: { ...prev.attributes, ...response.data.attributes } },
      );
      setOverviewDirty(false);
      toast.add({ title: "Policy set updated", type: "success" });
    } catch (err: unknown) {
      toast.add({ title: err instanceof Error ? err.message : "Failed to update policy set", type: "error" });
    } finally {
      setSavingOverview(false);
    }
  }

  function openCreateParam(): void {
    setEditingParam(null);
    setParamKey("");
    setParamValue("");
    setParamHcl(false);
    setParamSensitive(false);
    setParamFormError("");
    setParamDialogOpen(true);
  }

  function openEditParam(p: Param): void {
    setEditingParam(p);
    setParamKey(p.attributes.key);
    setParamValue(p.attributes.value ?? "");
    setParamHcl(p.attributes.hcl === true);
    setParamSensitive(p.attributes.sensitive === true);
    setParamFormError("");
    setParamDialogOpen(true);
  }

  async function submitParam(e: React.SyntheticEvent): Promise<void> {
    e.preventDefault();
    if (!canManage) return;
    setSavingParam(true);
    setParamFormError("");
    try {
      const attributes = { key: paramKey.trim(), value: paramValue, sensitive: paramSensitive, hcl: paramHcl };
      if (editingParam === null) {
        await fetchApi(`/api/v2/policy-sets/${encodeURIComponent(setId)}/parameters`, {
          method: "POST",
          body: JSON.stringify({ data: { type: "vars", attributes } }),
        });
        toast.add({ title: "Parameter created", type: "success" });
      } else {
        await fetchApi(
          `/api/v2/policy-sets/${encodeURIComponent(setId)}/parameters/${encodeURIComponent(editingParam.id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ data: { type: "vars", attributes } }),
          },
        );
        toast.add({ title: "Parameter updated", type: "success" });
      }
      setParamDialogOpen(false);
      reload();
    } catch (err: unknown) {
      setParamFormError(err instanceof Error ? err.message : "Failed to save parameter");
    } finally {
      setSavingParam(false);
    }
  }

  async function deleteParam(p: Param): Promise<void> {
    if (!canManage) return;
    try {
      await fetchApi(`/api/v2/policy-sets/${encodeURIComponent(setId)}/parameters/${encodeURIComponent(p.id)}`, {
        method: "DELETE",
      });
      setParams((prev): Param[] => prev.filter((x): boolean => x.id !== p.id));
      setParamToDelete(null);
      toast.add({ title: "Parameter deleted", type: "success" });
    } catch (err: unknown) {
      toast.add({ title: err instanceof Error ? err.message : "Failed to delete parameter", type: "error" });
      setParamToDelete(null);
    }
  }

  function openWorkspacePicker(): void {
    setAttachKind("workspaces");
    if (isGlobal) {
      setSelectedWorkspaces(new Set(attachedExclusionIds));
    } else {
      setSelectedWorkspaces(new Set(attachedWorkspaceIds));
    }
    setAttachWorkspaceOpen(true);
    setAttachProjectOpen(false);
  }

  function openProjectPicker(): void {
    setAttachKind("projects");
    setSelectedProjects(new Set(attachedProjectIds));
    setAttachProjectOpen(true);
    setAttachWorkspaceOpen(false);
  }
}
