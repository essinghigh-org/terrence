import { useEffect, useState } from "react";
import { Link2, Plus } from "lucide-react";
import { PageControls } from "@/components/PageControls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ErrorPanel } from "@/components/ui/error-panel";
import { Input } from "@/components/ui/input";
import { Select, SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { fetchApi } from "@/lib/api";
import { updateRelationship, usePolicyPage } from "./policy-api";

type Policy = Readonly<{
  id: string;
  attributes: Readonly<{
    name: string;
    kind?: string;
    description?: string | null;
    policy?: string;
    query?: string | null;
    "policy-set-count"?: number;
    "enforcement-level"?: string;
    "source-managed"?: boolean;
  }>;
  relationships?: Readonly<{ "policy-sets"?: Readonly<{ data: readonly Readonly<{ id: string }>[] }> }>;
}>;

type PolicyContext = Readonly<{
  orgName: string;
  setId: string;
  setName: string;
  kind: "sentinel" | "opa";
}>;

type MembersProps = PolicyContext &
  Readonly<{
    canManage: boolean;
    isVcsBacked: boolean;
    allowsManaged: boolean | undefined;
  }>;

type DialogActions = Readonly<{ onClose: () => void; onSaved: (message: string) => void }>;
type Action =
  | { type: "add" }
  | { type: "link" }
  | { type: "edit"; policy: Policy }
  | { type: "remove"; policy: Policy };

function policyPath(setId: string): string {
  return `/policy-sets/${encodeURIComponent(setId)}`;
}

function framework(kind: PolicyContext["kind"]): string {
  return kind === "opa" ? "OPA" : "Sentinel";
}

function memberships(policy: Policy): number {
  return policy.attributes["policy-set-count"] ?? policy.relationships?.["policy-sets"]?.data.length ?? 0;
}

function PolicyLabel({ policy }: Readonly<{ policy: Policy }>): React.JSX.Element {
  const count = memberships(policy);
  const level = policy.attributes["enforcement-level"];
  return (
    <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{policy.attributes.name}</span>
        {level !== undefined && <Badge variant="secondary">{level.replace("-", " ")}</Badge>}
        {count > 1 && <span className="text-xs text-muted-foreground">Used in {count} sets</span>}
      </span>
      {policy.attributes.description != null && policy.attributes.description !== "" && (
        <span className="mt-1 block text-pretty text-muted-foreground">{policy.attributes.description}</span>
      )}
    </span>
  );
}

function memberDescription(props: MembersProps): string {
  if (props.isVcsBacked) return "Edit these policies in the connected repository.";
  if (props.allowsManaged === false) return "This set uses a policy version. Update the source to change its policies.";
  return `${framework(props.kind)} rules for plans in this set’s scope.`;
}

export function PolicyMembers(props: MembersProps): React.JSX.Element {
  const { canManage, isVcsBacked, allowsManaged, setId } = props;
  const list = usePolicyPage<Policy>(`${policyPath(setId)}/policies`);
  const [action, setAction] = useState<Action | null>(null);
  const editable = canManage && !isVcsBacked && allowsManaged !== false;
  const close = (): void => {
    setAction(null);
  };
  const saved = (title: string): void => {
    close();
    list.reload();
    toast.add({ title, type: "success" });
  };

  return (
    <Card className="pb-0">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <CardTitle>
            Policies
            {!list.loading && list.error === "" && (
              <span className="ml-2 text-sm font-normal tabular-nums text-muted-foreground">{list.total}</span>
            )}
          </CardTitle>
          <CardDescription>{memberDescription(props)}</CardDescription>
        </div>
        {editable && (
          <div className="flex flex-wrap gap-2 @max-xs/card-header:w-full @max-xs/card-header:*:flex-1">
            {allowsManaged === true && (
              <Button
                variant="outline"
                onClick={(): void => {
                  setAction({ type: "link" });
                }}
              >
                <Link2 className="size-4" />
                Link existing
              </Button>
            )}
            <Button
              onClick={(): void => {
                setAction({ type: "add" });
              }}
            >
              <Plus className="size-4" />
              Add policy
            </Button>
          </div>
        )}
      </CardHeader>
      <CardContent className="p-0">
        {list.loading ? (
          <p role="status" className="border-t p-5 text-sm text-muted-foreground">
            Loading policies…
          </p>
        ) : list.error !== "" ? (
          <ErrorPanel title="Could not load policies" message={list.error} onRetry={list.reload} />
        ) : list.data.length === 0 ? (
          <p className="border-t p-6 text-center text-sm text-muted-foreground">No policies in this set.</p>
        ) : (
          <ul className="divide-y border-t">
            {list.data.map(
              (policy): React.JSX.Element => (
                <li
                  key={policy.id}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-5 py-4 [&>span]:basis-60"
                >
                  <PolicyLabel policy={policy} />
                  {editable && policy.attributes["source-managed"] !== true && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`Edit ${policy.attributes.name}`}
                        onClick={(): void => {
                          setAction({ type: "edit", policy });
                        }}
                      >
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove from set, ${policy.attributes.name}`}
                        onClick={(): void => {
                          setAction({ type: "remove", policy });
                        }}
                      >
                        Remove from set
                      </Button>
                    </div>
                  )}
                </li>
              ),
            )}
          </ul>
        )}
        <PageControls page={list.page} pages={list.pages} onPage={list.setPage} />
      </CardContent>
      {editable && action !== null && <MemberDialog context={props} action={action} onClose={close} onSaved={saved} />}
    </Card>
  );
}

function MemberDialog({
  context,
  action,
  ...actions
}: Readonly<{ context: PolicyContext; action: Action }> & DialogActions): React.JSX.Element {
  if (action.type === "link") return <LinkPolicies {...context} {...actions} />;
  if (action.type === "remove") return <RemovePolicy {...context} {...actions} policy={action.policy} />;
  return <PolicyEditor {...context} {...actions} policy={action.type === "edit" ? action.policy : null} />;
}

function RemovePolicy({
  setId,
  setName,
  policy,
  onClose,
  onSaved,
}: PolicyContext & DialogActions & Readonly<{ policy: Policy }>): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function remove(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await updateRelationship(`${policyPath(setId)}/relationships/policies`, "DELETE", "policies", [policy.id]);
      onSaved("Policy removed from set");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the policy.");
      setBusy(false);
    }
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={(open): void => {
        if (!open && !busy) onClose();
      }}
      title="Remove policy from set?"
      description={
        <span className="block [overflow-wrap:anywhere]">
          <strong>{setName}</strong> will stop checking <strong>{policy.attributes.name}</strong>. The policy stays in
          this organization and any other sets that use it.
          {error !== "" && (
            <span className="mt-2 block text-destructive" role="alert">
              {error}
            </span>
          )}
        </span>
      }
      confirmText="Remove from set"
      loading={busy}
      onConfirm={remove}
    />
  );
}

function canLink(policy: Policy, kind: PolicyContext["kind"], setId: string): boolean {
  return (
    policy.attributes.kind === kind &&
    policy.attributes["source-managed"] !== true &&
    policy.relationships?.["policy-sets"]?.data.some((set): boolean => set.id === setId) !== true
  );
}

function LinkPolicies({
  orgName,
  setName,
  setId,
  kind,
  onSaved,
  onClose,
}: PolicyContext & DialogActions): React.JSX.Element {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const filters = new URLSearchParams({ "filter[kind]": kind, "filter[available-for-policy-set]": setId });
  if (query !== "") filters.set("search[name]", query);
  const list = usePolicyPage<Policy>(
    `/organizations/${encodeURIComponent(orgName)}/policies?${filters.toString()}`,
    10,
  );
  const { setPage } = list;
  useEffect((): (() => void) | undefined => {
    if (query === search.trim()) return undefined;
    const timer = window.setTimeout((): void => {
      setPage(1);
      setQuery(search.trim());
    }, 200);
    return (): void => {
      window.clearTimeout(timer);
    };
  }, [query, search, setPage]);

  function toggle(id: string, checked: boolean): void {
    setSelected((current): ReadonlySet<string> => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function save(): Promise<void> {
    if (busy || selected.size === 0) return;
    setBusy(true);
    setError("");
    try {
      await updateRelationship(`${policyPath(setId)}/relationships/policies`, "POST", "policies", [...selected]);
      onSaved(selected.size === 1 ? "Policy linked" : `${selected.size} policies linked`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not link the selected policies.");
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open): void => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Link existing policies</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            Choose {framework(kind)} policies to check in <strong>{setName}</strong>. Changes to a linked policy affect
            every set that uses it.
          </DialogDescription>
        </DialogHeader>
        <Input
          type="search"
          aria-label="Search available policies"
          placeholder="Search by name"
          value={search}
          disabled={busy}
          onInput={(e): void => {
            setSearch(e.currentTarget.value);
          }}
        />
        <PolicyChoices
          policies={list.data.filter((policy): boolean => canLink(policy, kind, setId))}
          query={query}
          loading={list.loading || search.trim() !== query}
          error={list.error}
          retry={list.reload}
          selected={selected}
          toggle={toggle}
          busy={busy}
        />
        <PageControls page={list.page} pages={list.pages} onPage={list.setPage} disabled={busy} />
        {error !== "" && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter className="flex-wrap">
          {selected.size > 0 && (
            <Button
              variant="ghost"
              className="sm:mr-auto"
              disabled={busy}
              onClick={(): void => {
                setSelected(new Set());
              }}
            >
              Clear selection
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || selected.size === 0} onClick={save}>
            {busy ? "Linking…" : `Link ${selected.size} ${selected.size === 1 ? "policy" : "policies"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PolicyChoices({
  policies,
  query,
  loading,
  error,
  retry,
  selected,
  toggle,
  busy,
}: Readonly<{
  policies: readonly Policy[];
  query: string;
  loading: boolean;
  error: string;
  retry: () => void;
  selected: ReadonlySet<string>;
  toggle: (id: string, checked: boolean) => void;
  busy: boolean;
}>): React.JSX.Element {
  if (loading)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading policies…
      </p>
    );
  if (error !== "") return <ErrorPanel title="Could not load policies" message={error} onRetry={retry} />;
  if (policies.length === 0)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {query === "" ? "No more policies are available to link." : "No available policies match this name."}
      </p>
    );
  return (
    <ul className="max-h-[38dvh] divide-y overflow-y-auto rounded-md border">
      {policies.map(
        (policy): React.JSX.Element => (
          <li key={policy.id}>
            <label className="flex cursor-pointer items-center gap-3 p-3 hover:bg-muted/50">
              <Checkbox
                aria-label={policy.attributes.name}
                checked={selected.has(policy.id)}
                disabled={busy}
                onCheckedChange={(checked): void => {
                  toggle(policy.id, checked);
                }}
              />
              <PolicyLabel policy={policy} />
            </label>
          </li>
        ),
      )}
    </ul>
  );
}

function policyDefaults(
  policy: Policy | null,
  kind: PolicyContext["kind"],
): Readonly<{
  name: string;
  description: string;
  level: string;
  query: string;
  source: string;
}> {
  return {
    name: policy?.attributes.name ?? "",
    description: policy?.attributes.description ?? "",
    level: policy?.attributes["enforcement-level"] ?? (kind === "opa" ? "mandatory" : "soft-mandatory"),
    query: policy?.attributes.query ?? "data",
    source: policy?.attributes.policy ?? "",
  };
}

function policyInput(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

function PolicyEditor({
  setId,
  kind,
  policy,
  onSaved,
  onClose,
}: PolicyContext & DialogActions & Readonly<{ policy: Policy | null }>): React.JSX.Element {
  const defaults = policyDefaults(policy, kind);
  const [name, setName] = useState(defaults.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const count = policy === null ? 0 : memberships(policy);

  async function save(e: React.SyntheticEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (name.trim() === "" || busy) return;
    const form = new window.FormData(e.currentTarget);
    const description = policyInput(form, "description").trim();
    const query = policyInput(form, "query").trim();
    setBusy(true);
    setError("");
    const endpoint = policy === null ? `${policyPath(setId)}/policies` : `/policies/${encodeURIComponent(policy.id)}`;
    const attributes = {
      name: name.trim(),
      description: description === "" ? null : description,
      kind,
      "enforcement-level": policyInput(form, "enforcement"),
      policy: policyInput(form, "policy-code"),
      ...(kind === "opa" ? { query: query === "" ? "data" : query } : {}),
    };
    try {
      await fetchApi(endpoint, {
        method: policy === null ? "POST" : "PATCH",
        body: JSON.stringify({ data: { type: "policies", attributes } }),
      });
      onSaved(policy === null ? "Policy created" : "Policy updated");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save this policy.");
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open): void => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[720px]">
        <form onSubmit={save} className="min-w-0 space-y-4">
          <DialogHeader>
            <DialogTitle>{policy === null ? "Add policy" : "Edit policy"}</DialogTitle>
            <DialogDescription>
              {policy === null
                ? `Write a new ${framework(kind)} policy for this set.`
                : count > 1
                  ? `This policy is shared by ${count} sets. Saving updates all of them.`
                  : "Changes apply to every set that uses this policy."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="policy-name">
              Name
            </label>
            <Input
              id="policy-name"
              name="name"
              value={name}
              onInput={(e): void => {
                setName(e.currentTarget.value);
              }}
              placeholder="runtime_version"
              required
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="policy-description">
              Description
            </label>
            <Input
              id="policy-description"
              name="description"
              defaultValue={defaults.description}
              placeholder="Optional description"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="policy-enforcement">
              Enforcement level
            </label>
            <Select id="policy-enforcement" name="enforcement" defaultValue={defaults.level}>
              {kind === "opa" ? (
                <SelectItem value="mandatory">Mandatory</SelectItem>
              ) : (
                <>
                  <SelectItem value="hard-mandatory">Hard mandatory</SelectItem>
                  <SelectItem value="soft-mandatory">Soft mandatory</SelectItem>
                </>
              )}
              <SelectItem value="advisory">Advisory</SelectItem>
            </Select>
          </div>
          {kind === "opa" && (
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="policy-query">
                OPA query
              </label>
              <Input id="policy-query" name="query" defaultValue={defaults.query} placeholder="data" required />
            </div>
          )}
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="policy-code">
              Policy code ({kind === "opa" ? "Rego" : "Sentinel"})
            </label>
            <Textarea
              id="policy-code"
              name="policy-code"
              rows={12}
              spellCheck={false}
              defaultValue={defaults.source}
              placeholder={kind === "opa" ? "package terraform\n\ndefault allow := false" : "main = rule { true }"}
              className="bg-code-background font-mono text-xs leading-5 text-code-foreground"
            />
          </div>
          {error !== "" && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || name.trim() === ""}>
              {busy ? "Saving…" : saveLabel(policy, count)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function saveLabel(policy: Policy | null, count: number): string {
  if (policy === null) return "Create policy";
  return count > 1 ? "Save for all sets" : "Save changes";
}
