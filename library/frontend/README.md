# Frontend kit

Source files for building a clean, Apple-style web UI. Use it only for the user
interface of a prototype, and only when the SPEC asks for a web UI. Not for
backend, data or tests.

## Pick one, in this order
1. **The project has `codebase/` with a frontend:** use that. Do not use this kit.
2. **React or Next.js with Tailwind:** copy the needed files from
   `library/frontend/shadcn/ui/` (plus `shadcn/lib/utils.ts`) into the app and import them.
   Set the theme from `library/frontend/apple-tokens.css` (Part 2 maps it to shadcn).
3. **Plain HTML/CSS/JS:** link a copy of `library/frontend/pico/pico.css`, then a copy of
   `apple-tokens.css`. Never use Pico and shadcn in the same project. Copy `pico.css`
   word for word and put your own styles in another file: the size check does not count
   an unchanged copy of a kit file, but it counts a changed copy in full, and `pico.css`
   is too long for one card.

## Rules
- Read `library/frontend/APPLE-STYLE.md` first. Follow it for type, space, color and motion.
- Never edit anything inside `library/`. Copy files out, then change the copies.
- Never import from `library/` at run time. Copy first.
- Keep the license file next to any copied code (`shadcn/LICENSE.md` or `pico/LICENSE.md`).
  The card's may_touch lists that copy too (for example `components/ui/LICENSE.md`).
- Keep `library/` (and `codebase/`, if the project has one) out of every tool's reach:
  tsconfig `exclude`, ESLint ignores, jest `testPathIgnorePatterns` or vitest `exclude`,
  pytest `--ignore`, Go tests on the app's own packages only. The shadcn files here have
  imports that only work after the fixes below, so a typecheck or build that reads
  `library/` fails.
- Add only the components a card needs. Each new npm package goes through the
  `add_dep` command and the SPEC.
- Do not copy Apple logos, SF Symbols or SF Pro font files.
- If the kit does not fit the task, skip it and say so in your report.

## Fixing the copied shadcn files
These files come straight from the shadcn repo, so a few imports need a rewrite:
- `from "cn"` becomes `from "@/lib/utils"` (the app's own `cn` helper:
  `twMerge(clsx(inputs))`).
- `from "@/registry/new-york-v4/ui/x"` becomes `from "@/components/ui/x"`.
- Needs Tailwind v4 and `tw-animate-css`. `sonner.tsx` uses `next-themes`.

## What is inside
- `shadcn/`: 34 component files, the `cn` helper, license.
- `pico/`: one readable stylesheet, license.
- `apple-tokens.css`: light and dark tokens, plus shadcn and Pico mappings.
- `APPLE-STYLE.md`: the look rules.
- `SOURCES.md`: where each file came from, pinned versions, npm packages.
