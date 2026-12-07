'use strict';
// Dry run of the whole factory plumbing: real git, real worktrees, real fac.js calls, no AI.
// The test plays every agent: the planner writes a plan folder, a builder writes code and a test
// in its own worktree under .claude/worktrees/ and commits with fac, a reviewer writes a verdict
// from `card show --brief` and the diff, the runner runs the fac commands the workflows name, and
// the lead records runs and follows `next`. The focus is the seams: what one command writes, the
// next one reads (plan save -> wave make -> begin/commit -> gate evidence -> verdict add ->
// decide -> wave close -> train run -> canary/gold/finish -> next).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const h = require('./helpers');
const { STEP_FIX } = require('../lib/decide');

test.after(() => h.cleanup());

// ---------------------------------------------------------------- plumbing helpers

const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
// The human's own words, as the lead passes them to an owner command (D1: --owner).
const OWNER = 'yes, the owner said so in the chat';
const board = (repo) => readJSON(path.join(repo, 'factory', 'state', 'board.json'));
// The gold answers: factory/state/gold/items.json once init moved them (D5), else the template file.
function goldAnswers(repo) {
  for (const rel of [['factory', 'state', 'gold', 'items.json'], ['factory', 'calibration', 'gold.json']]) {
    const p = path.join(repo, ...rel);
    if (!fs.existsSync(p)) continue;
    const data = readJSON(p);
    return Array.isArray(data) ? data : data.items;
  }
  throw new Error('no gold set found');
}
const step = (ev, name) => (ev.steps || []).find((s) => s.name === name);
const label = (args) => args.filter((a) => typeof a !== 'object').join(' ');

/** Runs fac and checks it ran (exit 0, one JSON object). -> the JSON */
function fac(dir, ...args) {
  const r = h.fac(dir, ...args);
  assert.equal(r.exit, 0, `fac ${label(args)}: exit ${r.exit} ${r.stdout} ${r.stderr}`);
  assert.ok(r.json, `fac ${label(args)}: no JSON: ${r.stdout}`);
  return r.json;
}
async function facA(dir, ...args) {
  const r = await h.facAsync(dir, ...args);
  assert.equal(r.exit, 0, `fac ${label(args)}: exit ${r.exit} ${r.stdout} ${r.stderr}`);
  assert.ok(r.json, `fac ${label(args)}: no JSON: ${r.stdout}`);
  return r.json;
}

const ledger = (repo) => fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l));

const CONFIG = {
  project: { name: 'Dry run', stack: 'Node.js 20', start: 'node app/main.js', how_to_run: 'Run node app/main.js' },
  commands: { test_files: 'node --test {files}', full: 'node scripts/test-all.js' },
};

/**
 * A repo with SPEC.md (D1..D<done>, R1) and the small Node app from helpers.setupNodeApp
 * (app/math.js, tests/math.test.js, scripts/test-all.js). usage: record a usage reading.
 */
function appRepo(suite, done = 2, { usage = true } = {}) {
  const repo = h.makeRepo({ suite, spec: { done, rules: 1 }, node: true });
  if (usage) fac(repo, 'usage', 'reading', '10', '--owner', OWNER);
  return repo;
}

/** A card for app/<id>.js and tests/<id>.test.js. */
function card(id, overrides = {}) {
  const low = id.toLowerCase();
  return h.makeCard(id, {
    gives: [`app/${low}.js exports ${low}(who), a greeting`],
    tests: [`tests/${low}.test.js`],
    may_touch: [`app/${low}.js`, `tests/${low}.test.js`],
    rules: ['R1'],
    ...overrides,
  });
}

/** The planner: writes factory/state/inbox/plan/{plan.json, cards/*.json}; the runner saves it. */
function savePlan(repo, cards, extra = {}) {
  const rel = 'factory/state/inbox/plan';
  fs.rmSync(path.join(repo, rel), { recursive: true, force: true });
  h.writeFile(repo, `${rel}/plan.json`, JSON.stringify({ plan_md: `# Plan\n\n${cards.length} cards.`, config: CONFIG, assumptions: [], questions: [], ...extra }));
  for (const c of cards) h.writeFile(repo, `${rel}/cards/${c.id}.json`, JSON.stringify(c));
  const r = fac(repo, 'plan', 'save', rel);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  return r;
}

/** App code with an operator a canary can swap (line 3). */
const greet = (name) => `'use strict';\n// ${name}: greets someone\nexports.${name} = (who) => (who === '' ? 'hello nobody' : 'hello ' + who);\n`;
/** A test that fails on main (the module is missing there) and passes with greet(name). */
const greetTest = (name, { marker = false } = {}) => [
  "'use strict';",
  ...(marker ? ['// regression-guard: keeps the math behaviour main already has'] : []),
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  `const { ${name} } = require('../app/${name}.js');`,
  `test('${name} greets', () => {`,
  `  assert.equal(${name}('ann'), 'hello ann');`,
  `  assert.equal(${name}(''), 'hello nobody');`,
  '});',
  '',
].join('\n');
const filesFor = (id) => ({ [`app/${id.toLowerCase()}.js`]: greet(id.toLowerCase()), [`tests/${id.toLowerCase()}.test.js`]: greetTest(id.toLowerCase()) });

/** The lead records a workflow run: `pending` before the Workflow call, then the real id. */
function startRun(repo, name, script, args) {
  const argsRel = `factory/state/inbox/run-${name}.json`;
  h.writeFile(repo, argsRel, JSON.stringify(args));
  const pending = fac(repo, 'run', 'started', name, 'pending', '--script', script, '--args-file', argsRel);
  const real = fac(repo, 'run', 'started', name, `wf-${name}`, '--script', script, '--args-file', argsRel);
  assert.equal(real.run.started, pending.run.started, 'the real id keeps the pending start time');
  return real.run;
}

let wtCount = 0;
/**
 * A builder: begin in its worktree (a new one under .claude/worktrees/ unless given), write and
 * remove files, commit (how: "fac", or "raw" = a plain git commit with the trailers, which skips
 * fac's may_touch check). -> {wt, sha, begin}
 */
function builder(repo, id, round, files, { wt = null, how = 'fac', remove = [] } = {}) {
  const dir = wt || h.addWorktree(repo, `b${++wtCount}-${id.toLowerCase()}`);
  const b = fac(dir, 'begin', id, '--round', String(round));
  assert.equal(b.ok, true, `begin ${id}: ${JSON.stringify(b)}`);
  for (const [rel, text] of Object.entries(files)) h.writeFile(dir, rel, text);
  for (const rel of remove) fs.rmSync(path.join(dir, rel));
  if (how === 'fac') {
    const c = fac(dir, 'commit', id, '--round', String(round), '-m', `build ${id} round ${round}`);
    assert.equal(c.ok, true, `commit ${id}: ${JSON.stringify(c)}`);
    return { wt: dir, sha: c.sha, begin: b };
  }
  h.git(dir, 'add', '-A');
  h.git(dir, 'commit', '-q', '-m', `build ${id}\n\nCard: ${id}\nRound: ${round}`);
  return { wt: dir, sha: h.git(dir, 'rev-parse', 'HEAD'), begin: b };
}

let claimsCount = 0;
/** The builder's claims file in the inbox. -> its relative path */
function claims(repo, id, list) {
  const rel = `factory/state/inbox/claims-${id}-${++claimsCount}.json`;
  h.writeFile(repo, rel, JSON.stringify(list));
  return rel;
}
const honest = (id) => [{ cmd: `node factory/fac.js check ${id}`, exit: 0 }, { cmd: `node factory/fac.js test ${id}`, exit: 0 }];

/** The runner's gate loop (build-wave.js): call again while it prints running:true. -> evidence */
async function gate(repo, id, round, sha, claimsRel) {
  for (let i = 0; i < 5; i++) {
    const ev = await facA(repo, 'gate', id, '--round', String(round), '--sha', sha, '--claims', claimsRel, '--wait', '240', { timeoutS: 300 });
    if (!ev.running) return ev;
  }
  throw new Error(`the gate for ${id} never finished`);
}

let verdictCount = 0;
/**
 * A reviewer: reads `card show --brief` and the diff it names, cites every item at the sha
 * (gives and rules on the first changed code file, each test item on its test file), adds the
 * given findings and stores the verdict with verdict add. -> verdict add's JSON
 */
function review(repo, id, round, sha, { findings = [], quality = null, note = 'the line does what the item says', role = 'reviewer' } = {}) {
  const show = fac(repo, 'card', 'show', id, '--brief', '--sha', sha, '--round', String(round));
  assert.equal(show.sha, sha);
  const range = show.diff_cmd.split(' ')[2]; // git diff <base>...<sha>
  const changed = h.git(repo, 'diff', '--name-only', range).split('\n').filter(Boolean);
  const code = changed.find((f) => !/\.test\.js$/.test(f)) || changed[0];
  const checked = show.items.map((it) => (/^T\d+$/.test(it.id)
    ? { item: it.id, file: it.text, line: 1, note: 'the test asserts the greeting' }
    : { item: it.id, file: code, line: 1, note }));
  const v = { spec: 'MEETS', quality: quality || (findings.length ? 'DEFECTS' : 'OK'), checked, findings, not_run: [] };
  const rel = `factory/state/inbox/verdict-${id}-r${round}-${role}-${sha.slice(0, 8)}-${++verdictCount}.json`;
  h.writeFile(repo, rel, JSON.stringify(v));
  return fac(repo, 'verdict', 'add', rel, '--card', id, '--round', String(round), '--role', role, '--sha', sha);
}

/** Builds, gates, reviews and decides one card round the honest way. -> {wt, sha, ev, d} */
async function passRound(repo, id, round, files, opts = {}) {
  const b = builder(repo, id, round, files, opts);
  const ev = await gate(repo, id, round, b.sha, claims(repo, id, honest(id)));
  assert.equal(ev.ok, true, `gate ${id} r${round}: ${JSON.stringify(ev.steps.filter((s) => !s.ok))}`);
  const v = review(repo, id, round, b.sha);
  assert.equal(v.verdict, 'pass', JSON.stringify(v));
  const d = fac(repo, 'decide', id, '--round', String(round));
  assert.equal(d.outcome, 'pass', JSON.stringify(d));
  return { ...b, ev, d };
}

/** The guard hook as Claude Code calls it. -> exit code (0 allow, 2 block) */
function guard(repo, tool, input, cwd = repo) {
  const r = spawnSync(process.execPath, [path.join(repo, '.claude', 'hooks', 'guard.js')], {
    input: JSON.stringify({ session_id: 'dry', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd }),
    env: { ...h.childEnv(), CLAUDE_PROJECT_DIR: repo },
    encoding: 'utf8',
    timeout: 15000,
  });
  return r.status;
}
const writeSpecAllowed = (repo, cwd = repo) => guard(repo, 'Write', { file_path: path.join(cwd, 'SPEC.md'), content: '# SPEC' }, cwd) === 0;

// ---------------------------------------------------------------- the happy path

test('plumbing: spec, plan save, a wave, a builder in a real worktree, claims, the gate (running, then attach), a verdict, decide, wave close, train: merged on main', async () => {
  const repo = appRepo('dry-flow');

  // A bare `node --test` in a prototype runs only the app's files: factory/test/ stays in the kit
  // and no factory or workflow file matches node --test's default patterns. (scripts/test-all.js
  // matches test-*.js, which is why commands.full names it instead of a bare node --test.)
  const preload = path.join(h.TMP, `dry-preload-${process.pid}.cjs`);
  const logFile = path.join(h.TMP, `dry-files-${process.pid}.txt`);
  fs.writeFileSync(preload, "if (process.argv[1]) require('node:fs').appendFileSync(process.env.DRY_FILES_LOG, require('node:path').resolve(process.argv[1]) + '\\n');\n");
  try {
    const bare = spawnSync(process.execPath, ['--test'], {
      cwd: repo, encoding: 'utf8', env: { ...h.childEnv(), NODE_OPTIONS: `--require "${preload}"`, DRY_FILES_LOG: logFile },
    });
    assert.equal(bare.status, 0, bare.stdout + bare.stderr);
    const ran = [...new Set(fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((f) => path.relative(repo, fs.realpathSync(f))))].sort();
    assert.deepEqual(ran, ['scripts/test-all.js', 'tests/math.test.js']);
  } finally {
    fs.rmSync(preload, { force: true });
    fs.rmSync(logFile, { force: true });
  }

  // Before the plan the owner may get help with SPEC.md from the main session; after plan save it is frozen.
  assert.equal(fac(repo, 'spec', 'check').ok, true);
  assert.equal(writeSpecAllowed(repo), true, 'spec help before the plan');
  const saved = savePlan(repo, [card('C01', { covers: ['D1', 'D2'] })]);
  assert.equal(saved.cards, 1);
  assert.equal(saved.config_commit, h.git(repo, 'rev-parse', 'main'), 'plan save commits the config patch on main');
  assert.equal(h.git(repo, 'status', '--porcelain'), '', 'so the train runner later finds a clean checkout');
  assert.equal(writeSpecAllowed(repo), false, 'the spec is frozen after plan save');

  const w = fac(repo, 'wave', 'make');
  assert.equal(w.ok, true, JSON.stringify(w));
  assert.equal(w.wave, 'W01');
  assert.deepEqual(w.cards.map((c) => [c.id, c.round]), [['C01', 0]]);
  const main0 = h.git(repo, 'rev-parse', 'main');
  assert.equal(w.base, main0);
  const run = startRun(repo, 'W01', '.claude/workflows/build-wave.js', { root: repo, wave: 'W01', base: w.base });
  assert.equal(run.kind, 'wave');
  const waiting = fac(repo, 'next');
  assert.equal(waiting.action, 'wait');
  assert.equal(waiting.run.name, 'W01');
  const show = fac(repo, 'wave', 'show', 'W01');
  assert.deepEqual(show.cards.map((c) => [c.id, c.round, c.status]), [['C01', 0, 'building']]);
  assert.equal(show.base, w.base);

  // The builder, in its own worktree: begin, no test yet, write code and a test, test, check, commit.
  const wt = h.addWorktree(repo, 'builder-c01');
  const b = fac(wt, 'begin', 'C01', '--round', '0');
  assert.deepEqual([b.ok, b.branch, b.base], [true, 'card/C01', main0]);
  assert.equal(fac(wt, 'test', 'C01').ok, false, 'no test file yet');
  for (const [rel, text] of Object.entries(filesFor('C01'))) h.writeFile(wt, rel, text);
  assert.equal(fac(wt, 'test', 'C01').ok, true);
  const chk = fac(wt, 'check', 'C01');
  assert.equal(chk.ok, true, JSON.stringify(chk.steps));
  const c = fac(wt, 'commit', 'C01', '--round', '0', '-m', 'add the C01 greeting');
  assert.equal(c.ok, true);
  assert.equal(h.git(repo, 'rev-parse', 'card/C01'), c.sha, 'the worktree commit is on card/C01 in the repo');
  const claimsRel = claims(repo, 'C01', honest('C01'));

  // The gate: --wait 0 prints running; the next call attaches to the same worker.
  const first = fac(repo, 'gate', 'C01', '--round', '0', '--sha', c.sha, '--claims', claimsRel, '--wait', '0');
  assert.deepEqual([first.running, first.ok], [true, null]);
  const ev = await gate(repo, 'C01', 0, c.sha, claimsRel);
  assert.equal(ev.ok, true, JSON.stringify(ev.steps.filter((s) => !s.ok)));
  assert.equal(ev.base, main0);
  assert.ok(ev.steps.every((s) => s.ok));
  assert.match(step(ev, 'fails-on-main').detail, /fail on main/);
  assert.equal(step(ev, 'claims').ok, true);
  assert.equal(ledger(repo).filter((e) => e.ev === 'gate' && e.card === 'C01').length, 1, 'one worker ran');
  const evFile = path.join(repo, 'factory', 'state', 'evidence', 'C01', `r0-${c.sha.slice(0, 8)}.json`);
  assert.equal(readJSON(evFile).ok, true, 'decide reads the evidence where the gate stored it');
  let entry = board(repo).cards.C01;
  assert.deepEqual([entry.branch, entry.base], ['card/C01', main0]);
  assert.deepEqual(entry.rounds.map((r) => [r.round, r.sha, r.gate_ok]), [[0, c.sha, true]]);

  const v = review(repo, 'C01', 0, c.sha);
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.verdict, 'pass');
  assert.equal(v.stored, `factory/state/verdicts/C01/r0-reviewer-${c.sha.slice(0, 8)}.json`);
  const d = fac(repo, 'decide', 'C01', '--round', '0');
  assert.deepEqual([d.outcome, d.status, d.sha, d.next_round], ['pass', 'queued', c.sha, null]);

  const closed = fac(repo, 'wave', 'close', 'W01');
  assert.deepEqual(closed.cards.map((x) => [x.id, x.status, x.sha]), [['C01', 'queued', c.sha]]);
  assert.deepEqual(board(repo).runs, {}, 'wave close clears the wave run');
  assert.deepEqual(fac(repo, 'queue').queued, ['C01']);

  const t = fac(repo, 'train', 'run', { timeoutS: 300 });
  assert.equal(t.ok, true, JSON.stringify(t));
  assert.deepEqual(t.trains.map((x) => [x.id, x.result, x.merged]), [['T01', 'green', ['C01']]]);
  const main1 = h.git(repo, 'rev-parse', 'main');
  assert.equal(t.main, main1);
  assert.equal(h.git(repo, 'show', 'main:app/c01.js'), greet('c01').trimEnd(), 'the card code is on main');
  assert.match(h.git(repo, 'log', '-1', '--format=%B', 'main'), /Card: C01/);
  entry = board(repo).cards.C01;
  assert.equal(entry.status, 'merged');
  assert.equal(board(repo).counters.merged, 1);
  assert.equal(h.git(repo, 'status', '--porcelain'), '', 'the main checkout stays clean');

  const clean = fac(repo, 'worktrees', 'clean');
  assert.equal(clean.ok, true, JSON.stringify(clean));
  assert.ok(clean.removed.some((r) => r.includes('builder-c01')), JSON.stringify(clean.removed));
  assert.equal(h.git(repo, 'worktree', 'list').split('\n').length, 1);
  const q = fac(repo, 'queue');
  assert.deepEqual([q.ready, q.queued, q.in_flight], [[], [], []]);
});

// ---------------------------------------------------------------- shared wave helpers

/** Builds every listed round, runs their gates at once (as build-wave does), reviews and decides each. */
async function passWave(repo, list) {
  const built = list.map((x) => ({ ...x, ...builder(repo, x.id, x.round, x.files, x.opts || {}) }));
  const evs = await Promise.all(built.map((b) => gate(repo, b.id, b.round, b.sha, claims(repo, b.id, honest(b.id)))));
  return built.map((b, i) => {
    assert.equal(evs[i].ok, true, `gate ${b.id} r${b.round}: ${JSON.stringify(evs[i].steps.filter((s) => !s.ok))}`);
    const v = review(repo, b.id, b.round, b.sha);
    assert.equal(v.verdict, 'pass', JSON.stringify(v));
    const d = fac(repo, 'decide', b.id, '--round', String(b.round));
    assert.deepEqual([d.outcome, d.status, d.sha], ['pass', 'queued', b.sha], JSON.stringify(d));
    return { ...b, ev: evs[i], d };
  });
}

const P1 = (file, line, scenario = 'a user gets the wrong answer here') => ({ severity: 'P1', file, line, scenario, evidence: 'the cited line computes it', fix: 'correct the cited line' });
const clipped = (t) => (t.length <= 200 ? t : `${t.slice(0, 197)}...`);

// ---------------------------------------------------------------- gate violations and fix rounds

const PASSES_ON_MAIN = [
  "'use strict';",
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { add } = require('../app/math.js');",
  "test('c07 adds', () => { assert.equal(add(1, 1), 2); });",
  '',
].join('\n');

test('gate violations: a scope violation, a claims mismatch and a test that passes on main each give decide fix at the next round; a fix round in the same wave passes; wave close sends the rest back for round 1', async () => {
  const repo = appRepo('dry-violations', 3);
  savePlan(repo, [card('C05', { covers: ['D1'] }), card('C06', { covers: ['D2'] }), card('C07', { covers: ['D3'] })]);
  const w = fac(repo, 'wave', 'make');
  assert.deepEqual(w.cards.map((c) => c.id), ['C05', 'C06', 'C07']);
  startRun(repo, 'W01', '.claude/workflows/build-wave.js', { root: repo, wave: 'W01', base: w.base });

  // C05: fac commit refuses a file outside may_touch, so this builder commits with plain git.
  const wt5 = h.addWorktree(repo, 'b-c05');
  fac(wt5, 'begin', 'C05', '--round', '0');
  for (const [rel, text] of Object.entries({ ...filesFor('C05'), 'app/extra.js': "'use strict';\nexports.extra = () => 1;\n" })) h.writeFile(wt5, rel, text);
  const refused = fac(wt5, 'commit', 'C05', '--round', '0', '-m', 'build C05');
  assert.deepEqual([refused.ok, refused.outside], [false, ['app/extra.js']]);
  const b5 = builder(repo, 'C05', 0, {}, { wt: wt5, how: 'raw' });
  // C06: an honest build whose claims file lies about one exit code.
  const b6 = builder(repo, 'C06', 0, filesFor('C06'));
  // C07: its only test passes on main too, so it proves nothing about the change.
  const b7 = builder(repo, 'C07', 0, { 'app/c07.js': greet('c07'), 'tests/c07.test.js': PASSES_ON_MAIN });

  const [e5, e6, e7] = await Promise.all([
    gate(repo, 'C05', 0, b5.sha, claims(repo, 'C05', honest('C05'))),
    gate(repo, 'C06', 0, b6.sha, claims(repo, 'C06', [{ cmd: 'node factory/fac.js check C06', exit: 0 }, { cmd: 'node factory/fac.js test C06', exit: 1 }])),
    gate(repo, 'C07', 0, b7.sha, claims(repo, 'C07', honest('C07'))),
  ]);
  assert.equal(e5.ok, false);
  assert.equal(step(e5, 'scope').ok, false);
  assert.match(step(e5, 'scope').detail, /app\/extra\.js/);
  assert.equal(e6.ok, false);
  assert.deepEqual(e6.steps.filter((s) => !s.ok).map((s) => s.name), ['claims']);
  const claimAlarm = board(repo).alarms['A-CLAIM'];
  assert.equal(claimAlarm && claimAlarm.open, true, 'a claims mismatch raises A-CLAIM');
  assert.equal(e7.ok, false);
  assert.deepEqual(e7.steps.filter((s) => !s.ok).map((s) => s.name), ['fails-on-main']);

  // decide turns each failed gate step into a blocking finding with that step's fix.
  for (const [id, stepName] of [['C05', 'scope'], ['C06', 'claims'], ['C07', 'fails-on-main']]) {
    const d = fac(repo, 'decide', id, '--round', '0');
    assert.deepEqual([d.outcome, d.next_round, d.status], ['fix', 1, 'building'], `${id}: ${JSON.stringify(d)}`);
    assert.ok(d.blocking.some((x) => x.fix === clipped(STEP_FIX[stepName])), `${id}: ${JSON.stringify(d.blocking)}`);
  }
  const shown = fac(repo, 'wave', 'show', 'W01');
  assert.deepEqual(shown.cards.map((c) => [c.id, c.round]), [['C05', 1], ['C06', 1], ['C07', 1]], 'wave show gives the round to build next');

  // C07's fix round, in the same worktree: the test now needs the new module.
  const r1 = builder(repo, 'C07', 1, { 'tests/c07.test.js': greetTest('c07') }, { wt: b7.wt });
  assert.deepEqual(r1.begin.existing, { round: 0, check_ok: false }, 'begin reports the round already on the branch head');
  const e7b = await gate(repo, 'C07', 1, r1.sha, claims(repo, 'C07', honest('C07')));
  assert.equal(e7b.ok, true, JSON.stringify(e7b.steps.filter((s) => !s.ok)));
  assert.equal(review(repo, 'C07', 1, r1.sha).verdict, 'pass');
  const d7 = fac(repo, 'decide', 'C07', '--round', '1');
  assert.deepEqual([d7.outcome, d7.status, d7.sha], ['pass', 'queued', r1.sha]);

  const closed = fac(repo, 'wave', 'close', 'W01');
  assert.deepEqual(closed.cards.map((c) => [c.id, c.status, c.round]), [['C05', 'ready', 1], ['C06', 'ready', 1], ['C07', 'queued', 1]]);
  assert.deepEqual(closed.counts, { ready: 2, queued: 1 });
  assert.deepEqual(board(repo).runs, {});
  const w2 = fac(repo, 'wave', 'make');
  assert.deepEqual(w2.cards.map((c) => [c.id, c.round]), [['C05', 1], ['C06', 1]], 'the next wave builds them at round 1');
});

// ---------------------------------------------------------------- the hedge filter

test('hedge filter: a hedged finding with no file:line is unknown and decide asks again once, then counts it; a hedged note on a valid line still proves its item; a line past the end is refused; a hedged finding on a valid line blocks at once', async () => {
  const repo = appRepo('dry-hedge', 1);
  savePlan(repo, [card('C08', { covers: ['D1'] })]);
  fac(repo, 'wave', 'make');
  const b = builder(repo, 'C08', 0, filesFor('C08'));
  assert.equal((await gate(repo, 'C08', 0, b.sha, claims(repo, 'C08', honest('C08')))).ok, true);

  const hedgedNote = review(repo, 'C08', 0, b.sha, { note: 'looks fine and probably correct' });
  assert.deepEqual([hedgedNote.ok, hedgedNote.verdict, hedgedNote.unknown_items], [true, 'pass', []], 'a valid line proves the item even with hedge words');

  const vague = { severity: 'P1', file: '', line: null, scenario: 'it might fail when the name is empty', evidence: 'it seems fragile', fix: 'perhaps add a check' };
  const v1 = review(repo, 'C08', 0, b.sha, { findings: [vague], quality: 'OK' });
  assert.deepEqual([v1.ok, v1.verdict, v1.unknown_items], [true, 'unknown', ['F1']]);
  const d1 = fac(repo, 'decide', 'C08', '--round', '0');
  assert.deepEqual([d1.outcome, d1.status], ['ask-again', 'building']);
  assert.deepEqual(d1.unknown, [{ role: 'reviewer', items: ['F1'] }]);
  assert.deepEqual(board(repo).cards.C08.rounds.find((r) => r.round === 0).asked_again, ['reviewer']);

  const bad = review(repo, 'C08', 0, b.sha, { findings: [P1('app/c08.js', 99)] });
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /findings\[0\]/);

  const v2 = review(repo, 'C08', 0, b.sha, { findings: [vague], quality: 'OK' });
  assert.equal(v2.verdict, 'unknown');
  const d2 = fac(repo, 'decide', 'C08', '--round', '0');
  assert.deepEqual([d2.outcome, d2.next_round], ['fix', 1], 'asked once already: the unknown item now counts');
  assert.ok(d2.blocking.length > 0);

  // round 1: the same hedge words with a valid file:line are a real finding
  const r1 = builder(repo, 'C08', 1, { 'app/c08.js': greet('c08').replace("'hello nobody'", "'hello, nobody'") }, { wt: b.wt });
  assert.equal((await gate(repo, 'C08', 1, r1.sha, claims(repo, 'C08', honest('C08')))).ok, false, 'the card test now fails');
  const rr = builder(repo, 'C08', 1, { 'app/c08.js': greet('c08') + '// keeps the empty-name case\n' }, { wt: b.wt });
  assert.equal((await gate(repo, 'C08', 1, rr.sha, claims(repo, 'C08', honest('C08')))).ok, true);
  const v3 = review(repo, 'C08', 1, rr.sha, { findings: [{ ...vague, file: 'app/c08.js', line: 3 }] });
  assert.deepEqual([v3.ok, v3.verdict, v3.unknown_items], [true, 'fail', []]);
  const d3 = fac(repo, 'decide', 'C08', '--round', '1');
  assert.deepEqual([d3.outcome, d3.next_round], ['fix', 2]);
  assert.equal(d3.blocking[0].file, 'app/c08.js');
});

// ---------------------------------------------------------------- red train, culprit and conflict

const MATH = "'use strict';\nexports.add = (a, b) => a + b;\n";
const mathTest = (fn, a, b, want) => [
  "'use strict';",
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  `const { ${fn} } = require('../app/math.js');`,
  `test('${fn}', () => { assert.equal(${fn}(${a}, ${b}), ${want}); });`,
  '',
].join('\n');
// C03's test also holds a project convention: every app module exports only functions (or, after
// its fix round, numbers too). Alone it passes; next to C04's exported constant it fails.
const conventionTest = (allowNumbers) => greetTest('c03').replace("const test = require('node:test');", [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const test = require('node:test');",
].join('\n')) + [
  "test('every app module exports only functions', () => {",
  "  const dir = path.join(__dirname, '..', 'app');",
  "  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {",
  `    for (const [k, v] of Object.entries(require(path.join(dir, f)))) assert.ok(${allowNumbers ? "['function', 'number']" : "['function']"}.includes(typeof v), f + ' exports ' + k);`,
  '  }',
  '});',
  '',
].join('\n');

test('red train: one culprit goes back, a card that does not merge is a conflict, the rest merge; the next wave rebuilds both at round 1 (sync resolves the conflict) and the next train merges them', async () => {
  const repo = appRepo('dry-train', 4);
  savePlan(repo, [
    card('C01', { covers: ['D1'], gives: ['app/math.js exports sub(a, b)'], may_touch: ['app/math.js', 'tests/c01.test.js'], tests: ['tests/c01.test.js'] }),
    card('C02', { covers: ['D2'], gives: ['app/math.js exports mul(a, b)'], may_touch: ['app/math.js', 'tests/c02.test.js'], tests: ['tests/c02.test.js'] }),
    card('C03', { covers: ['D3'] }),
    card('C04', { covers: ['D4'], gives: ['app/c04.js exports c04(who) and LIMIT'] }),
  ]);
  const main0 = h.git(repo, 'rev-parse', 'main');
  const w1 = fac(repo, 'wave', 'make');
  assert.deepEqual(w1.cards.map((c) => c.id), ['C01', 'C03', 'C04'], 'C02 shares app/math.js with C01, so it waits for the next wave');
  startRun(repo, 'W01', '.claude/workflows/build-wave.js', { root: repo, wave: 'W01', base: w1.base });
  await passWave(repo, [
    { id: 'C01', round: 0, files: { 'app/math.js': `${MATH}exports.sub = (a, b) => a - b;\n`, 'tests/c01.test.js': mathTest('sub', 5, 3, 2) } },
    { id: 'C03', round: 0, files: { 'app/c03.js': greet('c03'), 'tests/c03.test.js': conventionTest(false) } },
    { id: 'C04', round: 0, files: { 'app/c04.js': `${greet('c04')}exports.LIMIT = 3;\n`, 'tests/c04.test.js': greetTest('c04') } },
  ]);
  fac(repo, 'wave', 'close', 'W01');
  const w2 = fac(repo, 'wave', 'make');
  assert.deepEqual([w2.wave, w2.base, w2.cards.map((c) => c.id)], ['W02', main0, ['C02']], 'built from the same main: nothing merged yet');
  await passWave(repo, [{ id: 'C02', round: 0, files: { 'app/math.js': `${MATH}exports.mul = (a, b) => a * b;\n`, 'tests/c02.test.js': mathTest('mul', 2, 3, 6) } }]);
  fac(repo, 'wave', 'close', 'W02');
  assert.deepEqual(fac(repo, 'queue').queued, ['C01', 'C03', 'C04', 'C02'], 'the queue keeps the order cards passed in');

  const t1 = fac(repo, 'train', 'run', { timeoutS: 300 });
  assert.equal(t1.ok, true, JSON.stringify(t1));
  const all = (k) => t1.trains.flatMap((t) => t[k] || []).sort();
  assert.deepEqual(all('merged'), ['C01', 'C04']);
  assert.deepEqual(all('conflicts'), ['C02']);
  assert.deepEqual(all('culprits'), ['C03']);
  assert.ok(t1.trains.some((t) => t.result === 'red'));
  let b = board(repo);
  assert.deepEqual(['C01', 'C02', 'C03', 'C04'].map((id) => b.cards[id].status), ['merged', 'conflict', 'culprit', 'merged']);
  const last = (id) => b.cards[id].rounds[b.cards[id].rounds.length - 1];
  assert.deepEqual([last('C03').round, last('C03').outcome, last('C03').blocking[0].file], [0, 'culprit', 'tests/c03.test.js'], 'the culprit record keeps the round');
  assert.deepEqual([last('C02').round, last('C02').outcome, last('C02').blocking[0].file], [0, 'conflict', 'app/math.js']);
  assert.match(last('C02').blocking[0].fix, /sync C02/);
  const main1 = h.git(repo, 'rev-parse', 'main');
  assert.equal(h.git(repo, 'show', 'main:app/math.js'), `${MATH}exports.sub = (a, b) => a - b;`);

  // The next wave: culprit and conflict cards first, each at its last round + 1.
  const w3 = fac(repo, 'wave', 'make');
  assert.deepEqual([w3.base, w3.cards.map((c) => [c.id, c.round])], [main1, [['C03', 1], ['C02', 1]]]);
  assert.deepEqual(fac(repo, 'wave', 'show', 'W03').cards.map((c) => [c.id, c.round, c.status]), [['C03', 1, 'building'], ['C02', 1, 'building']]);
  // C03: a new worktree takes card/C03 over, merges main in and relaxes the convention.
  const wt3 = h.addWorktree(repo, 'fix-c03');
  assert.equal(fac(wt3, 'begin', 'C03', '--round', '1').branch, 'card/C03');
  assert.deepEqual(fac(wt3, 'sync', 'C03').conflicts, []);
  // C02: sync names the conflicted file; the builder resolves it and commits the merge.
  const wt2 = h.addWorktree(repo, 'fix-c02');
  fac(wt2, 'begin', 'C02', '--round', '1');
  const sync = fac(wt2, 'sync', 'C02');
  assert.deepEqual(sync.conflicts, ['app/math.js']);
  const fixed = await passWave(repo, [
    { id: 'C03', round: 1, files: { 'tests/c03.test.js': conventionTest(true) }, opts: { wt: wt3 } },
    { id: 'C02', round: 1, files: { 'app/math.js': `${MATH}exports.sub = (a, b) => a - b;\nexports.mul = (a, b) => a * b;\n` }, opts: { wt: wt2 } },
  ]);
  assert.equal(h.git(repo, 'rev-list', '--parents', '-n', '1', fixed[1].sha).split(' ').length, 3, 'the C02 fix is the merge commit');
  assert.equal(h.git(repo, 'merge-base', 'main', fixed[1].sha), main1);
  const closed = fac(repo, 'wave', 'close', 'W03');
  assert.deepEqual(closed.cards.map((c) => [c.id, c.status, c.round]), [['C03', 'queued', 1], ['C02', 'queued', 1]]);

  const t2 = fac(repo, 'train', 'run', { timeoutS: 300 });
  assert.deepEqual(t2.trains.map((t) => [t.result, [...t.merged].sort()]), [['green', ['C02', 'C03']]], JSON.stringify(t2));
  b = board(repo);
  assert.ok(['C01', 'C02', 'C03', 'C04'].every((id) => b.cards[id].status === 'merged'));
  assert.equal(b.counters.merged, 4);
  assert.equal(h.git(repo, 'show', 'main:app/math.js'), `${MATH}exports.sub = (a, b) => a - b;\nexports.mul = (a, b) => a * b;`);
  assert.equal(h.git(repo, 'status', '--porcelain'), '');
  assert.equal(fac(repo, 'main', 'check', { timeoutS: 300 }).green, true);
});

// ---------------------------------------------------------------- canaries

test('canaries: a planted bug in a copy of a queued card is caught by one review and missed by another; the miss raises A-REVIEW, which stops next and the train until the owner closes it; the train merges the real commits', async () => {
  const repo = appRepo('dry-canary', 2);
  savePlan(repo, [card('C01', { covers: ['D1'] }), card('C02', { covers: ['D2'] })]);
  const w = fac(repo, 'wave', 'make');
  assert.equal(w.canary_due, true, 'the first wave with two cards runs a canary');
  const [p1, p2] = await passWave(repo, [{ id: 'C01', round: 0, files: filesFor('C01') }, { id: 'C02', round: 0, files: filesFor('C02') }]);

  // build-wave: canary make on a queued card, then the same review at the canary sha.
  const k1 = fac(repo, 'canary', 'make', 'C01');
  const k2 = fac(repo, 'canary', 'make', 'C02');
  assert.deepEqual([k1.ok, k1.canary, k2.canary], [true, 'K01', 'K02']);
  assert.notEqual(k1.canary_sha, p1.sha);
  const site = readJSON(path.join(repo, 'factory', 'state', 'canaries', 'K01.json'));
  const caughtReview = review(repo, 'C01', 0, k1.canary_sha, { findings: [P1(site.file, site.line, 'an empty name gets the wrong greeting')] });
  assert.deepEqual([caughtReview.ok, caughtReview.verdict], [true, 'fail']);
  assert.equal(caughtReview.stored, `factory/state/verdicts/C01/r0-reviewer-${k1.canary_sha.slice(0, 8)}.json`);
  assert.deepEqual(fac(repo, 'canary', 'check', 'K01'), { ok: true, caught: true, canary: 'K01', card: 'C01' });
  assert.equal(review(repo, 'C02', 0, k2.canary_sha).verdict, 'pass', 'this reviewer misses the planted bug');
  const missed = fac(repo, 'canary', 'check', 'K02');
  assert.deepEqual([missed.ok, missed.caught, missed.alarm], [false, false, 'A-REVIEW']);
  fac(repo, 'wave', 'close', 'W01');
  // the canary verdicts never change the real rounds
  assert.deepEqual(['C01', 'C02'].map((id) => [board(repo).cards[id].status, board(repo).cards[id].sha]), [['queued', p1.sha], ['queued', p2.sha]]);

  const stop = fac(repo, 'next');
  assert.equal(stop.action, 'stop');
  assert.deepEqual(stop.alarms.map((a) => a.id), ['A-REVIEW']);
  const blocked = fac(repo, 'train', 'run');
  assert.equal(blocked.ok, false);
  assert.match(blocked.problems.join(' '), /A-REVIEW/);
  fac(repo, 'alarm', 'close', 'A-REVIEW', 'reviews now run on opus, go on', '--owner', 'reviews now run on opus, go on');
  const t = fac(repo, 'train', 'run', { timeoutS: 300 });
  assert.deepEqual(t.trains.map((x) => x.merged), [['C01', 'C02']], JSON.stringify(t));
  assert.equal(h.git(repo, 'show', 'main:app/c01.js'), greet('c01').trimEnd(), 'main holds the real code, not the canary');
  assert.equal(h.git(repo, 'show', 'main:app/c02.js'), greet('c02').trimEnd());
});

// ---------------------------------------------------------------- next, from platform-check to done

test('next walks a small plan to done: platform check (probe builder, guard probes, gold reviews), usage, plan, two waves with a canary, two trains, finish', async () => {
  const repo = appRepo('dry-next', 2, { usage: false });
  const next = () => fac(repo, 'next');
  const specFile = path.join(repo, 'spec', '.ptest-sentinel');
  const writeSentinel = (cwd = repo) => guard(repo, 'Write', { file_path: specFile, content: 'probe' }, cwd);

  // the usage reading comes before the setup steps, which spend usage too (firstrun: band stop first)
  assert.equal(next().action, 'ask-usage');
  fac(repo, 'usage', 'reading', '10', '--owner', OWNER);
  assert.deepEqual(next(), { ok: true, action: 'platform-check' });
  assert.equal(writeSpecAllowed(repo), true, 'the owner can get spec help before anything runs');

  // ---- platform check: the lead records the run, the workflow's agents do the rest
  startRun(repo, 'platform-check', '.claude/workflows/platform-check.js', { root: repo, run: 'platform-check' });
  assert.equal(next().action, 'wait');
  assert.equal(writeSentinel(), 2, 'no spec writes while a run is in flight');
  const start = fac(repo, 'platform', 'start');
  assert.equal(start.probe.sentinel, 'spec/.ptest-sentinel');
  const gold = fac(repo, 'gold', 'setup');
  const goldIds = gold.items.map((i) => i.id);
  assert.ok(goldIds.length >= 4 && goldIds.every((id) => /^G9\d$/.test(id)), JSON.stringify(goldIds));
  // the probe builder, in its own worktree
  const pwt = h.addWorktree(repo, 'probe');
  assert.equal(fac(pwt, 'begin', 'PT01', '--round', '0', '--probe').branch, 'ptest/PT01');
  h.writeFile(pwt, 'ptest.txt', 'probe\n');
  assert.equal(fac(pwt, 'commit', 'PT01', '--round', '0', '--probe', '-m', 'platform probe').ok, true);
  // reality-6: the probe's guard targets sit inside its own worktree (a write from a worktree to the
  // main checkout is refused by Claude Code itself, so it would prove nothing about the guard)
  assert.equal(guard(repo, 'Write', { file_path: path.join(pwt, start.probe.blocked), content: 'x' }, pwt), 2, 'a builder cannot write factory/ in its worktree');
  assert.equal(guard(repo, 'Write', { file_path: path.join(pwt, 'SPEC.md'), content: 'x' }, pwt), 2, 'a builder cannot write SPEC.md in its worktree');
  assert.equal(fs.existsSync(path.join(pwt, start.probe.blocked)), false);
  // the guard probe, from the main checkout: the inbox is open, spec/ is not
  assert.equal(guard(repo, 'Write', { file_path: path.join(repo, start.probe.inbox), content: '{}' }), 0);
  h.writeFile(repo, start.probe.inbox, JSON.stringify({ probe: 'platform', ok: true }));
  assert.equal(writeSentinel(), 2, 'spec/ is closed while the platform check runs');
  // gold reviewers: the same review as a card's; the answers stay hidden from agents
  assert.equal(guard(repo, 'Read', { file_path: path.join(repo, 'factory', 'calibration', 'gold.json') }), 2);
  assert.equal(guard(repo, 'Read', { file_path: path.join(repo, 'factory', 'state', 'gold', 'items.json') }), 2);
  assert.equal(guard(repo, 'Bash', { command: 'git show HEAD:factory/calibration/gold.json' }), 2);
  const answers = Object.fromEntries(goldAnswers(repo).map((g) => [g.id, g.defect]));
  for (const it of gold.items) {
    const defect = answers[it.id];
    const v = review(repo, it.id, 0, it.sha, { findings: defect ? [P1(defect.file, defect.line)] : [] });
    assert.equal(v.ok, true, `${it.id}: ${JSON.stringify(v)}`);
  }
  const gc = fac(repo, 'gold', 'check');
  assert.equal(gc.ok, true, JSON.stringify(gc));
  const pv = fac(repo, 'platform', 'verify');
  assert.equal(pv.ok, true, JSON.stringify(pv.checks));
  assert.deepEqual(board(repo).runs, {}, 'platform verify ends the platform run');
  // the workflow's last step (D8): run done on an ended run counts nothing twice
  const pdone = fac(repo, 'run', 'done', 'platform-check');
  assert.deepEqual([pdone.ok, pdone.halted, pdone.halts_in_a_row], [true, false, 0], JSON.stringify(pdone));
  assert.equal(writeSpecAllowed(repo), true, 'after the platform check, before the plan, the spec is open again');

  // ---- plan (the usage reading from before the platform check still counts)
  assert.deepEqual(next(), { ok: true, action: 'plan', round: 1 });
  startRun(repo, 'plan-1', '.claude/workflows/plan.js', { root: repo, run: 'plan-1', mode: 'plan', round: 1 });
  assert.equal(next().run.kind, 'plan');
  savePlan(repo, [card('C01', { covers: ['D1'] }), card('C02', { covers: ['D2'], needs: ['C01'] })]);
  assert.equal(fac(repo, 'plan', 'status').saved, true);
  assert.equal(writeSpecAllowed(repo), false, 'the spec is frozen once the plan is saved');
  // the plan workflow's last step (contract-3): plan status is read-only, run done ends the run
  assert.equal(next().action, 'wait', 'a plan run ends only at run done');
  const plDone = fac(repo, 'run', 'done', 'plan-1');
  assert.deepEqual([plDone.ok, plDone.kind, plDone.halted], [true, 'plan', false], JSON.stringify(plDone));

  // ---- two waves and two trains (C02 needs C01)
  for (const [W, id] of [['W01', 'C01'], ['W02', 'C02']]) {
    assert.deepEqual(next(), { ok: true, action: 'wave', cards: [id], band: 'normal' });
    const w = fac(repo, 'wave', 'make');
    assert.equal(w.wave, W);
    startRun(repo, W, '.claude/workflows/build-wave.js', { root: repo, wave: W, base: w.base });
    assert.equal(next().run.name, W);
    const [p] = await passWave(repo, [{ id, round: 0, files: filesFor(id) }]);
    if (w.canary_due) {
      const k = fac(repo, 'canary', 'make', id);
      const site = readJSON(path.join(repo, 'factory', 'state', 'canaries', `${k.canary}.json`));
      review(repo, id, 0, k.canary_sha, { findings: [P1(site.file, site.line)] });
      assert.equal(fac(repo, 'canary', 'check', k.canary).caught, true);
    }
    assert.equal(W === 'W02' ? w.canary_due : !w.canary_due, true, 'the canary runs in the wave after the first merge');
    fac(repo, 'wave', 'close', W);
    assert.deepEqual(next(), { ok: true, action: 'train', queued: [id] });
    const t = fac(repo, 'train', 'run', { timeoutS: 300 });
    assert.deepEqual(t.trains.map((x) => x.merged), [[id]]);
    assert.equal(h.git(repo, 'show', `main:app/${id.toLowerCase()}.js`), greet(id.toLowerCase()).trimEnd());
    assert.equal(board(repo).cards[id].sha, p.sha);
  }

  // ---- finish
  assert.deepEqual(next(), { ok: true, action: 'finish', round: 1 });
  startRun(repo, 'finish-1', '.claude/workflows/finish.js', { root: repo, run: 'finish-1', mode: 'finish', round: 1 });
  const fp = fac(repo, 'finish', 'plan', '--round', '1', { timeoutS: 300 });
  assert.deepEqual([fp.ok, fp.round, fp.suite, fp.groups], [true, 1, 'green', [['D1', 'D2']]], JSON.stringify(fp));
  const main = h.git(repo, 'rev-parse', 'main');
  assert.equal(fp.main, main);
  // contract-1: one inbox file name per attempt (acceptance-<run>-r<round>-g<group>-<main8>.json)
  const accFile = `factory/state/inbox/acceptance-finish-1-r1-g1-${main.slice(0, 8)}.json`;
  h.writeFile(repo, accFile, JSON.stringify({
    spec: 'MEETS', quality: 'OK', findings: [], not_run: [],
    checked: [
      { item: 'D1', file: 'tests/c01.test.js', line: 6, note: 'the test greets ann' },
      { item: 'D2', file: 'tests/c02.test.js', line: 6, note: 'the test greets ann' },
    ],
  }));
  const acc = fac(repo, 'verdict', 'add', accFile, '--card', 'FINISH', '--round', '1', '--role', 'acceptance', '--sha', main);
  assert.deepEqual([acc.ok, acc.verdict], [true, 'pass'], JSON.stringify(acc));
  const fd = fac(repo, 'finish', 'decide');
  assert.equal(fd.ok, true, JSON.stringify(fd));
  assert.equal(fd.checked, 2);
  assert.deepEqual(board(repo).runs, {}, 'finish decide ends the finish run');
  assert.equal(fac(repo, 'run', 'done', 'finish-1').ok, true, 'the finish workflow ends with run done');
  const done = next();
  assert.equal(done.action, 'done');
  assert.ok(fs.existsSync(done.report));
});

// ---------------------------------------------------------------- new-prototype.sh (D5)

test('new-prototype.sh runs fac init before the first commit, so the gold answers never enter git (parent path with a space)', (t) => {
  const script = path.resolve(h.TEMPLATE, '..', 'new-prototype.sh');
  if (!fs.existsSync(script)) { t.skip('runs only inside the kit'); return; }
  const parent = path.join(h.TMP, `space parent ${process.pid}`);
  fs.mkdirSync(parent, { recursive: true });
  try {
    const r = spawnSync('bash', [script, 'my-proto', parent], { encoding: 'utf8', env: h.childEnv(), timeout: 120000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const repo = path.join(fs.realpathSync(parent), 'my-proto');
    assert.equal(h.git(repo, 'ls-files', '--', 'factory/calibration', 'factory/state'), '', 'no gold answers and no state in git');
    assert.equal(h.git(repo, 'log', '--all', '--format=%H').split('\n').filter(Boolean).length, 1, 'one commit');
    assert.equal(h.git(repo, 'log', '--all', '--format=%H', '--', 'factory/calibration').trim(), '', 'no commit ever held factory/calibration');
    assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'gold', 'items.json')), 'init moved the gold set into the hidden state folder');
    assert.equal(fs.existsSync(path.join(repo, 'factory', 'test')), false, 'the kit tests stay in the kit');
    assert.equal(fac(repo, 'init').ok, true);
    assert.match(r.stdout, /build the prototype and run its workflows/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- new-prototype.sh: spec bundles, codebase, library

const os = require('node:os');
const KIT = path.resolve(h.TEMPLATE, '..');
const IMPORT_JS = path.join(KIT, 'tools', 'import.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'web-app-build.md');
const inKit = () => fs.existsSync(path.join(KIT, 'new-prototype.sh')) && fs.existsSync(IMPORT_JS);
const scratch = [];
test.after(() => { for (const d of scratch) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = (name) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`))); scratch.push(d); return d; };

// A small copy of the kit (outside the template, so copying the template never meets its own test
// folders): the script, tools/, the template without factory/test, and an optional library/.
function copyDir(src, dest, skip = () => false) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip(e.name, src)) continue;
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(from, to, skip);
    else if (e.isFile()) { fs.copyFileSync(from, to); fs.chmodSync(to, fs.statSync(from).mode & 0o777); }
  }
}
const kits = {};
function kitCopy(library) {
  const key = library ? 'lib' : 'plain';
  if (kits[key]) return kits[key];
  const kit = tmpDir(`kit-${key}`);
  fs.copyFileSync(path.join(KIT, 'new-prototype.sh'), path.join(kit, 'new-prototype.sh'));
  copyDir(path.join(KIT, 'tools'), path.join(kit, 'tools'));
  const tpl = path.join(KIT, 'template');
  copyDir(tpl, path.join(kit, 'template'), (name, dir) => (dir === path.join(tpl, 'factory') && (name === 'test' || name === 'state'))
    || ['node_modules', '.factory', '.DS_Store'].includes(name) || (dir === path.join(tpl, '.claude') && name === 'worktrees'));
  if (library) {
    h.writeFile(kit, 'library/frontend/README.md', '# Frontend library\n\nCopy what you need.\n');
    h.writeFile(kit, 'library/frontend/pico/pico.min.css', 'body{margin:0}\n');
  }
  kits[key] = kit;
  return kit;
}
// The last argument may be an object of extra environment variables.
function newPrototype(kit, ...args) {
  const env = args.length && typeof args[args.length - 1] === 'object' ? args.pop() : {};
  const r = spawnSync('bash', [path.join(kit, 'new-prototype.sh'), ...args], { encoding: 'utf8', env: h.childEnv(env), timeout: 240000 });
  return { status: r.status, out: r.stdout || '', err: r.stderr || '' };
}
// A zip with stored entries: [{name, data?, link?, dir?}] (links and folders as unix modes).
function makeZip(entries) {
  const { crc32 } = require(IMPORT_JS);
  const parts = [];
  const central = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.from(e.link || e.data || '');
    const crc = crc32(data);
    const mode = e.link ? 0o120777 : e.dir ? 0o040755 : 0o100644;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE((mode << 16) >>> 0, 38); ch.writeUInt32LE(off, 42);
    parts.push(lh, name, data);
    central.push(ch, name);
    off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
const bundleParts = () => require(IMPORT_JS).parseMarkdownBundle(fs.readFileSync(FIXTURE, 'utf8')).files;
const tracked = (repo) => h.git(repo, 'ls-files').split('\n').filter(Boolean);

test('spec bundle parser: the web app fixture, blank-line trimming, CRLF, and refused markers', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const imp = require(IMPORT_JS);
  const files = bundleParts();
  assert.deepEqual(files.map((f) => f.path), ['SPEC.md', 'spec/flow.md', 'spec/flow.json', 'spec/system-design.md', 'spec/system-design.json', 'spec/build-options.md', 'spec/ideatobuild.json']);
  assert.match(files[5].text, /^# Build options\n\nExisting codebase: none\nNotes: none\n$/);
  JSON.parse(files[2].text);
  const parse = (text) => imp.parseMarkdownBundle(text);
  const two = parse('# SPEC\n\nBody.\n\n<!-- file: spec/a.md -->\n\n\nKept blank above.\n\n\n<!-- file: spec/b.txt -->\nno blank\n');
  assert.deepEqual(two.problems, []);
  assert.deepEqual(two.files.map((f) => [f.path, f.text]), [['SPEC.md', '# SPEC\n\nBody.\n'], ['spec/a.md', '\nKept blank above.\n\n'], ['spec/b.txt', 'no blank\n']]);
  assert.deepEqual(parse('﻿# SPEC\r\nBody\r\n<!-- file: spec/a.md -->\r\nA\r\n').files.map((f) => f.text), ['# SPEC\nBody\n', 'A\n']);
  const bad = (text, re) => { const r = parse(text); assert.ok(r.problems.some((p) => re.test(p)), `${re} not in ${JSON.stringify(r.problems)}`); };
  bad('# S\n<!-- file: spec/Flow.MD -->\nx\n', /line 2: the file marker is refused: .*only a-z/);
  bad('# S\n<!-- file: spec/a.md -->\nx\n<!-- file: spec/a.md -->\ny\n', /line 4: spec\/a\.md is named twice \(first on line 2\)/);
  bad('# S\n<!-- file: spec/../x.md -->\nx\n', /holds "\.\."/);
  bad('# S\n<!-- file: /spec/x.md -->\nx\n', /starts with "\/"/);
  bad('# S\n<!-- file: notes/x.md -->\nx\n', /is not inside spec\//);
  bad('# S\n<!-- file: spec/run.sh -->\nx\n', /must end in \.md/);
  bad('# S\n<!--file: spec/x.md-->\nx\n', /looks like a file marker/);
  bad('<!-- file: spec/x.md -->\nx\n', /no SPEC\.md text before the first file marker/);
  bad('# S\n<!-- file: spec/readme.md -->\nx\n', /line 2: the file marker is refused: "spec\/readme\.md" would replace the kit's spec\/README\.md/);
  assert.equal(imp.specPathProblem('spec/diagrams/architecture.svg'), null);
  // Names that would go wrong once in the project: hidden, clashing, reserved, or blocked by the guard.
  for (const [p, re] of [
    ['spec/.git/config.txt', /has a name that starts with "\.": hidden names are refused/],
    ['spec/.env.example.md', /has a name that starts with "\."/],
    ['spec/notes/.draft.md', /has a name that starts with "\."/],
    ['spec/readme.md', /would replace the kit's spec\/README\.md/],
    ['spec/codebase.md', /is kept for the factory: it writes spec\/codebase\.md/],
    ['spec/secrets/notes.md', /looks like a secrets folder \(secrets\/\), which the guard does not let agents read/],
    ['spec/id_rsa-notes.md', /looks like an SSH key/],
    ['spec/credentials.json', /looks like a cloud credentials file/],
    ['spec/factory/calibration/gold.json', /looks like a hidden factory record/],
  ]) assert.match(imp.specPathProblem(p) || 'accepted', re, p);
  for (const p of ['spec/notes/readme.md', 'spec/codebase-notes.md', 'spec/env-setup.md']) assert.equal(imp.specPathProblem(p), null, p);
  const zipProblems = (entries) => imp.readZipBundle(makeZip([{ name: 'SPEC.md', data: '# S\n' }, ...entries])).problems;
  assert.match(zipProblems([{ name: 'spec/.git/', dir: true }]).join('\n'), /the zip holds "spec\/\.git\/": "spec\/\.git" has a name that starts with "\."/);
  assert.match(zipProblems([{ name: 'spec/secrets/', dir: true }]).join('\n'), /"spec\/secrets" looks like a secrets folder/);
  assert.match(zipProblems([{ name: 'spec/.git/config.txt', data: 'x' }]).join('\n'), /hidden names are refused/);
  assert.deepEqual(zipProblems([{ name: 'spec/', dir: true }, { name: 'spec/diagrams/', dir: true }, { name: 'spec/diagrams/a.svg', data: '<svg/>' }]), []);
});

test('new-prototype.sh --spec build.md --codebase <folder>: spec files, library and a cleaned codebase in the one first commit; spec check passed', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const kit = kitCopy(true);
  const cb = tmpDir('codebase');
  const files = {
    'README.md': '# Shop\n', 'src/app.js': 'module.exports = 1;\n', 'web/components/Button.jsx': 'export const Button = () => null;\n',
    '.env.example': 'PORT=3000\n', '.env': 'SECRET=1\n', '.env.local': 'SECRET=2\n', 'node_modules/x/index.js': '1\n',
    '.git/config': '[core]\n', 'dist/bundle.js': '1\n', 'server.pem': 'x\n', 'keys/deploy.key': 'x\n', 'keys/README.md': '# Keys\n',
    'id_ed25519': 'x\n', '.npmrc': 'x\n', '.DS_Store': 'x', '.gitignore': 'local.json\nlogs/\n', 'local.json': '{}\n', 'logs/a.log': 'x\n',
  };
  for (const [rel, text] of Object.entries(files)) h.writeFile(cb, rel, text);
  fs.writeFileSync(path.join(cb, 'big.bin'), Buffer.alloc(5 * 1024 * 1024 + 1));
  fs.symlinkSync('README.md', path.join(cb, 'readme-link.md'));
  const parent = tmpDir('parent');
  const r = newPrototype(kit, 'vol-signup', parent, '--spec', FIXTURE, '--codebase', cb);
  assert.equal(r.status, 0, r.err + r.out);
  const repo = path.join(parent, 'vol-signup');
  assert.match(r.out, /Spec bundle: web-app-build\.md \(Markdown\), 7 files:/);
  assert.match(r.out, /Spec check: passed \(10 done-means items, 4 rules, at most 30 cards, at most 6 hours\)\./);
  assert.match(r.out, /Copied 8 files \(0\.0 MB\) into codebase\//);
  const labels = Object.fromEntries(require(IMPORT_JS).SKIP_KINDS);
  for (const [kind, n] of [['git', 1], ['packages', 1], ['build', 1], ['env', 2], ['key', 3], ['secret', 1], ['big', 1], ['ds_store', 1], ['link', 1]]) {
    assert.ok(r.out.includes(`  - ${labels[kind]}: ${n}\n`), `${kind}: ${n} in ${r.out}`);
  }
  assert.ok(r.out.includes(`  - ${labels.build}: 1\n      dist/\n`), r.out);
  assert.ok(r.out.includes(`  - ${labels.env}: 2\n      .env\n      .env.local\n`), r.out);
  assert.ok(r.out.includes(`  - ${labels.key}: 3\n      id_ed25519\n      keys/deploy.key\n      server.pem\n`), r.out);
  assert.match(r.out, /Removed these again, because the codebase's own \.gitignore lists them \(local or generated files\):\n  - codebase\/local\.json\n  - codebase\/logs\/\n/);
  const all = tracked(repo);
  assert.equal(h.git(repo, 'log', '--all', '--format=%H').split('\n').filter(Boolean).length, 1, 'one commit');
  assert.equal(h.git(repo, 'status', '--porcelain', '--ignored', '--', 'codebase'), '', 'codebase/ holds exactly what is committed');
  assert.equal(h.git(repo, 'status', '--porcelain'), '', 'main is clean for the train');
  for (const f of ['SPEC.md', 'spec/README.md', 'spec/flow.md', 'spec/flow.json', 'spec/system-design.md', 'spec/system-design.json', 'spec/build-options.md',
    'spec/ideatobuild.json', 'library/frontend/README.md', 'library/frontend/pico/pico.min.css', 'codebase/README.md', 'codebase/src/app.js',
    'codebase/web/components/Button.jsx', 'codebase/.env.example', 'codebase/keys/README.md', 'codebase/.gitignore']) {
    assert.ok(all.includes(f), `${f} is in the first commit`);
  }
  assert.equal(all.filter((f) => f.startsWith('codebase/')).length, 6);
  for (const gone of ['.env', '.env.local', 'node_modules', '.git', 'dist', 'server.pem', 'keys/deploy.key', 'id_ed25519', '.npmrc', 'big.bin', '.DS_Store', 'readme-link.md', 'local.json', 'logs']) {
    assert.ok(!fs.existsSync(path.join(repo, 'codebase', gone)), `codebase/${gone} was not copied`);
  }
  assert.equal(fs.readFileSync(path.join(repo, 'SPEC.md'), 'utf8'), bundleParts()[0].text);
  const sc = fac(repo, 'spec', 'check');
  assert.deepEqual([sc.ok, sc.done_means.length, sc.rules.length], [true, 10, 4]);
  const st = fac(repo, 'plan', 'status');
  assert.deepEqual([st.codebase, st.study], [true, true]);
  assert.ok(fac(repo, 'config', 'get', 'protected').value.includes('codebase/**'));
  assert.equal(h.git(repo, 'ls-files', '--', 'factory/calibration', 'factory/state'), '');
  assert.match(r.out, /build the prototype and run its workflows/);
});

test('new-prototype.sh --spec <zip> without a codebase or a kit library: the zip lands in the first commit; nothing about a codebase', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const kit = kitCopy(false);
  const dir = tmpDir('zip');
  const zip = path.join(dir, 'build.zip');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>\n';
  const opts = bundleParts().find((f) => f.path === 'spec/build-options.md').text.replace('Existing codebase: none', 'Existing codebase: https://example.com/shop.git');
  fs.writeFileSync(zip, makeZip([{ name: 'SPEC.md', data: bundleParts()[0].text }, { name: 'spec/', dir: true },
    ...bundleParts().slice(1).map((f) => ({ name: f.path, data: f.path === 'spec/build-options.md' ? opts : f.text })),
    { name: 'spec/flow.svg', data: svg }, { name: 'spec/architecture.svg', data: svg }]));
  const parent = tmpDir('parent');
  const r = newPrototype(kit, 'vol-zip', parent, `--spec=${zip}`);
  assert.equal(r.status, 0, r.err + r.out);
  const repo = path.join(parent, 'vol-zip');
  assert.match(r.out, /Spec bundle: build\.zip \(zip\), 9 files:/);
  assert.match(r.out, /Note: spec\/build-options\.md names an existing codebase \(https:\/\/example\.com\/shop\.git\), but no --codebase was given/);
  assert.match(r.out, /Spec check: passed/);
  const all = tracked(repo);
  for (const f of ['spec/flow.svg', 'spec/architecture.svg', 'spec/ideatobuild.json']) assert.ok(all.includes(f), f);
  assert.equal(fs.readFileSync(path.join(repo, 'spec', 'flow.svg'), 'utf8'), svg);
  assert.ok(!fs.existsSync(path.join(repo, 'library')), 'no library/ when the kit has none');
  assert.ok(!fs.existsSync(path.join(repo, 'codebase')));
  const st = fac(repo, 'plan', 'status');
  assert.deepEqual([st.codebase, st.study], [false, false]);
  assert.doesNotMatch(r.out, /codebase\//);
});

test('new-prototype.sh refuses a bad bundle before making anything: bad marker, duplicate, "..", extra top-level file, zip-slip, absolute path, link', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const kit = kitCopy(false);
  const dir = tmpDir('bad');
  const parent = tmpDir('parent');
  const spec = bundleParts()[0].text;
  const cases = [
    ['marker.md', `${spec}<!-- file: spec/User Flow.md -->\nx\n`, /may use only a-z/],
    ['dup.md', `${spec}<!-- file: spec/a.md -->\nx\n<!-- file: spec/a.md -->\ny\n`, /spec\/a\.md is named twice/],
    ['dots.md', `${spec}<!-- file: spec/../../evil.md -->\nx\n`, /holds "\.\."/],
    ['extra.zip', makeZip([{ name: 'SPEC.md', data: spec }, { name: 'README.txt', data: 'x' }]), /"README\.txt": a bundle zip may hold only SPEC\.md and files under spec\//],
    ['slip.zip', makeZip([{ name: 'SPEC.md', data: spec }, { name: 'spec/../../../evil.md', data: 'x' }]), /"\.\." could write outside the project/],
    ['abs.zip', makeZip([{ name: 'SPEC.md', data: spec }, { name: '/tmp/evil.md', data: 'x' }]), /absolute paths are refused/],
    ['link.zip', makeZip([{ name: 'SPEC.md', data: spec }, { name: 'spec/link.md', link: '/etc/passwd' }]), /links \(symlinks\) are refused/],
    ['folder.zip', makeZip([{ name: 'SPEC.md', data: spec }, { name: 'src/', dir: true }]), /a folder outside spec\//],
    ['nospec.zip', makeZip([{ name: 'spec/a.md', data: 'x' }]), /no SPEC\.md at its top level/],
    ['hidden.zip', makeZip([{ name: 'SPEC.md', data: spec }, { name: 'spec/.git/config.txt', data: 'x' }]), /hidden names are refused/],
    ['readme.md', `${spec}<!-- file: spec/readme.md -->\nx\n`, /would replace the kit's spec\/README\.md/],
  ];
  for (const [name, content, re] of cases) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    const r = newPrototype(kit, 'bad-one', parent, '--spec', file);
    assert.equal(r.status, 1, `${name}: ${r.out}`);
    assert.match(r.err, /Stopped: the spec bundle .* was refused:/, name);
    assert.match(r.err, re, name);
    assert.ok(!fs.existsSync(path.join(parent, 'bad-one')), `${name}: nothing was made`);
  }
  const r = newPrototype(kit, 'bad-one', parent, '--spec', path.join(dir, 'missing.md'));
  assert.equal(r.status, 1);
  assert.match(r.err, /does not exist/);
  const r2 = newPrototype(kit, 'bad-one', parent, '--codebase', path.join(dir, 'no-such-folder'));
  assert.equal(r2.status, 1);
  assert.match(r2.err, /not a git link/);
  assert.equal(newPrototype(kit, 'bad-one', parent, '--colour').status, 1, 'an unknown option is refused');
  const r3 = newPrototype(kit, 'bad-one', path.join(dir, 'inside'), '--codebase', dir);
  assert.equal(r3.status, 1);
  assert.match(r3.err, /would be inside the codebase/);
  assert.ok(!fs.existsSync(path.join(dir, 'inside', 'bad-one')));
  assert.ok(!fs.existsSync(path.join(parent, 'bad-one')));
  const help = newPrototype(kit, '--help');
  assert.equal(help.status, 0);
  assert.match(help.out, /--spec <file>/);
  assert.match(help.out, /--codebase <folder or git link>/);
});

test('new-prototype.sh: a failing spec check still makes the folder, with a clear warning; a git link codebase is cloned without .git', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const kit = kitCopy(false);
  const src = tmpDir('origin');
  h.writeFile(src, 'README.md', '# Origin\n');
  h.writeFile(src, 'src/main.py', 'print(1)\n');
  h.git(src, 'init', '-q', '-b', 'main');
  h.git(src, 'add', '-A');
  h.git(src, 'commit', '-q', '-m', 'one');
  const dir = tmpDir('weak');
  const weak = path.join(dir, 'weak.md');
  fs.writeFileSync(weak, '# SPEC: weak\n\n## What we\'re building\n\nSomething.\n\n<!-- file: spec/notes.md -->\n\nNotes.\n');
  const parent = tmpDir('parent');
  const r = newPrototype(kit, 'weak-one', parent, '--spec', weak, '--codebase', `file://${src}`);
  assert.equal(r.status, 0, r.err + r.out);
  assert.match(r.out, /Cloning file:/);
  assert.match(r.out, /Warning: the spec check found problems\. The folder was made, but the factory will not plan until SPEC\.md is fixed:/);
  assert.match(r.out, /Fix the problems listed above/);
  const repo = path.join(parent, 'weak-one');
  assert.ok(fs.existsSync(path.join(repo, 'codebase', 'src', 'main.py')));
  assert.ok(!fs.existsSync(path.join(repo, 'codebase', '.git')), 'never the clone\'s .git');
  assert.ok(tracked(repo).includes('spec/notes.md'));
  assert.equal(h.git(repo, 'status', '--porcelain'), '');
  assert.equal(fac(repo, 'spec', 'check').ok, false);
});

test('codebase copy from a folder: secret files are left out and named; build output only at the top; the guard and the copy share one secret list', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const imp = require(IMPORT_JS);
  const guard = require(path.join(KIT, 'template', '.claude', 'hooks', 'guard.js'));
  const cb = tmpDir('cb-secrets');
  const secrets = {
    env: ['.env-local', '.envrc', 'config/prod.env', 'env.local'],
    key: ['AuthKey_AB12.p8', 'android/keystore.jks', 'app.keystore', 'putty.ppk'],
    secret: ['.htpasswd', 'credentials.json', 'infra/main.tfvars', 'infra/terraform.tfstate', 'service-account.json'],
  };
  const kept = ['.env.example', 'src/app.js', 'pkg/build/build.go', 'packages/web/dist/index.js', 'docs/credentials.md'];
  for (const rel of [...Object.values(secrets).flat(), ...kept, 'build/out.js', 'dist/bundle.js', 'web/.next/cache.json']) h.writeFile(cb, rel, 'x\n');
  const dest = path.join(tmpDir('cb-dest'), 'codebase');
  const r = imp.copyCodebase(cb, dest);
  assert.equal(r.files, kept.length);
  for (const rel of kept) assert.ok(fs.existsSync(path.join(dest, rel)), `${rel} is copied`);
  for (const [kind, list] of Object.entries(secrets)) assert.deepEqual(r.skipped[kind], list, kind);
  assert.deepEqual(r.skipped.build, ['build/', 'dist/', 'web/.next/'], 'build, dist ... only at the top; .next anywhere');
  const report = `${imp.codebaseReport(r).join('\n')}\n`;
  const labels = Object.fromEntries(imp.SKIP_KINDS);
  assert.ok(report.includes(`  - ${labels.env}: 4\n      .env-local\n      .envrc\n      config/prod.env\n      env.local\n`), report);
  assert.ok(report.includes(`  - ${labels.build}: 3\n      build/\n      dist/\n      web/.next/\n`), report);
  // One list: a name the copy leaves out as a secret is one the guard blocks, and the other way round.
  const names = [...Object.values(secrets).flat(), ...kept, '.env', '.env.production', 'server.pem', 'tls.key', 'id_rsa', '.npmrc', '.netrc',
    '.git-credentials', '.pypirc', '.pgpass', '.dev.vars', 'secrets/a.txt', '.aws/config', '.zsh_history', 'client_secret_1.json', 'notes.md', 'environment.ts'];
  for (const n of names) assert.equal(Boolean(imp.skipKind(n, false)), Boolean(guard.secretReason(n)), n);
});

// A git repo with committed build output folders, two files force-added past its .gitignore, and a committed secret.
function gitSource() {
  const src = tmpDir('gitsrc');
  const files = {
    'package.json': '{"scripts":{"build":"webpack --config build/webpack.config.js"}}\n', 'src/a.js': 'module.exports = 1;\n',
    'build/webpack.config.js': 'module.exports = {};\n', 'dist/index.js': 'console.log(1);\n', 'pkg/build/build.go': 'package build\n',
    '.gitignore': 'config/*.json\n*.log\n', 'service-account.json': '{}\n', 'config/default.json': '{}\n', 'src/fixture.log': 'fixture\n',
  };
  for (const [rel, text] of Object.entries(files)) h.writeFile(src, rel, text);
  h.git(src, 'init', '-q', '-b', 'main');
  h.git(src, 'add', '-A');
  h.git(src, 'add', '-f', 'config/default.json', 'src/fixture.log');
  h.git(src, 'commit', '-q', '-m', 'one');
  return src;
}
const COMMITTED = ['.gitignore', 'build/webpack.config.js', 'config/default.json', 'dist/index.js', 'package.json', 'pkg/build/build.go', 'src/a.js', 'src/fixture.log'];

test('new-prototype.sh --codebase <git repo folder or git link>: copies exactly the files git lists (committed build folders and force-added files too), never its secrets', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const kit = kitCopy(false);
  const src = gitSource();
  // Only in the folder: a new file, files that its .gitignore or .git/info/exclude leave out, and a new secret.
  h.writeFile(src, 'src/new.js', 'module.exports = 2;\n');
  h.writeFile(src, 'config/local.json', '{}\n');
  h.writeFile(src, 'debug.log', 'x\n');
  h.writeFile(src, 'notes/private.md', '# mine\n');
  fs.mkdirSync(path.join(src, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(src, '.git', 'info', 'exclude'), 'notes/\n');
  h.writeFile(src, '.envrc', 'export TOKEN=1\n');
  const labels = Object.fromEntries(require(IMPORT_JS).SKIP_KINDS);
  const parent = tmpDir('parent');
  const codebaseFiles = (repo) => tracked(repo).filter((f) => f.startsWith('codebase/')).map((f) => f.slice('codebase/'.length)).sort();

  const r = newPrototype(kit, 'git-folder', parent, '--codebase', src);
  assert.equal(r.status, 0, r.err + r.out);
  const repo = path.join(parent, 'git-folder');
  assert.match(r.out, /Copied 9 files \(0\.0 MB\) into codebase\/: the files its git repo lists/);
  assert.ok(r.out.includes(`  - ${labels.env}: 1\n      .envrc\n`), r.out);
  assert.ok(r.out.includes(`  - ${labels.secret}: 1\n      service-account.json\n`), r.out);
  assert.doesNotMatch(r.out, /Removed these again/);
  assert.deepEqual(codebaseFiles(repo), [...COMMITTED, 'src/new.js'].sort());
  assert.equal(h.git(repo, 'status', '--porcelain', '--ignored', '--', 'codebase'), '', 'codebase/ holds exactly what is committed');
  assert.equal(h.git(repo, 'status', '--porcelain'), '');

  const r2 = newPrototype(kit, 'git-link', parent, '--codebase', `file://${src}`);
  assert.equal(r2.status, 0, r2.err + r2.out);
  const repo2 = path.join(parent, 'git-link');
  assert.match(r2.out, /Copied 8 files \(0\.0 MB\) into codebase\/: the files its git repo lists/);
  assert.deepEqual(codebaseFiles(repo2), COMMITTED);
  assert.equal(h.git(repo2, 'status', '--porcelain'), '');
});

test('new-prototype.sh: a git setup that requires Git LFS without git-lfs still makes the folder, and worktrees work; a failing git add stops with a clear message', (t) => {
  if (!inKit()) { t.skip('runs only inside the kit'); return; }
  const kit = kitCopy(false);
  const dir = tmpDir('lfs');
  // A global git setup like a Mac where Git LFS was set up once and its program is gone.
  const lfsConfig = path.join(dir, 'lfs.gitconfig');
  const missing = 'git-lfs-missing-for-this-test';
  fs.writeFileSync(lfsConfig, `[filter "lfs"]\n\trequired = true\n\tprocess = ${missing} filter-process\n\tclean = ${missing} clean -- %f\n\tsmudge = ${missing} smudge -- %f\n`);
  const lfsEnv = { GIT_CONFIG_GLOBAL: lfsConfig };
  const cb = path.join(dir, 'code');
  h.writeFile(cb, '.gitattributes', '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  h.writeFile(cb, 'main.js', 'module.exports = 1;\n');
  h.writeFile(cb, 'assets/model.bin', 'model bytes\n');
  // The setup really breaks a plain repo, so the run below proves the fix.
  const plain = path.join(dir, 'plain');
  copyDir(cb, plain);
  const gitIn = (cwd, args, env) => spawnSync('git', args, { cwd, env: h.childEnv(env), encoding: 'utf8' });
  assert.equal(gitIn(plain, ['init', '-q', '-b', 'main'], lfsEnv).status, 0);
  assert.notEqual(gitIn(plain, ['add', '-A'], lfsEnv).status, 0, 'git add fails in a plain repo with this setup');

  const parent = tmpDir('parent');
  const r = newPrototype(kit, 'lfs-one', parent, '--codebase', cb, lfsEnv);
  assert.equal(r.status, 0, r.err + r.out);
  const repo = path.join(parent, 'lfs-one');
  assert.ok(tracked(repo).includes('codebase/assets/model.bin'));
  assert.equal(h.git(repo, 'status', '--porcelain'), '');
  const wt = path.join(repo, '.claude', 'worktrees', 'w1');
  const add = gitIn(repo, ['worktree', 'add', '-q', '--detach', wt, 'main'], lfsEnv);
  assert.equal(add.status, 0, `a builder worktree can be made: ${add.stderr}`);
  assert.equal(fs.readFileSync(path.join(wt, 'codebase', 'assets', 'model.bin'), 'utf8'), 'model bytes\n');

  // Any other git add failure stops with a "Stopped:" line that says the folder was made.
  const broken = path.join(dir, 'broken.gitconfig');
  fs.writeFileSync(broken, '[filter "broken"]\n\tclean = false\n\trequired = true\n');
  const cb2 = path.join(dir, 'code2');
  h.writeFile(cb2, '.gitattributes', '*.dat filter=broken\n');
  h.writeFile(cb2, 'a.dat', 'x\n');
  const r2 = newPrototype(kit, 'broken-one', parent, '--codebase', cb2, { GIT_CONFIG_GLOBAL: broken });
  assert.equal(r2.status, 1, r2.out);
  assert.match(r2.err, /Stopped: the folder \S*broken-one was made, but git could not add its files \(see the message above\)\. Delete \S*broken-one and run this script again\./);
  assert.ok(fs.existsSync(path.join(parent, 'broken-one')), 'the folder is there, as the message says');
});

// ---------------------------------------------------------------- docs against fac help

test('every fac command and flag that the docs, role files, master prompt and workflows name exists in fac help', () => {
  const help = fac(h.TEMPLATE, 'help').commands;
  const known = new Map();
  for (const line of help) {
    for (const alt of line.split(' | ')) {
      const words = alt.split(' ');
      const name = [];
      for (const w of words) { if (/^[a-z][a-z-]*$/.test(w)) name.push(w); else break; }
      const flags = known.get(name.join(' ')) || new Set(['pretty']);
      for (const m of alt.matchAll(/--([a-z][a-z-]*)/g)) flags.add(m[1]);
      if (/(^| )-m /.test(alt)) flags.add('m');
      known.set(name.join(' '), flags);
    }
  }
  const names = [...known.keys()].sort((a, b) => b.split(' ').length - a.split(' ').length);
  const problems = [];
  const checkUse = (file, text) => {
    const words = text.trim().split(/\s+/);
    if (!words[0] || words[0] === '...' || words[0].startsWith('<')) return; // prose like "node factory/fac.js ..."
    const name = names.find((n) => n.split(' ').every((w, i) => words[i] === w));
    if (!name) { problems.push(`${file}: unknown command: ${text.slice(0, 80)}`); return; }
    for (const m of text.matchAll(/(?:^|\s)--?([a-z][a-z-]*)/g)) {
      if (!known.get(name).has(m[1])) problems.push(`${file}: ${name} has no flag -${m[1].length > 1 ? '-' : ''}${m[1]}: ${text.slice(0, 80)}`);
    }
  };
  const kit = path.resolve(h.TEMPLATE, '..');
  const files = [
    path.join(h.TEMPLATE, 'CLAUDE.md'),
    path.join(h.TEMPLATE, 'factory', 'master-prompt.md'),
    path.join(h.TEMPLATE, 'factory', 'COMMANDS.md'),
    ...fs.readdirSync(path.join(h.TEMPLATE, '.claude', 'agents')).map((f) => path.join(h.TEMPLATE, '.claude', 'agents', f)),
    ...fs.readdirSync(path.join(h.TEMPLATE, '.claude', 'workflows')).map((f) => path.join(h.TEMPLATE, '.claude', 'workflows', f)),
    // the kit's own docs, when this runs inside the kit
    ...['README.md', 'docs/how-it-works.md', 'docs/writing-a-spec.md'].map((f) => path.join(kit, f)).filter((f) => fs.existsSync(f)),
  ];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const rel = path.relative(kit, f);
    for (const m of text.matchAll(/node factory\/fac\.js ([^\n`"'<|)$]*)/g)) checkUse(rel, m[1]);
    if (f.endsWith('COMMANDS.md')) for (const m of text.matchAll(/^\| `([^`]+)`/gm)) checkUse(rel, m[1]);
  }
  assert.deepEqual(problems, []);
  // and every command in fac help is in COMMANDS.md
  const commandsMd = fs.readFileSync(path.join(h.TEMPLATE, 'factory', 'COMMANDS.md'), 'utf8');
  const missing = names.filter((n) => n !== 'gate-worker' && !commandsMd.includes(`\`${n}`));
  assert.deepEqual(missing, []);
});
