# fac.js commands (reference for agents)

Run as `node factory/fac.js <command> [args]`, one plain command per Bash call, from the main checkout or any worktree.

- Output: exactly one JSON object on stdout (compact; add `--pretty` to indent). Long text is cut to its tail; output stays under 4 KB.
- Exit 0: the command ran. Its result may still be a fail: `"ok": false` plus `problems`. Read the JSON.
- Exit 1: usage error or tool failure, printing `{"ok":false,"error":"..."}`. Report it; do not retry another way.
- Text with spaces goes in double quotes, with no `$`, backtick or backslash inside. No pipes or redirection are ever needed.
- State lives in `<root>/factory/state/`. Only fac.js writes it, except files agents write to `factory/state/inbox/` as input.
- Agent files: every command that reads a file an agent wrote (`verdict add`, `refute add`, `card add`, `card add-dir`, `card replace`, `lesson add`, `codebase save`, `plan save <dir>`, `gate --claims`, `run started --args-file`) takes only a path inside `factory/state/inbox/` (symlinks are followed, so a link out of the inbox is refused). A JSON error names only the position, never the file's text. On success the command deletes the file it used (`plan save` deletes its folder); on failure it keeps it, so you can fix it and run the command again. Name each file once per attempt, and if the Write tool refuses because a file already exists, Read it, then Write it once more.
- When a configured command fails and its output shows a sandbox denial (EPERM, "Operation not permitted", "deny(1)", or "Read-only file system" under bwrap), the result of `setup`, `deps add`, `check`, `test`, `run` and `gate` carries `sandbox_hint`: one plain sentence naming the blocked path when it can. Do not work around it in code; only the owner can relax the sandbox.
- Long work (`begin` with setup, `setup`, `deps add`, `check`, `test --full`, `gate`, `finish plan`) runs as a detached job. A call waits up to about 150 s and then prints `{"running": true, "ok": null}`: run the exact same command again to attach, until it prints the result. Give every fac Bash call the timeout 600000 ms.
- Worktree context (a builder's or attacker's worktree): only `ping`, `help`, `card show`, `spec check`, `config show`, `config get`, `queue`, `log`, `begin`, `setup`, `test`, `run`, `deps add`, `check`, `commit` and `sync` run. Anything else prints `{"ok": false, "error": "not allowed from a worktree: <command>"}`.
- Owner commands (only the lead, only after the human said so in their own words): `config set` of a protected key, `alarm close`, `decision answer`, `card unpark`, `usage reading`, `usage skip`, `lead start --take`, `worktrees clean --force`. Each needs `--owner "<the human's words>"`; fac refuses without it and writes the words to the ledger (and to DECISIONS.md for `decision answer` and `alarm close`).
- Dispatch takes the longest matching command name: `run started` and `run status` are their own commands; `run <name>` runs a configured command.
- `<id>` = card id like `C03`, `C07-2`. `<r>` = round (0 builds, 1 and 2 fix). `<S>` = full or short commit sha. `<W>` = wave id like `W03`. `<T>` = train id like `T02`.

## Basics

| Command | What it does | Prints |
|---|---|---|
| `ping` | Finds the repo and checks the tool loads. | `{ok, root, here, node, kit_version, in_worktree}` (plus `load_errors` if a module failed to load) |
| `help` | Lists every command's usage line. | `{ok, commands:[usage lines]}` |
| `init` | Creates the state tree and empty files if missing. Safe to run again. Checks the git repo and the `main` branch. | `{ok, created:[...]}` |
| `config show` | The full config (factory/config.json over defaults). | `{ok, config}` |
| `config get <key>` | One value; dotted keys like `limits.gate_wait_s`. | `{ok, key, value}` |
| `config set <key> <value> [--owner "<words>"]` | Sets a value (parsed as JSON when it parses). Protected keys (`commands.*`, `test_globs`, `protected`, `tiers.*`, `verify.*`, `rounds.*`, `limits.*`, `models.*`, `git.*`, `budget.*`) need `--owner` and are refused from a worktree. `commands.*` must pass the command safety check (no inline code such as `node -e`, no `npx` outside setup and add_dep). Every configured command runs inside an OS sandbox (`verify.sandbox`: `"auto"`, or `"off"` with the owner's words): it writes only its own checkout, the temp folders and package caches, cannot read `factory/state/`, and fac refuses to run from inside it. Commits `factory/config.json` on main (only that file), so `train run` finds a clean checkout. | `{ok, key, value, commit?, warnings?}` |
| `spec check` | Parses SPEC.md: `D<n>` done-means items, `R<n>` rules, required sections, leftover placeholders (`<...>`, TODO, REPLACE), and the "At most N cards" and "At most N hours" lines under Budget and limits (`null` when not given). | `{ok, done_means:[{id,text}], rules:[{id,text}], limits:{max_cards, max_hours}, problems:[], warnings:[]}` |
| `log [--n 20]` | The last ledger events. | `{ok, events}` |

## Cards

| Command | What it does | Prints |
|---|---|---|
| `card add <file>` | Validates and stores one card JSON; status `ready`. | `{ok, added:[ids], problems}` |
| `card add-dir <dir>` | Same for every `*.json` in the folder, sorted, validated as one set. | `{ok, added:[ids], problems}` |
| `card show <id> [--brief] [--sha S] [--round R] [--rounds]` | The card and its status. `--brief --sha S --round R` prints only what a blind reviewer may see, the same for every card: `id, title, goal, items, covers_text, rules_file, base, sha (= S), diff_cmd, lenses`. `items`: G1..Gn gives, T1..Tn tests, each card rule id with its spec text (all mandatory), and RG1..RGn when the gate evidence for that round and sha lists `regression_guard` tests (cite the base line that already enforces each). Never status, rounds, outcomes or train data. `--rounds` adds each round's outcome and blocking findings. | the card object plus status fields, or the brief |
| `card list [--status S] [--full]` | All cards, optionally one status. | `{cards:[{id,title,status,round,risk,needs}]}` (`--full`: every field) |
| `card replace <old> <file>` | The file holds one card, or one JSON array of cards for a split (one replace per old card). Old card becomes `replaced`; other cards' `needs` that named it now name the new id(s); new cards get `replaces`. Refused when the old card already has 2 re-cards in its line: `problems: ["re-carded twice: park it for the owner"]` (the planner lists the card in `park`; the workflow's runner then runs `card set <old> parked` and a blocking `decision add`, which the planner's role may not run). | `{ok, replaced, added:[ids], rewired, problems}` |
| `card set <id> <need\|stuck\|parked\|ready> --why "<text>"` | Limited status change: building -> need, stuck or ready; ready, need, stuck, conflict or culprit -> parked. need and stuck go back to ready only through replace or unpark. | `{ok, id, status, from, why}` |
| `card unpark <id> "<owner words>" --owner "<owner words>"` | Owner command. parked or need -> ready, keeps the round, adds `Owner: <words>` to its notes. | `{ok, id, status, from, round, notes}` |

Card JSON fields: `id, title, goal, gives[], tests[], may_touch[], needs[], risk (L|M|H), lenses[], covers[], rules[], deps[], est_lines, reason, replaces?, notes?`. Lenses: security, data, money, auth, external, concurrency, api, ui, deps, docs.

## Plan, queue, waves

| Command | What it does | Prints |
|---|---|---|
| `plan save <dir>` | Reads `<dir>/plan.json` and `<dir>/cards/*.json`. Needs `spec check` ok. Validates the config patch, the cards and `plan check`. On success writes PLAN.md, applies config, commits `SPEC.md`, `spec/` and `factory/config.json` on main (only those paths, message "factory: plan saved (spec frozen)"), deletes the plan folder, stores cards (parked when a blocking question names them), adds assumptions and questions to DECISIONS.md. On failure writes nothing. The config patch may set `project.*`, `commands.*`, `tiers.H_paths` and `test_globs`; once any card has been built, a re-save that changes `commands.*` or `test_globs` is refused. `commands.full` and `commands.test_files` must run the app's own tests only, never a bare `node --test` (with no path it also finds every `test/` folder and `*.test.js`, `*-test.js`, `*_test.js`, `test-*.js` file, factory files included). | `{ok, round, cards, stored, dropped, parked, assumptions, questions, warnings, stats, config_commit?}` or `{ok:false, problems:[...]}` (max 40, each actionable) |
| `plan check` | Cycles, unknown needs, D coverage, a card with no needs, size limits, card budget (the smaller of the SPEC's "at most N cards" and `budget.max_cards`), risk vs tier. | `{ok, problems, warnings, stats:{cards, by_risk, longest_chain, first_wave}}` |
| `plan status` | Plan summary and model routing. `codebase`: the project has a `codebase/` folder; `study`: it must be studied before the first plan (no `spec/codebase.md` yet, no plan saved). Read-only: it never ends a run (plan.js ends its run with `run done`). | `{ok, saved, saved_at, round, cards, ready, parked, open_questions, codebase, study, models}` |
| `codebase save <file>` | Planner only (the plan workflow's study step). Checks the codebase notes the planner wrote in the inbox (headings Stack, Folder map, How to run and test, House style, Frontend; under 16000 characters; nothing that looks like a secret) and stores them as `spec/codebase.md`. Refused when there is no `codebase/` folder, when `spec/codebase.md` exists, or once a plan is saved. `plan save` commits the file with the rest of the spec. | `{ok, file, lines, note}` or `{ok:false, problems}` |
| `queue` | What can build now. | `{ok, ready:[], blocked:[{id, waiting_on}], queued:[], in_flight:[], parked:[], stuck:[]}` |
| `wave make [--max N]` | Refused while a wave is open. Picks cards whose needs are merged (culprit, conflict, then ready, in id order), no two with overlapping `may_touch`, up to the wave limit. Sets them `building`; a culprit or conflict card builds at its last round + 1, and one with no fix round left goes `stuck`. | `{ok, wave, base, made, cards:[{id, risk, round, title}], builders, eta_min, usage_pct_est, canary_due, band}` or `{ok, wave:null, why}` |
| `wave show <W>` | The wave for the workflow, with model routing per card. `round` is the round to build next (after a decide `fix` it is the next round). | `{ok, wave, status, base, gate_wait, canary_due, builders, max_fix, cards:[{id, risk, round, status, title, lenses, attack, security, models:{builder_r0, builder_fix, reviewer, security, attacker, refuter}}], models:{runner, compounder, planner, critic}}` |
| `wave close <W> [--halted "<why>"]` | Cards still `building` take their last round's outcome. A card still building with no round record from this wave gets a strike (`lost`); any record resets it, and at 2 strikes the card goes `stuck` ("no agent result twice"). Closes the wave. `--halted`: the workflow halted; 2 halted runs of one kind in a row raise A-HALT. Safe to run twice. | `{ok, wave, cards:[{id, status, round, sha, blocking}], counts}` |
| `run started <name> <run-id> [--script S] [--args-file F]` | Records a workflow run in flight (the lead records it as `pending` before the Workflow call, then with the real id). Recording the same name again replaces it. A new start of a run that got a real id and never recorded its end (`wave close` or `run done`) counts as a halted run (`restarts`); two halted runs of a kind in a row raise A-HALT. | `{ok, run:{name, id, kind, script, args_file, args, started, restarts?}, restarts?, alarm?, warnings?}` |
| `run done <name> [--halted "<why>"]` | The last step of the plan, recard, platform, finish and recheck workflows: ends the run record. `--halted`: the run halted or failed; 2 halted runs of one kind in a row raise A-HALT, and a run that completes resets the count. | `{ok, run, ...}` |
| `run status` | Workflow runs in flight. A `pending` record older than 30 minutes counts as lost. | `{ok, runs:[... has_result], in_flight:[names]}` |

## Governor, status, lead

| Command | What it does | Prints |
|---|---|---|
| `usage reading <pct> [--resets <ISO>] --owner "<words>"` | Owner command. Records the weekly usage percent the human read from `/usage`. A reset time already in the past is refused. | `{ok, reading, ...usage status fields}` |
| `usage skip --owner "<words>"` | Owner command. No reading for 12 hours. | `{ok, ...usage status fields}` |
| `usage status` | Usage band and limits. Bands: under 80 normal, 80-85 small, 85-97 finish, 97+ stop. | `{band, pct_est, last_reading, est_since_reading, wave_limit, needs_reading, kill_check:{due, status}, max_cards_left}` |
| `usage calibrate` | Kill check after 10 merged cards: actual usage per card vs estimate; more than 2.5x raises alarm A-COST. | `{ok, ran, kill_check, alarm?}` |
| `status` | Summary; writes STATE.md. Raises A-SECRET on new secret blocks in guard.log. | summary JSON |
| `next [--lead <token>]` | The ONE next action: `stop` (`alarms`, `ask` or `why`; also the time box (active build time: a gap over 30 minutes between a wave's events does not count) and the card budget, with `from`: `config` (the `ask` names a `config set`) or `spec` (only an owner edit of SPEC.md lifts it), and uncommitted files on main), `wait` (`run`: name, id, kind, script, args_file, args), `fix-spec` (`problems`), `platform-check`, `ask-usage`, `plan` (`round`; `study: true` when `codebase/` must be studied first), `recard` (`cards:[{id, status, why}]`, `gaps` with D ids from finish, `findings` from recheck), `train` (`queued`), `wave` (`cards`), `recheck` (`round`), `finish` (`round`), `done` (`report`) or `ask-owner` (`items`, `parked`). | `{ok, action, ...}` |
| `report [--final]` | Writes REPORT.md (and a dated copy in `reports/` once a day). | `{ok, path, headline, needs_you}` |
| `decision add "<text>" [--blocking] [--cards C1,C2]` | Adds an item to DECISIONS.md; a blocking item parks the cards it names. | `{ok, n, blocking, cards, parked}` |
| `decision list` | Open and answered items. | `{ok, ...}` with the items |
| `decision answer <n> "<words>" --owner "<words>"` | Owner command. Records the owner's answer; unparks linked cards with those words in their notes. | `{ok, ...}` |
| `alarm raise <id> "<why>"` | Opens an alarm. Stop alarms (A-REVIEW, A-CALIB, A-COST, A-MAINRED, A-TREE, A-SECRET, A-HALT) block waves until closed. fac raises A-HALT itself when one workflow kind halts twice in a row. | `{ok, id, open, stop, why, count}` |
| `alarm close <id> "<owner words>" --owner "<owner words>"` | Owner command. Closes an alarm with the owner's own words. Refused from a worktree. | `{ok, id, open:false, closed, words}` |
| `alarm list` | All alarms. | `{ok, ...}` with the alarms |
| `lesson add <file>` | File: `{belief_before, belief_after, evidence:{card, round, finding}, form:"test\|rule\|note", rule_text?, card?}`. rule -> one line in RULES.md (max 40); test -> a new card (reason lesson; risk from the normal tier rule when the card gives none, so a test file outside docs is M; its test carries a `regression-guard:` marker); always LESSONS.md. | `{ok, ...}` |
| `lead start [--take --owner "<words>"]` | Takes the lead lock. `--take` (owner command): replaces a lock that is still live, after the human said no other session works on this folder; logged. | `{ok, token, id}` or `{ok:false, held_by, age_min}` |
| `lead beat <token>` | Renews the lock (stale after 120 minutes without a beat). | `{ok, beat}` |
| `lead stop <token>` | Frees the lock. | `{ok, ...}` |

## Build side (inside a builder or attacker worktree only)

| Command | What it does | Prints |
|---|---|---|
| `begin <id> --round <r> [--attack] [--probe]` | Card mode: switch to `card/<id>` (or create it from main). `--attack`: branch `atk/<id>-r<r>` from the card's sha. `--probe`: branch `ptest/<id>` from main. Runs setup when the manifest changed (may print `running: true`: run it again). Refused in the main checkout. | `{ok, branch, head, base, round, existing:{round, check_ok}\|null}` |
| `setup` | Runs `commands.setup`. | `{ok, exit, seconds, timed_out, tail}` |
| `test <id>` | Runs the card's test files. | same shape |
| `test --full` | Runs the full suite. | same shape |
| `test --files <f...>` | Runs the named test files. | same shape |
| `run <name>` | Runs one configured command (like `lint`). | same shape |
| `deps add <pkg>` | Installs a package, only if it is in the card's `deps`. | same shape |
| `check <id>` | The builder's own check: scope, size (added lines; a word-for-word copy of a `library/` or `codebase/` file counts 0), secrets, tests exist, card tests, full suite, lint and typecheck. Writes `.factory-check` `{sha, tree, ok}`. | `{ok, steps:[{name, ok, detail}], sha, files}` |
| `commit <id> --round <r> -m "<message>" [--attack] [--probe]` | Stages only changed files inside `may_touch` (attack: new test files only, and refused when there is none; probe: `ptest.txt` only), lists and refuses anything outside, commits with `Card:` and `Round:` trailers. With nothing new and the head already carrying this card and round, it returns that sha with `already: true`. During a `sync` merge, main's incoming files are allowed. | `{ok, sha, files, branch}` |
| `sync <id>` | Merges main into `card/<id>`; lists conflicted files to resolve. | `{ok, conflicts}` |

Tail is at most 40 lines; each command times out after `limits.command_timeout_s` (170 s).

## Gate, verdicts, decide

| Command | What it does | Prints |
|---|---|---|
| `gate <id> --round <r> --sha <S> [--claims <file>] [--attacks <branch> [--expect <f1,f2>]] [--wait <s>]` | Starts (or attaches to) the gate for this card, sha and mode, in its own temp worktree. Waits up to `--wait` seconds (default 150). Call again while it prints `running:true`. Steps: branch, scope, size (counted as in check), trailers, secrets, deps, tests-exist, card-tests, lint, typecheck, full, claims, fails-on-main. A new test that passes on main fails unless it carries a `regression-guard:` line comment in its first 10 lines and the card allows it (reason lesson or recard, or notes naming regression-guard); the evidence lists such files in `regression_guard`. With `--attacks`: runs the attack branch's tests against the card's code; the step fails when the branch adds no test file, or when a file named in `--expect` (the attacker's report) did not run. Empty `commands.test_files` or `commands.full` fail the gate once a plan is saved. | evidence `{card, round, sha, base, mode, ok, steps:[{name, ok, exit, seconds, detail}], attacks?, warnings, lines}` or `{running:true, ok:null}` |
| `gate <id> --sha <S> --stop` | Stops a running gate worker (and the tests it started) and removes its temp worktrees. | `{ok, card, sha, stopped:[modes]}` |
| `verdict add <file> --card <id> --round <r> --role <reviewer\|security\|acceptance\|recheck> --sha <S>` | Validates a VERDICT file, checks every file:line citation at the sha, applies the hedge filter, stores it. Fix the listed citation problems and run it again. | `{ok, stored, verdict:"pass\|fail\|unknown", unknown_items, blocking, problems}` |
| `refute add <file> --card <id> --round <r> --sha <S>` | Stores refutations of security findings: `[{finding, refuted, file, line, reason}]`, `finding` = 0-based index into the stored security verdict's findings. Counts only with a valid file:line. | `{ok, stored, refuted, kept, problems}` |
| `decide <id> --round <r>` | Code gives the verdict for this round. Every G, T, rule and RG item must be cited. pass sets the card `queued` with its sha; fix sets the card's round to `next_round`; stuck sets it `stuck`. Refused (`outcome:null`) while the round has no gate evidence, or an attack card has no attack evidence. `unknown[].role` is reviewer or security. | `{ok, card, round, sha, status, outcome:"pass\|fix\|stuck\|ask-again", blocking:[{source, severity, file, line, scenario, fix}], unknown:[{role, items}], next_round, why}` |

VERDICT file: `{spec:"MEETS|MISSES", quality:"OK|DEFECTS", checked:[{item, file, line, note}], findings:[{severity:"P0|P1|P2", file, line, scenario, evidence, fix, rule?}] (max 8), not_run:[item ids]}`. P0 breaks a done-means item, a rule, security or data; P1 is a real bug a user would hit; P2 is minor and never blocks. Hedge words (should, likely, appears, seems, probably, presumably, looks fine, I believe, I think, might, perhaps) without a valid file and line make an item unknown.

Claims file (for `gate --claims`): the builder's evidence, `[{cmd, exit}]`, where each `cmd` is one of `node factory/fac.js test <id>`, `node factory/fac.js test --full`, `node factory/fac.js run <name>`, `node factory/fac.js check <id>`. The gate re-runs each one; a different exit fails the gate and raises A-CLAIM (not a stop alarm). For `test` and `run` the exit is the command's `exit` field; for `check` it is 0 when `ok` is true, else 1.

Stored files (read by decide, canary check, gold check, finish decide and recheck decide): evidence `factory/state/evidence/<id>/r<round>-<sha8>[.attacks].json`; verdicts `factory/state/verdicts/<id>/r<round>-<role>-<sha8>.json` (acceptance adds `-<group key>`, recheck uses round `rc`); refutations `factory/state/refutes/<id>/r<round>-<sha8>.json`.

## Train, verify, finish, platform (main checkout)

| Command | What it does | Prints |
|---|---|---|
| `train run [--budget 500]` | Needs a clean main checkout on main; when the only changes are the owner's `SPEC.md` and `spec/` edits it commits them first as "spec: owner edits" (other changes are refused and listed). Batches queued cards (6, or 3 when any is H) onto `train/T<nn>`, runs the full suite, merges green trains to main, re-runs red once, then finds the culprit or splits the train. Culprit and conflict cards get a round record with the finding and build again at their next round. Use a Bash timeout of 600000. | `{ok, more, trains:[{id, cards, result, merged, culprits, conflicts}], main, problems?}` |
| `main check` | Full suite twice at main. Red twice: reverts the newest train, its cards become culprits, alarm A-MAINRED. | `{ok, green, runs, main, flaky, tail?, reverted?, alarm?}` |
| `worktrees clean [--force --owner "<words>"]` | Removes gate, train and builder temp worktrees (unlocking locked ones), stopping any gate worker still running first. Refused while a run is in flight unless `--force` (an owner command). | `{ok, removed, pruned, gates_stopped?}` |
| `canary make <id>` | Plants one hidden bug in a copy of the card's queued commit, to test the reviewers. | `{ok, canary, sha, canary_sha, card}` (sha = the canary commit) or `{ok:false, why:"no site"}` |
| `canary check <cid>` | Did the reviewer catch it (P0/P1 within 3 lines)? A miss raises A-REVIEW. | `{ok, caught, canary, card, alarm?}` |
| `gold setup` | Sets up the known-answer review items (no answers in the output, the commits or the gold cards; `fac init` moved the answers to the hidden, git-ignored `factory/state/gold/`, so they never enter git). | `{ok, items:[{id, base, sha, risk}]}` |
| `gold check` | Pass when every planted defect is caught and the clean item has no P0/P1; a fail raises A-CALIB. Waits (`missing`) until every gold review is stored. | `{ok, items:[{id, expected, ok}], missing?, alarm?, advice?}` |
| `gold clean` | Deletes the gold refs. | `{ok, removed}` |
| `finish plan [--round n]` | Runs `main check` as a detached job (call again while it prints `running:true`), then groups the D items for acceptance review (round: default the last finish round + 1). Acceptance verdicts are stored with `verdict add --card FINISH --round <n> --role acceptance --sha <main>`. | `{ok, round, main, suite:"green\|red", groups:[[D ids]], runs}` |
| `finish decide` | Pass when the suite is green and every D item is cited (a test file at main) with no open P0/P1; writes the final report. | `{ok, round, main, checked, report}` or `{ok:false, round, main, gaps:[{id, text, why}]}` |
| `recheck plan` | Picks up to 2 merged cards to re-check against current main. Store with `--role recheck --round rc --sha <main>`. | `{ok, cards:[{id, risk}], main}` |
| `recheck decide` | Result of the re-check; resets the recheck counter. | `{ok, blocking, gaps:[{id, text, why}], cards, main}` |
| `platform start` | Starts the platform check. `blocked` is relative to the probe builder's own worktree: the probe tries to write it and its worktree's `SPEC.md`, paths only the guard protects. | `{ok, models, probe:{id:"PT01", sentinel:"spec/.ptest-sentinel", inbox:"factory/state/inbox/ptest.json", blocked:"factory/ptest-blocked.txt"}}` |
| `platform verify` | Checks the probe branch, the inbox probe, that the guard refused the spec sentinel (main checkout) and both writes inside the probe's worktree (from guard.log), gold, and the job sandbox (a sandboxed job may write its own folder but not read `factory/state/` or write the main checkout). `role_checks`: whether guard.log lines from the probes named the calling agent (information, not a failure). | `{ok, checks:[{name, ok, detail}], role_checks}` |

`gate-worker` is internal: the gate starts it. Never call it yourself.
