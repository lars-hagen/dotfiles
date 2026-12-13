# Bun web scaffold

Use Bun for packages and scripts, Vite for development and builds, React, Tailwind CSS, and stock shadcn Nova components. The Tiesen Orange theme is the default visual foundation.

## Hard requirements

- Use only stock components installed by `shadcn@latest`. Do not copy, recreate, wrap, fork, or edit files in `src/components/ui`.
- Style stock components through [../assets/web/tiesen-orange.css](../assets/web/tiesen-orange.css) and semantic tokens.
- Application code may use Tailwind for layout, spacing, and responsive structure. Do not override stock component colors, borders, typography, shadows, or radii.
- Add only the components the requested interface renders.
- Use tslog only when the project has a Bun server. Do not bundle it into browser code.

## Create a project

Run from the directory that should contain the project. Set `APP_NAME`; refuse an existing target.

```bash
APP_NAME="my-app"
CONFIG_BASE="${OPENCODE_CONFIG:-$HOME/.config/opencode}"
THEME_FILE="$CONFIG_BASE/skills/scaffolder/assets/web/tiesen-orange.css"

[ ! -e "$APP_NAME" ] || { printf '%s\n' "Refusing to overwrite: $APP_NAME" >&2; exit 1; }
bunx shadcn@latest init --template vite --base radix --preset nova -n "$APP_NAME" -y
cd "$APP_NAME"
rm -rf node_modules package-lock.json && bun install
bun add @fontsource-variable/geist @fontsource-variable/geist-mono @fontsource-variable/noto-serif-georgian
bun pm pkg set \
  'scripts.dev=vite' \
  'scripts.check=bun run lint && bun run build'
cp "$THEME_FILE" "src/index.css"
```

Add the required stock components in one command, for example:

```bash
bunx shadcn@latest add button dialog -y
```

Do not use `add --all` unless the user requests a component gallery. Inspect the current registry rather than relying on a dated component list:

```bash
bunx shadcn@latest add --all --dry-run
```

## Existing project

Apply the theme only when `components.json`, `package.json`, and `src/index.css` exist. Inspect and preserve project-specific CSS before replacement.

```bash
CONFIG_BASE="${OPENCODE_CONFIG:-$HOME/.config/opencode}"
THEME_FILE="$CONFIG_BASE/skills/scaffolder/assets/web/tiesen-orange.css"

[ -f components.json ] && [ -f package.json ] && [ -f src/index.css ] || { printf '%s\n' "Refusing: expected components.json, package.json, and src/index.css" >&2; exit 1; }
bun add @fontsource-variable/geist @fontsource-variable/geist-mono @fontsource-variable/noto-serif-georgian
cp "src/index.css" "src/index.css.bak"
cp "$THEME_FILE" "src/index.css"
bun run build
```

## Theme rules

- Use semantic classes such as `bg-primary`, `text-primary-foreground`, and `border-border`. Never hard-code the orange.
- Keep destructive actions red. Orange is the brand and action color.
- Support light and dark mode through the standard `.dark` class and a stock shadcn Button.
- Check every interface in both modes and at one mobile and one desktop width.
- Use shadcn's official Data Table pattern with TanStack Table only when the interface needs a data table.

## Browser and Vite logging

Browser code uses native console methods with a stable scope prefix:

```ts
const startedAt = performance.now()

try {
  await loadProducts()
} catch (error) {
  console.error("[products] request_failed", {
    durationMs: Math.round(performance.now() - startedAt),
    error,
  })
  throw error
}
```

For a full-stack app, copy the canonical logger and Vite adapter into the project, then configure Vite:

```ts
import { defineConfig } from "vite"
import { logger } from "./server/logger.ts"
import { createTimelineViteLogger } from "./scripts/vite-browser-logger.ts"

export default defineConfig({
  clearScreen: false,
  customLogger: createTimelineViteLogger(logger),
  server: {
    forwardConsole: {
      unhandledErrors: true,
      logLevels: ["warn", "error"],
    },
  },
})
```

This forwards browser warnings, errors, and unhandled errors into scopes such as `browser` and `browser:products`; it also normalizes timestamped Vite events under `vite`. It is development visibility, not production telemetry.

## Development experience

- Keep `bun run dev` running and fix the first terminal, overlay, or browser-console error before continuing.
- Use Vite HMR. Keep `clearScreen: false` so failures remain visible.
- Put local values in `.env.local`; commit only names in `.env.example`. Every `VITE_` value is public.
- Render user-facing failures with a stock shadcn Alert or field message. Console output alone is not a usable error state.
- Never catch and hide an error. Log the useful boundary context and preserve the original failure.
- Format only changed application files. Do not reformat generated `src/components/ui` files.

## Verification

```bash
bun run check
```

Also confirm:

- No horizontal overflow at mobile or desktop widths.
- Keyboard focus is visible and controls work by keyboard.
- Inputs have a stock Label or equivalent accessible name.
- Light and dark modes render correctly.
- The browser console has no unexpected errors.

Use the indexed Playwright skill when browser automation is available; do not install browser tooling into the project solely for verification.
