import { useCallback, useEffect, useState } from "react";
import { ApiError, fetchApi } from "@/lib/api";
import { isNumber, isString } from "@/lib/type-guards";
import { useUnsavedChangesWarning } from "@/lib/use-unsaved-changes";
import { SettingsSection } from "./PageHeader";
import { useRead, useSave } from "./use-settings-request";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./ui/confirm-dialog";
import { ErrorPanel } from "./ui/error-panel";
import { Field, FieldError, FieldGroup, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";

type Relation = Readonly<{ id: string }> | null;
type Settings = Readonly<{
  scope: "organization" | "workspace";
  name: string;
  endpoint: string;
  relation: Relation | undefined;
  canUpdate: boolean;
  onSaved: (relation: Relation) => void;
  onDirty?: (dirty: boolean) => void;
}>;
type Limits = Readonly<{ count: string; days: string }>;
type Policy = Limits & Readonly<{ relation: Relation }>;
const noPolicy: Policy = { relation: null, count: "0", days: "0" };

function limit(value: unknown): string {
  if (value === null) return "0";
  if (isNumber(value) && Number.isSafeInteger(value) && value >= 0) return String(value);
  throw new Error("The server returned an incomplete retention policy.");
}

async function requestPolicy(path: string, options: Parameters<typeof fetchApi>[1]): Promise<Policy> {
  const { data } = await fetchApi<{ data?: { id?: string; attributes?: Record<string, unknown> } }>(path, options);
  if (!isString(data?.id) || data.id === "" || data.attributes === undefined)
    throw new Error("The server returned an invalid retention policy.");
  return {
    relation: { id: data.id },
    count: limit(data.attributes["state-versions-count"]),
    days: limit(data.attributes["delete-older-than-n-days"]),
  };
}

export function RetentionSettings(props: Settings): React.JSX.Element {
  return <PolicyScope key={props.endpoint} {...props} />;
}

function PolicyScope(props: Settings): React.JSX.Element {
  const url = `${props.endpoint}/relationships/data-retention-policy`;
  const [initial] = useState(props.relation);
  const load = useCallback(
    async (path: string, signal: AbortSignal): Promise<Policy> => {
      if (initial === null) return noPolicy;
      try {
        return await requestPolicy(path, { signal });
      } catch (caught: unknown) {
        // Older servers omit the relationship. Never present a known policy as empty on a failed read.
        if (initial === undefined && caught instanceof ApiError && caught.status === 404) return noPolicy;
        throw caught;
      }
    },
    [initial],
  );
  const { value, setValue, error, refresh } = useRead(url, load);
  if (error !== null)
    return <ErrorPanel title="Could not load the retention policy" error={error} onRetry={() => void refresh()} />;
  if (value === null)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading retention policy…
      </p>
    );
  return (
    <RetentionForm
      {...props}
      url={url}
      policy={value}
      onChange={(next) => {
        setValue(next);
        props.onSaved(next.relation);
      }}
    />
  );
}

function validLimit(value: string): boolean {
  return value !== "" && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
}

async function savePolicy(url: string, count: number, days: number): Promise<Policy> {
  // Older controllers preserve a count when given null. Zero disables the count on both versions.
  return requestPolicy(url, {
    method: "POST",
    body: JSON.stringify({
      data: {
        type: days > 0 ? "data-retention-policy-delete-olders" : "data-retention-policy-dont-deletes",
        attributes: { "state-versions-count": count, "delete-older-than-n-days": days > 0 ? days : null },
      },
    }),
  });
}

const fields = [
  ["count", "Keep state versions"],
  ["days", "Delete older than (days)"],
] as const;

function retentionActions(saved: Policy, draft: Limits | null, workspace: boolean, disabled: boolean) {
  const inherited = workspace && saved.relation === null;
  const dirty = draft !== null && (inherited || saved.count !== draft.count || saved.days !== draft.days);
  return {
    dirty,
    showDefaults: inherited && draft === null,
    canSave: !disabled && dirty && validLimit(draft.count) && validLimit(draft.days),
    canInherit: workspace && saved.relation !== null && !dirty && !disabled,
  };
}

function RetentionForm({
  url,
  policy,
  scope,
  name,
  canUpdate,
  onChange,
  onDirty,
}: Settings & Readonly<{ url: string; policy: Policy; onChange: (next: Policy) => void }>): React.JSX.Element {
  const [draft, setDraft] = useState<Limits | null>(null);
  const [confirm, setConfirm] = useState<"save" | "inherit" | null>(null);
  const { saving, save, error, clearError } = useSave();
  const workspace = scope === "workspace";
  const disabled = saving || !canUpdate;
  const { dirty, showDefaults, canSave, canInherit } = retentionActions(policy, draft, workspace, disabled);
  const inherit = confirm === "inherit";
  const limits = draft ?? policy;
  const count = Number(limits.count);
  const days = Number(limits.days);
  const prompt = confirmation(scope, name, inherit, count, days);
  useUnsavedChangesWarning(dirty);
  useEffect(() => {
    onDirty?.(dirty);
  }, [dirty, onDirty]);

  function startOverride(): void {
    setDraft(noPolicy);
  }
  function discard(): void {
    setDraft(null);
  }
  function restoreDefaults(): void {
    setConfirm("inherit");
  }
  function closeDialog(): void {
    setConfirm(null);
    clearError();
  }

  function applyPolicy(): void {
    if (inherit ? !canInherit : !canSave) return;
    void save(
      async () => {
        if (!inherit) return savePolicy(url, count, days);
        await fetchApi(url, { method: "DELETE" });
        return noPolicy;
      },
      (next) => {
        onChange(next);
        setDraft(null);
        closeDialog();
      },
      inherit ? "Using organization defaults" : "Retention policy saved",
    );
  }

  if (showDefaults)
    return (
      <SettingsSection
        title="Using organization defaults"
        description="Changes to the organization’s retention policy also apply here."
      >
        <Button
          className="w-full @md/settings-section:w-auto"
          variant="outline"
          disabled={disabled}
          onClick={startOverride}
        >
          Override defaults
        </Button>
      </SettingsSection>
    );

  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) setConfirm("save");
        }}
      >
        <SettingsSection
          title={workspace ? "Workspace retention" : "Organization data retention"}
          description={
            workspace
              ? "These limits replace the organization defaults for this workspace."
              : "Workspaces can override these limits."
          }
          footer={
            <div className="flex w-full flex-col gap-2 @md/settings-section:flex-row @md/settings-section:flex-wrap @md/settings-section:justify-end">
              {canInherit && (
                <Button variant="outline" onClick={restoreDefaults}>
                  Use organization defaults
                </Button>
              )}
              {dirty && (
                <Button variant="outline" disabled={disabled} onClick={discard}>
                  Discard retention changes
                </Button>
              )}
              <Button type="submit" disabled={!canSave}>
                {saving ? "Saving…" : "Save retention policy"}
              </Button>
            </div>
          }
        >
          <FieldGroup className="grid gap-4 @xl/settings-section:grid-cols-2">
            {fields.map(([key, label]) => {
              const invalid = !validLimit(limits[key]);
              const id = `retention-${key}`;
              return (
                <Field key={key}>
                  <FieldLabel htmlFor={id}>{label}</FieldLabel>
                  <Input
                    id={id}
                    name={id}
                    aria-invalid={invalid}
                    aria-describedby={invalid ? `${id}-error` : undefined}
                    type="number"
                    inputMode="numeric"
                    min="0"
                    required
                    disabled={disabled}
                    value={limits[key]}
                    onInput={(event) => {
                      setDraft({ ...limits, [key]: event.currentTarget.value });
                    }}
                  />
                  {invalid && <FieldError id={`${id}-error`}>Enter 0 or a positive whole number.</FieldError>}
                </Field>
              );
            })}
          </FieldGroup>
          <p className="mt-3 text-sm text-muted-foreground">
            Use 0 to disable a limit. Older states expire at the first limit reached. The current state stays available.
            The age limit also covers completed runs, logs and unused configurations.
          </p>
        </SettingsSection>
      </form>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !saving) closeDialog();
        }}
        loading={saving}
        title={prompt.title}
        description={
          <>
            <span className="wrap-anywhere">{prompt.description}</span>
            {error !== null && (
              <span role="alert" className="mt-2 block wrap-anywhere text-destructive">
                {error.message}
              </span>
            )}
          </>
        }
        confirmText={prompt.action}
        confirmVariant={prompt.destructive ? "destructive" : "default"}
        onConfirm={applyPolicy}
      />
    </>
  );
}

function confirmation(scope: Settings["scope"], name: string, inherit: boolean, count: number, days: number) {
  if (inherit)
    return {
      title: "Use organization defaults?",
      description: `Remove the override for ${name}. Future cleanups will follow the organization’s retention policy.`,
      action: "Use defaults",
      destructive: true,
    };
  const subject = scope === "workspace" ? name : `workspaces in ${name} without an override`;
  const countRule =
    count === 0 ? "No state count limit." : `Keep at most ${count} state ${count === 1 ? "version" : "versions"}.`;
  const ageRule = days === 0 ? "No age limit." : `Age limit is ${days} ${days === 1 ? "day" : "days"}.`;
  const destructive = days > 0 || count > 0;
  return {
    title: "Apply retention policy?",
    description: destructive
      ? `Saving starts cleanup immediately for ${subject}. ${countRule} ${ageRule} Expired history may become unavailable.`
      : `Disable both limits for ${subject}. Saving starts cleanup immediately. Previously expired history stays expired.`,
    action: "Apply policy",
    destructive,
  };
}
