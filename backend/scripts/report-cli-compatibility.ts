import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import matrix from "../tests/e2e/cli_matrix.json";
import surface from "../tests/e2e/provider_surface.json";
import lifecycleContract from "../src/data/provider_lifecycle_contract.json" with { type: "json" };
import { assertLifecycleEvidence, type LifecycleContract, type LifecycleEvidence } from "../src/lib/provider-lifecycle";

type Report = {
  fixture: string;
  execution_mode: "real-cli";
  engine: "terraform" | "tofu";
  versions: { terraform_version: string; provider_selections: Record<string, string> };
  tier: string;
  binarySha256: string;
  database: string;
  sandbox: string;
  completedAt: string;
  lifecycle_contract: LifecycleEvidence;
  claims: { resources: string[]; behaviors: string[] }[];
};

const providerLifecycleContract = lifecycleContract as LifecycleContract;
const imports = providerLifecycleContract.fixtures
  .filter((fixture) => fixture.required_behaviors.includes("import-minimal"))
  .flatMap((fixture) => fixture.addresses ?? []);
const managed = surface.resources.filter((item) => item.status === "covered");
const sources = surface.data_sources.filter((item) => item.status === "covered");

// The named lifecycle fixtures only cover part of the catalog. An older
// artifact can pass those checks while omitting an entire later apply.
function requireCatalog(report: Report): void {
  const seen = new Set<string>();
  for (const { resources, behaviors } of report.claims) {
    const present = behaviors.includes("present-in-state");
    const read = behaviors.includes("read");
    const created = behaviors.includes("create") && behaviors.includes("destroy");
    for (const address of resources) {
      const match = /^((data\.)?tfe_\w+)\.[\w-]+$/.exec(address);
      if (match?.[1] && (match[2] ? read && present : created && (read || present))) seen.add(match[1]);
    }
  }
  const missing = [...managed.map(({ name }) => name), ...sources.map(({ name }) => `data.${name}`)].filter(
    (name) => !seen.has(name),
  );
  if (missing.length)
    throw new Error(`Missing ${report.engine} ${report.tier} provider evidence for ${missing.join(", ")}`);
}

/** Refuse a partial matrix instead of publishing a misleading support table. */
export function compatibilityPage(input: readonly unknown[]): string {
  const providerVersion = /v(\d+\.\d+\.\d+)/.exec(surface.provider)?.[1];
  if (!providerVersion) throw new Error("Provider catalog has no version pin");
  const reports = input.map((raw): Report => {
    const report = raw as Partial<Report> | null;
    if (
      report === null ||
      typeof report !== "object" ||
      report.fixture !== "backend/tests/e2e/provider_e2e.test.ts" ||
      report.execution_mode !== "real-cli" ||
      !["terraform", "tofu"].includes(report.engine ?? "") ||
      typeof report.versions?.terraform_version !== "string" ||
      typeof report.binarySha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(report.binarySha256) ||
      typeof report.completedAt !== "string" ||
      !Number.isFinite(Date.parse(report.completedAt)) ||
      report.lifecycle_contract === undefined ||
      !Array.isArray(report.claims) ||
      !report.claims.every((claim: unknown): boolean => {
        if (typeof claim !== "object" || claim === null) return false;
        const item = claim as Record<string, unknown>;
        return (
          Array.isArray(item["resources"]) &&
          Array.isArray(item["behaviors"]) &&
          item["resources"].every((value: unknown): boolean => typeof value === "string") &&
          item["behaviors"].every((value: unknown): boolean => typeof value === "string")
        );
      })
    ) {
      throw new Error("Invalid CLI lifecycle evidence");
    }
    try {
      assertLifecycleEvidence(providerLifecycleContract, report.lifecycle_contract);
    } catch (error) {
      throw new Error(
        `Invalid provider lifecycle contract evidence: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return report as Report;
  });
  const rows: string[] = [];
  for (const engine of ["terraform", "tofu"] as const) {
    for (const tier of ["floor", "current"] as const) {
      const version = matrix[engine][tier];
      const report = reports
        .filter(
          (item): boolean =>
            item.engine === engine &&
            item.versions.terraform_version === version &&
            item.database === "sqlite" &&
            item.sandbox === "disabled" &&
            item.tier === tier,
        )
        .sort((a, b): number => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
      if (report === undefined) throw new Error(`Missing successful ${engine} ${version} (${tier}) evidence`);
      const provider =
        report.versions.provider_selections?.[
          engine === "terraform" ? "registry.terraform.io/hashicorp/tfe" : "registry.opentofu.org/hashicorp/tfe"
        ];
      if (provider !== providerVersion) throw new Error(`Untracked provider in ${engine} ${version} evidence`);
      requireCatalog(report);
      const hasClaim = (resource: string, behaviors: readonly string[]): boolean =>
        report.claims.some(
          (claim): boolean =>
            claim.resources.includes(resource) &&
            behaviors.every((behavior): boolean => claim.behaviors.includes(behavior)),
        );
      for (const resource of [
        "tfe_workspace.ws",
        "tfe_variable.var",
        "tfe_variable_set.vs",
        "tfe_team.team",
        "tfe_project.proj",
        "tfe_policy.policy",
        "tfe_notification_configuration.nc",
        "tfe_registry_module.regmod",
      ]) {
        if (!hasClaim(resource, ["create", "read", "two-unchanged-plans", "unchanged-apply", "destroy"]))
          throw new Error(`Missing ${resource} lifecycle proof for ${engine} ${version}`);
      }
      if (
        !hasClaim("terraform_data.probe", [
          "remote-init",
          "remote-plan",
          "interactive-apply-approval",
          "remote-state-pull",
          "remote-unchanged-plan",
        ]) ||
        !hasClaim("tfe_variable_set.vs", [
          "set-description",
          "clear-description",
          "restore-description",
          "unchanged-plan-after-each-update",
        ]) ||
        !imports.every((address) =>
          hasClaim(address, ["import-minimal-config", "unchanged-plan-after-import", "same-id-after-import"]),
        )
      )
        throw new Error(`Incomplete CLI journey for ${engine} ${version}`);
      rows.push(
        `| ${engine === "terraform" ? "Terraform" : "OpenTofu"} | ${tier} | ${version} | ${new Date(report.completedAt).toISOString()} | \`${report.binarySha256}\` |`,
      );
    }
  }
  return `---
title: Tested CLI compatibility
category: Compatibility
order: 11
description: Generated results from the successful pinned CLI compatibility matrix.
---

# Tested CLI compatibility

This snapshot comes from the four pinned CLI jobs. Each job used a local worker, SQLite and a trusted HTTPS proxy with \`hashicorp/tfe ${providerVersion}\`. Each CLI archive passed an upstream checksum check. The table records the SHA-256 digest of each executable.

| CLI | Pin | Tested version | Completed (UTC) | Binary SHA-256 |
|---|---|---|---|---|
${rows.join("\n")}

## What passed

The test signed in through the API and gave each CLI a token through its credentials helper. The CLI discovered and initialized the remote backend and ran a plan. The fixture approved an apply interactively, pulled the resulting state and confirmed that the next plan had no changes. The state round trip used plain JSON format v4.

Each result recorded ${managed.length} managed resource types and ${sources.length} data source types. The tests created managed resources, checked them through a read or a state lookup, and destroyed them. They also read the data sources and checked their addresses in state. The no-code module check also verifies the published module, namespace, version pin, enabled flag and allowed choices.

The [${providerLifecycleContract.fixtures.length} priority fixtures](compatibility-version.md#provider-lifecycle-evidence) check additional behavior. These include repeated plans, unchanged applies, permission checks, pagination, changing the default agent pool and restoring a cleared variable set description. A separate state imported ${imports.length} objects, matched their IDs against the originals and produced an unchanged plan. The scope differs by fixture. Recording a resource in state does not establish every import, update or null transition for that type.

## How to interpret the pins

The same remote workflow contract applies between the floor and current pins. Only the versions in the table ran in this matrix. Weekly canaries check newer releases separately. Versions below the floor are outside the supported range.

PostgreSQL and required sandbox jobs have separate results. Encrypted state, browser login, the agent protocol and future plan or state formats fall outside these four jobs.

The latest successful matrix publishes the \`cli-compatibility-report\` artifact. The [release procedure](compatibility-version.md#pinned-cli-matrix-and-canaries) explains how to refresh this snapshot.
`;
}

if (import.meta.main) {
  const [directory, output] = process.argv.slice(2);
  if (directory === undefined || output === undefined)
    throw new Error("Usage: report-cli-compatibility.ts RESULTS_DIR OUTPUT.md");
  const files = (await readdir(directory)).filter((name): boolean => name.endsWith("-lifecycle.json"));
  const reports = await Promise.all(
    files.map(async (name): Promise<unknown> => JSON.parse(await readFile(join(directory, name), "utf8")) as unknown),
  );
  await writeFile(output, compatibilityPage(reports));
}
