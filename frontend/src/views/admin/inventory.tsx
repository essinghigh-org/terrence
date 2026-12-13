import { useState } from "react";
import { Link } from "react-router-dom";
import { Search } from "lucide-react";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { DataItem } from "./types";

function engineLabel(engine: string | undefined): string {
  if (engine === "terraform") return "Terraform";
  if (engine === "tofu") return "OpenTofu";
  return engine ?? "—";
}

function InventoryRow({ item, workspace }: Readonly<{ item: DataItem; workspace: boolean }>): React.JSX.Element {
  const attrs = item.attributes;
  const name = attrs.name ?? item.id;
  const org = attrs["organization-name"];
  const href = workspace
    ? org === undefined
      ? null
      : `/app/${encodeURIComponent(org)}/workspaces/${encodeURIComponent(name)}`
    : `/app/${encodeURIComponent(name)}/workspaces`;
  const label = workspace && org !== undefined ? `${org} / ${name}` : name;
  const primary = workspace
    ? attrs["auto-apply"] === undefined
      ? "Unknown"
      : attrs["auto-apply"]
        ? "Enabled"
        : "Disabled"
    : engineLabel(attrs["default-iac-binary"]);
  const secondary = workspace ? (
    attrs.locked === true ? (
      <span className="font-medium text-warning-text">Locked</span>
    ) : (
      "Unlocked"
    )
  ) : (
    (attrs["default-terraform-version"] ?? "—")
  );
  return (
    <TableRow>
      <TableCell className="whitespace-normal [overflow-wrap:anywhere]">
        {href === null ? (
          label
        ) : (
          <Link to={href} className="font-medium hover:text-primary hover:underline">
            {label}
          </Link>
        )}
        {item.id !== name && <p className="mt-1 font-mono text-xs text-muted-foreground">{item.id}</p>}
        <p className="mt-2 text-sm text-muted-foreground @xl:hidden">
          {workspace && "Auto-apply "}
          {primary} · {secondary}
        </p>
      </TableCell>
      <TableCell className="hidden @xl:table-cell">{primary}</TableCell>
      <TableCell className="hidden @xl:table-cell">{secondary}</TableCell>
    </TableRow>
  );
}

export function AdminInventory({
  items,
  workspace,
}: Readonly<{ items: DataItem[]; workspace: boolean }>): React.JSX.Element {
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const kind = workspace ? "workspaces" : "organizations";
  const rows =
    search === ""
      ? items
      : items.filter(({ attributes, id }): boolean =>
          [attributes.name, attributes["organization-name"], id].some(
            (value): boolean => value?.toLowerCase().includes(search) === true,
          ),
        );
  return (
    <Card className="@container pb-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-0 max-w-md flex-1 basis-56">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            className="pl-9"
            aria-label={`Search ${kind}`}
            autoComplete="off"
            placeholder={workspace ? "Search by name, organization or ID…" : "Search by name…"}
            value={query}
            onInput={(event): void => {
              setQuery(event.currentTarget.value);
            }}
          />
        </div>
        <p role="status" className="text-sm tabular-nums text-muted-foreground">
          {rows.length} of {items.length}
        </p>
      </CardHeader>
      <Table scrollLabel={workspace ? "Workspace inventory" : "Organization inventory"} className="border-t">
        <TableHeader>
          <TableRow>
            <TableHead>{workspace ? "Organization / workspace" : "Organization"}</TableHead>
            <TableHead className="hidden @xl:table-cell">{workspace ? "Auto-apply" : "Default engine"}</TableHead>
            <TableHead className="hidden @xl:table-cell">{workspace ? "Lock status" : "Default version"}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length > 0 ? (
            rows.map((item): React.JSX.Element => <InventoryRow key={item.id} item={item} workspace={workspace} />)
          ) : (
            <TableRow>
              <TableCell colSpan={3} className="py-8 text-center whitespace-normal text-muted-foreground">
                {search === "" ? (
                  `No ${kind} found.`
                ) : (
                  <>
                    No {kind} match your search.
                    <Button
                      variant="link"
                      onClick={(): void => {
                        setQuery("");
                      }}
                    >
                      Clear search
                    </Button>
                  </>
                )}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </Card>
  );
}
