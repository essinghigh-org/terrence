import { EmptyState } from "../components/EmptyState";
import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { Folder, Layers, Pencil, Plus, Search, Trash2 } from "lucide-react";

import { ErrorPanel } from "@/components/ui/error-panel";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { PageControls } from "@/components/PageControls";
import { ProjectWorkspaces } from "./ProjectWorkspaces";
import { Spinner } from "@/components/ui/spinner";
import { TableSkeleton } from "@/components/ui/table-skeleton";
import { toast } from "@/components/ui/toast";
import { fetchAllApiPages, fetchApi } from "@/lib/api";
import { fetchNavigationData, useNavigationSession } from "@/lib/navigation-data";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { PageHeader, PageShell } from "@/components/PageHeader";

type Project = Readonly<{
  id: string;
  attributes: Readonly<{
    name: string;
    description?: string | null;
    "is-default"?: boolean;
    "workspace-count"?: number;
    "team-count"?: number;
    permissions?: Readonly<{ "can-update"?: boolean; "can-destroy"?: boolean }>;
  }>;
}>;

function ProjectRow({
  project,
  orgPath,
  canManage,
  onEdit,
  onDelete,
}: Readonly<{
  project: Project;
  orgPath: string;
  canManage: boolean;
  onEdit: (project: Project) => void;
  onDelete: (project: Project) => void;
}>): React.JSX.Element {
  const path = `${orgPath}/projects/${encodeURIComponent(project.id)}`;
  const { name, description, permissions, "workspace-count": count, "team-count": teams } = project.attributes;
  const hasWorkspaces = count !== undefined && count > 0;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-4 hover:bg-muted/30 @2xl/projects:grid-cols-[minmax(0,1fr)_14rem_auto] @2xl/projects:px-5">
      <div className="flex min-w-0 items-start gap-3">
        <Folder className="mt-0.5 hidden size-5 shrink-0 text-primary @sm/projects:block" aria-hidden="true" />
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <Link to={path} className="font-semibold text-foreground hover:text-primary hover:underline">
            {name}
          </Link>
          {description != null && description !== "" && (
            <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
          )}
        </div>
      </div>
      <div className="col-start-1 row-start-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground @sm/projects:pl-8 @2xl/projects:col-start-2 @2xl/projects:row-start-1 @2xl/projects:justify-end @2xl/projects:pl-0 @2xl/projects:text-sm">
        {teams !== undefined && (
          <span>
            {teams} team{teams === 1 ? "" : "s"}
          </span>
        )}
        <Link
          to={`${path}/workspaces`}
          className="font-medium text-primary hover:underline"
          aria-label={`View workspaces for ${name}`}
        >
          {count === undefined ? "Workspaces" : `${String(count)} workspace${count === 1 ? "" : "s"}`}
        </Link>
      </div>
      {canManage && (
        <div className="col-start-2 row-start-1 row-span-2 flex min-w-19 justify-start gap-1 @2xl/projects:col-start-3 @2xl/projects:row-span-1">
          {permissions?.["can-update"] !== false && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Edit ${name}`}
              title="Edit project"
              onClick={(): void => {
                onEdit(project);
              }}
            >
              <Pencil />
            </Button>
          )}
          {permissions?.["can-destroy"] !== false && project.attributes["is-default"] !== true && (
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              aria-label={`Delete ${name}`}
              disabled={hasWorkspaces}
              title={hasWorkspaces ? "Move all workspaces before deleting this project" : "Delete project"}
              onClick={(): void => {
                onDelete(project);
              }}
            >
              <Trash2 />
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function applyMove(projects: readonly Project[], from: string | undefined, to: string): Project[] {
  return projects.map((project): Project => {
    const count = project.attributes["workspace-count"];
    if (count === undefined || (project.id !== from && project.id !== to)) return project;
    const delta = project.id === to ? 1 : -1;
    return { ...project, attributes: { ...project.attributes, "workspace-count": Math.max(0, count + delta) } };
  });
}

function DeleteProjectConfirm({
  project,
  deleting,
  onClose,
  onConfirm,
}: Readonly<{
  project: Project | null;
  deleting: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}>): React.JSX.Element {
  return (
    <ConfirmDialog
      open={project !== null}
      onOpenChange={(open): void => {
        if (!open) onClose();
      }}
      title="Delete project"
      description={
        <>
          Permanently delete <strong className="text-foreground">{project?.attributes.name}</strong>? Only empty
          projects can be deleted. The default project is protected.
        </>
      }
      confirmText="Delete project"
      confirmVariant="destructive"
      requireText={project?.attributes.name}
      loading={deleting}
      onConfirm={onConfirm}
    />
  );
}

export function Projects(): React.JSX.Element {
  const { orgName = "" } = useParams<{ orgName: string }>();
  const session = useNavigationSession();
  return <OrganizationProjects key={JSON.stringify([session, orgName])} orgName={orgName} />;
}

const pageSize = 25;

function OrganizationProjects({ orgName }: Readonly<{ orgName: string }>): React.JSX.Element {
  const orgPath = `/app/${encodeURIComponent(orgName)}`;
  const [projects, setProjects] = useState<Project[]>([]);
  const [canManageProjects, setCanManageProjects] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [assignmentsOpen, setAssignmentsOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const reload = (): void => {
    setRevision((current): number => current + 1);
  };

  useEffect((): (() => void) => {
    const controller = new AbortController();
    const { signal } = controller;
    const base = `/organizations/${encodeURIComponent(orgName)}`;
    const load = async (): Promise<void> => {
      setLoading(true);
      setLoadError(null);
      setCanManageProjects(false);
      try {
        // This same collection feeds the assignment picker and search. Its
        // server counts include workspaces outside the current user's pages.
        const [items, org] = await Promise.all([
          fetchAllApiPages<Project>(`${base}/projects?page%5Bsize%5D=100`, signal),
          fetchNavigationData<{ data?: { attributes?: { permissions?: { "can-manage-projects"?: boolean } } } }>(base, {
            signal,
          }),
        ]);
        if (signal.aborted) return;
        setProjects(items);
        setCanManageProjects(org.data?.attributes?.permissions?.["can-manage-projects"] === true);
      } catch (error: unknown) {
        if (!signal.aborted) setLoadError(error instanceof Error ? error : new Error("Project request failed."));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };
    void load();
    return (): void => {
      controller.abort();
    };
  }, [orgName, revision]);

  const openProjectDialog = (project: Project | null): void => {
    if (!canManageProjects) return;
    setEditingProject(project);
    setName(project?.attributes.name ?? "");
    setDescription(project?.attributes.description ?? "");
    setFormError("");
    setDialogOpen(true);
  };

  const saveProject = async (event: React.SyntheticEvent): Promise<void> => {
    event.preventDefault();
    if (!canManageProjects) return;
    if (name.trim() === "") {
      setFormError("Name is required");
      return;
    }
    setSaving(true);
    setFormError("");
    try {
      await fetchApi(
        editingProject === null
          ? `/organizations/${encodeURIComponent(orgName)}/projects`
          : `/projects/${encodeURIComponent(editingProject.id)}`,
        {
          method: editingProject === null ? "POST" : "PATCH",
          body: JSON.stringify({
            data: {
              type: "projects",
              ...(editingProject === null ? undefined : { id: editingProject.id }),
              attributes: {
                name: name.trim(),
                description: description.trim() === "" ? null : description.trim(),
              },
            },
          }),
        },
      );
      setDialogOpen(false);
      reload();
      toast.add({ title: editingProject === null ? "Project created" : "Project updated", type: "success" });
    } catch (error: unknown) {
      setFormError(error instanceof Error ? error.message : "Failed to save project");
    } finally {
      setSaving(false);
    }
  };

  const deleteProject = async (project: Project): Promise<void> => {
    if (!canManageProjects) return;
    setDeletingProject(true);
    try {
      await fetchApi(`/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
      reload();
      toast.add({ title: "Project deleted", type: "success" });
    } catch (error: unknown) {
      toast.add({
        title: "Could not delete project",
        description: error instanceof Error ? error.message : "Unknown error",
        type: "error",
      });
    } finally {
      setDeletingProject(false);
      setProjectToDelete(null);
    }
  };

  const query = search.trim().toLowerCase();
  const filtered =
    query === ""
      ? projects
      : projects.filter(
          ({ attributes }): boolean =>
            attributes.name.toLowerCase().includes(query) ||
            attributes.description?.toLowerCase().includes(query) === true,
        );
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pages);
  const visible = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  return (
    <PageShell>
      <PageHeader
        breadcrumbs={[{ label: orgName, to: `${orgPath}/workspaces` }, { label: "Projects" }]}
        title="Projects"
        action={
          canManageProjects ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={projects.length === 0}
                aria-label="Assign workspaces"
                onClick={(): void => {
                  setAssignmentsOpen(true);
                }}
              >
                <Layers data-icon="inline-start" />
                <span>
                  Assign<span className="max-sm:sr-only"> workspaces</span>
                </span>
              </Button>
              <Button
                onClick={(): void => {
                  openProjectDialog(null);
                }}
              >
                <Plus data-icon="inline-start" />
                Create project
              </Button>
            </div>
          ) : undefined
        }
      />

      {loadError !== null ? (
        <ErrorPanel title="Could not load projects" error={loadError} onRetry={reload} />
      ) : loading ? (
        <Card>
          <TableSkeleton rows={5} cols={3} label="Loading projects" />
        </Card>
      ) : projects.length === 0 ? (
        <Card>
          <EmptyState
            title="No projects yet"
            description="Group workspaces that share access or execution settings. For a single workspace, you can keep the organization defaults."
            {...(canManageProjects
              ? {
                  actionLabel: "Create a project",
                  onAction: (): void => {
                    openProjectDialog(null);
                  },
                }
              : {})}
            docsHref="/app/docs/projects"
          />
        </Card>
      ) : (
        <Card className="@container/projects gap-0 py-0">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-4 @2xl/projects:px-5">
            <div className="relative w-full max-w-sm">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                aria-label="Search projects"
                className="pl-9"
                placeholder="Find a project"
                value={search}
                onInput={(event): void => {
                  setPage(1);
                  setSearch(event.currentTarget.value);
                }}
              />
            </div>
            <p role="status" className="text-sm tabular-nums text-muted-foreground">
              {query === "" ? "" : `${String(filtered.length)} of `}
              {projects.length} project{projects.length === 1 ? "" : "s"}
            </p>
          </CardContent>
          {visible.length === 0 ? (
            <EmptyState
              compact
              title="No matching projects"
              description="Try another name or description."
              actionLabel="Clear search"
              onAction={(): void => {
                setSearch("");
              }}
            />
          ) : (
            <ul className="divide-y" aria-label="Organization projects">
              {visible.map(
                (project): React.JSX.Element => (
                  <ProjectRow
                    key={project.id}
                    project={project}
                    orgPath={orgPath}
                    canManage={canManageProjects}
                    onEdit={openProjectDialog}
                    onDelete={setProjectToDelete}
                  />
                ),
              )}
            </ul>
          )}
          <PageControls page={currentPage} pages={pages} onPage={setPage} />
        </Card>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingProject === null ? "Create project" : "Edit project"}</DialogTitle>
            <DialogDescription>Set the project name and optional description.</DialogDescription>
          </DialogHeader>
          <form onSubmit={saveProject}>
            <FieldGroup>
              <Field data-invalid={formError !== ""}>
                <FieldLabel htmlFor="project-name">Name</FieldLabel>
                <Input
                  id="project-name"
                  name="project-name"
                  autoComplete="off"
                  spellCheck={false}
                  value={name}
                  onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                    setName(event.currentTarget.value);
                  }}
                  aria-invalid={formError !== ""}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="project-description">Description</FieldLabel>
                <Input
                  id="project-description"
                  name="project-description"
                  autoComplete="off"
                  spellCheck={false}
                  value={description}
                  onInput={(event: React.SyntheticEvent<HTMLInputElement>): void => {
                    setDescription(event.currentTarget.value);
                  }}
                />
              </Field>
              {formError !== "" && <FieldError>{formError}</FieldError>}
            </FieldGroup>
            <DialogFooter className="mt-6">
              <Button
                type="button"
                variant="outline"
                onClick={(): void => {
                  setDialogOpen(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving && <Spinner data-icon="inline-start" />}
                {editingProject === null ? "Create project" : "Save project"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={assignmentsOpen} onOpenChange={setAssignmentsOpen}>
        <DialogContent className="max-h-[85svh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Workspace assignments</DialogTitle>
            <DialogDescription>
              Choose a project to move a workspace. Changes take effect immediately.
            </DialogDescription>
          </DialogHeader>
          {assignmentsOpen && (
            <ProjectWorkspaces
              mode="assign"
              orgName={orgName}
              assignment={{
                projects,
                onMove: (from, to): void => {
                  setProjects((current): Project[] => applyMove(current, from, to));
                },
              }}
            />
          )}
        </DialogContent>
      </Dialog>

      <DeleteProjectConfirm
        project={projectToDelete}
        deleting={deletingProject}
        onClose={(): void => {
          setProjectToDelete(null);
        }}
        onConfirm={async (): Promise<void> => {
          if (projectToDelete !== null) {
            await deleteProject(projectToDelete);
          }
        }}
      />
    </PageShell>
  );
}
