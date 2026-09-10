---
name: tiesen-orange
description: >-
  Scaffold a Bun, Vite, React, Tailwind CSS, and stock shadcn project using
  the reusable Tiesen Orange theme. Use only unmodified stock shadcn
  components and style them through the bundled theme file. Suitable for
  quick frontend prototypes, landing pages, dashboards, and component demos.
---

# Tiesen Orange

Scaffold a Vite React app with stock shadcn Nova components, then replace the generated stylesheet with the bundled Tiesen Orange theme. Bun manages packages and scripts; Vite serves and builds.

## Hard requirements

- Use only stock components installed by `shadcn@latest`. Do not copy, recreate, wrap, fork, or edit files in `src/components/ui`.
- Style components through `assets/tiesen-orange.css` and its semantic tokens. Do not change stock component variants, radii, or visual classes.
- Application code may use Tailwind utilities for layout, spacing, and responsive structure. Do not use utilities to override component colors, shadows, borders, typography, or radii.
- Add only the stock components the requested interface needs.

## Create a project

Run this block from the directory that should contain the new project. Set `APP_NAME` first. It refuses to overwrite an existing path.

```bash
APP_NAME="my-app"
CONFIG_BASE="${OPENCODE_CONFIG:-$HOME/.config/opencode}"
THEME_FILE="$CONFIG_BASE/skills/tiesen-orange/assets/tiesen-orange.css"

[ ! -e "$APP_NAME" ] || { printf '%s\n' "Refusing to overwrite: $APP_NAME" >&2; exit 1; }
bunx shadcn@latest init --template vite --base radix --preset nova -n "$APP_NAME" -y
cd "$APP_NAME"
rm -rf node_modules package-lock.json && bun install
bun add @fontsource-variable/geist @fontsource-variable/geist-mono @fontsource-variable/noto-serif-georgian
bun pm pkg set \
  'scripts.dev=vite --clearScreen false' \
  'scripts.check=bun run lint && bun run build'
cp "$THEME_FILE" "src/index.css"
```

Then install the components required by the interface in one command. For example, if it needs a button and a dialog:

```bash
bunx shadcn@latest add button dialog -y
```

The names above are an example, not a required component set. Replace them with the components the interface uses. Do not use `add --all` unless the user explicitly requests a complete component gallery.

Start the development loop:

```bash
bun run dev
```

Before handoff, run the complete check:

```bash
bun run check
```

Retained terminal output, Vite's error overlay, and HMR keep the development loop fast and failures visible.

## Stock component names

Current shadcn v4 Nova registry list, verified September 2026. Before relying on this dated list, inspect the current available set with:

```bash
bunx shadcn@latest add --all --dry-run
```

Pass one or more of these names to `bunx shadcn@latest add`:

```text
accordion
alert
alert-dialog
aspect-ratio
attachment
avatar
badge
breadcrumb
bubble
button
button-group
calendar
card
carousel
chart
checkbox
collapsible
combobox
command
context-menu
dialog
direction
drawer
dropdown-menu
empty
field
hover-card
input
input-group
input-otp
item
kbd
label
marker
menubar
message
message-scroller
native-select
navigation-menu
pagination
popover
progress
questionnaire
radio-group
resizable
scroll-area
select
separator
sheet
sidebar
skeleton
slider
spinner
switch
table
tabs
textarea
toast
toggle
toggle-group
tooltip
```

## Data tables

Use shadcn's official Data Table pattern. It combines the stock `table` component with TanStack Table v9 while keeping all rendered UI stock shadcn.

```bash
bunx shadcn@latest add table -y
bun add @tanstack/react-table
```

Add only the stock controls required by the table. For example:

```bash
bunx shadcn@latest add button checkbox dropdown-menu input select -y
```

Follow the current official guide at `https://ui.shadcn.com/docs/components/radix/data-table`. Its v9 pattern uses `tableFeatures`, `useTable`, and `createColumnHelper`. Register only the required sorting, filtering, pagination, row-selection, and column-visibility features so unused behavior is tree-shaken. Do not use v8 examples based on `useReactTable`, and do not install tablecn or Dice UI.

## Existing project

Use this only in a shadcn Vite project whose global CSS path is `src/index.css`. It requires `components.json`, `package.json`, and `src/index.css`; refuse if any is missing.

```bash
CONFIG_BASE="${OPENCODE_CONFIG:-$HOME/.config/opencode}"
THEME_FILE="$CONFIG_BASE/skills/tiesen-orange/assets/tiesen-orange.css"

[ -f components.json ] && [ -f package.json ] && [ -f src/index.css ] || { printf '%s\n' "Refusing: expected components.json, package.json, and src/index.css" >&2; exit 1; }
bun add @fontsource-variable/geist @fontsource-variable/geist-mono @fontsource-variable/noto-serif-georgian
cp "src/index.css" "src/index.css.bak"
cp "$THEME_FILE" "src/index.css"
bun run build
```

Before replacing the stylesheet, inspect it for project-specific rules and preserve any that are still needed.

## Theme rules

- Keep stock Nova component files and classes unchanged. The theme uses `--radius: 0.5rem`; do not add decorative radii.
- Use semantic classes such as `bg-primary`, `text-primary-foreground`, and `border-border` only when styling application-level elements. Never hard-code the orange.
- The primary is `oklch(0.57 0.14 55)` with near-white text. This passes WCAG AA for normal text.
- Keep destructive actions red. Orange is the brand/action color, not the error color.
- Support both light and dark modes through the standard `.dark` class. Use the generated ThemeProvider and wire a stock shadcn Button to its theme toggle. Check every POC in both light and dark modes.

## Development experience

- Keep `bun run dev` running while implementing. Use Vite HMR and fix the first terminal, overlay, or browser-console error before continuing.
- Run `bun run typecheck` after a meaningful TypeScript change. Run `bun run lint` after a meaningful UI change. Run `bun run check` once before handoff.
- Use the scaffolded ESLint and Prettier. Format only application files changed during the task, for example `bunx prettier --write src/App.tsx`; do not reformat generated `src/components/ui` files.
- Keep the browser open at one mobile and one desktop viewport while iterating. Use Playwright CLI when available; do not install browser tooling into the POC.
- Put local values in `.env.local` and commit only key names in `.env.example`. Every `VITE_` value is exposed to the browser, so never place a secret there.
- Render user-facing failures with a stock shadcn Alert or field validation message. A console log alone is not a usable error state.

### Development logs

Use the browser console for the few events that explain failures. Do not add a logging package.

```ts
const startedAt = performance.now()

try {
  // Cross the network, persistence, or worker boundary.
} catch (error) {
  console.error("[poc.request.failed]", {
    operation: "load-products",
    durationMs: Math.round(performance.now() - startedAt),
    error,
  })
  throw error
}
```

- Use stable names such as `[poc.request.started]`, `[poc.request.completed]`, and `[poc.request.failed]`.
- Include the operation, outcome, duration, and the value that explains the failure. Do not dump unrelated objects.
- Log process, network, persistence, retry, and consequential branch boundaries. Do not log renders, hot loops, or routine clicks.
- Never catch and hide an error. Show a stock shadcn error state and preserve the original failure in the console.

## Verification checklist

- `bun run check` passes; it runs the scaffolded ESLint followed by TypeScript and the Vite production build. The generated tooling is enough. Do not add replacement formatters, linters, or a logging framework unless explicitly required.
- Check one mobile width and one desktop width in a browser. Confirm no horizontal overflow.
- Confirm keyboard focus is visible, every input has a stock shadcn Label or equivalent, and interactive elements work by keyboard.
- Confirm light and dark modes both render correctly.
- Confirm the browser console is free of errors.
- If Playwright CLI is available, follow its indexed skill for the browser checks. Do not add a new dependency for verification.

## Error visibility

- Rely on the Vite terminal output and the browser overlay/console. Fix the first reported error before continuing.
- Never swallow async or network errors. Use stable, readable event names and include useful context at process, network, and persistence boundaries.
- Do not add a logging dependency for a frontend POC.

## Theme file

The complete source is [assets/tiesen-orange.css](assets/tiesen-orange.css). It includes Tailwind and shadcn imports, font imports, light and dark semantic tokens, radius, shadows, and Tailwind theme mappings.
