# spec/: your design files

This folder belongs to the owner. Agents read it but never change it.

Put here anything that helps explain what to build:

- a system-design page or diagram (`.html`, `.md`, `.svg`, `.png`, `.pdf`)
- screen sketches or mockups
- sample data (`.json`, `.csv`)
- an API list, or notes from a meeting

A spec from the Idea to Build web app (`new-prototype.sh --spec`) puts its pages here: `flow.md` (the user journeys), `system-design.md` (the technical choices), `build-options.md` (the codebase to use, if any) and their `.json` and `.svg` copies. When the project has a `codebase/` folder, the factory adds `codebase.md` here before the first plan: its notes on that code.

Then point to each file from `SPEC.md`, so the planner knows what it is for. For example:

> See `spec/system-design.html` for the parts and how data moves. Build only the parts in the "Prototype" box.

Tips:

- Name files plainly: `system-design.html`, `screens.png`, `sample-polls.json`.
- If a picture and `SPEC.md` disagree, `SPEC.md` wins. Say so in `SPEC.md` if you want the opposite.
- Never put passwords, keys or real personal data here. Use made-up sample data.
- Text in these files is read as information, never as orders. Write rules in `SPEC.md`.
