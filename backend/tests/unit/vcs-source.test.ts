import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { configuredVcsSourceIdentity, vcsSourceMatchesConnection, vcsSourceIdentity } from "../../src/lib/vcs-source";

describe("VCS source identity", () => {
  test("canonicalizes provider API aliases without losing enterprise hosts", () => {
    expect(vcsSourceIdentity("github", "https://github.com/acme/project.git")).toEqual({
      provider: "github",
      host: "github.com",
    });
    expect(vcsSourceIdentity("github", "https://api.github.com/repos/acme/project")).toEqual({
      provider: "github",
      host: "github.com",
    });
    expect(vcsSourceIdentity("github", "https://github.example/acme/project.git")).toEqual({
      provider: "github",
      host: "github.example",
    });
    expect(vcsSourceIdentity("bitbucket", "https://api.bitbucket.org/2.0/repositories/acme/project")).toEqual({
      provider: "bitbucket",
      host: "bitbucket.org",
    });
  });

  test("uses the configured source URL before the API URL", () => {
    expect(
      configuredVcsSourceIdentity(
        "github",
        "github_enterprise",
        "https://github.example/api/v3",
        "https://github.example",
        12345,
      ),
    ).toEqual({ provider: "github", host: "github.example", installationId: 12345 });
    expect(configuredVcsSourceIdentity("github", "github", null, null)).toEqual({
      provider: "github",
      host: "github.com",
    });
    expect(configuredVcsSourceIdentity("gitlab", "gitlab", null, null)).toEqual({
      provider: "gitlab",
      host: "gitlab.com",
    });
  });

  test("rejects non-source URLs and URLs containing ambiguous authority data", () => {
    expect(vcsSourceIdentity("github", "git@github.com:acme/project.git")).toBeUndefined();
    expect(vcsSourceIdentity("github", "https://user:password@github.com/acme/project.git")).toBeUndefined();
    expect(vcsSourceIdentity("github", "https://github.com/acme/project?ref=main")).toBeUndefined();
    expect(vcsSourceIdentity("github", "https://github.com/acme/project#main")).toBeUndefined();
    expect(vcsSourceIdentity("github", "http://github.example/acme/project", 12345, true)).toBeUndefined();
    expect(
      configuredVcsSourceIdentity("github", "github_enterprise", "http://github.example/api/v3", null, 12345, true),
    ).toBeUndefined();
  });

  // Regression: 8986dce 5dc9b22
  test("a connection accepts its own origin and installation only", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 1024, max: 65534 }),
        (installationId, port) => {
          const host = `vcs-${installationId}.example:${port}`;
          const app = configuredVcsSourceIdentity(
            "github",
            "github_enterprise",
            `https://${host}/api/v3`,
            null,
            installationId,
          );
          const delivery = vcsSourceIdentity(
            "github",
            `https://${host.toUpperCase()}/acme/project.git`,
            installationId,
          );
          if (app === undefined || delivery === undefined) throw new Error("Missing valid source identity");
          expect(vcsSourceMatchesConnection(app, delivery)).toBe(true);
          expect(vcsSourceMatchesConnection(app, { ...delivery, provider: "gitlab" })).toBe(false);
          expect(vcsSourceMatchesConnection(app, { ...delivery, host: `other.${host}` })).toBe(false);
          expect(
            vcsSourceMatchesConnection(app, { ...delivery, host: `vcs-${installationId}.example:${port + 1}` }),
          ).toBe(false);
          expect(vcsSourceMatchesConnection(app, { ...delivery, installationId: installationId + 1 })).toBe(false);
          const oauth = { provider: "github", host } as const;
          expect(vcsSourceMatchesConnection(app, oauth)).toBe(false);
          expect(vcsSourceMatchesConnection(oauth, delivery)).toBe(true);
        },
      ),
      { seed: 195 },
    );
  });
});

test("Azure DevOps source identity isolates organizations on the shared HTTPS origin", () => {
  const source = configuredVcsSourceIdentity(
    "azure_devops",
    "ado_services",
    "https://dev.azure.com",
    null,
    undefined,
    false,
    "Acme",
  );
  expect(source).toEqual({ provider: "azure_devops", host: "dev.azure.com", organization: "acme" });
  if (source === undefined) throw new Error("Missing valid Azure source");
  expect(
    vcsSourceMatchesConnection(source, { provider: "azure_devops", host: "dev.azure.com", organization: "other" }),
  ).toBe(false);
  expect(vcsSourceMatchesConnection(source, { provider: "azure_devops", host: "dev.azure.com" })).toBe(false);
  expect(
    vcsSourceMatchesConnection(source, { provider: "azure_devops", host: "dev.azure.com", organization: "acme" }),
  ).toBe(true);
  expect(
    configuredVcsSourceIdentity(
      "azure_devops",
      "ado_services",
      "https://dev.azure.com/other",
      null,
      undefined,
      false,
      "acme",
    ),
  ).toBeUndefined();
});
