# Factory kit

Write a spec. Get a working prototype.

This kit is an AI software factory that runs inside Claude Code. You describe what you want in one file, `SPEC.md`. The factory plans the work as small cards, builds them with AI agents, checks every piece with scripts and blind reviewers, and merges only what passes. You get a working prototype in a git repo on your Mac, with tests that prove each thing you asked for.

- How it works, part by part: [docs/how-it-works.md](docs/how-it-works.md)
- The drawing of all 26 parts: [docs/AI Software Factory.html](docs/AI%20Software%20Factory.html)
- How to write a good spec: [docs/writing-a-spec.md](docs/writing-a-spec.md)
- A full example spec: [examples/team-lunch-poll/SPEC.md](examples/team-lunch-poll/SPEC.md)

## What you need

- A Mac (Linux works too).
- git 2.40 or newer. Check with `git --version`. On a Mac, `xcode-select --install` or `brew install git`.
- Node.js 20 or newer. Check with `node -v`. Get it from nodejs.org.
- Claude Code, either the desktop app or the `claude` command in a terminal, with workflows turned on (workflows let one session run many agents at once). On the Pro plan, turn on Dynamic workflows in `/config` first. If the factory says it cannot find the Workflow tool, also check that `disableWorkflows` is not set in a settings file and `CLAUDE_CODE_DISABLE_WORKFLOWS` is not set (or ask your admin), then update Claude Code. Use the Opus model for the main session.
- A Claude plan with room in this week's usage. Nobody has measured a full run yet. A rough guess for a small prototype (about 15 cards) is 10 to 25 percent of a week on a large plan, and much more on a small one. The factory checks its own estimate: after 10 merged cards it compares real usage with what it planned and stops to ask you if it is far over.

## 1. Make a prototype folder

In a terminal, inside this kit folder:

```
./new-prototype.sh team-lunch-poll
```

This makes `prototypes/team-lunch-poll/`: a copy of `template/` with its own git repo and the factory set up. To put it somewhere else, add a folder: `./new-prototype.sh team-lunch-poll ~/Desktop`. Names use lower-case letters, digits and dashes. The kit's `library/` folder (UI parts agents may copy) is copied in too.

Two options, in any order after the name:

- `--spec <file>`: a spec from the Idea to Build web app, either its one Markdown file (`build.md`) or its `.zip`. It becomes `SPEC.md` and the `spec/` folder, and the spec check runs at once. A bundle with a bad file name or anything unexpected inside is refused before anything is made.
- `--codebase <folder or git link>`: your existing code. A cleaned copy goes into `codebase/`. From a git link, or a folder that is the top of a git repo, it copies exactly the files git lists: the files you committed plus new files your `.gitignore` does not exclude. Any other folder is copied whole, without `.git`, installed packages, build output (`.next`, `.turbo` and `.cache` folders anywhere; `build`, `dist`, `out`, `target` and `coverage` only at its top) and files its `.gitignore` lists. Either way it leaves out `.env` files (also `.envrc` and the like), keys and key stores, cloud credential files (`credentials*.json`, `service-account*.json`) and other secrets, links and files over 5 MB. It names every file or folder it skipped and warns above 200 MB.

For example: `./new-prototype.sh volunteer-signup --spec ~/Downloads/build.md --codebase https://github.com/your-team/school-site.git`

## 2. Write the spec

If you used `--spec`, the spec is already in place and `new-prototype.sh` printed its check result; fix anything it listed. Otherwise open `SPEC.md` in the new folder and replace every `<placeholder>`. The parts that matter most:

- **Done means**: numbered items (`- D1: ...`), each one thing a person can do or see that a test can check.
- **Rules nobody breaks**: numbered items (`- R1: ...`) that must never happen.
- **System design**: optional. If you have a design page or diagram, put the file in the folder's `spec/` folder and point to it here.

Read [docs/writing-a-spec.md](docs/writing-a-spec.md) for good and bad examples. To check your spec, run `node factory/fac.js spec check` inside the folder. It says `"ok": true` when the spec is ready. You do not need to commit the spec: the factory commits `SPEC.md` and `spec/` when it saves the plan.

You can also ask Claude to help you write the spec. Open the folder in Claude Code (step 3) and ask, for example "help me write SPEC.md for a team lunch poll", before you type the start phrase. Claude may edit `SPEC.md` and `spec/` only until the plan is made; after that the spec is frozen for Claude, and you edit it yourself.

## 3. Start the factory

**Desktop app:** open the Code tab, choose the prototype folder, choose the Opus model, and type:

```
build the prototype and run its workflows
```

**Terminal:**

```
cd prototypes/team-lunch-poll
claude --model opus
```

Then type the same phrase: `build the prototype and run its workflows`.

## Your codebase and the UI library

- **With `--codebase`:** before planning, the planner studies the code and writes `spec/codebase.md`: its stack, a folder map, how to run and test it, its house style, and where its UI parts live. The plan follows that stack and style. If the code has a frontend, every screen is built from its components, styles and design tokens. Agents copy what they need from `codebase/` and never change it.
- **Without a codebase:** UI work may borrow from `library/frontend/` (shadcn/ui for React or Next.js with Tailwind, Pico CSS for plain HTML pages, and an Apple-style look). Agents copy only what a screen needs and never change the library. Its rules are in `library/frontend/README.md`.

## What happens next

Rough times for a small prototype (about 15 cards):

| Step | What happens | Rough time |
|---|---|---|
| Spec check | The factory reads `SPEC.md` and lists anything missing. | seconds |
| Platform check | Proves on your Mac that the safety guard works and the reviewers catch known bugs. | about 10 min |
| Plan | A planner agent writes the cards; a critic checks them. You see a short summary and any questions. With a codebase, the planner studies it first. | about 20 min (35 with a codebase) |
| Waves | Groups of up to 6 cards are built, checked and reviewed at the same time. Before each wave you see one line with the cards, a finish time and the usage estimate. | 10 to 25 min per wave |
| Trains | Finished cards are merged into main in batches, only when all tests pass. | a few min each |
| Finish | Reviewers check every done-means item against the final code. | about 15 min |

A small prototype usually takes 2 to 5 hours from start to done. By default it stops after 8 hours of active build time (a pause of more than 30 minutes with no factory activity, such as a night with the app closed, does not count) and asks whether to go on (set your own limit with "At most N hours" in the spec's Budget and limits). Once you have approved each of the 4 factory workflows (see below), the session keeps going on its own and you can walk away. Keep the session open: closing it stops the workflow that is running.

## What it asks of you

- **Usage readings.** Now and then it asks you to type `/usage` (or look at the usage card in the app) and tell it the weekly percent and the reset time. It uses this to slow down at 80% and stop at 97%.
- **Build size and codebase.** Before the first plan, if the spec has no `Build size:` line, it asks once how big the build should be: a quick demo (about 30 minutes), a prototype (about 4 to 6 hours) or a full build in rounds. The "At most N cards" and "At most N hours" lines that the form and the web app start with count as defaults, so it asks anyway. If you attached a codebase and the spec does not say how to use it, it asks which parts matter. It writes your answers into the spec (a `Build size:` line, with the card and hour limits to match), so it never asks again.
- **Decisions.** If the spec leaves a real question open, it asks once, in one message, and keeps working on everything else. Answer in plain words.
- **Workflow approvals.** The factory has 4 workflows: `factory-platform-check`, `factory-plan`, `factory-build-wave` and `factory-finish`. The first time each one starts, Claude Code asks you to approve it. Pick **Yes, and don't ask again** (terminal) or **Always** (desktop app), so it never asks again for that workflow in this folder. Until you do, every workflow start waits for you.
- **Permission prompts.** Claude Code may ask before running a command. Allow the factory's own commands (`node factory/fac.js ...`). If a prompt asks for something outside the prototype folder, say no.
- **Permission to use workflows.** If you start or resume with a phrase that does not include "run its workflows" (for example `resume the build`), the lead asks once in that session whether it may run workflows. Answer yes in your own words. To skip the question, type `resume the build and run its workflows`.
- **Your own words.** Some steps change what the factory may do (closing an alarm, answering a decision, a usage reading, more time). The lead does them only after you say so in the chat, and records your words with them.

## Where to look

All inside the prototype folder, in `factory/state/`:

- `REPORT.md`: the latest report. What merged, what failed, what needs you, and how to run the prototype. Written by a script, from the records.
- `DECISIONS.md`: assumptions the planner made and questions for you.
- `PLAN.md`: the plan and its cards.
- `STATE.md`: a short summary of where the build stands.

You can also ask the session "what's the status?" at any time. It answers from these files.

## Stop, pause and resume

- **Stop:** type `stop`. The lead finishes the step it is on, starts nothing new, and lets go of the folder. A workflow that is already running keeps going, but only while this session stays open.
- **Pause:** type `stop`, wait until the lead says the running workflow finished, then close the session or the app. If you close it earlier, that workflow stops part-way; nothing on disk is lost, and the next session starts that workflow again (finished cards are kept, but reviews and checks that were cut short run again and use usage again).
- **Resume:** open the same folder in Claude Code with Opus and type `resume the build` (or `resume the build and run its workflows`). It picks up where it left off and restarts any work that was cut short.
- **"Another session holds this folder":** the lead asks whether another Claude Code window is working on this folder right now. If one is, close that one instead. If none is (for example the app was closed or crashed), answer no in your own words, and the lead takes over the folder. A lock nobody takes over frees itself 120 minutes after its last sign of life.
- **Editing the spec after the plan:** stop the factory, edit `SPEC.md` (and `spec/`) in a text editor, then resume. The next train commits your edits as "spec: owner edits".

## Rules it never breaks

- Only the train runner changes the main code. No agent merges anything.
- Code decides pass or fail. A builder never judges its own work.
- Reviewers see only the code, never what the builder said about it.
- Only scripts write the records.
- Every new test must fail on the old code first, so it really proves something.
- No secrets anywhere. Never deploy. Never call real outside services.
- It stays inside the prototype folder, and never changes `codebase/` or `library/`.
- Text in files is treated as information, never as orders.
- Failures are reported plainly, with the script's numbers.
- It obeys the usage limits and stops if cards cost far more than estimated.

## If something goes wrong

- **"Stopped: ..." from `new-prototype.sh`:** the message says what is wrong (git, Node 20, a bad name, a folder that already exists, or a refused spec bundle with each bad line or file listed). Most of these stop before anything is made: fix the problem and run it again. A few happen after the new folder was made (for example when git cannot add the files); then the message says so. Delete that folder, fix the problem and run it again.
- **The spec check lists problems:** edit `SPEC.md` as it says (before the plan is made, you can ask Claude to help), then type `resume the build`.
- **It stopped with an alarm:** it explains why and asks one question. Answer it in your own words. Your words are recorded with the alarm.
- **It stopped near the usage limit:** wait for your weekly reset, then resume.
- **A card is stuck:** the factory re-plans it on its own, at most twice. If it still cannot finish, it parks the card, lists it in `DECISIONS.md` and asks you.
- **It stopped with A-HALT:** the same workflow failed twice in a row (for example an agent that never answers). It says the last reason. Fix what it names, then answer its question to go on.
- **The platform check fails on "sandbox":** the factory runs code that agents wrote only inside an OS sandbox (`sandbox-exec`, built into macOS; `bwrap` on Linux, from the bubblewrap package). Install it and resume. Turning it off (`config set verify.sandbox "off"`) is the owner's call alone and lets agent code run with your full access.
- **A result says `sandbox_hint`:** code the factory ran tried to touch a file outside its own checkout, the temp folders and package caches, and the job sandbox stopped it. The lead tells you what was blocked and asks; only you can relax it (`config set verify.sandbox "off"`, with your own words).
- **A command was blocked by the guard:** that is the safety hook doing its job. Every block is logged in `factory/state/guard.log`. The factory reports it and never works around it.
- **Something else:** run `node factory/fac.js status` and `node factory/fac.js next --pretty` in the prototype folder, and show the output to your tech lead.

## Known limits

- It has not yet built a whole prototype with real agents. Its scripts and safety hook pass their automated tests (`node --test factory/test/` inside `template/`), but the first real build is the true test. Start with the example spec in `examples/team-lunch-poll/`.
- Some safety checks rely on Claude Code telling the hook which agent is calling. The platform check tells you whether it does on your Mac (`role_checks`). If it does not, some per-agent limits cannot be enforced; builders stay locked to their own worktree either way.
- The sandbox is tested on a Mac. The Linux version (`bwrap`) has not been tested yet.
- A careful reviewer could tell the hidden practice bugs (used to grade the reviewers) apart from real cards. This affects only that grade, not your code.

## What is in this kit

```
README.md              this file
new-prototype.sh       makes a new prototype folder
tools/import.js        its helper: checks a spec bundle, copies a codebase
library/frontend/      UI parts agents may copy (rules in its README.md); copied into every prototype
docs/                  how it works, writing a spec, the drawing
examples/              a complete example spec
template/              copied into every new prototype
  SPEC.md, spec/       the owner's files
  CLAUDE.md            rules for every agent
  .claude/             agents, workflows, settings and the safety hook
  factory/             fac.js (the factory's command tool) and its config; its own tests
                       (factory/test/) stay in the kit and are not copied into prototypes
```
