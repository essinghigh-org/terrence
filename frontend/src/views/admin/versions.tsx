import { TfpolicyVersionsAdmin } from "./tfpolicy-versions";
import { Plus, Trash2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table";
import { type DataItem } from "./types";
export function VersionsAdmin(
  props: Readonly<{
    saving: boolean;
    handleAddVersion: (event: React.SyntheticEvent) => Promise<void>;
    newVersion: string;
    setNewVersion: React.Dispatch<React.SetStateAction<string>>;
    newUrl: string;
    setNewUrl: React.Dispatch<React.SetStateAction<string>>;
    newSha: string;
    setNewSha: React.Dispatch<React.SetStateAction<string>>;
    tfVersions: DataItem[];
    setVersionToDelete: React.Dispatch<React.SetStateAction<{ id: string; label: string } | null>>;
  }>,
): React.JSX.Element {
  const {
    handleAddVersion,
    newVersion,
    setNewVersion,
    newUrl,
    setNewUrl,
    newSha,
    setNewSha,
    tfVersions,
    setVersionToDelete,
  } = props;
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader variant="section">
          <CardTitle className="text-base">Register a Terraform version</CardTitle>
          <CardDescription>
            Register a pinned Terraform or OpenTofu binary for workspace execution. A SHA256 checksum is strongly
            recommended when using a custom download URL.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={handleAddVersion}
            className="grid items-end gap-4 lg:grid-cols-2 xl:grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)_minmax(0,2fr)_auto]"
          >
            <div className="space-y-1 flex-1">
              <label className="text-sm font-medium" htmlFor="admin-version">
                Version
              </label>
              <Input
                id="admin-version"
                name="version"
                placeholder="1.6.2"
                value={newVersion}
                onChange={(event: React.ChangeEvent<HTMLInputElement>): void => {
                  setNewVersion(event.target.value);
                }}
                required
              />
            </div>
            <div className="space-y-1 flex-1">
              <label className="text-sm font-medium" htmlFor="admin-version-url">
                Download URL (optional)
              </label>
              <Input
                id="admin-version-url"
                name="download-url"
                type="url"
                placeholder="https://releases.hashicorp.com/terraform/…"
                value={newUrl}
                onChange={(event: React.ChangeEvent<HTMLInputElement>): void => {
                  setNewUrl(event.target.value);
                }}
              />
            </div>
            <div className="space-y-1 flex-1">
              <label className="text-sm font-medium" htmlFor="admin-version-sha">
                SHA256 (optional)
              </label>
              <Input
                id="admin-version-sha"
                name="sha256"
                autoComplete="off"
                placeholder="a1b2c3…"
                value={newSha}
                onChange={(event: React.ChangeEvent<HTMLInputElement>): void => {
                  setNewSha(event.target.value);
                }}
              />
            </div>
            <Button type="submit" disabled={props.saving} className="gap-2">
              <Plus className="h-4 w-4" /> Add version
            </Button>
          </form>
        </CardContent>
      </Card>
      <Card className="@container">
        <CardHeader variant="section">
          <CardTitle className="text-base">Available Terraform and OpenTofu versions</CardTitle>
          <CardDescription>
            Workspace settings choose which engine and version constraint to run. Custom binaries are downloaded and
            verified when a URL and checksum are provided.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="rounded-md border overflow-x-auto">
            <Table className="@max-3xl:block" scrollLabel="Available versions">
              <TableHeader className="@max-3xl:sr-only">
                <TableRow>
                  <TableHead className="px-4 py-3">Version</TableHead>
                  <TableHead className="px-4 py-3">URL</TableHead>
                  <TableHead className="px-4 py-3">SHA256</TableHead>
                  <TableHead className="px-4 py-3">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="@max-3xl:block">
                {tfVersions.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="px-4 py-6 text-center whitespace-normal text-muted-foreground">
                      No custom versions registered. Defaulting to the latest releases.
                    </TableCell>
                  </TableRow>
                ) : (
                  tfVersions.map(
                    (v): React.JSX.Element => (
                      <TableRow
                        key={v.id}
                        className="@max-3xl:grid @max-3xl:grid-cols-[minmax(0,1fr)_auto] @max-3xl:gap-2 @max-3xl:p-3 @max-3xl:*:p-0"
                      >
                        <TableCell className="px-4 py-3 font-semibold text-foreground">
                          {v.attributes.version}
                        </TableCell>
                        <TableCell className="@3xl:min-w-44 @max-3xl:col-span-2 max-w-xs text-xs text-muted-foreground whitespace-normal break-all">
                          {v.attributes.url ?? "Default download"}
                        </TableCell>
                        <TableCell className="@3xl:min-w-40 @max-3xl:col-span-2 max-w-56 text-xs font-mono text-muted-foreground whitespace-normal break-all">
                          {v.attributes.sha ?? "—"}
                        </TableCell>
                        <TableCell className="px-4 py-3 @max-3xl:row-start-1 @max-3xl:col-start-2">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive"
                            aria-label="Delete version"
                            disabled={props.saving}
                            onClick={(): void => {
                              setVersionToDelete({ id: v.id, label: v.attributes.version ?? v.id });
                            }}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ),
                  )
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
      <TfpolicyVersionsAdmin />
    </div>
  );
}
