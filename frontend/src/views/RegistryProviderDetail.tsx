import { Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";

import { EmptyState } from "../components/EmptyState";
import { PageHeader, PageShell } from "../components/PageHeader";
import { RegistryArtifactTags } from "../components/RegistryArtifactTags";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Select, SelectItem } from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { toast } from "../components/ui/toast";
import { useOrganizationPermissions } from "../hooks/useOrganizationPermissions";
import { fetchApi } from "../lib/api";
import { isRecord, isString } from "../lib/type-guards";
import { copyTextToClipboard, formatDate } from "../lib/utils";

type Platform = Readonly<{ id: string; os: string; arch: string; filename: string; shasum: string }>;
type Version = Readonly<{
  id: string;
  version: string;
  protocols: readonly string[];
  keyId: string | null;
  createdAt: string;
}>;

function stringValue(value: unknown): string {
  return isString(value) ? value : "";
}

function platformFromResource(raw: unknown): Platform {
  const item = isRecord(raw) ? raw : {};
  const attributes = isRecord(item["attributes"]) ? item["attributes"] : {};
  return {
    id: stringValue(item["id"]),
    os: stringValue(attributes["os"]),
    arch: stringValue(attributes["arch"]),
    filename: stringValue(attributes["filename"]),
    shasum: stringValue(attributes["shasum"]),
  };
}

function versionFromResource(raw: unknown): Version {
  const item = isRecord(raw) ? raw : {};
  const attributes = isRecord(item["attributes"]) ? item["attributes"] : {};
  return {
    id: stringValue(item["id"]),
    version: stringValue(attributes["version"]),
    protocols: Array.isArray(attributes["protocols"]) ? attributes["protocols"].filter(isString) : [],
    keyId: isString(attributes["key-id"]) ? attributes["key-id"] : null,
    createdAt: stringValue(attributes["created-at"]),
  };
}

async function copy(value: string, label: string): Promise<void> {
  const success = await copyTextToClipboard(value);
  toast.add(
    success
      ? { title: `${label} copied`, type: "success" }
      : { title: `Could not copy ${label.toLowerCase()}`, type: "error" },
  );
}

// The API publishes versions in descending order. Load builds for the selected
// version only, and keep release navigation usable if that one request fails.
function Platforms({ versionId }: Readonly<{ versionId: string }>): React.JSX.Element {
  const [platforms, setPlatforms] = useState<Platform[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect((): (() => void) => {
    const controller = new AbortController();
    setError(null);
    void fetchApi<{ data: unknown[] }>(`/registry-provider-versions/${encodeURIComponent(versionId)}/platforms`, {
      signal: controller.signal,
    })
      .then((result): void => {
        if (!controller.signal.aborted) setPlatforms(result.data.map(platformFromResource));
      })
      .catch((caught: unknown): void => {
        if (!controller.signal.aborted)
          setError(caught instanceof Error ? caught.message : "Platform builds could not be loaded.");
      });
    return (): void => {
      controller.abort();
    };
  }, [versionId, retry]);

  if (error !== null)
    return (
      <div role="alert" className="space-y-2">
        <p className="text-foreground [overflow-wrap:anywhere]">{error}</p>
        <Button
          variant="outline"
          onClick={(): void => {
            setRetry((count): number => count + 1);
          }}
        >
          Retry loading builds
        </Button>
      </div>
    );
  if (platforms === null)
    return (
      <p role="status" className="flex items-center gap-2 text-muted-foreground">
        <Spinner /> Loading builds…
      </p>
    );
  if (platforms.length === 0)
    return <p className="text-muted-foreground">No builds have been uploaded for this version.</p>;

  return (
    <ul className="divide-y">
      {platforms.map(
        (platform): React.JSX.Element => (
          <li
            key={platform.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 py-4 first:pt-0 last:pb-0 [overflow-wrap:anywhere]"
          >
            <span className="font-semibold">
              {platform.os}/{platform.arch}
            </span>
            <p className="col-span-full text-sm">{platform.filename}</p>
            <code className="col-span-full select-all text-xs text-muted-foreground">
              {platform.shasum === "" ? "No checksum published" : platform.shasum}
            </code>
            {platform.shasum !== "" && (
              <Button
                aria-label={`Copy checksum for ${platform.os}/${platform.arch}`}
                variant="ghost"
                size="sm"
                className="col-start-2 row-start-1"
                onClick={(): void => {
                  void copy(platform.shasum, "Checksum");
                }}
              >
                <Copy aria-hidden="true" /> Copy checksum
              </Button>
            )}
          </li>
        ),
      )}
    </ul>
  );
}

function Release({ versions }: Readonly<{ versions: readonly Version[] }>): React.JSX.Element {
  const [params, setParams] = useSearchParams();
  const requested = params.get("version");
  const selected = versions.find((version): boolean => version.version === requested) ?? versions[0];
  if (selected === undefined)
    return (
      <EmptyState title="No provider versions" description="Publish a version to list its builds and checksums here." />
    );
  return (
    <div className="min-w-0 space-y-5">
      <Card>
        <CardContent className="grid gap-4 [overflow-wrap:anywhere] @lg:grid-cols-2">
          <label className="space-y-1">
            <span className="block text-xs text-muted-foreground">Version</span>
            <Select
              aria-label="Select provider version"
              value={selected.version}
              onValueChange={(version): void => {
                const next = new URLSearchParams(params);
                next.set("version", version);
                setParams(next);
              }}
            >
              {versions.map(
                (version): React.JSX.Element => (
                  <SelectItem key={version.id} value={version.version}>
                    {version.version}
                  </SelectItem>
                ),
              )}
            </Select>
          </label>
          <div>
            <p className="text-xs text-muted-foreground">Published</p>
            <p className="mt-2">{formatDate(selected.createdAt, "Unknown publication date")}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Signing key</p>
            <p className="mt-1 font-mono text-xs">{selected.keyId ?? "Unsigned"}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Protocols</p>
            <p className="mt-1">{selected.protocols.length === 0 ? "Unknown" : selected.protocols.join(", ")}</p>
          </div>
          {requested !== null && requested !== selected.version && (
            <p role="status" className="col-span-full text-warning-text">
              The requested version is unavailable. Showing {selected.version}.
            </p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>
            <h2>Platform builds</h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Platforms key={selected.id} versionId={selected.id} />
        </CardContent>
      </Card>
    </div>
  );
}

export function RegistryProviderDetail(): React.JSX.Element {
  const { orgName = "", namespace = "", name = "" } = useParams();
  const endpoint = `/organizations/${encodeURIComponent(orgName)}/registry-providers/private/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
  return <Provider key={endpoint} endpoint={endpoint} orgName={orgName} namespace={namespace} name={name} />;
}

function Provider({
  orgName,
  namespace,
  name,
  endpoint,
}: Readonly<{
  orgName: string;
  namespace: string;
  name: string;
  endpoint: string;
}>): React.JSX.Element {
  const permissions = useOrganizationPermissions(orgName);
  const [providerId, setProviderId] = useState("");
  const [versions, setVersions] = useState<Version[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect((): (() => void) => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      const { signal } = controller;
      const { data } = await fetchApi<{ data: { id: string } }>(endpoint, { signal });
      signal.throwIfAborted();
      const releases = await fetchApi<{ data: unknown[] }>(
        `/registry-providers/${encodeURIComponent(data.id)}/versions`,
        { signal },
      );
      if (!signal.aborted) {
        setVersions(releases.data.map(versionFromResource));
        setProviderId(data.id);
      }
    };
    void load().catch((caught: unknown): void => {
      if (!controller.signal.aborted)
        setError(caught instanceof Error ? caught.message : "Provider could not be loaded.");
    });
    return (): void => {
      controller.abort();
    };
  }, [endpoint]);

  const registryPath = `/app/${encodeURIComponent(orgName)}/registry?tab=providers`;
  const source = `${window.location.host}/${namespace}/${name}`;
  return (
    <PageShell>
      <PageHeader
        breadcrumbs={[{ label: "Registry providers", to: registryPath }, { label: name }]}
        title={name}
        description={<code className="select-all [overflow-wrap:anywhere]">{source}</code>}
        action={
          providerId !== "" && (
            <Button
              variant="outline"
              onClick={(): void => {
                void copy(source, "Provider source");
              }}
            >
              <Copy aria-hidden="true" /> Copy source
            </Button>
          )
        }
      />
      {error !== null ? (
        <div role="alert">
          <EmptyState
            illustration="failed"
            title="Provider unavailable"
            description={error}
            actionHref={registryPath}
            actionLabel="Back to registry"
          />
        </div>
      ) : providerId === "" ? (
        <div className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner /> Loading provider…
        </div>
      ) : (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="@container min-w-0">
            <Release versions={versions} />
          </div>
          <aside className="min-w-0">
            <RegistryArtifactTags
              key={providerId}
              kind="providers"
              artifactId={providerId}
              updatePath={endpoint}
              canManage={permissions.loaded && permissions.has("can-manage-providers")}
            />
          </aside>
        </div>
      )}
    </PageShell>
  );
}
