import { OpenTofuMark, TerraformMark } from "../components/brand/EngineMarks";
import { StrataLandscape } from "../components/brand/Terrence";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, BookOpen, Box, Building2, ListChecks, Plus, Search } from "lucide-react";
import { Link, useLocation, useNavigate, useOutletContext } from "react-router-dom";

import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/components/ui/toast";
import { fetchApi } from "@/lib/api";
import { fetchOrganizationDirectory, type Organization } from "@/lib/navigation-data";
import type { LayoutOutletContext } from "../components/Layout";
import { getLastOrganization } from "@/lib/lastOrganization";
import { TableSkeleton } from "@/components/ui/table-skeleton";
import { PageHeader, PageShell } from "@/components/PageHeader";
import { isString } from "../lib/type-guards";

type ServerCapabilities = Readonly<{ data?: { meta?: { version?: unknown } } }>;

const RESERVED_ORGANIZATION_NAMES = new Set(["account", "admin", "docs"]);

function WelcomeSection({ onCreate }: Readonly<{ onCreate: () => void }>): React.JSX.Element {
  return (
    <section className="overflow-hidden rounded-xl border bg-card shadow-xs">
      <div className="flex flex-col-reverse items-center justify-between gap-4 bg-[var(--brand-paper)] px-6 py-8 text-[color:var(--brand-ink)] sm:flex-row sm:gap-8 sm:p-12">
        <div className="max-w-md">
          <h1 className="strata-heading text-balance text-3xl sm:text-4xl">Welcome to Terrence</h1>
          <p className="mt-3 max-w-[44ch] text-pretty leading-relaxed opacity-85">
            Start with an organization to hold your workspaces. One is usually enough for a homelab.
          </p>
          <Button className="mt-6 w-full sm:w-auto" onClick={onCreate}>
            Create your organization
            <ArrowRight data-icon="inline-end" />
          </Button>
        </div>
        <StrataLandscape className="w-44 shrink-0 sm:w-52 lg:w-64" />
      </div>
      <div className="grid gap-6 border-t p-6 sm:grid-cols-2 sm:px-12 sm:py-8">
        <div>
          <h2 className="flex items-center gap-2 font-semibold">
            <Box className="size-4 text-primary" />
            Create a workspace
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            Keep each part of your lab in a separate workspace so you can change your network without touching your
            servers.
          </p>
        </div>
        <div>
          <h2 className="flex items-center gap-2 font-semibold">
            <ListChecks className="size-4 text-primary" />
            Review your first plan
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            Connect a repository or use the CLI. Check what Terraform or OpenTofu would change before you apply.
          </p>
        </div>
      </div>
    </section>
  );
}

function OrganizationTable({
  loading,
  loadError,
  organizations,
  onRetry,
}: Readonly<{
  loading: boolean;
  loadError: string;
  organizations: readonly Organization[];
  onRetry: () => void;
}>): React.JSX.Element {
  const [search, setSearch] = useState("");
  const visible = useMemo((): readonly Organization[] => {
    const needle = search.trim().toLowerCase();
    return needle === ""
      ? organizations
      : organizations.filter((org): boolean => org.attributes.name.toLowerCase().includes(needle));
  }, [organizations, search]);
  if (loading) return <TableSkeleton rows={3} cols={3} label="Loading organizations" />;
  if (loadError !== "" && organizations.length === 0) {
    return (
      <div className="rounded-xl border bg-card px-5 py-10 text-center">
        <p role="alert" className="font-semibold text-destructive">
          Could not load organizations
        </p>
        <p className="mt-1 text-sm text-muted-foreground">{loadError}</p>
        <Button className="mt-4" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
      <div className="flex items-center justify-between gap-3 p-4">
        <div className="relative w-full max-w-sm">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id="organization-search"
            name="organization-search"
            type="search"
            autoComplete="off"
            aria-label="Search organizations"
            className="pl-9"
            placeholder="Search organizations…"
            value={search}
            onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
              setSearch(event.currentTarget.value);
            }}
          />
        </div>
        <span role="status" className="sr-only text-sm tabular-nums text-muted-foreground sm:not-sr-only">
          {visible.length} {visible.length === 1 ? "organization" : "organizations"}
        </span>
      </div>
      {loadError !== "" && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 border-t bg-warning/10 px-4 py-2 text-sm text-warning-text"
        >
          <span>Organizations could not be refreshed. Showing the last loaded results.</span>
          <Button size="sm" variant="outline" onClick={onRetry}>
            Try again
          </Button>
        </div>
      )}
      {visible.length === 0 ? (
        <div className="border-t px-4 py-10 text-center">
          <p className="font-semibold">No organizations found</p>
          <Button
            variant="link"
            onClick={(): void => {
              setSearch("");
            }}
          >
            Clear search
          </Button>
        </div>
      ) : (
        <Table className="table-fixed border-t">
          <TableHeader>
            <TableRow>
              <TableHead>Organization</TableHead>
              <TableHead className="hidden sm:table-cell sm:w-48">Default engine</TableHead>
              <TableHead className="w-24">
                <span className="sr-only">Action</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map(({ id, attributes }): React.JSX.Element => {
              const to = `/app/${encodeURIComponent(attributes.name)}`;
              const tofu = attributes["default-iac-binary"] === "tofu";
              const engine = tofu ? "OpenTofu" : "Terraform";
              return (
                <TableRow key={id} className="group">
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent text-accent-foreground">
                        <Building2 className="size-[1.125rem]" />
                      </span>
                      <div className="min-w-0">
                        <Link
                          to={to}
                          className="block truncate font-semibold group-hover:text-primary hover:underline"
                          title={attributes.name}
                        >
                          {attributes.name}
                        </Link>
                        <span className="text-xs text-muted-foreground sm:hidden">{engine}</span>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    <span className="flex items-center gap-2 text-sm text-muted-foreground">
                      <span aria-hidden="true" className="size-4">
                        {tofu ? <OpenTofuMark /> : <TerraformMark />}
                      </span>
                      {engine}
                    </span>
                  </TableCell>
                  <TableCell className="text-right">
                    <Link
                      to={to}
                      className={buttonVariants({ variant: "ghost", size: "sm", className: "text-primary" })}
                    >
                      Open
                      <ArrowRight data-icon="inline-end" />
                    </Link>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

export function Dashboard(): React.JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();
  const { accountLoaded = true, onDirectory } = useOutletContext<LayoutOutletContext | null>() ?? {};
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [iacBinary, setIacBinary] = useState("terraform");
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState("");

  const loadOrganizations = useCallback(
    async (signal?: Readonly<AbortSignal>): Promise<void> => {
      setLoading(true);
      setLoadError("");
      try {
        const data = await fetchOrganizationDirectory(signal);
        if (signal?.aborted !== true) {
          onDirectory?.(data);
          setOrganizations(data);
        }
      } catch (error: unknown) {
        if (signal?.aborted !== true) {
          setLoadError(error instanceof Error ? error.message : "Could not load organizations");
        }
      } finally {
        if (signal?.aborted !== true) setLoading(false);
      }
    },
    [onDirectory],
  );

  useEffect((): (() => void) => {
    const controller = new AbortController();
    void loadOrganizations(controller.signal);
    return (): void => {
      controller.abort();
    };
  }, [loadOrganizations]);

  // Resume the last organization on a fresh page load (location.key ===
  // "default"), skipping redirect when the operator deliberately opened the
  // picker via the sidebar "Organizations" link or the home logo. The stored
  // org is only honored if it still exists.
  useEffect((): void => {
    if (!accountLoaded || loading || loadError !== "" || location.key !== "default") return;
    const lastOrg = getLastOrganization();
    if (lastOrg === "") {
      const onlyOrganization = organizations.length === 1 ? organizations[0] : undefined;
      if (onlyOrganization !== undefined) {
        void navigate(`/app/${encodeURIComponent(onlyOrganization.attributes.name)}`, { replace: true });
      }
      return;
    }
    if (organizations.some((organization): boolean => organization.attributes.name === lastOrg)) {
      void navigate(`/app/${encodeURIComponent(lastOrg)}`, { replace: true });
    }
  }, [accountLoaded, loading, loadError, location.key, organizations, navigate]);

  const openOrganization = (organizationName: string): void => {
    void navigate(`/app/${encodeURIComponent(organizationName)}`);
  };

  const createOrganization = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    const organizationName = name.trim();
    if (organizationName === "" || RESERVED_ORGANIZATION_NAMES.has(organizationName.toLowerCase())) return;
    if (saving) return;
    setCreateError("");
    setSaving(true);
    try {
      // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
      const response = (await fetchApi("/api/v2/organizations", {
        method: "POST",
        body: JSON.stringify({
          data: {
            type: "organizations",
            attributes: {
              name: organizationName,
              "default-iac-binary": iacBinary,
            },
          },
        }),
      })) as { data?: Organization };
      const createdName = response.data?.attributes.name ?? organizationName;
      setCreateOpen(false);
      setName("");
      toast.add({ title: "Organization created", type: "success" });
      openOrganization(createdName);
    } catch (error: unknown) {
      setCreateError(error instanceof Error ? error.message : "Could not create organization. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const reservedName = RESERVED_ORGANIZATION_NAMES.has(name.trim().toLowerCase());

  const [appVersion, setAppVersion] = useState("");
  useEffect((): (() => void) | undefined => {
    const controller = new AbortController();
    fetchApi<ServerCapabilities>("/capabilities", { signal: controller.signal })
      .then((response): void => {
        const version = response.data?.meta?.version;
        if (isString(version)) {
          const safe = version.replace(/[^A-Za-z0-9._-]/g, "");
          if (safe !== "") setAppVersion(safe);
        }
      })
      .catch((): void => {
        /* ignore */
      });
    return (): void => {
      controller.abort();
    };
  }, []);

  const firstRun = !loading && loadError === "" && organizations.length === 0;

  const startOrganization = (): void => {
    setCreateError("");
    setCreateOpen(true);
  };

  return (
    <PageShell className="max-w-4xl md:pt-8">
      {firstRun ? (
        <WelcomeSection onCreate={startOrganization} />
      ) : (
        <>
          <PageHeader
            title="Organizations"
            description="Choose an organization to open its workspaces."
            action={
              <Button onClick={startOrganization}>
                <Plus data-icon="inline-start" />
                New organization
              </Button>
            }
          />
          <OrganizationTable
            loading={loading}
            loadError={loadError}
            organizations={organizations}
            onRetry={(): void => {
              void loadOrganizations();
            }}
          />
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <Link to="/app/docs/quickstart" className="inline-flex items-center gap-2 hover:text-primary hover:underline">
          <BookOpen className="size-4" />
          Quick start guide
        </Link>
        {appVersion !== "" && <span className="text-xs">Terrence v{appVersion}</span>}
      </div>
      <Dialog
        open={createOpen}
        onOpenChange={(open): void => {
          if (!saving) setCreateOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create an organization</DialogTitle>
            <DialogDescription>
              Choose a name for the URL and a default engine for new workspaces. You can change the engine later.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={createOrganization}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="organization-name">Name</FieldLabel>
                <Input
                  id="organization-name"
                  name="organization-name"
                  autoFocus
                  autoComplete="off"
                  placeholder="homelab"
                  spellCheck={false}
                  value={name}
                  onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                    setName(event.currentTarget.value);
                  }}
                />
                {reservedName && (
                  <p role="alert" className="text-sm text-destructive">
                    This name is already used by Terrence. Choose a name other than account, admin, or docs.
                  </p>
                )}
              </Field>
              <Field>
                <FieldLabel htmlFor="organization-engine">Default engine</FieldLabel>
                <Select
                  id="organization-engine"
                  name="default-iac-binary"
                  value={iacBinary}
                  onValueChange={setIacBinary}
                >
                  <option value="tofu">OpenTofu</option>
                  <option value="terraform">Terraform</option>
                </Select>
              </Field>
            </FieldGroup>
            {createError !== "" && (
              <p role="alert" className="mt-4 text-sm text-destructive">
                {createError}
              </p>
            )}
            <DialogFooter className="mt-6">
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={(): void => {
                  setCreateOpen(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={name.trim() === "" || reservedName || saving}>
                {saving && <Spinner data-icon="inline-start" />}
                Create organization
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
