import { formatDateTime } from "../../lib/utils";
import { Card } from "../../components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table";
import type { DataItem } from "./types";

export function AuditAdmin({ auditLogs }: Readonly<{ auditLogs: DataItem[] }>): React.JSX.Element {
  return (
    <Card className="@container py-0">
      <Table scrollLabel="Site audit log" className="table-fixed">
        <TableHeader>
          <TableRow>
            <TableHead>Action</TableHead>
            <TableHead className="hidden @2xl:table-cell">Resource</TableHead>
            <TableHead className="hidden @2xl:table-cell">Actor</TableHead>
            <TableHead className="hidden @2xl:table-cell">Timestamp</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {auditLogs.length === 0 ? (
            <TableRow>
              <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                No audit log entries recorded.
              </TableCell>
            </TableRow>
          ) : (
            auditLogs.map(({ id, attributes }): React.JSX.Element => {
              const username = attributes["actor-username"];
              const email = attributes["actor-email"];
              const actor = username ?? email ?? "System";
              const timestamp = formatDateTime(attributes["created-at"]);
              const resource = attributes["resource-type"];
              const resourceId = attributes["resource-id"] ?? "—";
              const showEmail = email !== null && email !== undefined && email !== actor;
              return (
                <TableRow key={id} className="*:whitespace-normal *:[overflow-wrap:anywhere]">
                  <TableCell>
                    <span className="font-medium">{attributes.action}</span>
                    <div className="mt-1 space-y-1 text-muted-foreground @2xl:hidden">
                      <p>
                        {resource} <code className="text-xs">{resourceId}</code>
                      </p>
                      <p>
                        {actor}
                        {showEmail && ` (${email})`}
                      </p>
                      <p>{timestamp}</p>
                    </div>
                  </TableCell>
                  <TableCell className="hidden @2xl:table-cell">
                    {resource}
                    <code className="block text-xs text-muted-foreground">{resourceId}</code>
                  </TableCell>
                  <TableCell className="hidden @2xl:table-cell">
                    {actor}
                    {showEmail && <span className="block text-xs text-muted-foreground">{email}</span>}
                  </TableCell>
                  <TableCell className="hidden text-muted-foreground @2xl:table-cell">{timestamp}</TableCell>
                </TableRow>
              );
            })
          )}
        </TableBody>
      </Table>
    </Card>
  );
}
