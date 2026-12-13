export const TEST_ORG = "essinghigh-org";
export const TEST_WORKSPACE = "tf-deploy-github-repository";
export const TEST_RUN_ID = "423b4c6e-3b0b-4707-94c6-678d80c43f09";

export const TEST_PATHS = {
  workspace: `/app/${TEST_ORG}/workspaces/${TEST_WORKSPACE}`,
  runDetail: `/app/${TEST_ORG}/workspaces/${TEST_WORKSPACE}/runs/${TEST_RUN_ID}`,
  orgWorkspaces: `/app/${TEST_ORG}/workspaces`,
} as const;

const createdAt = "2026-01-01T00:00:00.000Z";
const runPath = `/api/v2/runs/${TEST_RUN_ID}`;
const orgPath = `/api/v2/organizations/${TEST_ORG}`;
const organization = {
  id: TEST_ORG,
  type: "organizations",
  attributes: {
    name: TEST_ORG,
    "created-at": createdAt,
    permissions: { "can-update": true, "can-destroy": true, "can-manage-users": true, "can-manage-workspaces": true },
  },
};
const resources = ["dns", "proxy", "cache"];
const changes = { "resource-additions": resources.length, "resource-changes": 0, "resource-destructions": 0 };
const plan = {
  id: "plan-" + TEST_RUN_ID,
  type: "plans",
  attributes: { status: "finished", "has-changes": true, ...changes, "log-read-url": null },
};
const apply = {
  id: "apply-" + TEST_RUN_ID,
  type: "applies",
  attributes: { status: "finished", ...changes, "log-read-url": null },
};
const workspace = {
  id: "ws-1",
  type: "workspaces",
  attributes: {
    name: TEST_WORKSPACE,
    "created-at": createdAt,
    "updated-at": createdAt,
    "execution-mode": "remote",
    "auto-apply": false,
    locked: false,
    "resource-count": resources.length,
    "current-run": { id: TEST_RUN_ID, status: "applied", "created-at": createdAt },
    permissions: {
      "can-update": true,
      "can-destroy": true,
      "can-queue-run": true,
      "can-lock": true,
      "can-unlock": true,
      "can-read-state": true,
    },
  },
  relationships: { organization: { data: { id: TEST_ORG, type: "organizations" } } },
};

function run(status: "planned" | "applied" | "applying") {
  return {
    id: TEST_RUN_ID,
    type: "runs",
    attributes: {
      status,
      "created-at": createdAt,
      message: "Deploy production infrastructure",
      "is-destroy": false,
      "plan-only": false,
      "auto-apply": false,
      "has-changes": true,
      ...changes,
      actions: {
        "is-cancelable": status === "applying",
        "is-confirmable": status === "planned",
        "is-discardable": status === "planned",
        "is-force-cancelable": false,
      },
      permissions: {
        "can-comment": true,
        "can-apply": true,
        "can-cancel": true,
        "can-discard": true,
        "can-force-cancel": true,
      },
    },
    relationships: {
      workspace: { data: { id: workspace.id, type: workspace.type } },
      plan: { data: { id: plan.id, type: plan.type } },
      apply: { data: status === "planned" ? null : { id: apply.id, type: apply.type } },
    },
  };
}

function pagination(count: number) {
  return { pagination: { "current-page": 1, "total-pages": 1, "total-count": count } };
}

export function workspaceList(rows: readonly { status?: string; tags?: string[] }[]): Response {
  const counts: Record<string, number> = {};
  const data = rows.map(({ status, tags }, i) => {
    if (status) counts[status] = (counts[status] ?? 0) + 1;
    const current = status ? { id: `run-${i}`, type: "runs" } : null;
    return {
      id: `ws-${i}`,
      type: "workspaces",
      attributes: {
        ...workspace.attributes,
        name: `lab-${i}`,
        "tag-names": tags,
        "current-run": current && { id: current.id, status, "created-at": createdAt },
      },
      relationships: { "current-run": { data: current } },
    };
  });
  const included = rows.flatMap(({ status }, i) =>
    status
      ? [
          {
            id: `run-${i}`,
            type: "runs",
            attributes: { status, message: "Check infrastructure changes", "created-at": createdAt },
          },
        ]
      : [],
  );
  return Response.json({
    data,
    included,
    meta: {
      "workspace-summary": { total: rows.length, locked: 0, "run-statuses": counts },
      ...pagination(rows.length),
    },
  });
}

export function runFixture(path: string, status: "planned" | "applied" | "applying"): Response | undefined {
  if (path === runPath)
    return Response.json({
      data: run(status),
      included: status === "planned" ? [plan] : [plan, apply],
    });
  if (path === runPath + "/plan") return Response.json({ data: plan });
  if (path === "/api/v2/applies/" + apply.id)
    return Response.json({
      data: status === "applying" ? { ...apply, attributes: { ...apply.attributes, status: "running" } } : apply,
    });
  if (path === "/api/v2/plans/" + plan.id + "/json-output") {
    return Response.json({
      resource_changes: resources.map((name) => ({
        address: `terraform_data.${name}`,
        type: "terraform_data",
        name,
        mode: "managed",
        change: { actions: ["create"], before: null, after: { input: name } },
      })),
    });
  }
  if (path === runPath + "/plan/log") return new Response("Plan: 3 to add, 0 to change, 0 to destroy.");
  if (path === runPath + "/apply/log") {
    const complete = (name: string): string => `terraform_data.${name}: Creation complete after 1s [id=${name}]`;
    return new Response(
      status === "applying"
        ? complete("dns") + "\nterraform_data.proxy: Still creating... [1m10s elapsed]\n"
        : resources.map(complete).join("\n"),
    );
  }
  return undefined;
}

const accessToken = "terr_test_mock_admin_token_1234567890abcdef";
export function session(): Response {
  return Response.json(
    {
      data: {
        id: "session-1",
        type: "sessions",
        attributes: { token: accessToken, "expired-at": new Date(Date.now() + 3600000).toISOString() },
      },
    },
    { headers: { "Set-Cookie": "terrence_refresh=fixture; HttpOnly; Path=/; SameSite=Lax" } },
  );
}

export function mockApi(path: string, req: Request): Response {
  if (path === "/api/v2/users/refresh" && req.method === "POST") return session();
  if (req.method !== "GET") return new Response(null, { status: 405 });
  if (path === "/api/v2/ping")
    return Response.json({
      "signup-enabled": true,
      "local-auth-enabled": true,
      sso: { saml: false, oidc: false, ldap: false },
    });
  if (path === "/api/v2/site-presentation") return Response.json({ data: { attributes: {} } });
  if (path === "/api/v2/events") return new Response(null, { status: 204 });
  if (req.headers.get("Authorization") !== "Bearer " + accessToken) return new Response(null, { status: 401 });
  if (path === "/api/v2/account/details")
    return Response.json({
      data: {
        id: "user-admin",
        type: "users",
        attributes: {
          username: "admin",
          email: "admin@example.com",
          "is-site-admin": true,
          "has-password": true,
          "mfa-enabled": false,
          "avatar-url": null,
          "created-at": createdAt,
          permissions: {
            "can-create-organizations": true,
            "can-change-username": true,
            "can-change-email": true,
            "can-manage-tokens": true,
          },
        },
        relationships: { organizations: { data: [{ id: TEST_ORG, type: "organizations" }] } },
      },
      included: [organization],
    });
  if (path === "/api/v2/organizations") return Response.json({ data: [organization] });
  if (path === orgPath) return Response.json({ data: organization });
  if (path === orgPath + "/workspaces/" + TEST_WORKSPACE || path === "/api/v2/workspaces/ws-1")
    return Response.json({ data: workspace });
  if (path === "/api/v2/workspaces/ws-1/runs") return Response.json({ data: [run("applied")], meta: pagination(1) });
  if (path === "/api/v2/meta") return Response.json({ data: { attributes: {} } });
  if (path === "/api/v2/account/mfa") return Response.json({ data: { attributes: { enabled: false } } });
  if (path === runPath + "/cost-estimate") return Response.json({ data: null });
  if (
    /\/(projects|authentication-tokens|sessions|comments|check-results|policy-checks|run-events|task-stages)$/.test(
      path,
    )
  ) {
    return Response.json({ data: [], meta: pagination(0) });
  }
  return runFixture(path, "applied") ?? new Response(null, { status: 404 });
}
