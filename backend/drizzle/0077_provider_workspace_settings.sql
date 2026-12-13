CREATE TABLE `policy_set_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`policy_set_id` text NOT NULL,
	`policy_id` text NOT NULL,
	FOREIGN KEY (`policy_set_id`) REFERENCES `policy_sets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`policy_id`) REFERENCES `policies`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `policy_set_policies_idx` ON `policy_set_policies` (`policy_set_id`,`policy_id`);--> statement-breakpoint
CREATE INDEX `policy_set_policies_policy_idx` ON `policy_set_policies` (`policy_id`,`policy_set_id`);--> statement-breakpoint
CREATE TABLE `provider_set_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_set_id` text NOT NULL,
	`project_id` text NOT NULL,
	FOREIGN KEY (`provider_set_id`) REFERENCES `provider_sets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_set_projects_idx` ON `provider_set_projects` (`provider_set_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `provider_set_projects_project_idx` ON `provider_set_projects` (`project_id`);--> statement-breakpoint
CREATE TABLE `provider_set_workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_set_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	FOREIGN KEY (`provider_set_id`) REFERENCES `provider_sets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_set_workspaces_idx` ON `provider_set_workspaces` (`provider_set_id`,`workspace_id`);--> statement-breakpoint
CREATE INDEX `provider_set_workspaces_workspace_idx` ON `provider_set_workspaces` (`workspace_id`);--> statement-breakpoint
ALTER TABLE `provider_sets` ADD `priority` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_run_tasks` ADD `stages` text;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `structured_run_output_enabled` integer DEFAULT true NOT NULL;