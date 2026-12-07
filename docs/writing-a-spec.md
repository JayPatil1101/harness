# Writing a spec

`SPEC.md` is the only thing you must write. The factory builds what it says, tests what it says, and stops when every "done means" item is proven. A clear spec gives a good prototype. A vague spec gives a guess.

Each new prototype folder starts with a `SPEC.md` form. Replace every `<placeholder>` (text in angle brackets). The factory will not start while one is left. Text between `<!--` and `-->` is a hint; you can leave it or delete it.

A full example: [examples/team-lunch-poll/SPEC.md](../examples/team-lunch-poll/SPEC.md).

## Bringing a spec from the Idea to Build web app

The web app exports one Markdown file (`build.md`) or a `.zip`. Give it to `new-prototype.sh` with `--spec`, and it becomes `SPEC.md` plus the `spec/` folder:

- In `build.md`, everything before the first marker line is `SPEC.md`. Each marker line, exactly `<!-- file: spec/flow.md -->` alone on its line, starts one more file, up to the next marker or the end.
- The zip holds `SPEC.md` and files under `spec/` only (also `spec/flow.svg` and `spec/architecture.svg`).
- File names use only a-z, 0-9, `-`, `_`, `.` and `/`, stay inside `spec/`, and end in `.md`, `.json`, `.svg`, `.mmd`, `.csv` or `.txt`. A bundle that breaks this, or names a file twice, is refused and nothing is made.
- The factory uses the extra pages: `spec/flow.md` (every main journey gets cards), `spec/system-design.md` (technical choices it follows) and `spec/build-options.md` (`Existing codebase: <folder, git link, or none>` and `Notes: ...`). To use a codebase, also pass it with `--codebase`; the factory then studies it before planning.

If the spec has no `Build size:` line, the factory asks once how big the build should be (a quick demo is at most 3 cards and half an hour; a prototype about 4 to 6 hours; a full build runs in rounds) and writes your answer under **Budget and limits**. It asks even when the spec has "At most" card and hour lines, because the template and the web app start with those as defaults. To skip the question, add a line such as `- Build size: prototype` yourself.

## Getting help from Claude

You can ask Claude to help you write the spec before you start the build. Open the prototype folder in Claude Code and ask, for example: "Help me write SPEC.md. I want a poll app for picking where the team eats lunch." Claude asks questions, fills in the sections with you, and runs the spec check. It changes only what you ask for or agree to.

This works only before the build starts. Once the factory has saved its plan, the spec is frozen for Claude (a safety hook enforces it), so the plan and the spec cannot drift apart. After that you edit `SPEC.md` yourself, as described in "Changing the spec later".

## How big should a quick prototype be?

- **One main idea**, three or four main flows, and 4 to 10 done-means items.
- The plan will usually have 8 to 40 cards. Each card is a small change (about 300 lines or less).
- It should build in a few hours in one Claude Code session.
- If you have more than 10 done-means items, split the idea. Build the core first, then a second prototype or a second round.
- Leave out logins, payments, email and outside services unless they are the point. The factory uses fakes for outside services anyway.

## Each section

### What we're building

Two to five sentences: what it is, who it is for, and the problem it solves. Write it so a new teammate gets it in 30 seconds.

### Who uses it and main flows

Name each kind of user. Then write each main flow as steps, ending with what the person sees. For example: "open the poll link -> type your name -> pick one option -> press Vote -> see the results with your vote counted." The planner turns flows into cards, and the final tests follow them.

### Done means

The most important section. Each item is one thing a person can do or see, that a test can check. Write each on its own line as `- D1: ...`, `- D2: ...`, keeping that exact form. At the end, a reviewer must point to a test on main that proves each item.

| Good | Bad | Why the bad one fails |
|---|---|---|
| `- D1: A person can create a poll with a question and 2 to 6 options, and lands on the poll page with a link to copy.` | `- D1: Polls work.` | "Work" can mean anything. Say what the person does and sees. |
| `- D2: Creating a poll with fewer than 2 options is refused with a clear message, and nothing is saved.` | `- D2: Good error handling.` | Name the bad input and the exact result. |
| `- D3: New votes show up on an open poll page within 3 seconds, without a reload.` | `- D3: Results are fast and live.` | "Fast" needs a number. |
| `- D4: After a server restart, every poll and vote is still there.` | `- D4: Use a database.` | That is a design choice, not a result. Put it in System design or Stack. |
| `- D5: Opening a poll link that does not exist shows "Poll not found" with a link home.` | `- D5: The app is easy to use.` | No test can check "easy". |

Tips: use numbers (counts, limits, seconds). Name the exact message when it matters. Cover the main "no" cases (bad input, wrong person), not only the happy path.

### Rules nobody breaks

Things that must never happen, even by accident. Write them as `- R1: ...`, `- R2: ...`. Every rule a card names is a mandatory review item: the reviewer must show the line that enforces it, or the card fails. Whether a card is also high risk (an attacker, a security review and smaller trains) depends on the risky paths the planner lists (`tiers.H_paths`) and on its judgment, so name the risky parts in **Risky areas** too. Keep rules few (0 to 5) and real.

| Good | Bad | Why the bad one fails |
|---|---|---|
| `- R1: One vote per name per poll, even when two votes with the same name arrive at the same moment.` | `- R1: No cheating.` | Say what cheating means here. |
| `- R2: Only the poll's creator can close it. Voters never see the close link.` | `- R2: Be secure.` | Too broad to test. Name who may do what. |
| `- R3: Text people type is always shown as plain text, never run as code in the page.` | `- R3: Use React.` | That is a stack choice, not a rule. |
| `- R4: The data file is never left half-written, even if the server stops mid-save.` | `- R4: Don't lose data, ever, under any conditions.` | "Any conditions" cannot be tested. Name the case. |

If nothing must never happen, write "None." The factory accepts a spec with no rules.

### System design

How the parts fit: pages, server, data store, and how data moves between them. Short bullets are enough. You can also use a system-design page or a diagram (see below). If you have no opinion, write "None. Pick a simple design."

### Stack

The language, framework and tools you want, like "Python 3.12 with Flask and SQLite". Or leave `pick for me`: the planner then picks Node.js 20+ with its built-in test runner and as few packages as it can. Only ask for a tool you actually need. Every extra package is one more thing to check.

### Out of scope

What the prototype must not include. This keeps the plan small and stops agents from adding extras. For example: "No logins. No email. No editing a poll after it is created."

### Risky areas

The parts where a mistake would hurt: personal data, who may do what, anything with money, files on disk, outside services. The planner marks cards in these areas as high risk, so they get stronger checks. Write "None." if nothing applies.

### Budget and limits

Upper limits, not targets: the most cards, the most hours of build time, how long the test suite may take, and anything that must stay off (outside services, deploys). Keep the forms "At most N cards" and "At most N hours": the factory reads those two lines and uses the smaller of them and its own defaults (60 cards, 8 hours). When it reaches the hour limit it stops and asks you whether to go on. The defaults in the form are fine for most prototypes.

### Notes for the builders

Anything else: look and feel, naming, sample data, known traps. Keep it short. Write "None." if nothing.

## Using a system-design page or diagram

If you already drew the system (an HTML page, a picture, a PDF, a Markdown file):

1. Put the file in the prototype's `spec/` folder, for example `spec/system-design.html`.
2. Point to it from the **System design** section of `SPEC.md`, and say how to use it. For example:
   `See spec/system-design.html for the parts and data flow. Build only the parts inside the "Prototype" box. Use a local JSON file in place of the database it shows.`
3. Keep the done-means items and rules in `SPEC.md` itself. The factory reads D and R items only from `SPEC.md`, never from the design file.
4. If the drawing shows more than a quick prototype needs (many services, queues, cloud parts), say which parts to build now and list the rest under **Out of scope**.

Factory agents read files in `spec/` but never change them; only the main Claude session may help you with them, and only before the build starts. If the drawing and `SPEC.md` disagree, `SPEC.md` wins.

## Check your spec

Inside the prototype folder, run:

```
node factory/fac.js spec check
```

It prints `"ok": true` when the spec is ready, or a list of problems (a missing section, a placeholder left, a D item written twice). The factory runs the same check before it plans, and stops with the same list if something is wrong. If it calls real text a placeholder (an HTML tag like `<button>`, or the word TODO), put that text in backticks.

## Changing the spec later

You never need to commit the spec yourself: the factory commits `SPEC.md` and `spec/` when it saves the plan, and commits later edits as "spec: owner edits" before the next train. Edit `SPEC.md` only while the factory is stopped, then type `resume the build`. Small fixes (wording, a limit) are fine at any time. If you add a done-means item after planning, the final acceptance check finds it unproven and the factory adds cards for it. Removing or renumbering items is best done before planning starts, because cards point to items by their numbers.
