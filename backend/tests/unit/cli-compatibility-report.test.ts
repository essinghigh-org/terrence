import { expect, test } from "bun:test";
import { compatibilityPage } from "../../scripts/report-cli-compatibility";
import matrix from "../e2e/cli_matrix.json";
import surface from "../e2e/provider_surface.json";
import lifecycleContract from "../../src/data/provider_lifecycle_contract.json" with { type: "json" };
import type { LifecycleContract, LifecycleEvidence } from "../../src/lib/provider-lifecycle";

const contract = lifecycleContract as LifecycleContract;

function lifecycleEvidence(): LifecycleEvidence {
  return {
    contract_version: contract.version,
    fixtures: contract.fixtures.map((fixture) => ({
      id: fixture.id,
      status: "passed",
      resources: fixture.addresses ?? fixture.resources.map((type) => `${type}.example`),
      behaviors: fixture.required_behaviors,
      ...(fixture.required_behaviors.includes("normalized-state-convergence")
        ? { normalized_state: { baseline_sha256: "a".repeat(64), restored_sha256: "a".repeat(64), equivalent: true } }
        : {}),
    })),
  };
}

test("compatibility publication requires every pinned journey and verified digest", () => {
  const later = "tfe_no_code_module";
  const catalog = surface.resources.filter((resource) => resource.status === "covered" && resource.name !== later);
  const reports = (["terraform", "tofu"] as const).flatMap((engine) =>
    (["floor", "current"] as const).map((tier) => ({
      fixture: "backend/tests/e2e/provider_e2e.test.ts",
      engine,
      tier,
      execution_mode: "real-cli",
      versions: {
        terraform_version: matrix[engine][tier],
        provider_selections: {
          [engine === "terraform" ? "registry.terraform.io/hashicorp/tfe" : "registry.opentofu.org/hashicorp/tfe"]:
            surface.provider.split(" v")[1],
        },
      },
      database: "sqlite",
      sandbox: "disabled",
      completedAt: "2026-09-06T00:00:00.000Z",
      binarySha256: "a".repeat(64),
      lifecycle_contract: lifecycleEvidence(),
      claims: [
        {
          resources: [
            "tfe_workspace.ws",
            "tfe_variable.var",
            "tfe_variable_set.vs",
            "tfe_team.team",
            "tfe_project.proj",
            "tfe_policy.policy",
            "tfe_notification_configuration.nc",
            "tfe_registry_module.regmod",
            ...catalog.map(({ name }) => `${name}.fixture`),
          ],
          behaviors: ["create", "read", "two-unchanged-plans", "unchanged-apply", "destroy"],
        },
        { resources: [`${later}.ncm`], behaviors: ["create", "present-in-state", "destroy"] },
        {
          resources: surface.data_sources
            .filter((item) => item.status === "covered")
            .map(({ name }) => `data.${name}.fixture`),
          behaviors: ["read", "present-in-state"],
        },
        {
          resources: ["terraform_data.probe"],
          behaviors: [
            "remote-init",
            "remote-plan",
            "interactive-apply-approval",
            "remote-state-pull",
            "remote-unchanged-plan",
          ],
        },
        {
          resources: ["tfe_variable_set.vs"],
          behaviors: [
            "set-description",
            "clear-description",
            "restore-description",
            "unchanged-plan-after-each-update",
          ],
        },
        {
          resources: contract.fixtures
            .filter((fixture) => fixture.required_behaviors.includes("import-minimal"))
            .flatMap((fixture) => fixture.addresses ?? []),
          behaviors: ["import-minimal-config", "unchanged-plan-after-import", "same-id-after-import"],
        },
      ],
    })),
  );
  expect(compatibilityPage(reports)).toContain(`| Terraform | floor | ${matrix.terraform.floor} |`);
  expect(() => compatibilityPage(reports.slice(1))).toThrow("Missing successful");
  for (const replacement of [
    { ...reports[0], execution_mode: "simulated" },
    { ...reports[0], binarySha256: "unverified" },
    { ...reports[0], claims: [] },
    { ...reports[0], claims: [null] },
    { ...reports[0], tier: "experimental" },
    { ...reports[0], sandbox: "required" },
    { ...reports[0], versions: { terraform_version: matrix.terraform.floor, provider_selections: {} } },
    { ...reports[0], lifecycle_contract: { contract_version: contract.version, fixtures: [] } },
  ]) {
    expect(() => compatibilityPage([replacement, ...reports.slice(1)])).toThrow();
  }

  const first = reports[0]!;
  // A data source and a resource can share a name. Losing either record in
  // just one CLI profile must block publication, even if all named tests pass.
  for (const name of [later, `data.${later}`, "tfe_provider_set"]) {
    const claims = first.claims.map((claim) => ({
      ...claim,
      resources: claim.resources.filter((address) => !address.startsWith(`${name}.`)),
    }));
    expect(() => compatibilityPage([{ ...first, claims }, ...reports.slice(1)])).toThrow(
      `Missing terraform floor provider evidence for ${name}`,
    );
  }
  const { fixtures } = first.lifecycle_contract;
  // A valid ID for a different variable, or a wildcard claim for every
  // team, cannot substitute for importing the objects in the fixture.
  for (const [original, replacement] of [
    ["tfe_variable.vs_var", "tfe_variable.var_env"],
    ["tfe_team.team", "tfe_team.*"],
  ] as const) {
    const substitute = (address: string): string => (address === original ? replacement : address);
    const claims = first.claims.map((claim) =>
      claim.behaviors.includes("import-minimal-config")
        ? { ...claim, resources: claim.resources.map(substitute) }
        : claim,
    );
    expect(() => compatibilityPage([{ ...first, claims }, ...reports.slice(1)])).toThrow("Incomplete CLI journey");
    const lifecycle_contract = {
      ...first.lifecycle_contract,
      fixtures: fixtures.map((fixture) => ({
        ...fixture,
        resources: fixture.resources.map(substitute),
      })),
    };
    expect(() => compatibilityPage([{ ...first, lifecycle_contract }, ...reports.slice(1)])).toThrow(
      "wrong resource instances",
    );
  }
  const workspace = fixtures[0]!;
  const rest = fixtures.slice(1);
  for (const invalid of [
    [{ ...workspace, status: "failed" }, ...fixtures],
    [{ ...workspace, resources: [] }, ...rest],
    [{ ...workspace, behaviors: workspace.behaviors.filter((b) => b !== "read") }, ...rest],
    [{ ...workspace, normalized_state: undefined }, ...rest],
    [{ ...workspace, normalized_state: { equivalent: true, baseline_sha256: "", restored_sha256: "" } }, ...rest],
    [{ ...workspace, normalized_state: { ...workspace.normalized_state, restored_sha256: "b".repeat(64) } }, ...rest],
  ]) {
    const lifecycle_contract = { ...first.lifecycle_contract, fixtures: invalid };
    expect(() => compatibilityPage([{ ...first, lifecycle_contract }, ...reports.slice(1)])).toThrow(
      "Invalid provider lifecycle contract evidence",
    );
  }
});
