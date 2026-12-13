import { expect, test } from "bun:test";
import { render, within } from "@testing-library/react";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../src/components/ui/table";

test("tables expose a keyboard-focusable horizontal scroll region", () => {
  const view = render(
    <Table scrollLabel="Workspace results">
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableCell>production</TableCell>
        </TableRow>
      </TableBody>
    </Table>,
  );
  const region = view.getByRole("region", { name: "Workspace results" });
  expect(region.tabIndex).toBe(0);
  region.focus();
  expect(document.activeElement).toBe(region);
  const results = within(region);
  expect(results.getByRole("columnheader", { name: "Name" })).toBeTruthy();
  expect(results.getByRole("cell", { name: "production" })).toBeTruthy();
});
