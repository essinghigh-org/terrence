import { useRef, useState } from "react";
import { CircleAlert, CircleCheck, CirclePause, CircleX, Clock } from "lucide-react";
import { Button } from "./ui/button";
import { Disclosure } from "./ui/disclosure";
import { Textarea } from "./ui/textarea";
import { cn } from "@/lib/utils";
import {
  ACTION_CONFIRMATIONS,
  cancelRiskNote,
  type RunActionKind,
  type RunActionOffer,
  type RunDecision,
} from "@/lib/run-decision";
import type { DecisionContext } from "@/lib/run-detail-model";
import { resolveRunDisplay } from "@/lib/run-status";
import { isNumber } from "@/lib/type-guards";

type DecisionProps = Readonly<{
  decision: RunDecision;
  status: string;
  canComment: boolean;
  pending: string;
  onConfirm: (action: RunActionKind, comment: string) => void;
  context: DecisionContext;
  workspaceName?: string;
  destroy?: boolean;
  importCount?: number | null | undefined;
}>;

function DecisionIcon({ decision, status }: Pick<DecisionProps, "decision" | "status">): React.JSX.Element {
  if (decision.kind === "decide") return <CirclePause aria-hidden="true" className="size-5 text-warning-text" />;
  if (decision.kind === "waiting") return <Clock aria-hidden="true" className="size-5 text-info-foreground" />;
  const { outcome } = resolveRunDisplay({ status });
  if (outcome === "failed") return <CircleX aria-hidden="true" className="size-5 text-destructive" />;
  if (outcome === "succeeded") return <CircleCheck aria-hidden="true" className="size-5 text-success-text" />;
  return <CircleAlert aria-hidden="true" className="size-5 text-muted-foreground" />;
}

function PlannedChanges({ context, importCount }: Pick<DecisionProps, "context" | "importCount">): React.JSX.Element {
  const { additions, changes, destructions } = context;
  if (![additions, changes, destructions, importCount].some(isNumber)) {
    return <span className="text-sm text-muted-foreground">Resource counts unavailable</span>;
  }
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm font-medium tabular-nums">
      {isNumber(importCount) && importCount > 0 && <span>{importCount} to import</span>}
      <span className="text-success-text">{isNumber(additions) ? `+${additions}` : "—"} add</span>
      <span className="text-info-foreground">{isNumber(changes) ? `~${changes}` : "—"} change</span>
      <span className="text-destructive">{isNumber(destructions) ? `−${destructions}` : "—"} destroy</span>
    </div>
  );
}

function PlanDetails({
  context,
  decision,
  importCount,
}: Pick<DecisionProps, "context" | "decision" | "importCount">): React.JSX.Element {
  const fields = [
    ["Plan", context.planId],
    ["Plan version", context.planVersion],
    ["Run age", context.age],
    ["Actor", context.actor],
    ["Policy", context.policyOutcome],
    ["Tasks", context.taskOutcome],
    ["Waiting for", context.waitingReason === decision.headline ? null : context.waitingReason],
    ["Next actor", decision.kind === "settled" ? null : context.responsible],
  ] as const;
  return (
    <Disclosure
      label="Plan details"
      className="rounded-none border-0 border-t"
      summaryClassName="px-5 text-sm"
      bodyClassName="px-5 py-4"
    >
      <dl className="grid gap-2 text-xs">
        {decision.kind !== "decide" && (
          <div className="mb-1">
            <dt className="mb-1 text-muted-foreground">Planned changes</dt>
            <dd>
              <PlannedChanges context={context} importCount={importCount} />
            </dd>
          </div>
        )}
        {fields.map(([label, value]): React.JSX.Element | null =>
          value != null && value !== "" ? (
            <div key={label} className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className={cn("wrap-anywhere", label.startsWith("Plan") && "font-mono select-all")}>{value}</dd>
            </div>
          ) : null,
        )}
      </dl>
    </Disclosure>
  );
}

function isMissingJustification(action: RunActionKind, comment: string): boolean {
  return action === "override-policy" && comment.trim() === "";
}

function ConfirmStep({
  action,
  status,
  canComment,
  pending,
  workspaceName,
  destroy,
  context,
  importCount,
  onConfirm,
  onBack,
}: DecisionProps & Readonly<{ action: RunActionKind; onBack: () => void }>): React.JSX.Element {
  const [comment, setComment] = useState("");
  const copy = ACTION_CONFIRMATIONS[action];
  const risk = action === "cancel" ? cancelRiskNote(status) : null;
  const busy = pending !== "";
  const appliesChanges = action === "apply";
  const needsJustification = isMissingJustification(action, comment);
  const showComment = canComment || action === "override-policy";
  return (
    <>
      <h2 id="run-decision-heading" className="text-base font-semibold">
        {copy.title}
      </h2>
      {workspaceName !== undefined && (
        <p className="mt-2 wrap-anywhere text-sm font-medium">
          {destroy === true && appliesChanges ? (
            <span className="text-destructive">Destroy infrastructure in </span>
          ) : (
            "Workspace "
          )}
          <strong>{workspaceName}</strong>
        </p>
      )}
      {appliesChanges && (
        <div className="mt-2">
          <PlannedChanges context={context} importCount={importCount} />
        </div>
      )}
      <p className="mt-2 max-w-prose text-sm text-muted-foreground">{copy.body}</p>
      {risk !== null && <p className="mt-2 max-w-prose text-sm font-medium text-warning-text">{risk}</p>}
      {showComment && (
        <div className="mt-4">
          <label htmlFor="run-action-comment" className="mb-1.5 block text-sm font-medium">
            Comment{" "}
            <span className="font-normal text-muted-foreground">
              {action === "override-policy" ? "(required)" : "(optional)"}
            </span>
          </label>
          <Textarea
            id="run-action-comment"
            name="run-action-comment"
            autoComplete="off"
            spellCheck={false}
            rows={2}
            autoFocus
            disabled={busy}
            required={action === "override-policy"}
            value={comment}
            onChange={(event): void => {
              setComment(event.currentTarget.value);
            }}
            onInput={(event): void => {
              setComment(event.currentTarget.value);
            }}
            placeholder={
              action === "override-policy" ? "Why is this finding acceptable?" : "Add context for this decision"
            }
          />
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2 max-[360px]:[&>button]:px-2">
        <Button
          variant={appliesChanges && destroy !== true ? "default" : "destructive"}
          disabled={busy || needsJustification}
          {...(needsJustification ? { title: "Say why this finding is acceptable before overriding it." } : {})}
          onClick={(): void => {
            onConfirm(action, comment);
          }}
        >
          {busy ? "Sending…" : copy.confirmLabel}
        </Button>
        <Button variant="ghost" autoFocus={!showComment} disabled={busy} onClick={onBack}>
          Never mind
        </Button>
      </div>
    </>
  );
}

function offerVariant({ emphasis }: RunActionOffer): "default" | "outline" | "destructive" {
  if (emphasis === "primary") return "default";
  return emphasis === "danger" ? "destructive" : "outline";
}

function DecisionBody(props: DecisionProps): React.JSX.Element {
  const { decision, context, pending, status, importCount } = props;
  const [requested, setRequested] = useState<RunActionKind | null>(null);
  const restoreFocus = useRef<RunActionKind | null>(null);
  const showCounts = decision.kind === "decide";
  if (requested !== null) {
    return (
      <ConfirmStep
        {...props}
        action={requested}
        onBack={(): void => {
          restoreFocus.current = requested;
          setRequested(null);
        }}
      />
    );
  }
  return (
    <>
      <h2 id="run-decision-heading" className="flex items-start gap-2 text-base leading-5 font-semibold">
        <span className="shrink-0">
          <DecisionIcon decision={decision} status={status} />
        </span>
        {decision.headline}
      </h2>
      {decision.detail !== "" && <p className="mt-2 max-w-prose text-sm text-muted-foreground">{decision.detail}</p>}
      {showCounts && (
        <div className="mt-3">
          <p className="sr-only">Planned changes</p>
          <PlannedChanges context={context} importCount={importCount} />
        </div>
      )}
      {decision.offers.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-2 max-[360px]:[&>button]:px-2">
          {decision.offers.map(
            (offer): React.JSX.Element => (
              <Button
                key={offer.kind}
                ref={(element: HTMLButtonElement | null): void => {
                  if (element !== null && restoreFocus.current === offer.kind) {
                    restoreFocus.current = null;
                    element.focus();
                  }
                }}
                variant={offerVariant(offer)}
                size={decision.kind === "waiting" ? "sm" : "default"}
                disabled={offer.blockedReason !== null || pending !== ""}
                title={offer.blockedReason ?? undefined}
                aria-describedby={offer.blockedReason === null ? undefined : `blocked-${offer.kind}`}
                onClick={(): void => {
                  setRequested(offer.kind);
                }}
              >
                {offer.label}
              </Button>
            ),
          )}
        </div>
      )}
      {decision.offers.map(
        (offer): React.JSX.Element | false =>
          offer.blockedReason !== null && (
            <p key={offer.kind} id={`blocked-${offer.kind}`} className="mt-2 text-xs text-muted-foreground">
              {offer.blockedReason}
            </p>
          ),
      )}
    </>
  );
}

/** A confirmation belongs to this exact run, plan version and set of permitted actions.
 * A lost permission or a refresh that briefly invalidates the action must discard
 * the confirmation even if the very next poll restores that action.
 */
export function RunDecisionPanel(props: DecisionProps): React.JSX.Element {
  const { context, decision, status, canComment } = props;
  const enabled = decision.offers
    .filter((offer): boolean => offer.blockedReason === null)
    .map((offer): RunActionKind => offer.kind);
  const scope = JSON.stringify([context.planId, context.planVersion, status, canComment, props.destroy, enabled]);
  return (
    <section
      data-decision-rail="true"
      aria-labelledby="run-decision-heading"
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border bg-card",
        decision.kind === "decide" && "border-warning/50",
      )}
    >
      <div className="p-4 sm:p-5">
        {context.staleWarning != null && context.staleWarning !== "" && (
          <p
            role="status"
            className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-text"
          >
            {context.staleWarning}
          </p>
        )}
        <DecisionBody key={scope} {...props} />
      </div>
      <PlanDetails context={context} decision={decision} importCount={props.importCount} />
    </section>
  );
}
