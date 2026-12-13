import { EmptyState } from "../components/EmptyState";
import { useState } from "react";
import { useOrganizationPermissions } from "@/hooks/useOrganizationPermissions";
import { useNavigationSession } from "@/lib/navigation-data";
import { Link, useParams } from "react-router-dom";
import { fetchApi } from "../lib/api";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { Card, CardContent } from "../components/ui/card";
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from "../components/ui/table";
import { TableSkeleton } from "@/components/ui/table-skeleton";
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
import { HelpTooltip } from "@/components/ui/help-tooltip";
import { Checkbox } from "../components/ui/checkbox";
import { Select, SelectItem } from "../components/ui/select";
import { ShieldCheck, Plus, Trash2 } from "lucide-react";
import { PageControls } from "@/components/PageControls";
import { usePolicyPage } from "./policy-api";
import { PageHeader, PageShell } from "../components/PageHeader";

type PolicySet = {
  id: string;
  attributes: {
    name: string;
    description?: string | null;
    kind?: string;
    global?: boolean;
    overridable?: boolean;
    "policy-count"?: number;
  };
  relationships?: {
    policies?: { data?: { id: string; type: string }[] };
    workspaces?: { data?: { id: string; type: string }[] };
    projects?: { data?: { id: string; type: string }[] };
    stacks?: { data?: { id: string }[] };
    "workspace-exclusions"?: { data?: { id: string }[] };
    "stack-exclusions"?: { data?: { id: string }[] };
  };
};

export function PolicySets(): React.JSX.Element {
  const { orgName = "" } = useParams<{ orgName: string }>();
  const session = useNavigationSession();
  const [retry, setRetry] = useState(0);
  return (
    <OrganizationPolicySets
      key={JSON.stringify([orgName, session, retry])}
      orgName={orgName}
      retryAccess={(): void => {
        setRetry((n): number => n + 1);
      }}
    />
  );
}

function policyTargets({ attributes, relationships }: Readonly<PolicySet>): string {
  const global = attributes.global === true;
  const labels = global
    ? ([
        ["workspace-exclusions", "workspace exclusion"],
        ["stack-exclusions", "stack exclusion"],
      ] as const)
    : ([
        ["projects", "project"],
        ["workspaces", "workspace"],
        ["stacks", "stack"],
      ] as const);
  const summary = labels.flatMap(([key, label]): string[] => {
    const count = relationships?.[key]?.data?.length ?? 0;
    return count === 0 ? [] : [`${count} ${label}${count === 1 ? "" : "s"}`];
  });
  return summary.length > 0 ? summary.join(" · ") : global ? "All" : "—";
}

function usePolicySets(
  orgName: string,
  retryAccess: () => void,
): ReturnType<typeof usePolicyPage<PolicySet>> & Readonly<{ canManage: boolean; setFailure: (error: string) => void }> {
  const [failure, setFailure] = useState<string | null>(null);
  const access = useOrganizationPermissions(orgName);
  const canManage = access.has("can-manage-policies");
  const canRead = canManage || access.has("can-read-policies");
  const list = usePolicyPage<PolicySet>(canRead ? `/organizations/${encodeURIComponent(orgName)}/policy-sets` : null);
  const denied = access.loaded && !canRead;
  return {
    ...list,
    error:
      access.error ??
      (denied ? "You do not have permission to view policy sets for this organization." : (failure ?? list.error)),
    loading: (!access.loaded && access.error === null) || list.loading,
    canManage,
    setFailure,
    reload: (): void => {
      if (!canRead) retryAccess();
      else {
        setFailure(null);
        list.reload();
      }
    },
  };
}

function OrganizationPolicySets({
  orgName,
  retryAccess,
}: Readonly<{ orgName: string; retryAccess: () => void }>): React.JSX.Element {
  const orgPath = `/app/${encodeURIComponent(orgName)}`;
  const organization = `/organizations/${encodeURIComponent(orgName)}`;
  const list = usePolicySets(orgName, retryAccess);
  const { canManage, error, loading, data: policySets, setFailure } = list;
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState("sentinel");
  const [global, setGlobal] = useState(false);
  const [overridable, setOverridable] = useState(false);

  const [setToDelete, setSetToDelete] = useState<PolicySet | null>(null);
  const [deleting, setDeleting] = useState(false);

  const handleCreate = async (e: React.SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (!canManage || creating) return;
    setCreating(true);
    setFormError("");
    try {
      await fetchApi(`${organization}/policy-sets`, {
        method: "POST",
        body: JSON.stringify({
          data: {
            type: "policy-sets",
            attributes: {
              name: name.trim(),
              description: description.trim() === "" ? null : description.trim(),
              kind,
              global,
              overridable,
            },
          },
        }),
      });
      list.reload();
      setCreateDialogOpen(false);
      setName("");
      setDescription("");
      setGlobal(false);
      setOverridable(false);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Failed to create policy set");
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (policySet: PolicySet): Promise<void> => {
    if (!canManage || deleting) return;
    setDeleting(true);
    try {
      await fetchApi(`/policy-sets/${encodeURIComponent(policySet.id)}`, { method: "DELETE" });
      list.reload();
    } catch (err: unknown) {
      setFailure(err instanceof Error ? err.message : "Failed to delete policy set");
    } finally {
      setDeleting(false);
      setSetToDelete(null);
    }
  };

  const detailPath = (id: string): string => `${orgPath}/settings/policy-sets/${encodeURIComponent(id)}`;
  const policyCount = (policySet: PolicySet): number =>
    policySet.attributes["policy-count"] ?? policySet.relationships?.policies?.data?.length ?? 0;

  return (
    <PageShell>
      <PageHeader
        breadcrumbs={[
          { label: orgName, to: `${orgPath}/workspaces` },
          { label: "Settings", to: `${orgPath}/settings` },
          { label: "Policy sets" },
        ]}
        title={
          <span className="flex items-center gap-2">
            Policy sets
            <HelpTooltip content="A set groups policies that share a framework and scope." />
          </span>
        }
        description="Check plans before apply. For example, require every new resource to carry an owner tag."
        action={
          canManage ? (
            <Button
              onClick={(): void => {
                setCreateDialogOpen(true);
              }}
            >
              <Plus className="mr-1.5 size-4" /> Create policy set
            </Button>
          ) : undefined
        }
      />

      {error !== "" && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-destructive/15 p-4 text-sm font-medium text-destructive"
        >
          <span>{error}</span>
          <Button type="button" size="sm" variant="outline" onClick={list.reload}>
            Try again
          </Button>
        </div>
      )}

      <Card className="gap-0 py-0">
        <CardContent className="@container/policy-sets p-0">
          <Table className="table-fixed @max-3xl/policy-sets:block">
            <TableHeader className="@max-3xl/policy-sets:sr-only">
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead className="w-28">Framework</TableHead>
                <TableHead className="w-24">Scope</TableHead>
                <TableHead className="w-20">Policies</TableHead>
                <TableHead className="w-1/5">Targets</TableHead>
                {canManage && <TableHead className="w-28 text-right">Actions</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody className="@max-3xl/policy-sets:block">
              {loading ? (
                <TableRow>
                  <TableCell colSpan={6} className="p-0">
                    <TableSkeleton rows={3} cols={6} />
                  </TableCell>
                </TableRow>
              ) : policySets.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="h-32 text-center text-muted-foreground">
                    <EmptyState
                      compact
                      title={error === "" ? "No policy sets yet" : "Policy sets unavailable"}
                      description={
                        error === ""
                          ? "Group Sentinel or OPA policies into a set, then choose which workspaces they protect."
                          : "Use Try again above to reload policy sets."
                      }
                      docsHref="/app/docs/policies"
                    />
                  </TableCell>
                </TableRow>
              ) : (
                policySets.map(
                  (policySet): React.JSX.Element => (
                    <TableRow
                      key={policySet.id}
                      className="@max-3xl/policy-sets:flex @max-3xl/policy-sets:flex-wrap @max-3xl/policy-sets:items-center @max-3xl/policy-sets:gap-2 @max-3xl/policy-sets:p-4 @max-3xl/policy-sets:*:p-0"
                    >
                      <TableCell className="min-w-0 whitespace-normal [overflow-wrap:anywhere] @max-3xl/policy-sets:w-full">
                        <Link to={detailPath(policySet.id)} className="font-semibold hover:underline">
                          <div className="flex items-center gap-2">
                            <ShieldCheck className="size-4 shrink-0 text-primary" />
                            {policySet.attributes.name}
                          </div>
                        </Link>
                        {policySet.attributes.description != null && policySet.attributes.description !== "" && (
                          <div className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                            {policySet.attributes.description}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{(policySet.attributes.kind ?? "sentinel").toUpperCase()}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant={policySet.attributes.global === true ? "default" : "secondary"}>
                          {policySet.attributes.global === true ? "Global" : "Targeted"}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-sm">
                        {policyCount(policySet)}
                        <span className="@3xl/policy-sets:hidden">
                          {" "}
                          {policyCount(policySet) === 1 ? "policy" : "policies"}
                        </span>
                      </TableCell>
                      <TableCell className="text-sm whitespace-normal text-muted-foreground @max-3xl/policy-sets:w-full">
                        {policyTargets(policySet)}
                      </TableCell>
                      {canManage && (
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive"
                            aria-label={`Delete ${policySet.attributes.name}`}
                            onClick={(): void => {
                              setSetToDelete(policySet);
                            }}
                          >
                            <Trash2 className="size-3.5 mr-1" /> Delete
                          </Button>
                        </TableCell>
                      )}
                    </TableRow>
                  ),
                )
              )}
            </TableBody>
          </Table>
        </CardContent>
        <PageControls page={list.page} pages={list.pages} onPage={list.setPage} />
      </Card>

      <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <DialogContent className="sm:max-w-[520px]">
          <form onSubmit={handleCreate} noValidate>
            <DialogHeader>
              <DialogTitle>Create policy set</DialogTitle>
              <DialogDescription>Group Sentinel or OPA policies for projects and workspaces.</DialogDescription>
            </DialogHeader>
            {formError !== "" && (
              <div role="alert" className="rounded bg-destructive/15 p-3 text-xs font-medium text-destructive">
                {formError}
              </div>
            )}
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <label htmlFor="policy-set-name" className="text-sm font-medium">
                  Name
                </label>
                <Input
                  id="policy-set-name"
                  name="policy-set-name"
                  autoComplete="off"
                  spellCheck={false}
                  value={name}
                  onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                    setName(event.currentTarget.value);
                  }}
                  placeholder="e.g. security-baseline"
                  required
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="policy-set-description" className="text-sm font-medium">
                  Description <span className="font-normal text-muted-foreground">(Optional)</span>
                </label>
                <Textarea
                  id="policy-set-description"
                  name="policy-set-description"
                  autoComplete="off"
                  spellCheck={false}
                  rows={3}
                  value={description}
                  onInput={(event: React.SyntheticEvent<HTMLTextAreaElement>): void => {
                    setDescription(event.currentTarget.value);
                  }}
                  placeholder="What does this set enforce?"
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="policy-set-kind" className="text-sm font-medium">
                  Framework
                </label>
                <Select id="policy-set-kind" name="policy-set-kind" value={kind} onValueChange={setKind}>
                  <SelectItem value="sentinel">Sentinel</SelectItem>
                  <SelectItem value="opa">Open Policy Agent (OPA)</SelectItem>
                </Select>
              </div>
              <div className="flex flex-col gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={global}
                    onCheckedChange={(checked: boolean | "indeterminate"): void => {
                      setGlobal(checked === true);
                    }}
                  />
                  <span>
                    Apply to all workspaces <span className="text-xs text-muted-foreground">(Global policy set)</span>
                  </span>
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={overridable}
                    onCheckedChange={(checked: boolean | "indeterminate"): void => {
                      setOverridable(checked === true);
                    }}
                  />
                  <span>Allow authorized users to override mandatory policy denials</span>
                </label>
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={(): void => {
                  setCreateDialogOpen(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={creating || name.trim() === ""}>
                {creating && <Spinner data-icon="inline-start" className="size-4" />}
                {creating ? "Creating policy set…" : "Create policy set"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={setToDelete !== null}
        onOpenChange={(open): void => {
          if (!open) setSetToDelete(null);
        }}
        title="Delete policy set"
        description={
          <>
            Delete <strong className="text-foreground [overflow-wrap:anywhere]">{setToDelete?.attributes.name}</strong>?
            This stops all checks from this set and removes its parameters and versions. Policies created in Terrence
            stay in the organization. Other sets keep their policies.
          </>
        }
        confirmText="Delete policy set"
        confirmVariant="destructive"
        requireText={setToDelete?.attributes.name}
        loading={deleting}
        onConfirm={async (): Promise<void> => {
          if (setToDelete !== null) {
            await handleDelete(setToDelete);
          }
        }}
      />
    </PageShell>
  );
}
