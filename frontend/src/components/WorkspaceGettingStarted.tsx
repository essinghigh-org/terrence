import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, CircleAlert, CircleHelp, Copy, LoaderCircle } from "lucide-react";
import { Button, buttonVariants } from "./ui/button";
import { Disclosure } from "./ui/disclosure";
import { toast } from "./ui/toast";
import { copyTextToClipboard } from "../lib/utils";
import { fetchApi } from "../lib/api";
import { isRecord, isString } from "../lib/type-guards";

type Setup = Readonly<{
  workspaceId?: string;
  orgName: string;
  workspaceName: string;
  engine: string;
  source?: string | undefined;
  executionMode?: string | undefined;
  agentPoolConfigured?: boolean | undefined;
  hasRepository: boolean;
  localExecution: boolean;
  canQueueRun: boolean;
  canUpdate: boolean;
  canReadVariable: boolean;
  locked?: boolean;
}>;

type Check = Readonly<{
  id: string;
  status: string;
  detail: string;
  fix?: string;
}>;

type Assessment = Readonly<{
  status: "ready" | "blocked" | "unknown";
  checks: readonly Check[];
  canRunAnyway: boolean;
}>;

type AssessmentState =
  | Readonly<{ status: "idle" | "checking" }>
  | Readonly<{ status: "error"; message: string }>
  | Assessment;

function parseAssessment(response: unknown): Assessment {
  const data = isRecord(response) ? response["data"] : null;
  const attrs = isRecord(data) ? data["attributes"] : null;
  const status = isRecord(attrs) ? attrs["status"] : undefined;
  if (
    !isRecord(attrs) ||
    !Array.isArray(attrs["checks"]) ||
    (status !== "ready" && status !== "blocked" && status !== "unknown")
  ) {
    throw new Error("The server did not return a readiness assessment.");
  }
  const checks = attrs["checks"].map((value): Check => {
    if (!isRecord(value) || !isString(value["id"]) || !isString(value["status"]) || !isString(value["detail"])) {
      throw new Error("The server returned an incomplete readiness check.");
    }
    return {
      id: value["id"],
      status: value["status"],
      detail: value["detail"],
      ...(isString(value["fix"]) && { fix: value["fix"] }),
    };
  });
  return { status, checks, canRunAnyway: attrs["can-run-anyway"] === true };
}

const CHECK_NAMES = new Map(
  Object.entries({
    configuration: "Configuration source",
    inputs: "Required inputs",
    engine: "Execution engine",
    "execution-target": "Execution target",
    health: "Server health",
    sandbox: "Run sandbox",
    storage: "State storage",
    "vcs-integration": "Version control",
    "workload-identity": "Workload identity",
  }),
);

function checkPassed(check: Check): boolean {
  return ["configured", "reachable", "usable"].includes(check.status);
}

function CheckResult({ check }: Readonly<{ check: Check }>): React.JSX.Element {
  const passed = checkPassed(check);
  const failed = check.status === "failed";
  return (
    <li className="flex items-start gap-2 py-3">
      {passed ? (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
      ) : failed ? (
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden="true" />
      ) : (
        <CircleHelp className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span className="text-sm font-medium">{CHECK_NAMES.get(check.id) ?? check.id}</span>
          <span className="text-xs font-medium capitalize text-muted-foreground">{check.status}</span>
        </div>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{check.detail}</p>
        {check.fix !== undefined && <p className="mt-1 text-sm">{check.fix}</p>}
      </div>
    </li>
  );
}

function CheckResults({
  assessment,
  runPath,
}: Readonly<{ assessment: Assessment; runPath: string | null }>): React.JSX.Element {
  const passed = assessment.checks.filter(checkPassed);
  const review = assessment.checks.filter((check): boolean => !checkPassed(check));
  const status =
    assessment.status === "ready"
      ? "Checks passed"
      : assessment.status === "blocked"
        ? "Resolve these issues before planning"
        : "Some checks need review";
  return (
    <div className="mt-3 space-y-3">
      <p role="status" className="text-sm font-medium">
        {status}
      </p>
      {review.length > 0 && (
        <ul aria-label="Checks to review" className="divide-y">
          {review.map(
            (check): React.JSX.Element => (
              <CheckResult key={check.id} check={check} />
            ),
          )}
        </ul>
      )}
      {passed.length > 0 && (
        <Disclosure label="Passed checks" meta={passed.length}>
          <ul className="divide-y px-4">
            {passed.map(
              (check): React.JSX.Element => (
                <CheckResult key={check.id} check={check} />
              ),
            )}
          </ul>
        </Disclosure>
      )}
      {assessment.canRunAnyway && assessment.status === "unknown" && runPath !== null && (
        <Link className={buttonVariants({ variant: "outline", size: "sm" })} to={runPath}>
          Run anyway
        </Link>
      )}
    </div>
  );
}

/** The server checks effective inputs and the actual execution target. Never
 * request variable values or assume that an empty variable list blocks a plan. */
function Readiness({
  workspaceId,
  runPath,
}: Readonly<{ workspaceId: string; runPath: string | null }>): React.JSX.Element {
  const [state, setState] = useState<AssessmentState>({ status: "idle" });
  const checking = state.status === "checking";
  useEffect((): (() => void) | undefined => {
    if (!checking) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchApi(`/workspaces/${encodeURIComponent(workspaceId)}/actions/preflight`, {
      method: "POST",
      body: JSON.stringify({ data: { type: "preflight-assessments", attributes: {} } }),
      signal,
    })
      .then(parseAssessment)
      .then((result): void => {
        if (!signal.aborted) setState(result);
      })
      .catch((error: unknown): void => {
        if (!signal.aborted)
          setState({
            status: "error",
            message: error instanceof Error ? error.message : "Could not check run readiness.",
          });
      });
    return (): void => {
      controller.abort();
    };
  }, [checking, workspaceId]);

  return (
    <section aria-labelledby="workspace-readiness-heading" className="border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-40 flex-1">
          <h3 id="workspace-readiness-heading" className="text-sm font-semibold">
            Workspace readiness
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Check the configuration, inputs, engine and storage without starting a run.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={checking}
          aria-busy={checking}
          onClick={(): void => {
            setState({ status: "checking" });
          }}
        >
          {checking && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
          {checking ? "Checking…" : "Run preflight"}
        </Button>
      </div>
      {state.status === "error" && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {state.message}
        </p>
      )}
      {"checks" in state && <CheckResults assessment={state} runPath={runPath} />}
    </section>
  );
}

function CliSetupGuide({ setup }: Readonly<{ setup: Setup }>): React.JSX.Element {
  const cli = setup.engine === "tofu" ? "tofu" : "terraform";
  const hostname = window.location.host;
  const configuration = `terraform {
  backend "remote" {
    hostname     = ${JSON.stringify(hostname)}
    organization = ${JSON.stringify(setup.orgName)}
    workspaces {
      name = ${JSON.stringify(setup.workspaceName)}
    }
  }
}`;
  const copy = (): void => {
    void copyTextToClipboard(configuration).then((copied): void => {
      toast.add({
        title: copied ? "Backend configuration copied" : "Could not copy. Select and copy the configuration below.",
        type: copied ? "success" : "error",
      });
    });
  };

  return (
    <Disclosure label={`Connect with ${cli === "tofu" ? "OpenTofu" : "Terraform"} CLI`} bodyClassName="space-y-4 p-4">
      {window.location.protocol !== "https:" && (
        <p className="text-sm leading-relaxed text-warning-text">
          CLI login requires HTTPS.{" "}
          <Link className="underline underline-offset-4" to="/app/docs/reverse-proxy">
            Set up HTTPS
          </Link>{" "}
          and open Terrence at that address before copying the settings.
        </p>
      )}
      <div>
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-medium">1. Replace the existing backend or cloud block</p>
          <Button size="icon-sm" variant="ghost" aria-label="Copy backend configuration" onClick={copy}>
            <Copy aria-hidden="true" />
          </Button>
        </div>
        <pre className="mt-2 overflow-x-auto rounded-lg bg-code-background p-4 text-xs leading-relaxed text-code-foreground">
          <code>{configuration}</code>
        </pre>
      </div>
      <div>
        <p className="text-sm font-medium">2. Run these commands in your code directory</p>
        <pre className="mt-2 overflow-x-auto rounded-lg bg-code-background p-4 text-xs leading-relaxed text-code-foreground">
          <code>{`${cli} login ${hostname}\n${cli} init\n${cli} plan`}</code>
        </pre>
        <p className="mt-2 text-xs text-muted-foreground">
          {setup.localExecution
            ? "Plans execute on your computer. Terrence stores the state."
            : "The run appears here when the CLI uploads your configuration."}
        </p>
      </div>
    </Disclosure>
  );
}

function intro(setup: Setup): string {
  if (setup.localExecution) return "Connect your CLI to store state in Terrence while running plans on your computer.";
  if (setup.hasRepository)
    return "Your repository is connected. Add any required variables, then preview the changes in your code.";
  if (setup.source === "local")
    return "Check the configuration directory on your Terrence server and add any variables your code needs.";
  return "Connect a repository or upload your configuration from the CLI. The first plan will show what would change.";
}

function QuickActions({
  path,
  setup,
  runPath,
}: Readonly<{ path: string; setup: Setup; runPath: string | null }>): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {runPath !== null && (
        <Link className={buttonVariants({ size: "sm" })} to={runPath}>
          Start first plan
        </Link>
      )}
      {!setup.hasRepository && setup.canUpdate && (
        <Link className={buttonVariants({ variant: "outline", size: "sm" })} to={`${path}/settings/version-control`}>
          Connect a Git repository
        </Link>
      )}
      {setup.canReadVariable && (
        <Link className={buttonVariants({ variant: "outline", size: "sm" })} to={`${path}/variables`}>
          Configure variables
        </Link>
      )}
      <Link className="text-sm font-medium text-primary hover:underline" to="/app/docs/quickstart">
        Quick start guide
      </Link>
    </div>
  );
}

export function WorkspaceGettingStarted(setup: Setup): React.JSX.Element {
  const path = `/app/${encodeURIComponent(setup.orgName)}/workspaces/${encodeURIComponent(setup.workspaceName)}`;
  const usesServerCode = !setup.localExecution && (setup.hasRepository || setup.source === "local");
  const needsPool = setup.executionMode === "agent" && setup.agentPoolConfigured === false;
  const runPath =
    usesServerCode && setup.canQueueRun && setup.locked !== true && !needsPool ? `${path}/runs?new-run=true` : null;
  return (
    <div className="min-w-0 space-y-4">
      <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">{intro(setup)}</p>
      {!setup.canQueueRun && !setup.localExecution && (
        <p className="text-sm text-warning-text">Ask a workspace administrator for permission to queue plans.</p>
      )}
      {needsPool && (
        <p className="text-sm text-warning-text">
          Assign an agent pool before starting a run.{" "}
          {setup.canUpdate && (
            <Link className="underline underline-offset-4" to={`${path}/settings`}>
              Review execution settings
            </Link>
          )}
        </p>
      )}
      {!usesServerCode && <CliSetupGuide setup={setup} />}
      <QuickActions path={path} setup={setup} runPath={runPath} />
      {setup.workspaceId !== undefined && (
        <Readiness key={setup.workspaceId} workspaceId={setup.workspaceId} runPath={runPath} />
      )}
    </div>
  );
}
