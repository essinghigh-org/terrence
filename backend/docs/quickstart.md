---
title: Quick start
category: Getting started
order: 20
description: Preview a DNS change in a new workspace using Terraform or OpenTofu.
---

# Quick start

This example sends a plan to Terrence and gives you a change to inspect. It uses the built-in `terraform_data` resource to describe a local DNS record. It needs no provider credentials and makes no DNS changes.

## Sign in

[Install Terrence](installation.md) and [set up HTTPS](reverse-proxy.md). Open your HTTPS address, sign in as `admin` and change the initial password. The example uses `terraform.example.com`. Substitute your own hostname throughout.

The first start with `ADMIN_PASSWORD` creates an administrator and the `default` organization. If you customized `ADMIN_USERNAME` or `ADMIN_ORGANIZATION`, use those names instead. See [configuration](configuration.md) for account recovery and local registration.

## Create a workspace

1. In **Workspaces**, choose **New workspace**. Name it `dns-preview` and keep **CLI or CI pipeline** selected.
2. Choose the engine installed on your computer. Open **Run settings**, select **Remote (Terrence)** and leave **Apply changes without manual approval** unchecked. Create the workspace.
3. Open **Connect with Terraform CLI** or **Connect with OpenTofu CLI**. The page shows the backend block for your hostname, organization and workspace.

## Write a configuration

Create an empty directory and save the following as `main.tf`. Use the backend block from your workspace if any of the names differ. Starting in a fresh directory keeps your existing configuration and state separate.

```hcl
terraform {
  backend "remote" {
    hostname     = "terraform.example.com"
    organization = "default"

    workspaces {
      name = "dns-preview"
    }
  }
}

resource "terraform_data" "grafana" {
  input = {
    name    = "grafana.home.arpa"
    address = "192.0.2.10"
  }
}
```

## Run a plan

From the directory containing `main.tf`, run the three commands for your engine. Follow the browser sign-in instructions when the CLI prompts you.

**Terraform**

```bash
terraform login terraform.example.com
terraform init
terraform plan
```

**OpenTofu**

```bash
tofu login terraform.example.com
tofu init
tofu plan
```

## Check the result

Open **Runs** in `dns-preview` and select the latest run. The plan should propose adding one resource, `terraform_data.grafana`. Expand it to check the hostname and address. The preview ends here. A plan-only run has no apply step.

If the run cannot start, check [execution requirements](execution.md) and [troubleshooting](troubleshooting.md). To manage a real DNS record, create a separate workspace with your DNS provider configuration, set the necessary [variables](variables.md) and review the [run and approval workflow](runs.md).
