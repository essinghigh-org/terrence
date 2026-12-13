import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Database, Fingerprint, History, ShieldCheck, Users, type LucideIcon } from "lucide-react";
import { Card, CardContent, CardHeader } from "../../components/ui/card";
import { Callout } from "../../components/ui/callout";
import { ErrorPanel } from "../../components/ui/error-panel";
import { Spinner } from "../../components/ui/spinner";
import { fetchApi } from "../../lib/api";
import { formatDateTime } from "../../lib/utils";

type Overview = Readonly<{
  signIn: { local: boolean; saml: boolean; oidc: boolean; ldap: boolean; signup: boolean };
  accounts: { total: number; admins: number; suspended: number };
  sandbox: {
    enabled: boolean;
    available: boolean;
    reason: string | null;
    "extra-rw-allowed": boolean;
    "net-policy": "allow" | "deny" | "invalid";
  };
  database: {
    driver: "sqlite" | "postgres";
    sizeBytes: number;
    walSizeBytes: number | null;
    journalMode: string;
  } | null;
  events: { id: string; action: string; resource: string; createdAt: number }[];
}>;

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function OverviewCard({
  icon,
  title,
  to,
  action,
  children,
}: Readonly<{
  icon: LucideIcon;
  title: string;
  to?: string;
  action?: string;
  children: ReactNode;
}>): React.JSX.Element {
  const Icon = icon;
  return (
    <Card className="min-w-0 gap-2">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <Icon className="size-4.5 text-muted-foreground" aria-hidden="true" />
          {title}
        </h2>
        {to !== undefined && (
          <Link
            className="inline-flex min-h-8 items-center gap-1 rounded text-sm font-medium text-primary hover:underline"
            to={to}
          >
            {action}
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        )}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function Metric({
  label,
  tone = "",
  children,
}: Readonly<{
  label: string;
  tone?: string;
  children: ReactNode;
}>): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2.5 last:pb-0">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={`font-medium tabular-nums ${tone}`}>{children}</dd>
    </div>
  );
}

function Provider({ label, enabled }: Readonly<{ label: string; enabled: boolean }>): React.JSX.Element {
  return (
    <Metric label={label} tone={enabled ? "text-success-text" : "text-muted-foreground"}>
      {enabled ? "Enabled" : "Disabled"}
    </Metric>
  );
}

function ExecutionIsolation({ sandbox }: Readonly<{ sandbox: Overview["sandbox"] }>): React.JSX.Element {
  const policy = sandbox["net-policy"];
  return (
    <OverviewCard title="Execution isolation" icon={ShieldCheck} to="/app/admin/runs" action="Run queue">
      <dl className="divide-y">
        <Metric label="Sandbox required" tone={sandbox.enabled ? "" : "text-warning-text"}>
          {sandbox.enabled ? "Yes" : "No"}
        </Metric>
        <Metric label="Sandbox available" tone={sandbox.available ? "text-success-text" : "text-destructive"}>
          {sandbox.available ? "Available" : "Unavailable"}
        </Metric>
        <Metric label="Run network policy" tone={policy === "invalid" ? "text-destructive" : ""}>
          {policy === "deny" ? "Deny (TCP bind/connect only)" : policy === "invalid" ? "Invalid" : "Allow"}
        </Metric>
      </dl>
      {sandbox.reason !== null && <p className="mt-3 break-words text-sm text-muted-foreground">{sandbox.reason}</p>}
      {sandbox["extra-rw-allowed"] && (
        <Callout tone="warning" className="mt-3">
          Runs can write to additional paths. Review{" "}
          <code className="break-all">TERRENCE_SANDBOX_EXTRA_RW_ALLOWED</code>.
        </Callout>
      )}
    </OverviewCard>
  );
}

function OverviewContent({ summary }: Readonly<{ summary: Overview }>): React.JSX.Element {
  const { signIn, accounts, database, sandbox, events } = summary;
  return (
    <div className="@container space-y-5">
      <div className="grid gap-5 @2xl:grid-cols-2">
        <OverviewCard title="Account safeguards" icon={Users} to="/app/admin/users" action="Manage users">
          <dl className="divide-y">
            <Metric label="Accounts">{accounts.total}</Metric>
            <Metric label="Site administrators">{accounts.admins}</Metric>
            <Metric label="Suspended users">{accounts.suspended}</Metric>
            <Metric label="Local account signup" tone={signIn.signup ? "text-warning-text" : ""}>
              {signIn.signup ? "Enabled" : "Disabled"}
            </Metric>
          </dl>
        </OverviewCard>
        <OverviewCard title="Identity providers" icon={Fingerprint} to="/app/admin/auth" action="Configure">
          <dl className="divide-y">
            <Provider label="Local password" enabled={signIn.local} />
            <Provider label="SAML SSO" enabled={signIn.saml} />
            <Provider label="OpenID Connect" enabled={signIn.oidc} />
            <Provider label="LDAP" enabled={signIn.ldap} />
          </dl>
        </OverviewCard>
        <ExecutionIsolation sandbox={sandbox} />
        <OverviewCard title="Database storage" icon={Database} to="/app/admin/operations" action="Operations">
          {database === null ? (
            <p className="py-3 text-muted-foreground">Storage metrics are unavailable. Refresh to try again.</p>
          ) : (
            <dl className="divide-y">
              <Metric label={database.driver === "postgres" ? "PostgreSQL database" : "Total on disk"}>
                {formatBytes(database.sizeBytes + (database.walSizeBytes ?? 0))}
              </Metric>
              {database.driver === "sqlite" && (
                <>
                  <Metric label="SQLite database file">{formatBytes(database.sizeBytes)}</Metric>
                  <Metric label="WAL sidecar">{formatBytes(database.walSizeBytes)}</Metric>
                </>
              )}
              <Metric label="Journal mode">{database.journalMode.toUpperCase()}</Metric>
            </dl>
          )}
        </OverviewCard>
      </div>
      <OverviewCard title="Latest audit events" icon={History} action="Open audit log" to="/app/admin/audit">
        {events.length === 0 ? (
          <p className="py-3 text-muted-foreground">No recent events returned</p>
        ) : (
          <ol className="divide-y">
            {events.map(
              (event): React.JSX.Element => (
                <li
                  key={event.id}
                  className="grid gap-x-5 gap-y-1 py-3 last:pb-0 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
                >
                  <span className="break-words font-medium">{event.action}</span>
                  <span className="break-words text-muted-foreground">{event.resource}</span>
                  <span className="tabular-nums text-muted-foreground">{formatDateTime(event.createdAt)}</span>
                </li>
              ),
            )}
          </ol>
        )}
      </OverviewCard>
    </div>
  );
}

export function SecurityOverview({ onRetry }: Readonly<{ onRetry: () => void }>): React.JSX.Element {
  const [summary, setSummary] = useState<Overview | null>(null);
  const [error, setError] = useState<Error | null>(null);
  useEffect((): (() => void) => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchApi<{ data: Overview }>("/api/v2/admin/overview", { signal })
      .then(({ data }): void => {
        if (!signal.aborted) setSummary(data);
      })
      .catch((cause: unknown): void => {
        if (!signal.aborted) setError(cause instanceof Error ? cause : new Error("Please try again."));
      });
    return (): void => {
      controller.abort();
    };
  }, []);
  if (error !== null) return <ErrorPanel title="Could not load the site overview" error={error} onRetry={onRetry} />;
  if (summary === null)
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner /> Loading site overview…
      </p>
    );
  return <OverviewContent summary={summary} />;
}
