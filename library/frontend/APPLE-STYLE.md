# Apple-style rules

A calm, clean look: lots of space, quiet colors, one accent. These are our own
rules. We use no Apple logos, no SF Symbols and no SF Pro font files. The font
stack below shows the system font on Apple devices and a good plain font elsewhere.
The numbers live in `apple-tokens.css`.

## Rules

**Type**
- Font stack: `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif`.
- Body 15-17px, line height about 1.5.
- Few sizes: one big title (28-34px), one section heading, body, one small caption.
- Two weights only: 400 and 600. Give the title a slightly tight letter spacing.

**Space**
- Use an 8px grid: 4, 8, 12, 16, 24, 32, 48, 64.
- Leave generous empty space. Group things with space first, lines second.
- Reading pages and forms use one centered column, about 680-720px wide.

**Color**
- Page background near-white (`#f5f5f7`), cards white, text `#1d1d1f`, secondary text `#6e6e73`.
- One accent color (blue), used for the main action and links only.
- Red only for danger. No gradients, no rainbow badges.

**Shape and depth**
- Radius: 10px on controls, 16px on cards and dialogs, full pill for tags.
- Borders are 1px and very faint. Shadows are rare, soft and wide, never hard.
- Controls are 44px tall (36px is the smallest we allow in dense tables).

**Motion**
- 150-250ms, ease-out. Hover, press (scale 0.98), dialogs fade or slide a little.
- No bounce, no spin-ins. Turn motion off for `prefers-reduced-motion`.

**Dark mode**
- Use CSS variables and `prefers-color-scheme`. Dark page is black, cards `#1c1c1e`, accent a lighter blue.

**Focus and touch**
- Every clickable thing shows a visible focus ring (2-3px, accent color, small offset).
- Touch targets are at least 44 by 44px. Text contrast is at least 4.5:1.

## Do
- Put one main action on each screen.
- Put labels above inputs. Keep labels short and plain.
- Write empty states as one sentence and one button.
- Use blur only on a sticky top bar or a sheet.

## Do not
- Do not copy Apple logos, icons or font files.
- Do not add extra widgets, banners or decoration nobody asked for.
- Do not use more than one accent color, or more than two font weights on a screen.
- Do not use heavy shadows, thick borders or hard black lines.
- Do not put blur or transparency on the content itself.
