import { useEffect, useState, type JSX } from "react";
import { fetchApi, getAuthToken } from "@/lib/api";
import { safeHttpUrl } from "@/lib/safe-url";
import { isString } from "@/lib/type-guards";

type RunSandboxStatus = Readonly<{
  enabled?: boolean;
  available?: boolean;
  reason?: string | null;
  docs?: string;
}>;

type Metadata = Readonly<{ data?: { attributes?: { "run-sandbox"?: RunSandboxStatus } } }>;

/**
 * SessionLayout owns the lifetime of this warning. A new login remounts it,
 * while navigating between workspaces keeps the same instance. Failure to
 * inspect the host must never block navigation or imply sandbox availability.
 */
export function RunSandboxGate(): JSX.Element | null {
  const [status, setStatus] = useState<RunSandboxStatus>();

  useEffect((): (() => void) | undefined => {
    const token = getAuthToken();
    if (token === null || token === "") return undefined;

    const controller = new AbortController();
    void fetchApi<Metadata>("/meta", { signal: controller.signal })
      .then((result): void => {
        if (!controller.signal.aborted) setStatus(result.data?.attributes?.["run-sandbox"]);
      })
      .catch((): void => {
        // Older servers may not expose metadata. Only warn on a confirmed failure.
      });
    return (): void => {
      controller.abort();
    };
  }, []);

  if (status?.enabled !== true || status.available !== false) return null;
  const docsUrl = safeHttpUrl(status.docs);
  return (
    <div role="alert" className="shrink-0 border-b border-warning/40 bg-warning/10 px-4 py-2 text-sm text-warning-text">
      <strong>Run sandbox unavailable.</strong> Remote runs cannot start.{" "}
      {isString(status.reason) && status.reason !== ""
        ? status.reason
        : "Check Landlock support on the execution host."}
      {docsUrl !== null && (
        <a className="ml-2 font-medium underline underline-offset-2" href={docsUrl} target="_blank" rel="noreferrer">
          Kernel documentation
        </a>
      )}
    </div>
  );
}
