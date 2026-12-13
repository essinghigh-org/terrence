import type { InsightTableRow } from "../insights/InsightUI";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { MetaList } from "../ui/meta-list";
import {
  collectionDocument,
  numberValue,
  resourceDocument,
  text,
  useInsightAction,
  useInsightResource,
} from "../../lib/insights-api";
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

function DeliveryDetail({ id }: Readonly<{ id: string }>): React.JSX.Element {
  const load = useInsightResource(`/admin/webhook-deliveries/${encodeURIComponent(id)}`, resourceDocument);
  const attributes = load.data?.attributes;
  return (
    <DialogContent className="max-w-2xl">
      <DialogHeader>
        <DialogTitle>Delivery details</DialogTitle>
        <DialogDescription className="wrap-anywhere font-mono">{id}</DialogDescription>
      </DialogHeader>
      <InsightError error={load.error} retry={load.reload} />
      {load.loading && <InsightLoading />}
      {attributes !== undefined && (
        <>
          <MetaList
            className="wrap-anywhere"
            columns={2}
            items={[
              { label: "Repository", value: text(attributes["repository"], "Repository not recorded") },
              { label: "Event", value: text(attributes["event-name"]) },
              { label: "Status", value: <InsightStatus value={attributes["status"]} /> },
              { label: "Attempts", value: numberValue(attributes["attempts"]) ?? "Unknown" },
              { label: "Received", value: <InsightDate value={attributes["created-at"]} /> },
              { label: "Processed", value: <InsightDate value={attributes["processed-at"]} /> },
            ]}
          />
          <JsonDetails value={attributes} label="Inspect redacted delivery" />
        </>
      )}
    </DialogContent>
  );
}

export function OperationsWebhooks(): React.JSX.Element {
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState("");
  const [retryId, setRetryId] = useState<string | null>(null);
  const load = useInsightResource(`/admin/webhook-deliveries?page[number]=${page}&page[size]=20`, collectionDocument);
  const action = useInsightAction("webhook-retry");
  const retry = async (): Promise<void> => {
    if (retryId === null) return;
    const result = await action.execute(`/admin/webhook-deliveries/${encodeURIComponent(retryId)}/actions/retry`);
    setRetryId(null);
    if (result !== null) load.reload();
  };
  return (
    <div className="space-y-6">
      <InsightSection
        title="VCS webhook deliveries"
        description="Inspect redacted events. Only failed deliveries can be retried."
        action={
          <Button size="sm" variant="outline" disabled={load.loading || action.busy} onClick={load.reload}>
            <RefreshCw aria-hidden="true" /> Refresh deliveries
          </Button>
        }
      >
        <InsightError error={load.error} retry={load.reload} />
        <InsightError error={action.error} />
        {load.loading && <InsightLoading />}
        {action.result !== null && (
          <p role="status" className="text-sm">
            Delivery retry accepted. Refresh the delivery for its processing result.
          </p>
        )}
        {load.data !== null && (
          <>
            <InsightTable
              headings={["Repository / event", "Provider", "Status", "Attempts", "Updated", "Actions"]}
              empty="No VCS webhook deliveries recorded."
              rows={load.data.data.map(
                (delivery): InsightTableRow => ({
                  id: delivery.id,
                  cells: [
                    <div key="event">
                      <p className="font-medium">
                        {text(delivery.attributes["repository"], "Repository not recorded")}
                      </p>
                      <p className="text-xs text-muted-foreground">{text(delivery.attributes["event-name"])}</p>
                    </div>,
                    text(delivery.attributes["provider"]),
                    <InsightStatus key="status" value={delivery.attributes["status"]} />,
                    String(numberValue(delivery.attributes["attempts"]) ?? "?"),
                    <InsightDate key="date" value={delivery.attributes["updated-at"]} />,
                    <div key="actions" className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        aria-haspopup="dialog"
                        onClick={(): void => {
                          setSelected(delivery.id);
                        }}
                      >
                        Inspect
                      </Button>
                      {["failed", "errored", "dead_letter"].includes(text(delivery.attributes["status"])) && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={action.busy}
                          onClick={(): void => {
                            setRetryId(delivery.id);
                          }}
                        >
                          Retry
                        </Button>
                      )}
                    </div>,
                  ],
                }),
              )}
            />
            <InsightPagination collection={load.data} page={page} setPage={setPage} busy={action.busy} />
          </>
        )}
        <ConfirmDialog
          open={retryId !== null}
          onOpenChange={(open): void => {
            if (!open && !action.busy) setRetryId(null);
          }}
          title="Retry failed delivery?"
          description={`Terrence will replay delivery ${retryId ?? ""} with its original event ID. Normal workspace controls still apply to any resulting runs.`}
          confirmText="Retry delivery"
          confirmVariant="default"
          loading={action.busy}
          onConfirm={retry}
        />
      </InsightSection>
      <Dialog
        open={selected !== ""}
        onOpenChange={(open): void => {
          if (!open) setSelected("");
        }}
      >
        {selected !== "" && <DeliveryDetail key={selected} id={selected} />}
      </Dialog>
    </div>
  );
}
