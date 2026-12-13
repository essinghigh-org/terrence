CREATE TABLE "policy_set_policies" (
	"id" text PRIMARY KEY NOT NULL,
	"policy_set_id" text NOT NULL,
	"policy_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_set_projects" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_set_id" text NOT NULL,
	"project_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_set_workspaces" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_set_id" text NOT NULL,
	"workspace_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_sets" ADD COLUMN "priority" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_run_tasks" ADD COLUMN "stages" jsonb;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "structured_run_output_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "policy_set_policies" ADD CONSTRAINT "policy_set_policies_policy_set_id_policy_sets_id_fk" FOREIGN KEY ("policy_set_id") REFERENCES "public"."policy_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_set_policies" ADD CONSTRAINT "policy_set_policies_policy_id_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."policies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_set_projects" ADD CONSTRAINT "provider_set_projects_provider_set_id_provider_sets_id_fk" FOREIGN KEY ("provider_set_id") REFERENCES "public"."provider_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_set_projects" ADD CONSTRAINT "provider_set_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_set_workspaces" ADD CONSTRAINT "provider_set_workspaces_provider_set_id_provider_sets_id_fk" FOREIGN KEY ("provider_set_id") REFERENCES "public"."provider_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_set_workspaces" ADD CONSTRAINT "provider_set_workspaces_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "policy_set_policies_idx" ON "policy_set_policies" USING btree ("policy_set_id","policy_id");--> statement-breakpoint
CREATE INDEX "policy_set_policies_policy_idx" ON "policy_set_policies" USING btree ("policy_id","policy_set_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_set_projects_idx" ON "provider_set_projects" USING btree ("provider_set_id","project_id");--> statement-breakpoint
CREATE INDEX "provider_set_projects_project_idx" ON "provider_set_projects" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_set_workspaces_idx" ON "provider_set_workspaces" USING btree ("provider_set_id","workspace_id");--> statement-breakpoint
CREATE INDEX "provider_set_workspaces_workspace_idx" ON "provider_set_workspaces" USING btree ("workspace_id");