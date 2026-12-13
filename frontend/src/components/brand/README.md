# Terrence visual language

Terrence has bracket ears, a three-point tuft, a pale face and belly, and short flippers. Keep that silhouette across poses. Reserve the compact face mark for branding and the full character for illustrations. Each illustration should sit beside text that explains the state and gives a useful next step.

Use the ecosystem scene on sign-in, the box for a first-use empty state, the check for a completed plan with no changes, the diagnostic card for failed plans, the map for 404s, the hard hat for maintenance, and the book for introductory docs. Use `blocked` only for a full-page permission boundary and `interrupted` only when a page cannot load because its connection is unavailable. Leave brief reconnections, routine alerts, table rows, and filtered search results text-only. Never infer system health from the absence of data.

## Using the illustrations

Use `Terrence` for inline art and `TerrenceLogo` for the mark or wordmark. Both are decorative. Give containing links an accessible name. Use one illustration per state, usually 96–176px in content. Opt-in CSS motion respects the global reduced-motion setting. Keep status labels visible in forced-colors mode when the art is hidden.

Pass `detail="small"` at 128px or less. It keeps the silhouette, expression, prop, and grip while omitting secondary highlights, page lines, the map route, and the ground shadow. Inline art and downloadable SVGs have a transparent background. Pass `surface="paper"` to add a pale backplate.

The illustration colors are ink #203553, cornflower #75A8FF, shadow #4D81E2, sky #BEDDFF, apricot #FFB58C, and paper #EDF3FF. Use semantic theme tokens for controls and status indicators. App headings and body copy share the sans-serif stack. Use monospace for technical values and shared controls for spacing, sizing, and focus treatment.

## Editing and exporting

Edit the flat color shapes in `Terrence.tsx`. Keep the ears, face, flippers, and props separate. A slight tilt distinguishes welcome and lost. Lowered ears and a slight squash indicate failure. Each flipper tip should overlap the object it holds and join the body at the shoulder. Leave the wrench shaft visible above and below the grip. Avoid gradients, detached hands, and realistic materials.

Run these commands from the repository root. The second step is necessary only when changing the mark.

```sh
bun run --cwd frontend scripts/brand-assets.tsx
bun run --cwd frontend scripts/brand-icons.ts
bun run --cwd frontend scripts/brand-assets.tsx --check
```

The first command exports the SVGs to `frontend/public/brand`, refreshes the gallery and social preview, updates `favicon.svg`, and embeds the canonical art in the standalone `404.html`. The second regenerates the regular, Apple touch, and maskable PNG icons and records their hashes in `icons/brand-manifest.json`. These exports used rsvg-convert 2.63.4 and ImageMagick 7.1.2-37. CI uses `--check` to verify the generated files without a rasterizer or local fonts.

Review `frontend/public/brand/index.html` at narrow and wide widths. It shows each pose at 96, 128, and 176px, the 128px dark-surface treatments, the mark from 16 to 40px, and a motion preview. Check that grips are clear at 96px, props leave the face visible, and cables stay clear of the feet. Only the gallery reuses local SVG fragments. Each downloadable SVG stands alone.

## README and social preview

`public/brand/terrence-ecosystem.svg` is the README and sign-in illustration. The official Terraform and OpenTofu vector marks float on the dashed orbit. Their sources, provenance, and licenses are in `vendor/`. Keep the rear arc behind the body and the lower arc in front. Preserve the marks’ proportions and leave them unobstructed.

`public/brand/github-social.png` is the 1280 × 640 social preview. Edit the composition in `scripts/brand-assets.tsx`, which generates `github-social.svg`, renders the PNG, and records both hashes. Regeneration requires rsvg-convert, Trebuchet MS, and Noto Sans. The PNG contains the rendered lettering. Uploading it through the repository’s social preview settings is a separate step.

## Frontend audit coverage

The September 2026 audit covers the route views and shared components, including their loading, empty, error, and populated branches. Shared primitives carry the visual changes into pages that do not need their own illustration.

| Surface | Treatment |
| --- | --- |
| Login, registration, organization dashboard | Shared welcome layout; first-use organization art. Mobile prioritizes the form. |
| Workspaces, projects, runs | First-run guidance and true empty collections; populated cards, tables, filters, resource graphs and logs remain compact. |
| Plan and apply results, workspace health | Art supplements explicit results. A healthy assessment requires completed status, no drift, successful checks, no unknown checks and no error. Fetch failures never imply health or emptiness. |
| Registry, module and provider details | Collection emptiness and full-page failures can use art; filtered misses and missing version metadata stay text-led. Errors include recovery navigation. |
| Organization, account and workspace settings | Shared controls, labels, cards and dialog spacing. Variables, state, stacks, OIDC and policy collections receive explanations; repeated settings panels do not receive mascots. |
| Agent pools, VCS, policy details, tags, CIDR ranges, SSH keys, team access | Permission-aware actions and compact configuration tables. Agent-pool first use may use art; inline validation and permissions remain text-led. |
| Administration: users, organizations, workspaces, runs, audit, security, versions, authentication, SMTP, SCIM, logging, webhooks, plan explainer, database migration, compatibility | Shared navigation, controls, headings and status treatments; operational data and administrative warnings remain prominent without decorative characters. |
| Maintenance and documentation | Maintenance first-use illustration and introductory documentation guide; document-load failure has recovery instructions. |
| Server 404, application 404, crash boundary | Canonical lost/failed art with readable explanations and recovery links or reload action. Server 404 contains its own SVG and CSS. |

Validation combines frontend unit tests, the existing browser/accessibility suite across supported themes, a mobile standalone-404 accessibility check, backend error-response tests, and manual desktop/mobile inspection. Browser fixtures verify presentation and interaction; they do not prove live cloud integration behavior.
