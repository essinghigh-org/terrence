# Terrence brand guide

Strata pairs four rising contours with the Terrence name. Keep the product descriptor visible on the website and GitHub README. “Run Terraform and OpenTofu on your own hardware” tells readers what the software does.

## Typography

| Typeface | Where to use it |
| --- | --- |
| Fraunces | Wordmark at weight 620 with `-0.06em` tracking. Reserve display type for one short welcome or marketing headline per page. |
| DM Sans | Interface and documentation headings, body text, workspace names, buttons, tables, counts and durations. |
| Monospace | Code, commands, resource addresses, run IDs, diffs and logs. |

## Contours and color

Use `TerrenceLogo` for the wordmark and `StrataLandscape` for the full scene. Both are decorative in the app. Give a logo-only link an accessible name. Keep the four waves recognizable in [monochrome](../../../public/brand/mark-mono.svg) and use the three-wave [favicon](../../../public/favicon.svg) at 16px.

Use `StrataContours` beside the next step in a spacious empty state or at the start of a guide. The full landscape fits a welcome screen, release announcement or marketing graphic. Keep lines clear of text and charts. Pair artwork with concrete examples, such as reviewing a DNS record change or inspecting a failed run.

The mark uses vermilion (`#EA472E`) with cream (`#FFF4E6`) and dark brown (`#53291F`). Keep action and focus colors separate. Across the Strata themes, show running work in sky blue, errors in rose and success in green. Use the brighter attention token for the alert count. Always state the result in words.

Strata AMOLED uses true black for the canvas, cards, navigation and code. Use warm hairlines and slightly lighter surfaces to distinguish controls. Keep the landscape transparent between its lines so it fits both dark themes.

## Display font subset

The app loads a cacheable 620-weight subset for the wordmark and short English headings. The standalone gallery uses the Latin variable font. Both use the [Fraunces license](../../../public/fonts/fraunces-OFL.txt). To refresh the app subset, run FontTools from `frontend` with WOFF2 support enabled.

```sh
fonttools varLib.instancer public/fonts/fraunces-latin.woff2 wght=620 --output=/tmp/fraunces-620.woff2
pyftsubset /tmp/fraunces-620.woff2 --unicodes=U+0020-007E --flavor=woff2 --layout-features='*' --output-file=src/assets/fraunces-display.woff2
```

## Editing the artwork

Edit [mark.svg](../../../public/brand/mark.svg), [scene.svg](../../../public/brand/scene.svg) and [favicon.svg](../../../public/favicon.svg) directly. The [wordmark](../../../public/brand/wordmark.svg) contains the mark and outlined lettering, so update it alongside the logo.

The [README banner](../../../public/brand/banner.svg) and social preview share the wordmark and a panoramic landscape. Edit the contours in [brand-assets.tsx](../../../scripts/brand-assets.tsx). The banner leaves the description in Markdown so it stays readable on narrow screens. Social cards carry the description in the image.

Run the following commands from the repository root. The first generates the dark variants, banners, social preview and standalone 404 page. The second refreshes the install icons from the four-wave mark. Rendering the PNGs requires `woff2_decompress`, `rsvg-convert`, ImageMagick and Fontconfig. The fonts ship with the project.

```sh
bun run --cwd frontend scripts/brand-assets.tsx
bun run --cwd frontend scripts/brand-icons.ts
bun run --cwd frontend scripts/brand-assets.tsx --check
```

Review the [gallery](../../../public/brand/index.html) at narrow and wide widths. Check the wordmark against light and dark backgrounds. Updating the [1280 × 640 social preview](../../../public/brand/github-social.png) on GitHub requires a separate upload in the repository settings.
