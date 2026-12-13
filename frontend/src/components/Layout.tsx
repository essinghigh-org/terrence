import { SiteBanner, SiteFooter, useSitePresentation } from "./SitePresentation";
import { RunSandboxGate } from "./RunSandboxGate";
import { TerrenceLogo } from "./brand/Terrence";
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { Link, matchPath, type NavigateFunction, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  ArrowLeft,
  Bell,
  BookOpen,
  Box,
  Building2,
  CalendarClock,
  ChevronDown,
  Database,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  HelpCircle,
  History as HistoryIcon,
  KeyRound,
  Keyboard,
  LayoutDashboard,
  LifeBuoy,
  ListChecks,
  ListTodo,
  Lock,
  LogOut,
  Menu,
  MonitorSmartphone,
  Package,
  Fingerprint,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Palette,
  FileCode,
  PlayCircle,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Tags,
  Trash2,
  UserCog,
  UserRound,
  Users,
  Variable,
  Layers,
  Mail,
  Webhook,
} from "lucide-react";

import { Dialog, DialogTitle, DialogTrigger, DrawerContent } from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { Button, buttonVariants } from "./ui/button";
import { lazyView, preloadView } from "../lib/lazy-view";
import { DocsSidebarNav } from "./DocsSidebarNav";
import { SidebarContextLabel, SidebarGroupLabel, SidebarNavLink } from "./SidebarNavLink";
import { logoutAuthSession } from "../lib/api";
import {
  fetchNavigationData,
  fetchOrganizationDirectory,
  useNavigationSession,
  type Organization,
} from "../lib/navigation-data";
import { applyTheme, applyThemeIfUnchanged, getThemeRevision } from "../lib/theme";
import { usePageTitle } from "../lib/usePageTitle";
import { setLastOrganization } from "../lib/lastOrganization";
import { registerOrganizationScope, setActiveUserId } from "../lib/storage-identity";
import {
  getPinnedWorkspaces,
  getRecentWorkspaces,
  getSingleKeyShortcutsEnabled,
  recordWorkspaceVisit,
  subscribeWorkspaceShortcuts,
} from "../lib/workspace-shortcuts";
import { cn } from "../lib/utils";
import { CapabilitiesProvider } from "../lib/capabilities";
import { useDocsIndex } from "../lib/docs-index";
import { isString } from "../lib/type-guards";
import { useOrganizationPermissions } from "../hooks/useOrganizationPermissions";

const CommandPalette = lazyView(async () => import("./CommandPalette"), "CommandPalette");
const ShortcutsHelpModal = lazyView(async () => import("./ShortcutsHelpModal"), "ShortcutsHelpModal");

const SIDEBAR_STORAGE_KEY = "terrence-sidebar-collapsed";

export type LayoutOutletContext = Readonly<{
  accountLoaded: boolean;
  onDirectory: (organizations: readonly Organization[]) => void;
  setMustChangePassword: (required: boolean) => void;
  siteAdmin: boolean;
}>;

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writeSidebarCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(collapsed));
  } catch {
    // Storage silent fallback
  }
}

function readableRouteParam(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isActivePath(pathname: string, path: string, exact = false): boolean {
  return exact ? pathname === path : pathname === path || pathname.startsWith(`${path}/`);
}

type RouteScope = {
  orgName: string | undefined;
  workspaceName: string | undefined;
  projectId: string | undefined;
  hasOrg: boolean;
  hasWorkspace: boolean;
  hasProject: boolean;
};

function resolveRouteScope(pathname: string): RouteScope {
  const workspaceMatch =
    matchPath(
      {
        path: "/app/:orgName/workspaces/:workspaceName/*",
        end: false,
      },
      pathname,
    ) ??
    matchPath(
      {
        path: "/app/:orgName/workspaces/:workspaceName",
        end: true,
      },
      pathname,
    );
  const projectMatch =
    matchPath({ path: "/app/:orgName/projects/:projectId/*", end: false }, pathname) ??
    matchPath({ path: "/app/:orgName/projects/:projectId", end: true }, pathname);
  const organizationMatch =
    workspaceMatch ??
    projectMatch ??
    matchPath({ path: "/app/:orgName/*", end: false }, pathname) ??
    matchPath({ path: "/app/:orgName", end: true }, pathname);
  const routeOrgName = readableRouteParam(organizationMatch?.params.orgName);
  const orgName =
    routeOrgName === "account" || routeOrgName === "admin" || routeOrgName === "docs" ? undefined : routeOrgName;
  const workspaceName = readableRouteParam(workspaceMatch?.params.workspaceName);
  const projectId = readableRouteParam(projectMatch?.params.projectId);
  const hasOrg = orgName !== undefined && orgName !== "";
  const presence = resolveRoutePresence(hasOrg, workspaceName, projectId);
  return {
    orgName,
    workspaceName,
    projectId,
    hasOrg,
    hasWorkspace: presence.hasWorkspace,
    hasProject: presence.hasProject,
  };
}

function resolveRoutePresence(
  hasOrg: boolean,
  workspaceName: string | undefined,
  projectId: string | undefined,
): { hasWorkspace: boolean; hasProject: boolean } {
  return {
    hasWorkspace: hasOrg && workspaceName !== undefined && workspaceName !== "",
    hasProject: hasOrg && projectId !== undefined && projectId !== "",
  };
}

function resolveOrgPath(orgName: string | undefined, hasOrg: boolean): { orgPath: string; currentOrgName: string } {
  return {
    orgPath: hasOrg && orgName !== undefined ? `/app/${encodeURIComponent(orgName)}` : "/app",
    currentOrgName: orgName ?? "Organizations",
  };
}

function resolveRouteFlags(pathname: string): {
  inAccountSettings: boolean;
  inSiteAdministration: boolean;
  inDocs: boolean;
} {
  return {
    inAccountSettings: pathname === "/app/account",
    inSiteAdministration: pathname === "/app/admin" || pathname.startsWith("/app/admin/"),
    inDocs: pathname === "/app/docs" || pathname.startsWith("/app/docs/"),
  };
}

function resolveSelectedDocsSlug(
  pathname: string,
  inDocs: boolean,
  docsIndex: ReturnType<typeof useDocsIndex>,
): string | undefined {
  // The docs sidebar mirrors the view's default: the first document of the
  // index is highlighted when the route has no slug yet.
  const docsPathSlug =
    inDocs && pathname.startsWith("/app/docs/")
      ? readableRouteParam(pathname.slice("/app/docs/".length).split("/")[0])
      : undefined;
  const docsSlug = docsPathSlug === undefined || docsPathSlug === "" ? undefined : docsPathSlug;
  return docsSlug ?? docsIndex.index?.[0]?.slug;
}

function resolveSettingsFlags(
  input: Readonly<{
    hasOrg: boolean;
    hasWorkspace: boolean;
    hasProject: boolean;
    orgPath: string;
    workspaceName: string | undefined;
    projectId: string | undefined;
    pathname: string;
  }>,
): {
  workspacePath: string;
  projectPath: string;
  settingsPath: string;
  projectSettingsPath: string;
  organizationSettingsPath: string;
  inWorkspaceSettings: boolean;
  inProjectSettings: boolean;
  inOrganizationSettings: boolean;
} {
  const workspacePath =
    input.hasWorkspace && input.workspaceName !== undefined
      ? `${input.orgPath}/workspaces/${encodeURIComponent(input.workspaceName)}`
      : "";
  const projectPath =
    input.hasProject && input.projectId !== undefined
      ? `${input.orgPath}/projects/${encodeURIComponent(input.projectId)}`
      : "";
  const settingsPath = `${workspacePath}/settings`;
  const projectSettingsPath = `${projectPath}/settings`;
  const organizationSettingsPath = `${input.orgPath}/settings`;
  return {
    workspacePath,
    projectPath,
    settingsPath,
    projectSettingsPath,
    organizationSettingsPath,
    inWorkspaceSettings: input.hasWorkspace && isActivePath(input.pathname, settingsPath),
    inProjectSettings: input.hasProject && isActivePath(input.pathname, projectSettingsPath),
    inOrganizationSettings:
      input.hasOrg &&
      !input.hasWorkspace &&
      (isActivePath(input.pathname, organizationSettingsPath) || input.pathname === `${input.orgPath}/variable-sets`),
  };
}

function resolvePageTitle(
  input: Readonly<{
    hasWorkspace: boolean;
    workspaceName: string | undefined;
    hasOrg: boolean;
    currentOrgName: string;
    inAccountSettings: boolean;
    inSiteAdministration: boolean;
    pathname: string;
  }>,
): string {
  if (input.hasWorkspace && input.workspaceName !== undefined)
    return `${input.workspaceName} · ${input.currentOrgName}`;
  if (input.hasOrg) return input.currentOrgName;
  if (input.inAccountSettings) return "Account Settings";
  if (input.inSiteAdministration) return "Site Administration";
  if (input.pathname === "/app/docs" || input.pathname.startsWith("/app/docs/")) return "Documentation";
  return "Organizations";
}

function clearPendingSequence(pendingGRef: { current: number | null }): void {
  if (pendingGRef.current !== null) {
    window.clearTimeout(pendingGRef.current);
    pendingGRef.current = null;
  }
}

function isTextFieldTarget(target: EventTarget | null): boolean {
  // Never intercept typing inside form controls or contenteditable.
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

function isPaletteShortcut(e: KeyboardEvent): boolean {
  return (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
}

function consumeOverlayKey(
  e: KeyboardEvent,
  pendingGRef: { current: number | null },
  overlayOpen: boolean,
  inTextField: boolean,
): boolean {
  // Overlay-aware guard: while the palette, the shortcuts help, or the
  // mobile drawer is open, they own the keyboard. Don't start sequences,
  // and don't hijack Escape away from the dialog's own close handling.
  if (!(overlayOpen || inTextField || e.metaKey || e.ctrlKey || e.altKey)) return false;
  if (e.key === "g") clearPendingSequence(pendingGRef);
  return true;
}

function consumeGSequenceKey(
  e: KeyboardEvent,
  pendingGRef: { current: number | null },
  navigate: NavigateFunction,
  hasOrg: boolean,
  orgPath: string,
): boolean {
  if (pendingGRef.current === null || (e.key !== "h" && e.key !== "w")) return false;
  clearPendingSequence(pendingGRef);
  e.preventDefault();
  if (e.key === "h") navigate("/app/account");
  else navigate(hasOrg ? `${orgPath}/workspaces` : "/app");
  return true;
}

function fireSingleKeyAction(
  key: string,
  actions: Readonly<{
    openPalette: () => void;
    toggleSidebar: () => void;
    clearPending: () => void;
  }>,
): void {
  switch (key.toLowerCase()) {
    case "/":
      actions.openPalette();
      break;
    case "[":
      actions.toggleSidebar();
      break;
    case "escape":
      // Overlays are already closed here (the guard above returns while
      // any is open, and Base UI owns dialog Escape); just drop a
      // half-typed sequence.
      actions.clearPending();
      break;
    default:
      break;
  }
}

function isGeneralSettingsActive(pathname: string, settingsPath: string, tab: string | null): boolean {
  return (
    pathname === settingsPath &&
    tab !== "teams" &&
    tab !== "roles" &&
    tab !== "cidr" &&
    tab !== "tags" &&
    tab !== "users" &&
    tab !== "ssh-keys" &&
    tab !== "api-tokens"
  );
}

function isPolicySetsActive(pathname: string, settingsPath: string): boolean {
  // Active on the list and detail pages, but NOT on the tag-selector
  // sibling (`.../policy-sets/tags`), which has its own nav item.
  return (
    isActivePath(pathname, `${settingsPath}/policy-sets`) && !pathname.startsWith(`${settingsPath}/policy-sets/tags`)
  );
}

function visibleOrgSettingsLinks<T extends Readonly<{ label: string }>>(
  links: readonly T[],
  perms: Readonly<{
    canUpdateOrganization: boolean;
    canManageWorkspaces: boolean;
    canManageVcsSettings: boolean;
    canManageAgentPools: boolean;
    canManagePolicies: boolean;
  }>,
): T[] {
  const permittedByLabel = new Map<string, boolean>([
    ["API tokens", perms.canUpdateOrganization],
    ["Variable sets", perms.canManageWorkspaces],
    ["VCS providers", perms.canManageVcsSettings],
    ["Agent pools", perms.canManageAgentPools],
    ["Policy sets", perms.canManagePolicies],
    ["Tag policy sets", perms.canManagePolicies],
    ["OIDC", perms.canManagePolicies],
    ["Stacks", perms.canManageWorkspaces],
  ]);
  return links.filter((link): boolean => permittedByLabel.get(link.label) !== false);
}

function AccountNav({
  collapsed,
  onNavigate,
  mustChangePassword,
  hash,
}: Readonly<{
  collapsed: boolean;
  onNavigate: () => void;
  mustChangePassword: boolean | null;
  hash: string;
}>): JSX.Element {
  const links =
    mustChangePassword === true
      ? ([
          {
            active: true,
            icon: Lock,
            label: "Password",
            to: "/app/account#password",
          },
        ] as const)
      : ([
          {
            active: hash === "" || hash === "#profile",
            icon: UserRound,
            label: "Profile",
            to: "/app/account#profile",
          },
          {
            active: hash === "#appearance",
            icon: Palette,
            label: "Appearance",
            to: "/app/account#appearance",
          },
          {
            active: hash === "#sessions",
            icon: MonitorSmartphone,
            label: "Sessions",
            to: "/app/account#sessions",
          },
          {
            active: hash === "#password",
            icon: Lock,
            label: "Password",
            to: "/app/account#password",
          },
          {
            active: hash === "#api-tokens",
            icon: KeyRound,
            label: "API tokens",
            to: "/app/account#api-tokens",
          },
        ] as const);

  return (
    <>
      <SidebarNavLink
        active={false}
        collapsed={collapsed}
        icon={ArrowLeft}
        label="Organizations"
        onNavigate={onNavigate}
        to="/app"
      />
      <SidebarContextLabel collapsed={collapsed} tone="secondary">
        Account settings
      </SidebarContextLabel>
      {links.map(
        (link): JSX.Element => (
          <SidebarNavLink
            key={link.to}
            active={link.active}
            collapsed={collapsed}
            icon={link.icon}
            label={link.label}
            onNavigate={onNavigate}
            to={link.to}
          />
        ),
      )}
    </>
  );
}

function WorkspaceSettingsNav({
  collapsed,
  onNavigate,
  pathname,
  settingsPath,
  workspaceName,
  workspacePath,
}: Readonly<{
  collapsed: boolean;
  onNavigate: () => void;
  pathname: string;
  settingsPath: string;
  workspaceName: string | undefined;
  workspacePath: string;
}>): JSX.Element {
  // Grouped by what you came here to change, not by internal subsystem:
  // the workspace object itself, what makes its runs happen, who can
  // reach it, and where it reports to.
  const groups = [
    {
      label: "Workspace",
      links: [
        { label: "General", to: `${settingsPath}/general`, icon: Settings },
        { label: "Locking", to: `${settingsPath}/lock`, icon: Lock },
        { label: "Data retention", to: `${settingsPath}/retention`, icon: HistoryIcon },
        { label: "Destruction and deletion", to: `${settingsPath}/delete`, icon: Trash2 },
      ],
    },
    {
      label: "Runs",
      links: [
        { label: "Version control", to: `${settingsPath}/version-control`, icon: GitBranch },
        { label: "Configuration versions", to: `${settingsPath}/configuration-versions`, icon: FileCode },
        { label: "Run triggers", to: `${settingsPath}/run-triggers`, icon: GitPullRequest },
        { label: "Run tasks", to: `${settingsPath}/tasks`, icon: ListTodo },
        { label: "Policies", to: `${settingsPath}/policies`, icon: ShieldCheck },
        { label: "Health assessments", to: `${settingsPath}/health`, icon: Activity },
      ],
    },
    {
      label: "Access",
      links: [
        { label: "Team access", to: `${settingsPath}/team-access`, icon: Users },
        { label: "SSH key", to: `${settingsPath}/ssh`, icon: KeyRound },
      ],
    },
    {
      label: "Integrations",
      links: [
        { label: "Notifications", to: `${settingsPath}/notifications`, icon: Bell },
        { label: "Webhooks", to: `${settingsPath}/webhooks`, icon: SlidersHorizontal },
      ],
    },
  ] as const;

  return (
    <>
      <SidebarNavLink
        active={false}
        collapsed={collapsed}
        icon={ArrowLeft}
        label={workspaceName ?? ""}
        onNavigate={onNavigate}
        to={workspacePath}
      />
      <SidebarContextLabel collapsed={collapsed} tone="secondary">
        Workspace settings
      </SidebarContextLabel>
      {groups.map(
        (group): JSX.Element => (
          <div key={group.label}>
            <SidebarGroupLabel collapsed={collapsed}>{group.label}</SidebarGroupLabel>
            {group.links.map(
              (link): JSX.Element => (
                <SidebarNavLink
                  key={link.to}
                  active={
                    link.label === "General"
                      ? pathname === settingsPath || isActivePath(pathname, link.to)
                      : isActivePath(pathname, link.to)
                  }
                  collapsed={collapsed}
                  icon={link.icon}
                  label={link.label}
                  onNavigate={onNavigate}
                  to={link.to}
                />
              ),
            )}
          </div>
        ),
      )}
    </>
  );
}

function WorkspaceNav({
  collapsed,
  onNavigate,
  orgPath,
  pathname,
  workspaceName,
  workspacePath,
  settingsPath,
  hasCurrentWorkspacePermissions,
  canReadStateVersions,
  canReadVariable,
}: Readonly<{
  collapsed: boolean;
  onNavigate: () => void;
  orgPath: string;
  pathname: string;
  workspaceName: string | undefined;
  workspacePath: string;
  settingsPath: string;
  hasCurrentWorkspacePermissions: boolean;
  canReadStateVersions: boolean;
  canReadVariable: boolean;
}>): JSX.Element {
  const links = (
    [
      { label: "Overview", to: workspacePath, icon: LayoutDashboard, exact: true },
      { label: "Runs", to: `${workspacePath}/runs`, icon: ListChecks },
      { label: "Insights", to: `${workspacePath}/insights`, icon: Activity },
      { label: "States", to: `${workspacePath}/states`, icon: Database },
      { label: "Variables", to: `${workspacePath}/variables`, icon: Variable },
      { label: "Settings", to: `${settingsPath}/general`, icon: Settings, trailing: true },
    ] as const
  ).filter(
    (link): boolean =>
      (link.label !== "States" || (hasCurrentWorkspacePermissions && canReadStateVersions)) &&
      (link.label !== "Variables" || (hasCurrentWorkspacePermissions && canReadVariable)),
  );

  return (
    <>
      <SidebarNavLink
        active={false}
        collapsed={collapsed}
        icon={ArrowLeft}
        label="Workspaces"
        onNavigate={onNavigate}
        to={`${orgPath}/workspaces`}
      />
      <SidebarContextLabel collapsed={collapsed} title={workspaceName ?? ""}>
        {workspaceName}
      </SidebarContextLabel>
      {links.map(
        (link): JSX.Element => (
          <SidebarNavLink
            key={link.to}
            active={isActivePath(pathname, link.to, "exact" in link && link.exact)}
            collapsed={collapsed}
            icon={link.icon}
            label={link.label}
            onNavigate={onNavigate}
            to={link.to}
            trailing={"trailing" in link && link.trailing}
          />
        ),
      )}
    </>
  );
}

type AccountBootstrap = {
  userId: string | undefined;
  siteAdmin: boolean;
  mustChangePassword: boolean;
  accountName: string;
  avatarUrl: string;
  theme: string | undefined;
};

function parseAccountDetails(value: unknown): AccountBootstrap {
  // SAFETY: the endpoint contract returns the JSON:API envelope with this data shape.
  const accountData = (
    value as {
      data?: {
        id?: string;
        attributes?: {
          "is-site-admin"?: boolean;
          "must-change-password"?: boolean;
          username?: string;
          "avatar-url"?: string;
          theme?: string;
        };
      };
    }
  ).data;
  const attributes = accountData?.attributes;
  const userIdentifier = accountData?.id ?? attributes?.username;
  return {
    userId: typeof userIdentifier === "string" && userIdentifier !== "" ? userIdentifier : undefined,
    siteAdmin: attributes?.["is-site-admin"] === true,
    mustChangePassword: attributes?.["must-change-password"] === true,
    accountName: attributes?.username ?? "",
    avatarUrl: attributes?.["avatar-url"] ?? "",
    theme: isString(attributes?.theme) ? attributes.theme : undefined,
  };
}

function OrgSwitcher({
  hasOrg,
  currentOrgName,
  orgPath,
  organizationNames,
  orgName,
}: Readonly<{
  hasOrg: boolean;
  currentOrgName: string;
  orgPath: string;
  organizationNames: string[];
  orgName: string | undefined;
}>): JSX.Element {
  const navigate = useNavigate();
  if (!hasOrg) {
    return (
      <Link
        to="/app"
        aria-label="Choose from all organizations"
        className={cn(
          buttonVariants({ variant: "ghost" }),
          "min-w-0 max-w-36 shrink px-1.5 font-semibold sm:max-w-64 sm:px-3",
        )}
      >
        <Building2 className="hidden text-muted-foreground sm:block" data-icon="inline-start" />
        <span className="truncate">{currentOrgName}</span>
      </Link>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            className="min-w-0 max-w-36 shrink px-1.5 font-semibold sm:max-w-64 sm:px-3"
            aria-label={`Organization menu for ${currentOrgName}`}
          />
        }
      >
        <Building2 className="hidden text-muted-foreground sm:block" data-icon="inline-start" />
        <span className="truncate">{currentOrgName}</span>
        <ChevronDown data-icon="inline-end" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Organization</DropdownMenuLabel>
          <DropdownMenuItem
            onClick={(): void => {
              void navigate(`${orgPath}/workspaces`);
            }}
          >
            Workspaces
          </DropdownMenuItem>
          {organizationNames.some((name): boolean => name !== orgName) && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Switch organization</DropdownMenuLabel>
              {organizationNames
                .filter((name): boolean => name !== orgName)
                .map(
                  (name): JSX.Element => (
                    <DropdownMenuItem
                      key={name}
                      onClick={(): void => {
                        void navigate(`/app/${encodeURIComponent(name)}/workspaces`);
                      }}
                    >
                      {name}
                    </DropdownMenuItem>
                  ),
                )}
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={(): void => {
              void navigate("/app");
            }}
          >
            All organizations
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProjectNav({
  collapsed,
  onNavigate,
  orgPath,
  pathname,
  projectPath,
  projectSettingsPath,
  projectName,
  projectId,
  inProjectSettings,
}: Readonly<{
  collapsed: boolean;
  onNavigate: () => void;
  orgPath: string;
  pathname: string;
  projectPath: string;
  projectSettingsPath: string;
  projectName: string | null;
  projectId: string | undefined;
  inProjectSettings: boolean;
}>): JSX.Element {
  const projectLinks = inProjectSettings
    ? ([
        {
          active: pathname === projectSettingsPath,
          icon: Settings,
          label: "General",
          to: projectSettingsPath,
        },
        {
          active: pathname === `${projectSettingsPath}/variable-sets`,
          icon: Variable,
          label: "Variable sets",
          to: `${projectSettingsPath}/variable-sets`,
        },
        {
          active: pathname === `${projectSettingsPath}/notifications`,
          icon: Bell,
          label: "Notifications",
          to: `${projectSettingsPath}/notifications`,
        },
      ] as const)
    : ([
        {
          active: pathname === projectPath,
          icon: LayoutDashboard,
          label: "Overview",
          to: projectPath,
        },
        {
          active: isActivePath(pathname, `${projectPath}/workspaces`),
          icon: Box,
          label: "Workspaces",
          to: `${projectPath}/workspaces`,
        },
        {
          active: isActivePath(pathname, projectSettingsPath),
          icon: Settings,
          label: "Settings",
          to: projectSettingsPath,
          trailing: true,
        },
      ] as const);

  return (
    <>
      <SidebarNavLink
        active={false}
        collapsed={collapsed}
        icon={ArrowLeft}
        label="Projects"
        onNavigate={onNavigate}
        to={`${orgPath}/projects`}
      />
      <SidebarContextLabel collapsed={collapsed} title={projectName ?? projectId ?? ""}>
        {projectName ?? projectId}
      </SidebarContextLabel>
      {inProjectSettings && (
        <SidebarContextLabel collapsed={collapsed} tone="secondary">
          Project settings
        </SidebarContextLabel>
      )}
      {projectLinks.map(
        (link): JSX.Element => (
          <SidebarNavLink
            key={link.to}
            active={link.active}
            collapsed={collapsed}
            icon={link.icon}
            label={link.label}
            onNavigate={onNavigate}
            to={link.to}
            trailing={"trailing" in link && link.trailing}
          />
        ),
      )}
    </>
  );
}

function OrgNav({
  collapsed,
  onNavigate,
  orgPath,
  pathname,
  orgName,
  canReadProjects,
}: Readonly<{
  collapsed: boolean;
  onNavigate: () => void;
  orgPath: string;
  pathname: string;
  orgName: string;
  canReadProjects: boolean;
}>): JSX.Element {
  const links = [
    { label: "Workspaces", to: `${orgPath}/workspaces`, icon: Box },
    ...(canReadProjects ? [{ label: "Projects", to: `${orgPath}/projects`, icon: FolderGit2 }] : []),
    { label: "Registry", to: `${orgPath}/registry`, icon: Package },
    { label: "Settings", to: `${orgPath}/settings`, icon: Settings, trailing: true },
  ];
  const pinned = getPinnedWorkspaces().filter((entry): boolean => entry.orgName === orgName);
  const pinnedNames = new Set(pinned.map((entry) => entry.workspaceName));
  const recent = getRecentWorkspaces()
    .filter((entry): boolean => entry.orgName === orgName && !pinnedNames.has(entry.workspaceName))
    .slice(0, 4);

  return (
    <>
      <SidebarGroupLabel collapsed={collapsed}>Organization</SidebarGroupLabel>
      {links.map((link) => (
        <SidebarNavLink
          key={link.to}
          active={
            link.label === "Workspaces" ? pathname === orgPath || pathname === link.to : isActivePath(pathname, link.to)
          }
          collapsed={collapsed}
          icon={link.icon}
          label={link.label}
          onNavigate={onNavigate}
          to={link.to}
          trailing={link.trailing === true}
        />
      ))}
      {[
        { label: "Pinned", entries: pinned, icon: Pin },
        { label: "Recent", entries: recent, icon: HistoryIcon },
      ].map(
        ({ label, entries, icon }) =>
          entries.length > 0 && (
            <div key={label} className="mt-3 flex flex-col gap-0.5 border-t">
              <SidebarGroupLabel collapsed={collapsed}>{label}</SidebarGroupLabel>
              {entries.map(({ workspaceName }) => (
                <SidebarNavLink
                  key={workspaceName}
                  active={false}
                  collapsed={collapsed}
                  icon={icon}
                  label={workspaceName}
                  onNavigate={onNavigate}
                  to={`${orgPath}/workspaces/${encodeURIComponent(workspaceName)}`}
                />
              ))}
            </div>
          ),
      )}
    </>
  );
}

function AdminNav({
  collapsed,
  onNavigate,
  pathname,
}: Readonly<{
  collapsed: boolean;
  onNavigate: () => void;
  pathname: string;
}>): JSX.Element {
  const groups = [
    {
      label: "Overview",
      links: [{ active: pathname === "/app/admin", icon: ShieldCheck, label: "Site overview", to: "/app/admin" }],
    },
    {
      label: "Identity & access",
      links: [
        { active: isActivePath(pathname, "/app/admin/users"), icon: Users, label: "Users", to: "/app/admin/users" },
        {
          active: isActivePath(pathname, "/app/admin/auth"),
          icon: KeyRound,
          label: "Authentication",
          to: "/app/admin/auth",
        },
        { active: isActivePath(pathname, "/app/admin/scim"), icon: UserCog, label: "SCIM", to: "/app/admin/scim" },
      ],
    },
    {
      label: "Infrastructure",
      links: [
        {
          active: isActivePath(pathname, "/app/admin/organizations"),
          icon: Building2,
          label: "Organizations",
          to: "/app/admin/organizations",
        },
        {
          active: isActivePath(pathname, "/app/admin/workspaces"),
          icon: Box,
          label: "Workspaces",
          to: "/app/admin/workspaces",
        },
        {
          active: isActivePath(pathname, "/app/admin/runs"),
          icon: PlayCircle,
          label: "System runs",
          to: "/app/admin/runs",
        },
        {
          active: isActivePath(pathname, "/app/admin/versions"),
          icon: FileCode,
          label: "Tool versions",
          to: "/app/admin/versions",
        },
        {
          active: isActivePath(pathname, "/app/admin/compatibility"),
          icon: ShieldCheck,
          label: "Provider compatibility",
          to: "/app/admin/compatibility",
        },
      ],
    },
    {
      label: "Operations",
      links: [
        {
          active: isActivePath(pathname, "/app/admin/appearance"),
          icon: SlidersHorizontal,
          label: "Appearance",
          to: "/app/admin/appearance",
        },
        {
          active: isActivePath(pathname, "/app/admin/operations"),
          icon: Activity,
          label: "Operations center",
          to: "/app/admin/operations",
        },
        {
          active: isActivePath(pathname, "/app/admin/audit"),
          icon: HistoryIcon,
          label: "Audit logs",
          to: "/app/admin/audit",
        },
        {
          active: isActivePath(pathname, "/app/admin/policy-enforcement"),
          icon: ShieldCheck,
          label: "Policy enforcement",
          to: "/app/admin/policy-enforcement",
        },
        {
          active: isActivePath(pathname, "/app/admin/logging"),
          icon: SlidersHorizontal,
          label: "Logging",
          to: "/app/admin/logging",
        },
        {
          active: isActivePath(pathname, "/app/admin/maintenance"),
          icon: CalendarClock,
          label: "Maintenance windows",
          to: "/app/admin/maintenance",
        },
        {
          active: isActivePath(pathname, "/app/admin/approval-webhook"),
          icon: Webhook,
          label: "Approval webhook",
          to: "/app/admin/approval-webhook",
        },
        {
          active: isActivePath(pathname, "/app/admin/plan-explainer"),
          icon: Sparkles,
          label: "AI plan explainer",
          to: "/app/admin/plan-explainer",
        },
        {
          active: isActivePath(pathname, "/app/admin/github-app"),
          icon: GitBranch,
          label: "GitHub App",
          to: "/app/admin/github-app",
        },
        {
          active: isActivePath(pathname, "/app/admin/smtp"),
          icon: Mail,
          label: "SMTP settings",
          to: "/app/admin/smtp",
        },
        {
          active: isActivePath(pathname, "/app/admin/database"),
          icon: Database,
          label: "Database",
          to: "/app/admin/database",
        },
      ],
    },
  ] as const;

  return (
    <>
      <SidebarNavLink
        active={false}
        collapsed={collapsed}
        icon={ArrowLeft}
        label="Organizations"
        onNavigate={onNavigate}
        to="/app"
      />
      <SidebarContextLabel collapsed={collapsed} tone="secondary">
        Site administration
      </SidebarContextLabel>
      {groups.map(
        (group): JSX.Element => (
          <div key={group.label}>
            <SidebarGroupLabel collapsed={collapsed}>{group.label}</SidebarGroupLabel>
            {group.links.map(
              (link): JSX.Element => (
                <SidebarNavLink
                  key={link.to}
                  active={link.active}
                  collapsed={collapsed}
                  icon={link.icon}
                  label={link.label}
                  onNavigate={onNavigate}
                  to={link.to}
                />
              ),
            )}
          </div>
        ),
      )}
    </>
  );
}

function OrganizationSettingsNav({
  collapsed,
  onNavigate,
  currentOrgName,
  orgPath,
  pathname,
  organizationSettingsPath,
  organizationSettingsTab,
  canUpdateOrganization,
  canManageWorkspaces,
  canManageVcsSettings,
  canManageAgentPools,
  canManagePolicies,
}: Readonly<{
  collapsed: boolean;
  onNavigate: () => void;
  currentOrgName: string;
  orgPath: string;
  pathname: string;
  organizationSettingsPath: string;
  organizationSettingsTab: string | null;
  canUpdateOrganization: boolean;
  canManageWorkspaces: boolean;
  canManageVcsSettings: boolean;
  canManageAgentPools: boolean;
  canManagePolicies: boolean;
}>): JSX.Element {
  const links = visibleOrgSettingsLinks(
    [
      {
        active: isGeneralSettingsActive(pathname, organizationSettingsPath, organizationSettingsTab),
        icon: Settings,
        label: "General",
        to: organizationSettingsPath,
      },
      {
        active: pathname === organizationSettingsPath && organizationSettingsTab === "teams",
        icon: Users,
        label: "Teams",
        to: `${organizationSettingsPath}?tab=teams`,
      },
      {
        active: pathname === organizationSettingsPath && organizationSettingsTab === "roles",
        icon: Users,
        label: "Roles",
        to: `${organizationSettingsPath}?tab=roles`,
      },
      {
        active: pathname === organizationSettingsPath && organizationSettingsTab === "tags",
        icon: Tag,
        label: "Tags",
        to: `${organizationSettingsPath}?tab=tags`,
      },
      {
        active: pathname === organizationSettingsPath && organizationSettingsTab === "users",
        icon: Users,
        label: "Users",
        to: `${organizationSettingsPath}?tab=users`,
      },
      {
        active: pathname === organizationSettingsPath && organizationSettingsTab === "cidr",
        icon: ShieldCheck,
        label: "IP allowlists",
        to: `${organizationSettingsPath}?tab=cidr`,
      },
      {
        active: pathname === organizationSettingsPath && organizationSettingsTab === "ssh-keys",
        icon: KeyRound,
        label: "SSH keys",
        to: `${organizationSettingsPath}?tab=ssh-keys`,
      },
      {
        active: pathname === organizationSettingsPath && organizationSettingsTab === "api-tokens",
        icon: KeyRound,
        label: "API tokens",
        to: `${organizationSettingsPath}?tab=api-tokens`,
      },
      {
        active: pathname === `${orgPath}/variable-sets`,
        icon: Variable,
        label: "Variable sets",
        to: `${orgPath}/variable-sets`,
      },
      {
        active: pathname === `${organizationSettingsPath}/vcs`,
        icon: GitBranch,
        label: "VCS providers",
        to: `${organizationSettingsPath}/vcs`,
      },
      {
        active: pathname === `${organizationSettingsPath}/agents`,
        icon: Activity,
        label: "Agent pools",
        to: `${organizationSettingsPath}/agents`,
      },
      {
        active: isPolicySetsActive(pathname, organizationSettingsPath),
        icon: ShieldCheck,
        label: "Policy sets",
        to: `${organizationSettingsPath}/policy-sets`,
      },
      {
        active: isActivePath(pathname, `${organizationSettingsPath}/policy-sets/tags`),
        icon: Tags,
        label: "Tag policy sets",
        to: `${organizationSettingsPath}/policy-sets/tags`,
      },
      {
        active: isActivePath(pathname, `${organizationSettingsPath}/oidc`),
        icon: Fingerprint,
        label: "OIDC",
        to: `${organizationSettingsPath}/oidc`,
      },
      {
        active: isActivePath(pathname, `${organizationSettingsPath}/stacks-workspaces`),
        icon: Layers,
        label: "Stacks",
        to: `${organizationSettingsPath}/stacks-workspaces`,
      },
    ] as const,
    {
      canUpdateOrganization,
      canManageWorkspaces,
      canManageVcsSettings,
      canManageAgentPools,
      canManagePolicies,
    },
  );

  // Fourteen flat links is a wall. Group them the same way workspace and
  // site-admin settings are grouped, and drop groups the viewer can't use.
  const groups = (
    [
      { label: "Organization", members: ["General", "Tags"] },
      { label: "People", members: ["Users", "Teams", "Roles"] },
      { label: "Infrastructure", members: ["Variable sets", "VCS providers", "Agent pools", "Stacks"] },
      { label: "Policies", members: ["Policy sets", "Tag policy sets"] },
      { label: "Security", members: ["IP allowlists", "SSH keys", "API tokens", "OIDC"] },
    ] as const
  )
    .map((group): { label: string; links: typeof links } => ({
      label: group.label,
      links: group.members.flatMap((member): typeof links => links.filter((link): boolean => link.label === member)),
    }))
    .filter((group): boolean => group.links.length > 0);

  return (
    <>
      <SidebarNavLink
        active={false}
        collapsed={collapsed}
        icon={ArrowLeft}
        label={currentOrgName}
        onNavigate={onNavigate}
        to={`${orgPath}/workspaces`}
      />
      <SidebarContextLabel collapsed={collapsed} tone="secondary">
        Organization settings
      </SidebarContextLabel>
      {groups.map(
        (group): JSX.Element => (
          <div key={group.label}>
            <SidebarGroupLabel collapsed={collapsed}>{group.label}</SidebarGroupLabel>
            {group.links.map(
              (link): JSX.Element => (
                <SidebarNavLink
                  key={link.to}
                  active={link.active}
                  collapsed={collapsed}
                  icon={link.icon}
                  label={link.label}
                  onNavigate={onNavigate}
                  to={link.to}
                />
              ),
            )}
          </div>
        ),
      )}
    </>
  );
}

type WorkspaceAccess = Readonly<{
  path: string;
  id: string;
  attributes: Readonly<{ locked?: boolean; permissions?: Readonly<Record<string, boolean>> }>;
}>;

type LayoutProps = Readonly<{ children?: ReactNode }>;

export function Layout(props: LayoutProps): JSX.Element {
  // A replacement login must drop the previous account's route state, even
  // if the new user is visiting the exact same URL.
  return <SessionLayout key={useNavigationSession()} {...props} />;
}

function BrandNavigation({
  directory,
  sidebarCollapsed,
  toggleSidebar,
}: Readonly<{
  directory: boolean;
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
}>): JSX.Element {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-between gap-2 transition-[width] sm:pr-3 lg:h-16 lg:border-r",
        directory
          ? "pl-3 lg:border-0 lg:pl-6"
          : sidebarCollapsed
            ? "lg:w-16 lg:justify-center lg:px-0"
            : "lg:w-60 lg:pl-5",
      )}
    >
      <Link
        to="/app"
        aria-label={directory ? "Terrence organizations" : "Terrence home"}
        className={cn(
          "rounded-lg",
          sidebarCollapsed &&
            !directory &&
            "lg:sr-only lg:focus:not-sr-only lg:focus:absolute lg:focus:left-1 lg:focus:z-10 lg:focus:bg-card",
        )}
      >
        <TerrenceLogo className={directory ? "" : "max-sm:[&>span]:hidden"} />
      </Link>
      {!directory && (
        <Button
          variant="ghost"
          size="icon"
          className="hidden text-muted-foreground lg:inline-flex"
          aria-controls="app-sidebar"
          aria-expanded={!sidebarCollapsed}
          aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={toggleSidebar}
        >
          {sidebarCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
        </Button>
      )}
    </div>
  );
}

function HeaderActions({
  accountName,
  avatarUrl,
  siteAdmin,
  onSearch,
  onShortcuts,
}: Readonly<{
  accountName: string;
  avatarUrl: string;
  siteAdmin: boolean;
  onSearch: () => void;
  onShortcuts: () => void;
}>): JSX.Element {
  const navigate = useNavigate();
  const presentation = useSitePresentation();
  const handleLogout = (): void => {
    void logoutAuthSession().finally((): void => {
      void navigate("/login");
    });
  };
  return (
    <div className="flex shrink-0 items-center gap-0.5 sm:gap-2">
      <Button
        variant="ghost"
        aria-keyshortcuts="Meta+k Control+k"
        className="size-10 gap-2 px-0 font-normal text-muted-foreground sm:h-9 sm:w-60 sm:justify-start sm:border-border sm:bg-background sm:px-3 lg:w-72"
        onPointerEnter={(): void => {
          preloadView(CommandPalette);
        }}
        onFocus={(): void => {
          preloadView(CommandPalette);
        }}
        onClick={onSearch}
      >
        <Search />
        <span className="sr-only sm:not-sr-only sm:min-w-0 sm:truncate">Search or jump to…</span>
        <kbd aria-hidden="true" className="ml-auto hidden shrink-0 rounded border bg-card px-1.5 py-0.5 sm:block">
          {navigator.userAgent.includes("Macintosh") ? "⌘ K" : "Ctrl K"}
        </kbd>
      </Button>

      {/* Help & Support */}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              className="size-10 text-muted-foreground"
              aria-label="Help and support"
            />
          }
        >
          <HelpCircle className="size-[1.2rem]" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Help and support</DropdownMenuLabel>
            <DropdownMenuItem
              onClick={() => {
                onShortcuts();
              }}
            >
              <Keyboard className="mr-2 size-4 text-muted-foreground" />
              Keyboard shortcuts (?)
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                navigate("/app/docs");
              }}
            >
              <BookOpen className="mr-2 size-4 text-muted-foreground" />
              Documentation
            </DropdownMenuItem>
            <DropdownMenuItem
              render={<a href="https://github.com/essinghigh-org/terrence/issues" target="_blank" rel="noreferrer" />}
            >
              <LifeBuoy className="mr-2 size-4 text-muted-foreground" />
              Support
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* User Account Menu */}
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" className="gap-1.5 px-1" />}>
          <span className="sr-only">{accountName === "" ? "Account menu" : `Account menu for ${accountName}`}</span>
          <Avatar aria-hidden="true">
            {avatarUrl !== "" && presentation["gravatar-enabled"] !== false ? (
              <AvatarImage src={avatarUrl} alt={accountName} className="rounded-full object-cover" />
            ) : (
              <AvatarFallback className="rounded-full bg-accent text-accent-foreground text-xs font-semibold">
                {accountName === "" ? <UserRound aria-hidden="true" /> : accountName.slice(0, 2).toUpperCase()}
              </AvatarFallback>
            )}
          </Avatar>
          <ChevronDown className="hidden size-3.5 text-muted-foreground sm:block" data-icon="inline-end" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{accountName === "" ? "My account" : accountName}</DropdownMenuLabel>
            <DropdownMenuItem
              onClick={(): void => {
                void navigate("/app/account");
              }}
            >
              Account settings
            </DropdownMenuItem>
            {siteAdmin && (
              <DropdownMenuItem
                onClick={(): void => {
                  void navigate("/app/admin");
                }}
              >
                Site administration
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem variant="destructive" onClick={handleLogout}>
              <LogOut />
              Log out
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function DesktopSidebar({
  sidebarCollapsed,
  inDocs,
  singleKeyShortcutsEnabled,
  onShortcuts,
  onNavigate,
  children,
}: Readonly<{
  sidebarCollapsed: boolean;
  inDocs: boolean;
  singleKeyShortcutsEnabled: boolean;
  onShortcuts: () => void;
  onNavigate: () => void;
  children: ReactNode;
}>): JSX.Element {
  return (
    <aside
      id="app-sidebar"
      aria-label="Application navigation"
      className={cn(
        "hidden shrink-0 flex-col border-r bg-card transition-[width] lg:flex",
        sidebarCollapsed ? "lg:w-16" : "lg:w-60",
      )}
    >
      <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain p-3 pt-2">{children}</nav>
      <div className="shrink-0 border-t p-3">
        {!inDocs && (
          <SidebarNavLink
            active={false}
            collapsed={sidebarCollapsed}
            icon={BookOpen}
            label="Documentation"
            to="/app/docs"
            onNavigate={onNavigate}
          />
        )}
        <Button
          className={cn(
            "w-full justify-start gap-3 px-3 font-medium text-muted-foreground",
            sidebarCollapsed && "lg:justify-center lg:px-0",
          )}
          aria-label="Keyboard shortcuts"
          title={sidebarCollapsed ? "Keyboard shortcuts" : undefined}
          variant="ghost"
          onClick={(): void => {
            onShortcuts();
          }}
        >
          <Keyboard className="size-[1.1rem]" />
          <span className={sidebarCollapsed ? "lg:sr-only" : undefined}>Keyboard shortcuts</span>
          {singleKeyShortcutsEnabled && !sidebarCollapsed && (
            <kbd className="ml-auto rounded border bg-card px-1.5 py-0.5">?</kbd>
          )}
        </Button>
      </div>
    </aside>
  );
}

function SessionLayout({ children }: LayoutProps): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [mustChangePassword, setMustChangePassword] = useState<boolean | null>(null);
  const [siteAdmin, setSiteAdmin] = useState(false);
  const [accountName, setAccountName] = useState("");
  const [avatarUrl, setAvatarUrl] = useState("");
  const [organizationNames, setOrganizationNames] = useState<string[]>();
  const [projectName, setProjectName] = useState<string | null>(null);
  const [workspaceAccess, setWorkspaceAccess] = useState<WorkspaceAccess>();
  // Null until first use. Keep mounted on close for focus restoration and exit motion.
  const [commandPaletteOpen, setCommandPaletteOpen] = useState<boolean | null>(null);
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState<boolean | null>(null);
  const [singleKeyShortcutsEnabled, setSingleKeyShortcutsEnabled] = useState(getSingleKeyShortcutsEnabled);
  const [, setVisitsRevision] = useState(0);
  // Tracks the pending "g" of a g-then-key sequence (gg / gh / gw). Cleared
  // after 1500ms, on a non-matching key, or when an overlay is open.
  const pendingGRef = useRef<number | null>(null);
  const docsIndex = useDocsIndex();

  useEffect(() => {
    applyTheme();
  }, []);

  // Reset before a cached view scrolls to a fragment in its effect.
  useLayoutEffect((): void => {
    const main = document.getElementById("main-content");
    if (main instanceof HTMLElement) main.scrollTop = 0;
  }, [location.pathname]);

  // Forced password changes gate navigation (issue #626): while the flag is
  // set, any route outside the account page bounces to the password section
  // instead of rendering backend-rejected breakage. The account page itself
  // is always allowed through.
  useEffect((): void => {
    if (!accountLoaded || mustChangePassword !== true) return;
    if (location.pathname !== "/app/account") {
      void navigate("/app/account#password", { replace: true });
    }
  }, [accountLoaded, mustChangePassword, location.pathname, navigate]);

  useEffect((): void => {
    if (commandPaletteOpen !== true && shortcutsModalOpen !== true && !mobileNavigationOpen) {
      return;
    }
    // Any open overlay owns the keyboard; drop any half-typed sequence.
    if (pendingGRef.current !== null) {
      window.clearTimeout(pendingGRef.current);
      pendingGRef.current = null;
    }
  }, [commandPaletteOpen, shortcutsModalOpen, mobileNavigationOpen]);

  const { orgName, workspaceName, projectId, hasOrg, hasWorkspace, hasProject } = resolveRouteScope(location.pathname);
  const { inAccountSettings, inSiteAdministration, inDocs } = resolveRouteFlags(location.pathname);
  const selectedDocsSlug = resolveSelectedDocsSlug(location.pathname, inDocs, docsIndex);
  const { orgPath, currentOrgName } = resolveOrgPath(orgName, hasOrg);

  // Navigation permissions must not wait for every page of organizations.
  // Recheck on account/admin transitions without refetching on each org switch.
  useEffect((): (() => void) => {
    const controller = new AbortController();
    const themeRevision = getThemeRevision();
    void fetchNavigationData("/account/details", { signal: controller.signal })
      .then((result): void => {
        if (controller.signal.aborted) return;
        const bootstrap = parseAccountDetails(result);
        setActiveUserId(bootstrap.userId);
        setSiteAdmin(bootstrap.siteAdmin);
        setMustChangePassword(bootstrap.mustChangePassword);
        setAccountName(bootstrap.accountName);
        setAvatarUrl(bootstrap.avatarUrl);
        if (bootstrap.theme !== undefined) applyThemeIfUnchanged(bootstrap.theme, themeRevision);
      })
      .catch((): void => {
        if (!controller.signal.aborted) setSiteAdmin(false);
      })
      .finally((): void => {
        if (!controller.signal.aborted) setAccountLoaded(true);
      });
    return (): void => {
      controller.abort();
    };
  }, [inAccountSettings, inSiteAdministration]);

  // Reuse the picker response after joining an organization. Retain only
  // the names needed to switch, not every organization's settings.
  const onDirectory = useCallback((organizations: readonly Organization[]): void => {
    const names = organizations.map(({ id, attributes }): string => {
      registerOrganizationScope(id, attributes.name);
      return attributes.name;
    });
    setOrganizationNames(names);
  }, []);
  const knownOrg = orgName !== undefined && organizationNames?.includes(orgName) === true;
  useEffect((): (() => void) | undefined => {
    if (!hasOrg || knownOrg) return undefined;
    const controller = new AbortController();
    void fetchOrganizationDirectory(controller.signal)
      .then((organizations): void => {
        if (!controller.signal.aborted) onDirectory(organizations);
      })
      .catch((): void => {
        if (!controller.signal.aborted) setOrganizationNames(undefined);
      });
    return (): void => {
      controller.abort();
    };
  }, [hasOrg, knownOrg, onDirectory, orgName]);

  const toggleSidebar = useCallback((): void => {
    setSidebarCollapsed((collapsed: boolean): boolean => {
      const next = !collapsed;
      writeSidebarCollapsed(next);
      return next;
    });
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      // Key repeat should never retrigger navigation or toggle an overlay
      // while a key is held down. Text-entry targets are handled below.
      if (e.repeat) return;
      const inTextField = isTextFieldTarget(e.target);

      if (isPaletteShortcut(e)) {
        e.preventDefault();
        setCommandPaletteOpen((prev) => prev !== true);
        return;
      }
      if (e.key === "?" && !inTextField && singleKeyShortcutsEnabled) {
        e.preventDefault();
        setShortcutsModalOpen((prev) => prev !== true);
        return;
      }
      const overlayOpen = commandPaletteOpen === true || shortcutsModalOpen === true || mobileNavigationOpen;
      if (consumeOverlayKey(e, pendingGRef, overlayOpen, inTextField)) return;
      if (!singleKeyShortcutsEnabled) return;
      if (consumeGSequenceKey(e, pendingGRef, navigate, hasOrg, orgPath)) return;

      if (e.key === "g") {
        pendingGRef.current = window.setTimeout((): void => {
          pendingGRef.current = null;
        }, 1500);
        return;
      }
      if (pendingGRef.current !== null) {
        // A sequence was pending but this key doesn't complete one.
        clearPendingSequence(pendingGRef);
        return;
      }

      fireSingleKeyAction(e.key, {
        openPalette: (): void => {
          e.preventDefault();
          setCommandPaletteOpen(true);
        },
        toggleSidebar,
        clearPending: (): void => {
          clearPendingSequence(pendingGRef);
        },
      });
    };

    window.addEventListener("keydown", handleKeyDown);
    return (): void => {
      window.removeEventListener("keydown", handleKeyDown);
    };
    // hasOrg/orgPath are stable per-route values used by the g-sequences.
  }, [
    navigate,
    commandPaletteOpen,
    shortcutsModalOpen,
    mobileNavigationOpen,
    hasOrg,
    orgPath,
    singleKeyShortcutsEnabled,
    toggleSidebar,
  ]);

  // Remember the last organization the operator worked in so a fresh page
  // load (or the next visit) can resume there instead of the org picker.
  useEffect((): void => {
    if (accountLoaded && hasOrg && orgName !== undefined && orgName !== "") {
      setLastOrganization(orgName);
    }
  }, [accountLoaded, hasOrg, orgName]);

  // Pin toggles happen on the Workspaces page (a different component), so the
  // sidebar refreshes when shortcut storage changes anywhere (26.12). This
  // subscription is registered before the visit effect so mount-time visits
  // are captured; recordWorkspaceVisit notifies synchronously.
  useEffect(
    (): (() => void) =>
      subscribeWorkspaceShortcuts((): void => {
        setVisitsRevision((value: number): number => value + 1);
        setSingleKeyShortcutsEnabled(getSingleKeyShortcutsEnabled());
      }),
    [],
  );

  // Record workspace visits for the sidebar "Recent" section (kanban 26.11).
  // The revision bump comes from the subscription above via the synchronous
  // shortcut notification, so no direct state set is needed here.
  useEffect((): void => {
    if (
      accountLoaded &&
      hasWorkspace &&
      orgName !== undefined &&
      orgName !== "" &&
      workspaceName !== undefined &&
      workspaceName !== ""
    ) {
      recordWorkspaceVisit(orgName, workspaceName);
    }
  }, [accountLoaded, hasWorkspace, orgName, workspaceName]);
  const {
    workspacePath,
    projectPath,
    settingsPath,
    projectSettingsPath,
    organizationSettingsPath,
    inWorkspaceSettings,
    inProjectSettings,
    inOrganizationSettings,
  } = resolveSettingsFlags({
    hasOrg,
    hasWorkspace,
    hasProject,
    orgPath,
    workspaceName,
    projectId,
    pathname: location.pathname,
  });
  const organizationSettingsTab = new URLSearchParams(location.search).get("tab");

  const computedTitle = resolvePageTitle({
    hasWorkspace,
    workspaceName,
    hasOrg,
    currentOrgName,
    inAccountSettings,
    inSiteAdministration,
    pathname: location.pathname,
  });

  usePageTitle(computedTitle);

  const { capabilities, has } = useOrganizationPermissions(orgName);
  const canUpdateOrganization = has("can-update");
  const canManageWorkspaces = has("can-manage-workspaces");
  const canManageVcsSettings = has("can-manage-vcs-settings");
  const canManageAgentPools = has("can-manage-agent-pools");
  const canManagePolicies = has("can-manage-policies") || has("can-read-policies");
  const canReadProjects = has("can-read-projects");
  const currentWorkspace = workspaceAccess?.path === workspacePath ? workspaceAccess : undefined;

  useEffect((): (() => void) | undefined => {
    setWorkspaceAccess(undefined);
    if (!hasWorkspace || orgName === undefined || workspaceName === undefined) return undefined;

    const controller = new AbortController();
    void fetchNavigationData<{ data?: Omit<WorkspaceAccess, "path"> }>(
      `/organizations/${encodeURIComponent(orgName)}/workspaces/${encodeURIComponent(workspaceName)}`,
      { signal: controller.signal },
    )
      .then(({ data }): void => {
        if (controller.signal.aborted || data?.attributes === undefined) return;
        const { locked, permissions } = data.attributes;
        setWorkspaceAccess({
          path: workspacePath,
          id: data.id,
          attributes: {
            ...(locked === undefined ? {} : { locked }),
            ...(permissions === undefined ? {} : { permissions }),
          },
        });
      })
      .catch((): void => {
        // Permission-based navigation hidden on error
      });

    return (): void => {
      controller.abort();
    };
  }, [hasWorkspace, orgName, workspaceName, workspacePath]);

  useEffect((): (() => void) | undefined => {
    setProjectName(null);
    if (!hasProject || projectId === undefined) return undefined;

    const controller = new AbortController();
    void fetchNavigationData<{ data?: { attributes?: { name?: unknown } } }>(
      `/projects/${encodeURIComponent(projectId)}`,
      {
        signal: controller.signal,
      },
    )
      .then((response): void => {
        if (controller.signal.aborted) return;
        const name = response.data?.attributes?.name;
        setProjectName(isString(name) && name !== "" ? name : (projectId ?? ""));
      })
      .catch((): void => {
        if (!controller.signal.aborted) setProjectName(projectId ?? "");
      });

    return (): void => {
      controller.abort();
    };
  }, [hasProject, projectId]);

  const closeMobileNavigation = (): void => {
    setMobileNavigationOpen(false);
  };

  const openShortcuts = (): void => {
    setShortcutsModalOpen(true);
  };
  const directory = location.pathname === "/app" || location.pathname === "/app/";
  const workspacePermissions = currentWorkspace?.attributes.permissions;
  const renderNavigation = (): JSX.Element => {
    if (inSiteAdministration && siteAdmin) {
      return <AdminNav collapsed={sidebarCollapsed} onNavigate={closeMobileNavigation} pathname={location.pathname} />;
    }

    if (inAccountSettings) {
      return (
        <AccountNav
          collapsed={sidebarCollapsed}
          onNavigate={closeMobileNavigation}
          mustChangePassword={mustChangePassword}
          hash={location.hash}
        />
      );
    }

    if (hasWorkspace && inWorkspaceSettings) {
      return (
        <WorkspaceSettingsNav
          collapsed={sidebarCollapsed}
          onNavigate={closeMobileNavigation}
          pathname={location.pathname}
          settingsPath={settingsPath}
          workspaceName={workspaceName}
          workspacePath={workspacePath}
        />
      );
    }

    if (hasWorkspace) {
      return (
        <WorkspaceNav
          collapsed={sidebarCollapsed}
          onNavigate={closeMobileNavigation}
          orgPath={orgPath}
          pathname={location.pathname}
          workspaceName={workspaceName}
          workspacePath={workspacePath}
          settingsPath={settingsPath}
          hasCurrentWorkspacePermissions={currentWorkspace !== undefined}
          canReadStateVersions={workspacePermissions?.["can-read-state-versions"] === true}
          canReadVariable={workspacePermissions?.["can-read-variable"] === true}
        />
      );
    }

    if (hasProject) {
      return (
        <ProjectNav
          collapsed={sidebarCollapsed}
          onNavigate={closeMobileNavigation}
          orgPath={orgPath}
          pathname={location.pathname}
          projectPath={projectPath}
          projectSettingsPath={projectSettingsPath}
          projectName={projectName}
          projectId={projectId}
          inProjectSettings={inProjectSettings}
        />
      );
    }

    if (inOrganizationSettings) {
      return (
        <OrganizationSettingsNav
          collapsed={sidebarCollapsed}
          onNavigate={closeMobileNavigation}
          currentOrgName={currentOrgName}
          orgPath={orgPath}
          pathname={location.pathname}
          organizationSettingsPath={organizationSettingsPath}
          organizationSettingsTab={organizationSettingsTab}
          canUpdateOrganization={canUpdateOrganization}
          canManageWorkspaces={canManageWorkspaces}
          canManageVcsSettings={canManageVcsSettings}
          canManageAgentPools={canManageAgentPools}
          canManagePolicies={canManagePolicies}
        />
      );
    }

    if (hasOrg && orgName !== undefined) {
      return (
        <OrgNav
          collapsed={sidebarCollapsed}
          onNavigate={closeMobileNavigation}
          orgPath={orgPath}
          pathname={location.pathname}
          orgName={orgName}
          canReadProjects={canReadProjects}
        />
      );
    }

    if (inDocs) {
      return (
        <DocsSidebarNav
          index={docsIndex.index}
          selectedSlug={selectedDocsSlug}
          collapsed={sidebarCollapsed}
          onNavigate={closeMobileNavigation}
        />
      );
    }

    return (
      <>
        <SidebarNavLink
          active={location.pathname === "/app"}
          collapsed={sidebarCollapsed}
          icon={Building2}
          label="Organizations"
          onNavigate={closeMobileNavigation}
          to="/app"
        />
      </>
    );
  };

  return (
    <div className="flex h-dvh w-full flex-col bg-background font-sans text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:fixed focus:left-4 focus:top-2 focus:z-50 focus:not-sr-only focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:ring-2 focus:ring-ring"
      >
        Skip to main content
      </a>

      <SiteBanner />
      <RunSandboxGate />
      <header className="flex h-16 shrink-0 items-center justify-between gap-1 border-b bg-topbar px-2 text-topbar-foreground sm:pr-5 lg:pl-0">
        <div className="flex min-w-0 items-center gap-1 sm:gap-3">
          {!directory && (
            <Dialog open={mobileNavigationOpen} onOpenChange={setMobileNavigationOpen}>
              <DialogTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-10 lg:hidden"
                    aria-label="Open navigation"
                    aria-controls="mobile-app-sidebar"
                  >
                    <Menu data-icon="inline-start" />
                  </Button>
                }
              />
              <DrawerContent
                id="mobile-app-sidebar"
                aria-describedby={undefined}
                className="inset-y-0 h-dvh gap-0 bg-card p-0 lg:hidden"
              >
                <DialogTitle className="flex h-14 shrink-0 items-center border-b px-5">
                  <TerrenceLogo />
                  <span className="sr-only">Application navigation</span>
                </DialogTitle>
                <nav aria-label="Application navigation" className="flex flex-1 flex-col gap-0.5 overflow-y-auto p-3">
                  {renderNavigation()}
                </nav>
              </DrawerContent>
            </Dialog>
          )}

          <BrandNavigation directory={directory} sidebarCollapsed={sidebarCollapsed} toggleSidebar={toggleSidebar} />
          {!directory && (
            <OrgSwitcher
              hasOrg={hasOrg}
              currentOrgName={currentOrgName}
              orgPath={orgPath}
              organizationNames={organizationNames ?? []}
              orgName={orgName}
            />
          )}
        </div>

        <HeaderActions
          accountName={accountName}
          avatarUrl={avatarUrl}
          siteAdmin={siteAdmin}
          onSearch={(): void => {
            setCommandPaletteOpen(true);
          }}
          onShortcuts={openShortcuts}
        />
      </header>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {!directory && (
          <DesktopSidebar
            sidebarCollapsed={sidebarCollapsed}
            inDocs={inDocs}
            singleKeyShortcutsEnabled={singleKeyShortcutsEnabled}
            onShortcuts={openShortcuts}
            onNavigate={closeMobileNavigation}
          >
            {renderNavigation()}
          </DesktopSidebar>
        )}
        <main
          id="main-content"
          tabIndex={-1}
          className="relative flex min-w-0 flex-1 flex-col overflow-auto bg-background outline-none"
        >
          <div className="w-full min-w-0 flex-1 px-4 py-5 sm:p-6 lg:p-8 xl:px-10">
            <CapabilitiesProvider capabilities={capabilities}>
              {children ?? (
                <Outlet
                  context={
                    {
                      accountLoaded,
                      onDirectory,
                      setMustChangePassword,
                      siteAdmin,
                    } satisfies LayoutOutletContext
                  }
                />
              )}
            </CapabilitiesProvider>
          </div>
          <SiteFooter />
        </main>
      </div>

      <Suspense fallback={null}>
        {commandPaletteOpen !== null && (
          <CommandPalette
            open={commandPaletteOpen}
            onOpenChange={setCommandPaletteOpen}
            currentOrgName={orgName}
            currentWorkspaceName={workspaceName}
            workspace={currentWorkspace}
            organizationNames={organizationNames}
            canReadProjects={canReadProjects}
            canManageWorkspaces={canManageWorkspaces}
          />
        )}
        {shortcutsModalOpen !== null && (
          <ShortcutsHelpModal open={shortcutsModalOpen} onOpenChange={setShortcutsModalOpen} />
        )}
      </Suspense>
    </div>
  );
}
