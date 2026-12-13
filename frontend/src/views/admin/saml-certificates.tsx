import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { fetchApi } from "../../lib/api";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { ConfirmDialog } from "../../components/ui/confirm-dialog";

type Certificate = Readonly<{
  id: string;
  attributes: Readonly<{
    "display-name": string;
    "cert-role": string;
    fingerprint: string;
    "expires-at": string;
    issuer: string;
  }>;
}>;
type Change =
  | Readonly<{ method: "POST"; name: string; cert: string }>
  | Readonly<{ method: "PATCH"; target: Certificate; name: string; cert?: string }>
  | Readonly<{ method: "DELETE"; target: Certificate }>;
const endpoint = "/admin/saml-settings/idp-certificates";

// Match the server's X.509 fingerprint (SHA-256 of the DER bytes). This is a
// preview only. The server validates the certificate when it receives it.
async function fingerprintPreview(pem: string): Promise<string> {
  const body = /^-----BEGIN CERTIFICATE-----([a-zA-Z0-9+/=\s]+)-----END CERTIFICATE-----$/.exec(pem)?.[1];
  if (body === undefined) return "Preview unavailable";
  try {
    const bytes = Uint8Array.from(atob(body.replace(/\s/g, "")), (character): number => character.charCodeAt(0));
    if (bytes.length === 0) return "Preview unavailable";
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (byte): string => byte.toString(16).padStart(2, "0"))
      .join(":")
      .toUpperCase();
  } catch {
    // Web Crypto is unavailable on HTTP origins outside localhost.
    return "Preview unavailable";
  }
}

function ChangeSummary({ change }: Readonly<{ change: Change }>): React.JSX.Element {
  const [preview, setPreview] = useState("Calculating…");
  useEffect(() => {
    let active = true;
    if (change.method !== "DELETE" && change.cert !== undefined) {
      void fingerprintPreview(change.cert).then((value): void => {
        if (active) setPreview(value);
      });
    }
    return (): void => {
      active = false;
    };
  }, [change]);
  return (
    <span className="block space-y-3 text-left [overflow-wrap:anywhere]">
      {change.method !== "POST" && (
        <span className="block">
          Current certificate <strong className="text-foreground">{change.target.attributes["display-name"]}</strong>
          <code className="mt-1 block select-all break-all text-xs">
            {change.target.attributes.fingerprint !== ""
              ? change.target.attributes.fingerprint
              : "Fingerprint unavailable"}
          </code>
        </span>
      )}
      {change.method !== "DELETE" && (
        <span className="block">
          New certificate <strong className="text-foreground">{change.name}</strong>
          <code className="mt-1 block select-all break-all text-xs" role="status">
            {preview}
          </code>
        </span>
      )}
      <span className="block">
        {change.method === "DELETE"
          ? "This stops trusting the certificate immediately. Verify sign-in with another certificate before removing this one."
          : "Verify the new SHA-256 fingerprint with your identity provider before trusting it."}
        {change.method === "PATCH" &&
          " Replacement immediately revokes the current certificate. To keep both during a rollover, add the new certificate separately."}
      </span>
    </span>
  );
}

function CertificateDetails({ item }: Readonly<{ item: Certificate }>): React.JSX.Element {
  const attrs = item.attributes;
  return (
    <dl className="grid gap-x-4 gap-y-1 text-xs leading-5 @sm:grid-cols-[auto_1fr] [&>dt]:font-medium [&>dt]:text-muted-foreground">
      <dt>Issuer</dt>
      <dd className="whitespace-pre-line [overflow-wrap:anywhere]">{attrs.issuer !== "" ? attrs.issuer : "Unknown"}</dd>
      <dt>Expires (UTC)</dt>
      <dd>
        {attrs["expires-at"] !== "" ? (
          <time dateTime={attrs["expires-at"]}>{attrs["expires-at"].replace("T", " ").replace(/\.000Z$/, "")}</time>
        ) : (
          "Unknown"
        )}
      </dd>
      <dt>SHA-256 fingerprint</dt>
      <dd className="select-all break-all font-mono">
        {attrs.fingerprint !== "" ? attrs.fingerprint : "Unavailable (invalid legacy certificate)"}
      </dd>
    </dl>
  );
}

function editorStale(editing: Certificate | null, items: readonly Certificate[] | null): boolean {
  if (editing === null || items === null) return false;
  const current = items.find((item): boolean => item.id === editing.id);
  if (current === undefined) return true;
  return (
    current.attributes.fingerprint !== editing.attributes.fingerprint ||
    current.attributes["cert-role"] !== editing.attributes["cert-role"] ||
    current.attributes["display-name"] !== editing.attributes["display-name"]
  );
}

async function saveChange(change: Change): Promise<void> {
  const path = change.method === "POST" ? endpoint : `${endpoint}/${encodeURIComponent(change.target.id)}`;
  if (change.method === "DELETE") {
    await fetchApi(path, { method: "DELETE" });
    return;
  }
  await fetchApi(path, {
    method: change.method,
    body: JSON.stringify({
      data: {
        type: "saml-idp-certificates",
        attributes: { "display-name": change.name, cert: change.cert },
      },
    }),
  });
}

export function SamlCertificates({
  refreshKey,
  onLegacyPrimaryRemoved,
  onBusyChange,
}: Readonly<{
  refreshKey: boolean;
  onLegacyPrimaryRemoved?: () => void;
  onBusyChange?: (busy: boolean) => void;
}>): React.JSX.Element {
  const [items, setItems] = useState<Certificate[] | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Certificate | null>(null);
  const [name, setName] = useState("");
  const [cert, setCert] = useState("");
  const [pending, setPending] = useState<Change | null>(null);
  const [revision, setRevision] = useState(0);
  const nameInput = useRef<HTMLInputElement>(null);
  const loading = refreshKey || (items === null && error === "");
  const changed = editorStale(editing, items);

  useEffect((): (() => void) | undefined => {
    setPending(null);
    setItems(null);
    setError("");
    // The parent sets refreshKey while SAML settings are being saved and
    // reloaded. An intermediate GET can return the pre-save trust list.
    if (refreshKey) return;
    const controller = new AbortController();
    void fetchApi<{ data: Certificate[] }>(endpoint, { signal: controller.signal })
      .then((response): void => {
        if (!Array.isArray(response.data)) throw new Error("Certificate list unavailable.");
        if (!controller.signal.aborted) setItems(response.data);
      })
      .catch((cause: unknown): void => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error && cause.message !== "" ? cause.message : "Unable to load certificates");
      });
    return (): void => {
      controller.abort();
    };
  }, [refreshKey, revision]);

  function resetEditor(): void {
    setEditing(null);
    setName("");
    setCert("");
  }
  async function apply(change: Change): Promise<void> {
    if (busy || loading || items === null) return;
    setBusy(true);
    onBusyChange?.(true);
    setError("");
    setStatus("");
    try {
      await saveChange(change);
      if (change.method === "DELETE" && change.target.attributes["cert-role"] === "legacy_primary")
        onLegacyPrimaryRemoved?.();
      if (change.method !== "DELETE" || editing?.id === change.target.id) resetEditor();
      setStatus("Certificate changes saved.");
      setRevision((value): number => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save certificate");
    } finally {
      setPending(null);
      setBusy(false);
      onBusyChange?.(false);
    }
  }
  function submit(event: React.SyntheticEvent): void {
    event.preventDefault();
    if (busy || loading || changed || name.trim() === "") return;
    const pem = cert.trim();
    if (editing === null) {
      if (pem !== "") setPending({ method: "POST", name: name.trim(), cert: pem });
    } else if (pem !== "") {
      setPending({ method: "PATCH", target: editing, name: name.trim(), cert: pem });
    } else {
      void apply({ method: "PATCH", target: editing, name: name.trim() });
    }
  }
  return (
    <section aria-labelledby="saml-certificates-heading" className="@container mt-6 space-y-3 border-t pt-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="saml-certificates-heading" className="text-base font-semibold">
          Trusted IdP certificates
        </h3>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || loading}
          onClick={(): void => {
            setStatus("");
            setRevision((value): number => value + 1);
          }}
        >
          <RefreshCw aria-hidden="true" />
          Refresh certificates
        </Button>
      </div>
      <p className="max-w-prose text-muted-foreground">
        Trust changes take effect immediately. For a rollover, add the new certificate, update your identity provider
        and test sign-in before removing the old certificate.
      </p>
      {error !== "" && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {status !== "" && (
        <p role="status" className="text-success-text">
          {status}
        </p>
      )}
      {loading ? (
        <p role="status">Loading certificates…</p>
      ) : (
        items !== null && (
          <>
            <CertificateList
              items={items}
              disabled={busy}
              onEdit={(item): void => {
                setStatus("");
                setError("");
                setEditing(item);
                setName(item.attributes["display-name"]);
                setCert("");
                nameInput.current?.focus();
              }}
              onRemove={(target): void => {
                setPending({ method: "DELETE", target });
              }}
            />
            <CertificateEditor
              nameInput={nameInput}
              changed={changed}
              editing={editing}
              name={name}
              cert={cert}
              busy={busy}
              setName={setName}
              setCert={setCert}
              submit={submit}
              resetEditor={resetEditor}
            />
          </>
        )
      )}
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open): void => {
          if (!open && !busy) setPending(null);
        }}
        title={pending?.method === "DELETE" ? "Revoke and delete certificate?" : "Trust this certificate?"}
        description={pending !== null && <ChangeSummary change={pending} />}
        confirmVariant={pending?.method === "POST" ? "default" : "destructive"}
        confirmText={pending?.method === "DELETE" ? "Revoke and delete" : "Trust certificate"}
        loading={busy}
        onConfirm={async (): Promise<void> => {
          if (pending !== null) await apply(pending);
        }}
      />
    </section>
  );
}

function CertificateList({
  items,
  disabled,
  onEdit,
  onRemove,
}: Readonly<{
  items: readonly Certificate[];
  disabled: boolean;
  onEdit: (item: Certificate) => void;
  onRemove: (item: Certificate) => void;
}>): React.JSX.Element {
  if (items.length === 0) return <p>No trusted certificates configured.</p>;
  return (
    <ul className="divide-y border-y">
      {items.map(
        (item): React.JSX.Element => (
          <li key={item.id} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <div className="min-w-0">
                <h4 className="font-semibold [overflow-wrap:anywhere]">{item.attributes["display-name"]}</h4>
                <p className="text-xs text-muted-foreground">
                  {item.attributes["cert-role"] === "managed"
                    ? "Managed"
                    : item.attributes["cert-role"] === "legacy_primary"
                      ? "Legacy primary"
                      : "Legacy old"}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={(): void => {
                    onEdit(item);
                  }}
                  aria-label={`Edit ${item.attributes["display-name"]}`}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={disabled}
                  onClick={(): void => {
                    onRemove(item);
                  }}
                  aria-label={`Revoke and delete ${item.attributes["display-name"]}`}
                >
                  Revoke and delete
                </Button>
              </div>
            </div>
            <CertificateDetails item={item} />
            {item.attributes["cert-role"] !== "managed" && (
              <p className="text-xs text-muted-foreground">
                You can rename this certificate here. To replace it, use SAML settings or add a managed certificate.
              </p>
            )}
          </li>
        ),
      )}
    </ul>
  );
}

function CertificateEditor({
  nameInput,
  changed,
  editing,
  name,
  cert,
  busy,
  setName,
  setCert,
  submit,
  resetEditor,
}: Readonly<{
  nameInput: React.RefObject<HTMLInputElement | null>;
  changed: boolean;
  editing: Certificate | null;
  name: string;
  cert: string;
  busy: boolean;
  setName: (value: string) => void;
  setCert: (value: string) => void;
  submit: (event: React.SyntheticEvent) => void;
  resetEditor: () => void;
}>): React.JSX.Element {
  return (
    <form onSubmit={submit} className="space-y-3 pt-1">
      <h4 className="font-semibold [overflow-wrap:anywhere]">
        {editing === null ? "Add trusted certificate" : `Edit ${editing.attributes["display-name"]}`}
      </h4>
      {changed && (
        <p role="alert" className="text-warning-text">
          This certificate changed or was removed. Cancel editing and check the updated list.
        </p>
      )}
      <div className="grid gap-1.5">
        <label htmlFor="managed-saml-name" className="font-medium">
          Certificate display name
        </label>
        <Input
          id="managed-saml-name"
          ref={nameInput}
          required
          value={name}
          autoComplete="off"
          disabled={busy || changed}
          onInput={(event): void => {
            setName(event.currentTarget.value);
          }}
        />
      </div>
      {(editing === null || editing.attributes["cert-role"] === "managed") && (
        <div className="grid gap-1.5">
          <label htmlFor="managed-saml-pem" className="font-medium">
            {editing === null ? "Certificate PEM" : "Replacement certificate PEM (leave blank to keep)"}
          </label>
          <Textarea
            id="managed-saml-pem"
            rows={4}
            className="font-mono sm:text-xs"
            autoComplete="off"
            required={editing === null}
            value={cert}
            disabled={busy || changed}
            spellCheck={false}
            onInput={(event): void => {
              setCert(event.currentTarget.value);
            }}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          disabled={busy || changed || name.trim() === "" || (editing === null && cert.trim() === "")}
        >
          {editing === null ? "Add certificate" : "Save certificate"}
        </Button>
        {editing !== null && (
          <Button type="button" variant="outline" disabled={busy} onClick={resetEditor}>
            Cancel editing
          </Button>
        )}
      </div>
    </form>
  );
}
