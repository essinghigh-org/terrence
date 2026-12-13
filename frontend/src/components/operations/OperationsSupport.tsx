import type { InsightTableRow } from "../insights/InsightUI";
import { Download, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useJobRefresh } from "./useJobRefresh";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { collectionDocument, downloadInsight, useInsightAction, useInsightResource } from "../../lib/insights-api";
import {
  InsightDate,
  InsightError,
  InsightLoading,
  InsightPagination,
  InsightSection,
  InsightStatus,
  InsightTable,
  JsonDetails,
} from "../insights/InsightUI";

export function OperationsSupport(): React.JSX.Element {
  const [page, setPage] = useState(1);
  const [confirmation, setConfirmation] = useState<Readonly<{ kind: "create" | "delete"; id: string }> | null>(null);
  const [downloadError, setDownloadError] = useState("");
  const [downloading, setDownloading] = useState("");
  const load = useInsightResource(`/admin/support-bundles?page[number]=${page}&page[size]=20`, collectionDocument);
  const action = useInsightAction("support-bundles");
  const generating = load.data?.data.some((bundle): boolean => bundle.attributes["status"] === "generating") === true;
  useJobRefresh(generating, load.checkedAt, load.reload, 2500);
  const confirm = async (): Promise<void> => {
    if (confirmation === null) return;
    const result =
      confirmation.kind === "create"
        ? await action.execute("/admin/support-bundles")
        : await action.execute(`/admin/support-bundles/${encodeURIComponent(confirmation.id)}`, {}, "DELETE");
    setConfirmation(null);
    if (result === null) return;
    // The newest archive is on the first page. Poll it there, and avoid
    // leaving the user on an empty page after the last item is deleted.
    if (confirmation.kind === "create" && page > 1) setPage(1);
    else if (confirmation.kind === "delete" && page > 1 && load.data?.data.length === 1) setPage(page - 1);
    else load.reload();
  };
  const download = async (id: string): Promise<void> => {
    setDownloadError("");
    setDownloading(id);
    try {
      await downloadInsight(
        `/admin/support-bundles/${encodeURIComponent(id)}/download`,
        `terrence-support-${id}.tar.gz`,
      );
    } catch (error: unknown) {
      setDownloadError(error instanceof Error ? error.message : "Download failed");
    } finally {
      setDownloading("");
    }
  };
  return (
    <InsightSection
      title="Support bundles"
      description="Collect redacted diagnostics from this node. Bundles expire automatically. Review the manifest before sharing."
      action={
        <div className="grid w-full gap-2 sm:flex sm:w-auto sm:flex-wrap">
          <Button variant="outline" disabled={load.loading || action.busy} onClick={load.reload}>
            <RefreshCw aria-hidden="true" /> Refresh bundles
          </Button>
          <Button
            disabled={action.busy || generating || load.loading}
            onClick={(): void => {
              setConfirmation({ kind: "create", id: "" });
            }}
          >
            <Plus aria-hidden="true" /> Generate local bundle
          </Button>
        </div>
      }
    >
      <InsightError error={load.error} retry={load.reload} />
      <InsightError error={action.error} />
      <InsightError error={downloadError} />
      {load.loading && <InsightLoading />}
      {load.data !== null && (
        <>
          <InsightTable
            headings={["Bundle", "Status", "Created", "Expires", "Actions"]}
            empty="No retained support bundles."
            rows={load.data.data.map(
              (bundle): InsightTableRow => ({
                id: bundle.id,
                cells: [
                  <div key="bundle">
                    <code className="wrap-anywhere text-xs">{bundle.id}</code>
                    {bundle.attributes["manifest"] != null && (
                      <JsonDetails value={bundle.attributes["manifest"]} label="Manifest" />
                    )}
                  </div>,
                  <InsightStatus key="status" value={bundle.attributes["status"]} />,
                  <InsightDate key="created" value={bundle.attributes["created_at"]} />,
                  <InsightDate key="expires" value={bundle.attributes["expires_at"]} />,
                  <div key="actions" className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={bundle.attributes["status"] !== "finished" || downloading !== "" || action.busy}
                      onClick={(): void => {
                        void download(bundle.id);
                      }}
                    >
                      <Download aria-hidden="true" /> {downloading === bundle.id ? "Downloading…" : "Download"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={action.busy || downloading === bundle.id}
                      onClick={(): void => {
                        setConfirmation({ kind: "delete", id: bundle.id });
                      }}
                    >
                      {bundle.attributes["status"] === "generating" ? "Cancel" : "Delete"}
                    </Button>
                  </div>,
                ],
              }),
            )}
          />
          <InsightPagination collection={load.data} page={page} setPage={setPage} busy={action.busy} />
        </>
      )}
      <ConfirmDialog
        open={confirmation !== null}
        onOpenChange={(open): void => {
          if (!open && !action.busy) setConfirmation(null);
        }}
        title={confirmation?.kind === "delete" ? "Delete support bundle?" : "Generate local support bundle?"}
        description={
          confirmation?.kind === "delete"
            ? `Bundle ${confirmation.id} will be canceled or its artifact deleted. This does not delete application data.`
            : "This node will collect diagnostics into a temporary archive. It excludes database dumps, state, raw plans, configuration archives, secret values, tokens and signed URLs. Review the manifest before sharing."
        }
        confirmText={confirmation?.kind === "delete" ? "Delete bundle" : "Generate bundle"}
        confirmVariant={confirmation?.kind === "delete" ? "destructive" : "default"}
        loading={action.busy}
        onConfirm={confirm}
      />
    </InsightSection>
  );
}
