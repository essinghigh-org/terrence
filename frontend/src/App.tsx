import { isValidElement, type JSX } from "react";
import {
  createRoutesFromElements,
  matchRoutes,
  useRoutes,
  useMatch,
  Route,
  Navigate,
  useParams,
  useLocation,
} from "react-router-dom";
import { Layout } from "./components/Layout";
import { UnsavedChangesProvider } from "./lib/use-unsaved-changes";
import { EventProvider } from "./lib/event-provider";
import { DocsIndexProvider } from "./lib/docs-index";
import { markLegacyUrlRedirect } from "./components/LegacyUrlNotice";
import { NotFound } from "./lib/app-views";
import { RunList } from "./lib/workspace-views";
import { lazyView, preloadView } from "./lib/lazy-view";

const RunPage = lazyView(() => import("./views/RunPage"), "RunPage");
const Dashboard = lazyView(() => import("./views/Dashboard"), "Dashboard");
const Workspaces = lazyView(() => import("./views/Workspaces"), "Workspaces");
const WorkspaceDetail = lazyView(() => import("./views/WorkspaceDetail"), "WorkspaceDetail");
const VariableSets = lazyView(() => import("./views/VariableSets"), "VariableSets");
const OrganizationSettings = lazyView(() => import("./views/OrganizationSettings"), "OrganizationSettings");
const AccountSettings = lazyView(() => import("./views/AccountSettings"), "AccountSettings");
const Projects = lazyView(() => import("./views/Projects"), "Projects");
const ProjectDetail = lazyView(() => import("./views/ProjectDetail"), "ProjectDetail");
const Registry = lazyView(() => import("./views/Registry"), "Registry");
const RegistryModuleDetail = lazyView(() => import("./views/RegistryModuleDetail"), "RegistryModuleDetail");
const RegistryProviderDetail = lazyView(() => import("./views/RegistryProviderDetail"), "RegistryProviderDetail");
const VcsIntegrations = lazyView(() => import("./views/VcsIntegrations"), "VcsIntegrations");
const AgentPools = lazyView(() => import("./views/AgentPools"), "AgentPools");
const PolicySets = lazyView(() => import("./views/PolicySets"), "PolicySets");
const PolicySetDetail = lazyView(() => import("./views/PolicySetDetail"), "PolicySetDetail");
const OidcConfigurations = lazyView(() => import("./views/OidcConfigurations"), "OidcConfigurations");
const StackSettings = lazyView(() => import("./views/StackSettings"), "StackSettings");
const PolicySetsTags = lazyView(() => import("./views/PolicySetsTags"), "PolicySetsTags");
const WorkspaceInsights = lazyView(() => import("./views/WorkspaceInsights"), "WorkspaceInsights");
const RunInsights = lazyView(() => import("./views/RunInsights"), "RunInsights");
const AdminOperationsCenter = lazyView(() => import("./views/AdminOperationsCenter"), "AdminOperationsCenter");
const AdminDashboard = lazyView(() => import("./views/AdminDashboard"), "AdminDashboard");
const CompatibilityDashboard = lazyView(() => import("./views/CompatibilityDashboard"), "CompatibilityDashboard");
const AdminSmtpSettings = lazyView(() => import("./views/AdminSmtpSettings"), "AdminSmtpSettings");
const AdminScimSettings = lazyView(() => import("./views/AdminScimSettings"), "AdminScimSettings");
const AdminGitHubApp = lazyView(() => import("./views/AdminGitHubApp"), "AdminGitHubApp");
const AdminLoggingSettings = lazyView(() => import("./views/AdminLoggingSettings"), "AdminLoggingSettings");
const AdminPolicyEnforcement = lazyView(() => import("./views/AdminPolicyEnforcement"), "AdminPolicyEnforcement");
const AdminMaintenanceWindows = lazyView(() => import("./views/AdminMaintenanceWindows"), "AdminMaintenanceWindows");
const AdminApprovalWebhook = lazyView(() => import("./views/AdminApprovalWebhook"), "AdminApprovalWebhook");
const AdminAppearance = lazyView(() => import("./views/AdminAppearance"), "AdminAppearance");
const AdminPlanExplainer = lazyView(() => import("./views/AdminPlanExplainer"), "AdminPlanExplainer");
const AdminDatabaseMigration = lazyView(() => import("./views/AdminDatabaseMigration"), "AdminDatabaseMigration");
const Docs = lazyView(() => import("./views/Docs"), "Docs");

function RegistrySettingsRedirect({ tab }: Readonly<{ tab: "modules" | "providers" }>): JSX.Element {
  return (
    <Navigate to={tab === "providers" ? "../../registry?tab=providers" : "../../registry"} relative="path" replace />
  );
}

// The Terraform CLI/TFE remote backend hard-codes the legacy URL shape
// `/app/<org>/<workspace>/(runs|runs/:runId|variables)` (no `/workspaces/`
// segment) when it prints "To view this run in a browser". Terrence's canonical
// path keeps the segment, so the legacy shape is accepted as a compatibility
// alias and redirected (with history replacement) to the canonical path.
// The canonical URL must remain visible afterwards, so we never render a view
// directly under the legacy shape.
function LegacyWorkspaceRedirect({
  destination,
}: Readonly<{ destination: "runs" | "variables" | "run" }>): JSX.Element {
  const { orgName = "", workspaceName = "", runId = "" } = useParams();
  const location = useLocation();

  const base = `/app/${encodeURIComponent(orgName)}/workspaces/${encodeURIComponent(workspaceName)}`;
  const path =
    destination === "run"
      ? `${base}/runs/${encodeURIComponent(runId)}`
      : destination === "runs"
        ? `${base}/runs`
        : `${base}/variables`;

  // One-time subtle notice on the landing page (issue #641): flag the legacy
  // arrival in session storage; the canonical page reads and clears it.
  markLegacyUrlRedirect(location.pathname);

  return <Navigate replace to={`${path}${location.search}${location.hash}`} />;
}

function AuthenticatedLayout(): JSX.Element {
  const readingDocs = useMatch("/app/docs/*") !== null;
  return (
    <UnsavedChangesProvider>
      <EventProvider>
        <DocsIndexProvider enabled={readingDocs}>
          <Layout />
        </DocsIndexProvider>
      </EventProvider>
    </UnsavedChangesProvider>
  );
}

function routeElements(): JSX.Element {
  return (
    <>
      <Route element={<AuthenticatedLayout />}>
        <Route index element={<Dashboard />} />
        <Route path="admin" element={<AdminDashboard section="security" />} />
        <Route path="admin/users" element={<AdminDashboard section="users" />} />
        <Route path="admin/auth" element={<AdminDashboard section="auth" />} />
        <Route path="admin/scim" element={<AdminScimSettings />} />
        <Route path="admin/github-app" element={<AdminGitHubApp />} />
        <Route path="admin/organizations" element={<AdminDashboard section="orgs" />} />
        <Route path="admin/workspaces" element={<AdminDashboard section="workspaces" />} />
        <Route path="admin/runs" element={<AdminDashboard section="runs" />} />
        <Route path="admin/versions" element={<AdminDashboard section="versions" />} />
        <Route path="admin/compatibility" element={<CompatibilityDashboard />} />
        <Route path="admin/audit" element={<AdminDashboard section="audit" />} />
        <Route path="admin/logging" element={<AdminLoggingSettings />} />
        <Route path="admin/policy-enforcement" element={<AdminPolicyEnforcement />} />
        <Route path="admin/maintenance" element={<AdminMaintenanceWindows />} />
        <Route path="admin/approval-webhook" element={<AdminApprovalWebhook />} />
        <Route path="admin/plan-explainer" element={<AdminPlanExplainer />} />
        <Route path="admin/appearance" element={<AdminAppearance />} />
        <Route path="admin/smtp" element={<AdminSmtpSettings />} />
        <Route path="admin/operations" element={<AdminOperationsCenter />} />
        <Route path="admin/database" element={<AdminDatabaseMigration />} />
        <Route path="account" element={<AccountSettings />} />
        <Route path="docs" element={<Docs />} />
        <Route path="docs/:slug" element={<Docs />} />
        <Route path=":orgName" element={<Workspaces />} />
        <Route path=":orgName/workspaces" element={<Workspaces />} />
        <Route path=":orgName/registry" element={<Registry />} />
        <Route path=":orgName/registry/modules/:namespace/:name/:provider" element={<RegistryModuleDetail />} />
        <Route path=":orgName/registry/providers/:namespace/:name" element={<RegistryProviderDetail />} />
        <Route path=":orgName/projects" element={<Projects />} />
        <Route path=":orgName/projects/:projectId" element={<ProjectDetail section="overview" />} />
        <Route path=":orgName/projects/:projectId/workspaces" element={<ProjectDetail section="workspaces" />} />
        <Route path=":orgName/projects/:projectId/settings" element={<ProjectDetail section="settings" />} />
        <Route
          path=":orgName/projects/:projectId/settings/variable-sets"
          element={<ProjectDetail section="variable-sets" />}
        />
        <Route
          path=":orgName/projects/:projectId/settings/notifications"
          element={<ProjectDetail section="notifications" />}
        />
        <Route path=":orgName/settings/vcs" element={<VcsIntegrations />} />
        <Route path=":orgName/settings/agents" element={<AgentPools />} />
        <Route path=":orgName/settings/policy-sets" element={<PolicySets />} />
        <Route path=":orgName/settings/oidc" element={<OidcConfigurations />} />
        <Route path=":orgName/settings/registry-providers" element={<RegistrySettingsRedirect tab="providers" />} />
        <Route path=":orgName/settings/registry-modules" element={<RegistrySettingsRedirect tab="modules" />} />
        <Route path=":orgName/settings/stacks-workspaces" element={<StackSettings />} />
        <Route path=":orgName/settings/policy-sets/tags" element={<PolicySetsTags />} />
        <Route path=":orgName/settings/policy-sets/:policySetId" element={<PolicySetDetail />} />
        <Route
          path=":orgName/settings/policy-sets/:policySetId/policies"
          element={<PolicySetDetail section="policies" />}
        />
        <Route
          path=":orgName/settings/policy-sets/:policySetId/attachments"
          element={<PolicySetDetail section="attachments" />}
        />
        <Route
          path=":orgName/settings/policy-sets/:policySetId/parameters"
          element={<PolicySetDetail section="parameters" />}
        />
        <Route path=":orgName/settings/policy-sets/:policySetId/vcs" element={<PolicySetDetail section="vcs" />} />
        <Route path=":orgName/variable-sets" element={<VariableSets />} />
        <Route path=":orgName/settings" element={<OrganizationSettings />} />

        <Route path=":orgName/workspaces/:workspaceName" element={<WorkspaceDetail section="overview" />} />
        <Route
          path=":orgName/workspaces/:workspaceName/runs"
          handle={RunList}
          element={<WorkspaceDetail section="runs" />}
        />
        <Route path=":orgName/workspaces/:workspaceName/insights" element={<WorkspaceInsights />} />
        <Route path=":orgName/workspaces/:workspaceName/runs/:runId/insights" element={<RunInsights />} />
        <Route path=":orgName/workspaces/:workspaceName/states" element={<WorkspaceDetail section="states" />} />
        <Route path=":orgName/workspaces/:workspaceName/variables" element={<WorkspaceDetail section="variables" />} />
        <Route path=":orgName/workspaces/:workspaceName/settings" element={<WorkspaceDetail section="settings" />} />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/general"
          element={<WorkspaceDetail section="settings" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/lock"
          element={<WorkspaceDetail section="locking" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/notifications"
          element={<WorkspaceDetail section="notifications" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/webhooks"
          element={<WorkspaceDetail section="webhooks" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/policies"
          element={<WorkspaceDetail section="policy-sets" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/tasks"
          element={<WorkspaceDetail section="run-tasks" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/run-triggers"
          element={<WorkspaceDetail section="run-triggers" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/configuration-versions"
          element={<WorkspaceDetail section="configuration-versions" />}
        />
        <Route path=":orgName/workspaces/:workspaceName/settings/ssh" element={<WorkspaceDetail section="ssh-key" />} />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/version-control"
          element={<WorkspaceDetail section="vcs" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/team-access"
          element={<WorkspaceDetail section="team-access" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/health"
          element={<WorkspaceDetail section="health" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/retention"
          element={<WorkspaceDetail section="retention" />}
        />
        <Route
          path=":orgName/workspaces/:workspaceName/settings/delete"
          element={<WorkspaceDetail section="destruction" />}
        />
        <Route path=":orgName/workspaces/:workspaceName/runs/:runId" element={<RunPage />} />
        {/* Terraform CLI / TFE remote-backend legacy URL aliases (no /workspaces/ segment).
            Redirect to canonical paths; canonical routes above take precedence. */}
        <Route path=":orgName/:workspaceName/runs/:runId" element={<LegacyWorkspaceRedirect destination="run" />} />
        <Route path=":orgName/:workspaceName/runs" element={<LegacyWorkspaceRedirect destination="runs" />} />
        <Route path=":orgName/:workspaceName/variables" element={<LegacyWorkspaceRedirect destination="variables" />} />
      </Route>
      <Route path="*" element={<NotFound />} />
    </>
  );
}

const routes = createRoutesFromElements(routeElements());

export function App(): JSX.Element | null {
  return useRoutes(routes);
}

// Use the same ranking for warmup and rendering, including legacy links.
// A run list is nested in WorkspaceDetail and can load in parallel with it.
export async function preloadRoute(pathname: string): Promise<void> {
  for (const { route } of matchRoutes(routes, pathname === "/" ? "/app" : pathname, "/app") ?? []) {
    void preloadView(route.handle);
    if (isValidElement(route.element)) await preloadView(route.element.type);
  }
}
