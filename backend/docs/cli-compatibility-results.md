---
title: Tested CLI compatibility
category: Compatibility
order: 11
description: Generated results from the successful pinned CLI compatibility matrix.
---

# Tested CLI compatibility

This snapshot comes from the four pinned CLI jobs. Each job used a local worker, SQLite and a trusted HTTPS proxy with `hashicorp/tfe 0.84.0`. Each CLI archive passed an upstream checksum check. The table records the SHA-256 digest of each executable.

| CLI | Pin | Tested version | Completed (UTC) | Binary SHA-256 |
|---|---|---|---|---|
| Terraform | floor | 1.6.6 | 2026-12-13T11:46:56.780Z | `5e1a9226bef2b38b5bc74d71e84389d1a0d135afc54b8612a18028cc5735a355` |
| Terraform | current | 1.16.1 | 2026-12-13T11:46:58.071Z | `0b5a4e400548d9538af88a4c5a2726b97b38751b8f577aa6687ad051ba2070f2` |
| OpenTofu | floor | 1.6.3 | 2026-12-13T11:47:08.178Z | `2429d2a9fe330bb658532118a4c36c9e085d5620d7c79b8fb90e4eddf762993b` |
| OpenTofu | current | 1.12.6 | 2026-12-13T11:47:28.153Z | `8f95cbe1523ef7b7913773634a6d6ac94c38f3c8eadba2e18b1e5b01567561ad` |

## What passed

The test signed in through the API and gave each CLI a token through its credentials helper. The CLI discovered and initialized the remote backend and ran a plan. The fixture approved an apply interactively, pulled the resulting state and confirmed that the next plan had no changes. The state round trip used plain JSON format v4.

Each result recorded 81 managed resource types and 46 data source types. The tests created managed resources, checked them through a read or a state lookup, and destroyed them. They also read the data sources and checked their addresses in state. The no-code module check also verifies the published module, namespace, version pin, enabled flag and allowed choices.

The [12 priority fixtures](compatibility-version.md#provider-lifecycle-evidence) check additional behavior. These include repeated plans, unchanged applies, permission checks, pagination, changing the default agent pool and restoring a cleared variable set description. A separate state imported 13 objects, matched their IDs against the originals and produced an unchanged plan. The scope differs by fixture. Recording a resource in state does not establish every import, update or null transition for that type.

## How to interpret the pins

The same remote workflow contract applies between the floor and current pins. Only the versions in the table ran in this matrix. Weekly canaries check newer releases separately. Versions below the floor are outside the supported range.

PostgreSQL and required sandbox jobs have separate results. Encrypted state, browser login, the agent protocol and future plan or state formats fall outside these four jobs.

The latest successful matrix publishes the `cli-compatibility-report` artifact. The [release procedure](compatibility-version.md#pinned-cli-matrix-and-canaries) explains how to refresh this snapshot.
