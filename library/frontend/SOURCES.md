# Sources

Everything in `shadcn/` and `pico/` is copied unchanged from the repos below.
Only these files were downloaded. Nothing was installed or run.

## shadcn/ui
- Repo: https://github.com/shadcn-ui/ui
- License: MIT (`shadcn/LICENSE.md`)
- Pinned commit: `e4734c7c1a09272e5fad0713cee2b35979eedad4` (default branch head)
- Downloaded: 2026-12-06
- Source folder: `apps/v4/registry/new-york-v4/ui/`

Files:
- `shadcn/LICENSE.md` (repo root `LICENSE.md`)
- `shadcn/lib/utils.ts` (`apps/v4/lib/utils.ts`). Note: in this commit it only re-exports `cn` from the `cn` package. See the fix below.
- `shadcn/ui/*.tsx`, 34 files: accordion, alert, avatar, badge, breadcrumb, button, card, checkbox, command, dialog, dropdown-menu, empty, field, form, input, label, popover, progress, radio-group, scroll-area, select, separator, sheet, skeleton, slider, sonner, spinner, switch, table, tabs, textarea, toggle, toggle-group, tooltip

### npm packages per component
Besides `react`. `radix-ui` is the single Radix package (not `@radix-ui/*` one by one).
Every file also imports `cn` (see below). Files that import other kit files are marked "needs".

| Component | Packages | Needs |
|---|---|---|
| accordion | lucide-react radix-ui  | none |
| alert | class-variance-authority  | none |
| avatar | radix-ui  | none |
| badge | class-variance-authority radix-ui  | none |
| breadcrumb | lucide-react radix-ui  | none |
| button | class-variance-authority radix-ui  | none |
| card | none | none |
| checkbox | lucide-react radix-ui  | none |
| command | cmdk lucide-react  | dialog  |
| dialog | lucide-react radix-ui  | button  |
| dropdown-menu | lucide-react radix-ui  | none |
| empty | class-variance-authority  | none |
| field | class-variance-authority  | label separator  |
| form | radix-ui radix-ui react-hook-form  | label  |
| input | none | none |
| label | radix-ui  | none |
| popover | radix-ui  | none |
| progress | radix-ui  | none |
| radio-group | lucide-react radix-ui  | none |
| scroll-area | radix-ui  | none |
| select | lucide-react radix-ui  | none |
| separator | radix-ui  | none |
| sheet | lucide-react radix-ui  | none |
| skeleton | none | none |
| slider | radix-ui  | none |
| sonner | lucide-react next-themes sonner  | none |
| spinner | lucide-react  | none |
| switch | radix-ui  | none |
| table | none | none |
| tabs | class-variance-authority radix-ui  | none |
| textarea | none | none |
| toggle-group | class-variance-authority radix-ui  | toggle  |
| toggle | class-variance-authority radix-ui  | none |
| tooltip | radix-ui  | none |

All packages together: `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`,
`lucide-react`, `sonner`, `next-themes` (sonner only), `cmdk` (command only),
`react-hook-form` (form only), `tw-animate-css`, `tailwindcss` v4.

### Setup notes
1. Tailwind v4 with `@import "tailwindcss";` and `@import "tw-animate-css";` in the global CSS.
2. The helper: shadcn's `cn` is `twMerge(clsx(inputs))`. In this commit the files import it
   as `from "cn"`; change that to the app's `@/lib/utils` and write the helper there:
   `import { clsx, type ClassValue } from "clsx"; import { twMerge } from "tailwind-merge"; export function cn(...i: ClassValue[]) { return twMerge(clsx(i)) }`
3. Change `@/registry/new-york-v4/ui/x` imports to the app's `@/components/ui/x`.
4. Theme: add the shadcn variables and `@theme inline` block (colors point at `--background`,
   `--primary`, and so on). `apple-tokens.css` Part 2 gives the values.
5. `sonner.tsx` uses `next-themes`; in a non-Next app pass the theme in yourself.
6. `form.tsx` is the older react-hook-form wrapper; `field.tsx` is the newer one with no extra package. Prefer `field`.
7. Icons come from `lucide-react` (ISC license, installed as a package, not vendored).

## Pico CSS
- Repo: https://github.com/picocss/pico
- License: MIT (`pico/LICENSE.md`)
- Pinned tag: `v2.1.1` (latest release, published 2025-03-15)
- Downloaded: 2026-12-06

Files:
- `pico/pico.css` (`css/pico.css`, the readable, non-minified build)
- `pico/LICENSE.md`

No build step. Pico switches light and dark by itself; the `data-theme` attribute on `<html>` forces one.
