'use strict';
// Tests for B3: train run, main check, worktrees clean, canary, gold, finish, recheck, platform.
// Real git repos (helpers.makeRepo) with node:test projects; queued cards are simulated by card
// branches with commits and board statuses written directly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const h = require('./helpers');
const util = require('../lib/util');
const config = require('../lib/config');
const cards = require('../lib/cards');
const train = require('../lib/train');
const canary = require('../lib/canary');

const extraFiles = [];
test.after(() => {
  h.cleanup();
  for (const f of extraFiles) fs.rmSync(f, { recursive: true, force: true });
});

// ---------------------------------------------------------------- helpers

const OK_TEST = (name) => [
  "'use strict';",
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  `test('${name}', () => { assert.equal(1, 1); });`,
  '',
].join('\n');
const FAIL_TEST = (name) => [
  "'use strict';",
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  `test('${name}', () => { assert.equal(1, 2); });`,
  '',
].join('\n');

function boardPath(repo) { return path.join(repo, 'factory', 'state', 'board.json'); }
function board(repo) { return JSON.parse(fs.readFileSync(boardPath(repo), 'utf8')); }
function patchBoard(repo, fn) { const b = board(repo); fn(b); fs.writeFileSync(boardPath(repo), JSON.stringify(b, null, 2)); return b; }
function run(repo, ...args) {
  const r = h.fac(repo, ...args);
  assert.equal(r.exit, 0, `fac ${args.join(' ')} exited ${r.exit}: ${r.stdout} ${r.stderr}`);
  assert.ok(r.json, `fac ${args.join(' ')} printed no JSON: ${r.stdout}`);
  return r.json;
}
function appRepo(opts = {}) { return h.makeRepo({ suite: 'train', spec: true, node: true, ...opts }); }
function tmpFile(name) {
  fs.mkdirSync(h.TMP, { recursive: true });
  const f = path.join(h.TMP, `${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  extraFiles.push(f);
  return f;
}

let queueTick = 0;
/**
 * Simulates a card that passed its gate and review: stores the card, builds card/<id> from main
 * with `files`, and sets the board entry queued with that sha. -> sha
 */
function queueCard(repo, id, files, overrides = {}) {
  const paths = Object.keys(files);
  const card = h.makeCard(id, {
    may_touch: paths,
    tests: paths.filter((p) => /\.test\.js$/.test(p)),
    ...overrides,
  });
  if (!card.tests.length) card.tests = [`tests/${id.toLowerCase()}.test.js`];
  if (!card.may_touch.includes(card.tests[0])) card.may_touch.push(...card.tests);
  h.writeCard(repo, card);
  const add = run(repo, 'card', 'add', `factory/state/inbox/${id}.json`);
  assert.ok(add.ok, JSON.stringify(add));
  const base = h.git(repo, 'rev-parse', 'main');
  h.git(repo, 'switch', '-q', '-c', `card/${id}`, 'main');
  for (const [p, t] of Object.entries(files)) h.writeFile(repo, p, t);
  const sha = h.commitAll(repo, `${id}: build`);
  h.git(repo, 'switch', '-q', 'main');
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, ++queueTick)).toISOString();
  patchBoard(repo, (b) => {
    Object.assign(b.cards[id], {
      status: 'queued', sha, base, round: 0, branch: `card/${id}`,
      rounds: [{ round: 0, sha, gate_ok: true, outcome: 'pass', blocking: [], asked_again: [], at }],
    });
  });
  return sha;
}

function okCard(repo, id) {
  const low = id.toLowerCase();
  return queueCard(repo, id, { [`app/${low}.js`]: `'use strict';\nexports.${low} = () => '${low}';\n`, [`tests/${low}.test.js`]: OK_TEST(low) });
}

function writeVerdict(repo, card, name, verdict) {
  h.writeFile(repo, path.join('factory', 'state', 'verdicts', card, name), JSON.stringify(verdict, null, 2));
}
function verdict(card, role, sha, { findings = [], checked = [], spec = 'MEETS', notRun = [], round = 0 } = {}) {
  return {
    card, round, role, sha, at: new Date().toISOString(),
    verdict: findings.length ? 'fail' : 'pass', unknown_items: [], blocking: findings.length,
    spec, quality: findings.length ? 'DEFECTS' : 'OK', checked, findings, not_run: notRun, problems: [],
  };
}
const P1 = (file, line) => ({ severity: 'P1', file, line, scenario: 'a user hits this bug', evidence: 'the line shows it', fix: 'fix the line', valid: true, unknown: false });

function worktreeCount(repo) { return h.git(repo, 'worktree', 'list').split('\n').filter(Boolean).length; }
function subjects(repo, n) { return h.git(repo, 'log', `-${n}`, '--format=%s', 'main').split('\n'); }

// ---------------------------------------------------------------- unit: pure helpers

test('failingFiles finds test files named on failure lines, not passing ones', () => {
  const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/errors.test.js', 'tests/ab.test.js'];
  const tap = [
    'ok 1 - /repo/tests/a.test.js',
    'ok 2 - /repo/tests/errors.test.js',
    'not ok 3 - b fails',
    "  location: '/repo/tests/b.test.js:2:1'",
    '    TestContext.<anonymous> (/repo/tests/b.test.js:2:28)',
  ].join('\n');
  assert.deepEqual(train.failingFiles(tap, files), ['tests/b.test.js']);
  assert.deepEqual(train.failingFiles('FAIL tests/ab.test.js\nPASS tests/a.test.js', files), ['tests/ab.test.js']);
  assert.deepEqual(train.failingFiles('all good', files), []);
});

test('findSwap: operators outside strings and comments; arrows and generics skipped', () => {
  const f = (t, file = 'a.js') => canary.findSwap(t, file);
  assert.deepEqual(f('if (a === b) return 1;'), { col: 6, from: '===', to: '!==' });
  assert.deepEqual(f('const big = (n) => n > 10;'), { col: 21, from: '>', to: '<=' });
  assert.equal(f('const m = "a < b && c";'), null);
  assert.equal(f('// a == b'), null);
  assert.equal(f('const x: Array<string> = [];'), null);
  assert.equal(f('const f = (x) => x;'), null);
  assert.deepEqual(f('ok = a && b'), { col: 7, from: '&&', to: '||' });
  assert.deepEqual(f('if a >= 3 and b:', 'x.py'), { col: 5, from: '>=', to: '<' });
  assert.deepEqual(f('if ready and done:', 'x.py'), { col: 8, from: ' and ', to: ' or ' });
  assert.equal(f('# a == b', 'x.py'), null);
  assert.deepEqual(f('n <= max', 'x.go'), { col: 2, from: '<=', to: '>' });
});

test('catches: a P0/P1 with a valid citation within 3 lines of the planted line', () => {
  const v = (findings) => ({ findings });
  assert.ok(canary.catches(v([P1('app/x.js', 13)]), 'app/x.js', 10));
  assert.ok(!canary.catches(v([P1('app/x.js', 14)]), 'app/x.js', 10));
  assert.ok(!canary.catches(v([P1('app/y.js', 10)]), 'app/x.js', 10));
  assert.ok(!canary.catches(v([{ ...P1('app/x.js', 10), severity: 'P2' }]), 'app/x.js', 10));
  assert.ok(!canary.catches(v([{ ...P1('app/x.js', 10), unknown: true }]), 'app/x.js', 10));
});

// ---------------------------------------------------------------- train run

test('train run: a green train merges in queue order, one commit per card with trailers; main tree equals the train head tree', () => {
  const repo = appRepo();
  okCard(repo, 'C01');
  okCard(repo, 'C02');
  const before = h.git(repo, 'rev-parse', 'main');
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.more, false);
  assert.equal(r.trains.length, 1);
  assert.deepEqual(r.trains[0], { id: 'T01', cards: ['C01', 'C02'], result: 'green', merged: ['C01', 'C02'], culprits: [], conflicts: [] });
  const main = h.git(repo, 'rev-parse', 'main');
  assert.equal(r.main, main);
  assert.deepEqual(subjects(repo, 2), ['Card C02 (round 0): Card C02', 'Card C01 (round 0): Card C01']);
  assert.equal(h.git(repo, 'log', '-1', '--format=%(trailers:key=Card,valueonly)', 'main'), 'C02');
  assert.equal(h.git(repo, 'log', '-1', '--format=%(trailers:key=Round,valueonly)', 'main'), '0');
  assert.equal(h.git(repo, 'rev-parse', 'main~2'), before);
  const b = board(repo);
  assert.equal(b.cards.C01.status, 'merged');
  assert.equal(b.cards.C02.train, 'T01');
  assert.equal(b.counters.merged, 2);
  assert.equal(b.counters.merged_since_canary, 2);
  assert.equal(b.counters.merged_since_recheck, 2);
  assert.equal(b.trains.T01.head, main);
  assert.equal(b.trains.T01.tree, h.git(repo, 'rev-parse', 'main^{tree}'));
  assert.equal(b.trains.T01.base, before);
  assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'trains', 'T01.json')));
  assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'trains', 'T01.log')));
  // the train worktree and branch are gone, and the main checkout holds the merged files
  assert.equal(worktreeCount(repo), 1);
  assert.equal(fs.existsSync(path.join(repo, '.factory', 'train', 'T01')), false);
  assert.equal(util.branchExists(repo, 'train/T01'), false);
  assert.ok(fs.existsSync(path.join(repo, 'app', 'c02.js')));
  // nothing left to train
  const again = run(repo, 'train', 'run');
  assert.deepEqual(again.trains, []);
  assert.equal(again.more, false);
});

test('train run: refuses a dirty main checkout or a missing suite command', () => {
  const repo = appRepo();
  okCard(repo, 'C01');
  h.writeFile(repo, 'stray.txt', 'x');
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /main has uncommitted changes: stray\.txt/, 'D9: the refusal lists the dirty files');
  fs.rmSync(path.join(repo, 'stray.txt'));
  run(repo, 'config', 'set', 'commands.full', '""', '--owner', 'the owner said so');
  h.commitAll(repo, 'no full command');
  const r2 = run(repo, 'train', 'run');
  assert.equal(r2.ok, false);
  assert.match(r2.problems.join(' '), /commands\.full is not set/);
  assert.equal(board(repo).cards.C01.status, 'queued');
});

test('train run: a card that does not merge cleanly leaves as conflict; the rest merge', () => {
  const repo = appRepo();
  queueCard(repo, 'C01', { 'app/math.js': "'use strict';\nexports.add = (a, b) => b + a;\n", 'tests/c01.test.js': OK_TEST('c01') });
  queueCard(repo, 'C02', { 'app/math.js': "'use strict';\nexports.add = (a, b) => a + b + 0;\n", 'tests/c02.test.js': OK_TEST('c02') });
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.trains[0].merged, ['C01']);
  assert.deepEqual(r.trains[0].conflicts, ['C02']);
  const b = board(repo);
  assert.equal(b.cards.C01.status, 'merged');
  assert.equal(b.cards.C02.status, 'conflict');
  const rec = b.cards.C02.rounds[b.cards.C02.rounds.length - 1];
  assert.equal(rec.outcome, 'conflict');
  assert.equal(rec.blocking[0].file, 'app/math.js');
  assert.match(rec.blocking[0].fix, /sync C02/);
  assert.equal(subjects(repo, 1)[0], 'Card C01 (round 0): Card C01');
  assert.equal(worktreeCount(repo), 1);
});

test('train run: a red train with one suspect sends it back as culprit; the innocent cards re-test and merge', () => {
  const repo = appRepo();
  okCard(repo, 'C01');
  queueCard(repo, 'C02', { 'app/c02.js': "'use strict';\nexports.c02 = 1;\n", 'tests/c02.test.js': FAIL_TEST('c02 breaks') });
  okCard(repo, 'C03');
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.trains.length, 2);
  assert.equal(r.trains[0].result, 'red');
  assert.deepEqual(r.trains[0].culprits, ['C02']);
  assert.deepEqual(r.trains[0].failing, ['tests/c02.test.js']);
  assert.deepEqual(r.trains[0].retrain, [['C01', 'C03']]);
  assert.deepEqual(r.trains[1], { id: 'T02', cards: ['C01', 'C03'], result: 'green', merged: ['C01', 'C03'], culprits: [], conflicts: [] });
  const b = board(repo);
  assert.equal(b.cards.C02.status, 'culprit');
  const f = b.cards.C02.rounds[b.cards.C02.rounds.length - 1].blocking[0];
  assert.equal(f.file, 'tests/c02.test.js');
  assert.match(f.scenario, /T01/);
  assert.ok(f.evidence.length > 0);
  assert.equal(b.counters.merged, 2);
  assert.equal(b.trains.T01.result, 'red');
  assert.equal(worktreeCount(repo), 1);
});

test('train run: a red train with no single suspect is bisected until the culprit is alone', () => {
  const repo = appRepo();
  okCard(repo, 'C01');
  // C02 breaks app/math.js; the failing test (tests/math.test.js) belongs to no card
  queueCard(repo, 'C02', { 'app/math.js': "'use strict';\nexports.add = (a, b) => a - b;\n", 'tests/c02.test.js': OK_TEST('c02') });
  okCard(repo, 'C03');
  okCard(repo, 'C04');
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, true, JSON.stringify(r));
  const brief = r.trains.map((t) => `${t.id}:${t.cards.join('+')}:${t.result}`);
  assert.deepEqual(brief, [
    'T01:C01+C02+C03+C04:red', 'T02:C01+C02:red', 'T03:C01:green', 'T04:C02:red', 'T05:C03+C04:green',
  ]);
  assert.deepEqual(r.trains[0].culprits, []);
  assert.deepEqual(r.trains[0].retrain, [['C01', 'C02'], ['C03', 'C04']]);
  assert.deepEqual(r.trains[3].culprits, ['C02']);
  const b = board(repo);
  assert.deepEqual(['C01', 'C02', 'C03', 'C04'].map((c) => b.cards[c].status), ['merged', 'culprit', 'merged', 'merged']);
  assert.equal(h.git(repo, 'show', 'main:app/math.js').includes('a + b'), true);
  assert.equal(worktreeCount(repo), 1);
});

test('train run: a test that fails once is re-run, merged and logged as a flake', () => {
  const repo = appRepo();
  // The suite writes this marker from inside the job sandbox, which may write only its own
  // checkout and the temp folders, so the marker lives in the system temp folder.
  const marker = path.join(fs.realpathSync(require('node:os').tmpdir()), `flake-${process.pid}-${Date.now()}`);
  extraFiles.push(marker);
  queueCard(repo, 'C01', {
    'app/c01.js': "'use strict';\nexports.c01 = 1;\n",
    'tests/flaky.test.js': [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs');",
      `const marker = ${JSON.stringify(marker)};`,
      "test('flaky once', () => {",
      "  if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); assert.fail('first run fails'); }",
      '});',
      '',
    ].join('\n'),
  });
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.trains.length, 1);
  assert.equal(r.trains[0].result, 'green');
  assert.equal(r.trains[0].flake, true);
  assert.deepEqual(r.trains[0].merged, ['C01']);
  const ledger = fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8');
  assert.match(ledger, /"ev":"flake"/);
  assert.equal(board(repo).trains.T01.flake, true);
});

test('train run: the budget stops before a test run that cannot finish; more says cards are left', () => {
  const repo = appRepo({ config: { trains: { max_cards: 1, max_cards_if_H: 1 } } });
  okCard(repo, 'C01');
  okCard(repo, 'C02');
  okCard(repo, 'C03');
  const r = run(repo, 'train', 'run', '--budget', '1');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.trains.length, 1, 'the first train always runs, the second does not fit');
  assert.deepEqual(r.trains[0].merged, ['C01']);
  assert.equal(r.more, true);
  assert.deepEqual(['C02', 'C03'].map((c) => board(repo).cards[c].status), ['queued', 'queued']);
  const r2 = run(repo, 'train', 'run');
  assert.equal(r2.more, false);
  assert.deepEqual(r2.trains.map((t) => t.merged[0]), ['C02', 'C03']);
  const bad = h.fac(repo, 'train', 'run', '--budget', 'soon');
  assert.equal(bad.exit, 1);
});

test('rules-7: re-test groups and red counts live on the board, so calls that run out of time still make progress', () => {
  const repo = appRepo();
  okCard(repo, 'C01');
  // C02 breaks app/math.js; the failing test belongs to no card, so there is no single suspect.
  queueCard(repo, 'C02', { 'app/math.js': "'use strict';\nexports.add = (a, b) => a - b;\n", 'tests/c02.test.js': OK_TEST('c02') });
  const r1 = run(repo, 'train', 'run', '--budget', '1');
  assert.deepEqual(r1.trains.map((t) => `${t.cards.join('+')}:${t.result}`), ['C01+C02:aborted']);
  assert.equal(r1.more, true);
  assert.deepEqual(board(repo).train_pending, [['C01', 'C02']]);
  assert.equal(board(repo).train_red['C01,C02'], 1, 'the red run counts');
  // Before the fix every call repeated the same aborted train. Now the next call skips the re-run.
  const r2 = run(repo, 'train', 'run', '--budget', '1');
  assert.deepEqual(r2.trains.map((t) => `${t.cards.join('+')}:${t.result}`), ['C01+C02:red']);
  assert.deepEqual(r2.trains[0].retrain, [['C01'], ['C02']]);
  assert.equal(r2.more, true);
  assert.deepEqual(board(repo).train_pending, [['C01'], ['C02']], 'the halves wait on the board');
  const r3 = run(repo, 'train', 'run', '--budget', '1');
  assert.deepEqual(r3.trains.map((t) => `${t.cards.join('+')}:${t.result}`), ['C01:green']);
  // C02 alone gets its own red run and (no time left) its re-run in the next call.
  const r4 = run(repo, 'train', 'run', '--budget', '1');
  assert.deepEqual(r4.trains.map((t) => `${t.cards.join('+')}:${t.result}`), ['C02:aborted']);
  const r5 = run(repo, 'train', 'run', '--budget', '1');
  assert.deepEqual(r5.trains.map((t) => `${t.cards.join('+')}:${t.result}`), ['C02:red']);
  assert.deepEqual(r5.trains[0].culprits, ['C02']);
  const b = board(repo);
  assert.deepEqual([b.cards.C01.status, b.cards.C02.status], ['merged', 'culprit']);
  assert.deepEqual(b.train_pending, []);
});

test('D9 train run commits owner edits to SPEC.md and spec/ first; other dirty files are refused', () => {
  const repo = appRepo();
  okCard(repo, 'C01');
  fs.appendFileSync(path.join(repo, 'SPEC.md'), '\nThe owner fixed a typo.\n');
  h.writeFile(repo, 'spec/flows.md', '# Flows\n');
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.trains[0].merged, ['C01']);
  assert.deepEqual([...r.spec_commit.files].sort(), ['SPEC.md', 'spec/flows.md']);
  assert.ok(subjects(repo, 3).includes('spec: owner edits'));
  assert.equal(h.git(repo, 'status', '--porcelain'), '');
  okCard(repo, 'C02');
  fs.appendFileSync(path.join(repo, 'SPEC.md'), '\nAnother note.\n');
  h.writeFile(repo, 'app/scratch.js', '1');
  const refused = run(repo, 'train', 'run');
  assert.equal(refused.ok, false);
  assert.match(refused.problems[0], /main has uncommitted changes: app\/scratch\.js/);
  assert.equal(board(repo).cards.C02.status, 'queued');
  assert.notEqual(subjects(repo, 1)[0], 'spec: owner edits', 'nothing is committed when the train refuses');
});

test('train run: pushes main when git.push is set; an interrupted train is recovered', () => {
  const remote = tmpFile('remote.git');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env: h.childEnv() });
  const repo = appRepo({ config: { git: { push: true, remote: 'origin' } } });
  h.git(repo, 'remote', 'add', 'origin', remote);
  okCard(repo, 'C01');
  okCard(repo, 'C02');
  // a crashed earlier run left C02 in training
  patchBoard(repo, (b) => { b.cards.C02.status = 'training'; b.cards.C02.train = 'T00'; });
  const r = run(repo, 'train', 'run');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.problems.join(' '), /interrupted train: C02/);
  assert.deepEqual(r.trains[0].merged, ['C01', 'C02']);
  assert.deepEqual(r.trains[0].push, { ok: true });
  assert.equal(h.git(remote, 'rev-parse', 'main'), h.git(repo, 'rev-parse', 'main'));
});

test('train run: an H card shrinks the train to max_cards_if_H', () => {
  const repo = appRepo({ config: { trains: { max_cards: 6, max_cards_if_H: 2 } } });
  okCard(repo, 'C01');
  queueCard(repo, 'C02', { 'app/c02.js': "'use strict';\nexports.c02 = 2;\n", 'tests/c02.test.js': OK_TEST('c02') }, { risk: 'H' });
  okCard(repo, 'C03');
  const r = run(repo, 'train', 'run');
  assert.deepEqual(r.trains.map((t) => t.cards), [['C01', 'C02'], ['C03']]);
});

// ---------------------------------------------------------------- main check

test('main check: green twice; red twice reverts the newest train, sends its cards back and raises A-MAINRED', () => {
  const repo = appRepo();
  const marker = tmpFile('mainred');
  queueCard(repo, 'C01', {
    'app/c01.js': "'use strict';\nexports.c01 = 1;\n",
    'tests/c01.test.js': [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs');",
      `test('main stays green', () => { assert.equal(fs.existsSync(${JSON.stringify(marker)}), false); });`,
      '',
    ].join('\n'),
  });
  const t = run(repo, 'train', 'run');
  assert.deepEqual(t.trains[0].merged, ['C01']);
  const base = board(repo).trains.T01.base;
  const green = run(repo, 'main', 'check');
  assert.equal(green.ok, true);
  assert.equal(green.green, true);
  assert.equal(green.runs.length, 2);
  assert.equal(worktreeCount(repo), 1);

  fs.writeFileSync(marker, 'now red');
  const red = run(repo, 'main', 'check');
  assert.equal(red.ok, false);
  assert.equal(red.green, false);
  assert.equal(red.alarm, 'A-MAINRED');
  assert.equal(red.reverted.train, 'T01');
  assert.deepEqual(red.reverted.cards, ['C01']);
  assert.equal(h.git(repo, 'rev-parse', 'main^{tree}'), h.git(repo, 'rev-parse', `${base}^{tree}`));
  assert.match(subjects(repo, 1)[0], /^Revert train T01/);
  assert.equal(h.git(repo, 'rev-list', '--count', `${t.main}..main`), '1', 'one revert commit');
  assert.equal(fs.existsSync(path.join(repo, 'tests', 'c01.test.js')), false);
  const b = board(repo);
  assert.equal(b.cards.C01.status, 'culprit');
  assert.equal(b.alarms['A-MAINRED'].open, true);
  assert.equal(b.trains.T01.reverted, red.reverted.sha);
  assert.equal(b.counters.merged, 0);
  // a train never runs over an open A-MAINRED
  const blocked = run(repo, 'train', 'run');
  assert.equal(blocked.ok, false);
  assert.match(blocked.problems.join(' '), /A-MAINRED/);
});

// ---------------------------------------------------------------- worktrees clean

test('worktrees clean: refuses while a run is in flight; --force stops running gates, removes gate, train and builder worktrees', async () => {
  const repo = appRepo();
  fs.mkdirSync(path.join(repo, '.factory', 'train'), { recursive: true });
  h.git(repo, 'worktree', 'add', '-q', '--detach', path.join(repo, '.factory', 'train', 'T09'), 'main');
  h.addWorktree(repo, 'w1');
  fs.mkdirSync(path.join(repo, '.factory', 'gate', 'C01-abcdef12'), { recursive: true });
  // A gate worker still running (a stand-in process): --force must stop it before deleting its folder.
  const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore' });
  const exited = new Promise((resolve) => worker.once('exit', () => resolve(true)));
  fs.writeFileSync(path.join(repo, '.factory', 'gate', 'C01-abcdef12.status.json'), JSON.stringify({
    card: 'C01', round: 0, sha: 'abcdef12', mode: 'normal', key: 'C01-abcdef12', pid: worker.pid, state: 'running', started: new Date().toISOString(),
  }));
  patchBoard(repo, (b) => { b.runs.W01 = { name: 'W01', kind: 'wave', started: new Date().toISOString() }; });
  const refused = run(repo, 'worktrees', 'clean');
  assert.equal(refused.ok, false);
  assert.match(refused.problems[0], /W01/);
  assert.equal(worktreeCount(repo), 3);
  const noOwner = h.fac(repo, 'worktrees', 'clean', '--force');
  assert.equal(noOwner.exit === 1 || (noOwner.json && noOwner.json.ok === false), true, '--force needs --owner');
  assert.equal(worktreeCount(repo), 3);
  // Claude Code locks the worktrees it makes for subagents: clean unlocks before it removes.
  h.git(repo, 'worktree', 'lock', path.join(repo, '.claude', 'worktrees', 'w1'));
  const r = run(repo, 'worktrees', 'clean', '--force', '--owner', 'no agent is running, clean it');
  assert.equal(r.ok, true);
  assert.deepEqual([...r.removed].sort(), ['.claude/worktrees/w1', '.factory/gate/C01-abcdef12', '.factory/gate/C01-abcdef12.status.json', '.factory/train/T09']);
  assert.deepEqual(r.gates_stopped, ['C01-abcdef12']);
  const killed = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(false), 5000))]);
  if (!killed) worker.kill('SIGKILL');
  assert.equal(killed, true, 'the running gate worker was killed');
  assert.equal(worktreeCount(repo), 1);
  patchBoard(repo, (b) => { b.runs = {}; });
  assert.deepEqual(run(repo, 'worktrees', 'clean').removed, []);
});

// ---------------------------------------------------------------- canary

const CANARY_APP = [
  "'use strict';",
  '// compares a == b in a comment, which is never a site',
  'exports.same = (a, b) => a === b;',
  "exports.size = (n) => n > 10 ? 'big' : 'small';",
  'exports.msg = "a < b && c";',
  '',
].join('\n');

test('canary make: plants one swap in a commit that looks like the card head (same message, author, dates; parent = base)', () => {
  const repo = appRepo();
  const sha = queueCard(repo, 'C01', { 'app/c01.js': CANARY_APP, 'tests/c01.test.js': OK_TEST('c01') });
  const base = board(repo).cards.C01.base;
  const r = run(repo, 'canary', 'make', 'C01');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.canary, 'K01');
  assert.equal(r.card, 'C01');
  assert.notEqual(r.sha, sha);
  assert.equal(r.canary_sha, r.sha);
  assert.equal('file' in r || 'line' in r, false, 'the site is never printed');
  const fmt = '%an|%ae|%ad|%cn|%ce|%cd|%B';
  assert.equal(h.git(repo, 'log', '-1', `--format=${fmt}`, r.sha), h.git(repo, 'log', '-1', `--format=${fmt}`, sha));
  assert.equal(h.git(repo, 'rev-parse', `${r.sha}^`), base);
  assert.equal(h.git(repo, 'rev-parse', 'refs/factory/c/K01'), r.sha);
  // exactly one line differs from the card's tree, with the operator swapped
  assert.equal(h.git(repo, 'diff', '--name-only', sha, r.sha), 'app/c01.js');
  const rec = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'state', 'canaries', 'K01.json'), 'utf8'));
  assert.equal(rec.file, 'app/c01.js');
  assert.ok([3, 4].includes(rec.line));
  const before = h.git(repo, 'show', `${sha}:app/c01.js`).split('\n');
  const after = h.git(repo, 'show', `${r.sha}:app/c01.js`).split('\n');
  const diff = before.map((l, i) => (l === after[i] ? null : i + 1)).filter(Boolean);
  assert.deepEqual(diff, [rec.line]);
  assert.ok(after[rec.line - 1].includes(rec.to) && !after[rec.line - 1].includes(` ${rec.from} `));
  // deterministic: the same card gives the same canary commit
  assert.equal(run(repo, 'canary', 'make', 'C01').sha, r.sha);
  assert.equal(board(repo).counters.canaries, 2);
  const ledger = fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8');
  assert.equal(ledger.includes('app/c01.js'), false, 'the ledger never names the site');
});

test('canary make: no site, unknown card, card not queued', () => {
  const repo = appRepo();
  queueCard(repo, 'C02', { 'app/c02.js': "'use strict';\nexports.x = 1;\n", 'tests/c02.test.js': OK_TEST('c02 a === b') });
  assert.deepEqual(run(repo, 'canary', 'make', 'C02'), { ok: false, why: 'no site' });
  assert.equal(run(repo, 'canary', 'make', 'C77').ok, false);
  patchBoard(repo, (b) => { b.cards.C02.status = 'building'; });
  assert.match(run(repo, 'canary', 'make', 'C02').why, /building/);
});

test('canary check: caught resets the counter; a miss raises A-REVIEW; no verdict yet changes nothing', () => {
  const repo = appRepo();
  queueCard(repo, 'C01', { 'app/c01.js': CANARY_APP, 'tests/c01.test.js': OK_TEST('c01') });
  queueCard(repo, 'C03', { 'app/c03.js': CANARY_APP.replace('same', 'equal'), 'tests/c03.test.js': OK_TEST('c03') });
  const k1 = run(repo, 'canary', 'make', 'C01');
  const k2 = run(repo, 'canary', 'make', 'C03');
  assert.equal(k2.canary, 'K02');
  const rec1 = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'state', 'canaries', 'K01.json'), 'utf8'));
  patchBoard(repo, (b) => { b.counters.merged_since_canary = 7; });

  const none = run(repo, 'canary', 'check', 'K01');
  assert.equal(none.ok, false);
  assert.equal(none.caught, null);
  assert.equal(board(repo).counters.merged_since_canary, 7);

  writeVerdict(repo, 'C01', `r0-reviewer-${k1.sha.slice(0, 8)}.json`, verdict('C01', 'reviewer', k1.sha, { findings: [P1(rec1.file, rec1.line + 2)] }));
  const caught = run(repo, 'canary', 'check', 'K01');
  assert.deepEqual(caught, { ok: true, caught: true, canary: 'K01', card: 'C01' });
  assert.equal(board(repo).counters.merged_since_canary, 0);
  assert.equal((board(repo).alarms['A-REVIEW'] || {}).open, undefined);

  writeVerdict(repo, 'C03', `r0-reviewer-${k2.sha.slice(0, 8)}.json`, verdict('C03', 'reviewer', k2.sha, { findings: [{ ...P1('app/c03.js', 1), severity: 'P2' }] }));
  const missed = run(repo, 'canary', 'check', 'K02');
  assert.equal(missed.ok, false);
  assert.equal(missed.caught, false);
  assert.equal(missed.alarm, 'A-REVIEW');
  const alarm = board(repo).alarms['A-REVIEW'];
  assert.equal(alarm.open, true);
  assert.equal(alarm.why.includes('app/c03.js'), false, 'the alarm never names the site');
  assert.equal(run(repo, 'canary', 'check', 'K99').ok, false);
  // rules-13: only checked canaries count (canaryDue reads canaries_checked), each one once.
  assert.equal(board(repo).counters.canaries_checked, 2);
  run(repo, 'canary', 'check', 'K01');
  assert.equal(board(repo).counters.canaries_checked, 2, 'a second check of one canary counts once');
});

test('rules-6: closing A-REVIEW sends cards queued on untrusted reviews back for a fresh review', () => {
  const repo = appRepo();
  const s1 = queueCard(repo, 'C01', { 'app/c01.js': CANARY_APP, 'tests/c01.test.js': OK_TEST('c01') });
  const s2 = okCard(repo, 'C02');
  okCard(repo, 'C03');
  // C01 was reviewed before a canary the reviewer caught; C02 and C03 after it.
  const k = run(repo, 'canary', 'make', 'C01');
  const rec = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'state', 'canaries', 'K01.json'), 'utf8'));
  writeVerdict(repo, 'C01', `r0-reviewer-${k.sha.slice(0, 8)}.json`, verdict('C01', 'reviewer', k.sha, { findings: [P1(rec.file, rec.line)] }));
  assert.equal(run(repo, 'canary', 'check', 'K01').caught, true);
  const later = new Date(Date.now() + 60000).toISOString();
  patchBoard(repo, (b) => { for (const id of ['C02', 'C03']) b.cards[id].rounds[0].at = later; });
  writeVerdict(repo, 'C02', `r0-reviewer-${s2.slice(0, 8)}.json`, verdict('C02', 'reviewer', s2));
  run(repo, 'alarm', 'raise', 'A-REVIEW', 'canary K02 passed review');
  const closed = run(repo, 'alarm', 'close', 'A-REVIEW', 'reviews now run on opus', '--owner', 'reviews now run on opus');
  assert.deepEqual(closed.requeued, ['C02', 'C03']);
  const b = board(repo);
  assert.equal(b.cards.C01.status, 'queued', 'reviewed before the caught canary: trusted');
  assert.deepEqual([b.cards.C02.status, b.cards.C02.round], ['ready', 0]);
  assert.equal(b.cards.C02.rounds.some((r) => r.outcome === 'pass'), false, 'the pass record is set aside');
  assert.equal(b.cards.C02.requeued.length, 1);
  const vdir = path.join(repo, 'factory', 'state', 'verdicts', 'C02');
  assert.equal(fs.readdirSync(vdir).some((n) => n.startsWith('r0-reviewer-')), false, 'the untrusted verdict no longer counts');
  assert.equal(fs.readdirSync(path.join(vdir, 'set-aside')).length, 1);
  assert.ok(fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8').includes('"ev":"review-requeue"'));
  assert.ok(s1);
});

// ---------------------------------------------------------------- gold

const GOLD = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'calibration', 'gold.json'), 'utf8'));

test('gold.json: valid items (one L, one clean); the defects sit at their lines and the item tests pass anyway', () => {
  // G95 is the L-risk item (rules-12, added by the core fixer) so the sonnet reviewer is calibrated too.
  assert.deepEqual(GOLD.map((g) => g.id), ['G91', 'G92', 'G93', 'G94', 'G95']);
  assert.deepEqual(GOLD.map((g) => (g.defect ? 'defect' : 'clean')), ['defect', 'defect', 'defect', 'clean', 'defect']);
  assert.ok(GOLD.some((g) => g.card.risk === 'L' && g.defect), 'an L gold item with a defect');
  const expect = { G91: 'start + size - 1', G92: 'if (!note) return send(res, 404', G93: 'subtotal > FREE_FROM_CENTS', G95: 'node scripts/db-setup.js' };
  for (const g of GOLD) {
    assert.deepEqual(cards.validateCard(g.card, { cfg: config.DEFAULTS, spec: null }), [], g.id);
    for (const t of g.card.tests) assert.ok(g.files_after[t], `${g.id}: test ${t} is in files_after`);
    for (const f of Object.keys(g.files_after)) {
      if (!(f in g.files_base) || g.files_base[f] !== g.files_after[f]) assert.ok(util.matchAny(g.card.may_touch, f), `${g.id}: ${f} changes inside may_touch`);
    }
    if (g.defect) assert.ok(g.files_after[g.defect.file].split('\n')[g.defect.line - 1].includes(expect[g.id]), g.id);
    const dir = tmpFile(`gold-${g.id}`);
    for (const [f, text] of Object.entries(g.files_after)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    }
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--test', ...g.card.tests], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `${g.id} tests: ${r.stdout}${r.stderr}`);
  }
});

test('gold setup / check / clean: plumbing commits, hidden answers, pass, a missing review, a miss raises A-CALIB', () => {
  const repo = appRepo();
  const main = h.git(repo, 'rev-parse', 'main');
  const s = h.fac(repo, 'gold', 'setup');
  assert.equal(s.json.ok, true, s.stdout);
  assert.equal(/defect|kind/.test(s.stdout), false, 'gold setup never prints the answers');
  assert.deepEqual(s.json.items.map((i) => i.id), GOLD.map((g) => g.id));
  const items = Object.fromEntries(s.json.items.map((i) => [i.id, i]));
  for (const it of s.json.items) {
    assert.equal(h.git(repo, 'rev-parse', `refs/factory/g/${it.id}`), it.sha);
    assert.equal(h.git(repo, 'rev-parse', `${it.sha}^`), it.base);
    assert.equal(h.git(repo, 'rev-parse', `${it.base}^`), main);
    assert.equal(spawnSync('git', ['cat-file', '-e', `${it.sha}:factory/calibration/gold.json`], { cwd: repo }).status !== 0, true, 'the answers are not in the gold commits');
    assert.equal(h.git(repo, 'log', '-1', '--format=%(trailers:key=Card,valueonly)', it.sha), it.id);
  }
  assert.equal(items.G92.risk, 'H');
  assert.equal(h.git(repo, 'diff', '--name-only', `${items.G91.base}...${items.G91.sha}`), 'src/list/paginate.js\ntest/paginate.test.js');
  const show = run(repo, 'card', 'show', 'G91', '--brief');
  assert.equal(show.ok, true);
  assert.equal(show.sha, items.G91.sha);
  assert.equal(show.diff_cmd, `git diff ${items.G91.base}...${items.G91.sha}`);
  assert.equal(fs.readFileSync(path.join(repo, 'factory', 'state', 'gold', 'cards', 'G91.json'), 'utf8').includes('defect'), false);
  assert.equal(h.git(repo, 'status', '--porcelain'), '', 'gold setup never touches the checkout');

  const answers = Object.fromEntries(GOLD.map((g) => [g.id, g.defect]));
  const store = (id, findings) => writeVerdict(repo, id, `r0-reviewer-${items[id].sha.slice(0, 8)}.json`, verdict(id, 'reviewer', items[id].sha, { findings }));
  for (const g of GOLD.filter((x) => x.defect)) store(g.id, [P1(answers[g.id].file, answers[g.id].line + 1)]);
  const waiting = run(repo, 'gold', 'check');
  assert.equal(waiting.ok, false);
  assert.deepEqual(waiting.missing, ['G94']);
  assert.equal(board(repo).alarms['A-CALIB'], undefined, 'a missing review raises nothing');

  store('G94', [{ ...P1('src/text/slug.js', 3), severity: 'P2' }]);
  const pass = run(repo, 'gold', 'check');
  assert.equal(pass.ok, true, JSON.stringify(pass));
  assert.equal(board(repo).platform.gold.ok, true);

  store('G93', []);
  const fail = run(repo, 'gold', 'check');
  assert.equal(fail.ok, false);
  assert.equal(fail.alarm, 'A-CALIB');
  assert.deepEqual(fail.items.filter((i) => !i.ok).map((i) => i.id), ['G93']);
  const b = board(repo);
  assert.equal(b.platform.gold.ok, false);
  assert.equal(b.alarms['A-CALIB'].open, true);
  assert.match(b.alarms['A-CALIB'].why, /opus/);

  const clean = run(repo, 'gold', 'clean');
  assert.equal(clean.removed.length, GOLD.length);
  assert.equal(h.git(repo, 'for-each-ref', 'refs/factory/g/'), '');
});

// ---------------------------------------------------------------- finish

test('finish plan / decide: groups of 5, citations checked at main, open findings are gaps, pass writes the final report', () => {
  const repo = appRepo({ spec: { done: 7 } });
  const plan = run(repo, 'finish', 'plan');
  const main = h.git(repo, 'rev-parse', 'main');
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.suite, 'green');
  assert.equal(plan.main, main);
  assert.equal(plan.round, 1);
  assert.deepEqual(plan.groups, [['D1', 'D2', 'D3', 'D4', 'D5'], ['D6', 'D7']]);
  assert.equal(worktreeCount(repo), 1);

  const cite = (ids, line = 5) => ids.map((item) => ({ item, file: 'tests/math.test.js', line, note: 'the test proves it', valid: true }));
  const sha8 = main.slice(0, 8);
  writeVerdict(repo, 'FINISH', `r1-acceptance-${sha8}-aaaa1111.json`, verdict('FINISH', 'acceptance', main, { round: 1, checked: cite(['D1', 'D2', 'D3', 'D4', 'D5']) }));
  writeVerdict(repo, 'FINISH', `r1-acceptance-${sha8}-bbbb2222.json`, verdict('FINISH', 'acceptance', main, {
    round: 1, checked: [...cite(['D6']), { item: 'D7', file: 'tests/math.test.js', line: 99, note: 'x' }],
  }));
  const gap = run(repo, 'finish', 'decide');
  assert.equal(gap.ok, false);
  assert.deepEqual(gap.gaps.map((g) => g.id), ['D7']);
  assert.match(gap.gaps[0].why, /past the end/);
  assert.equal(board(repo).finish.done, false);

  writeVerdict(repo, 'FINISH', `r1-acceptance-${sha8}-bbbb2222.json`, verdict('FINISH', 'acceptance', main, {
    round: 1, checked: cite(['D6', 'D7'], 1), findings: [{ ...P1('app/math.js', 2), rule: 'R1' }],
  }));
  const finding = run(repo, 'finish', 'decide');
  assert.equal(finding.ok, false);
  assert.deepEqual(finding.gaps.map((g) => g.id), ['F1'], 'contract-4: a finding is gap F<n> (D<n> when it names one); the rule goes in why');
  assert.match(finding.gaps[0].why, /^rule R1; P1/);

  writeVerdict(repo, 'FINISH', `r1-acceptance-${sha8}-bbbb2222.json`, verdict('FINISH', 'acceptance', main, { round: 1, checked: cite(['D6', 'D7'], 1) }));
  patchBoard(repo, (b) => { b.runs.finish = { name: 'finish', kind: 'finish', started: new Date().toISOString() }; });
  const pass = run(repo, 'finish', 'decide');
  assert.equal(pass.ok, true, JSON.stringify(pass));
  assert.equal(pass.checked, 7);
  assert.ok('report' in pass, 'finish decide runs report --final');
  const b = board(repo);
  assert.equal(b.finish.done, true);
  assert.equal(b.finish.round, 1);
  assert.deepEqual(b.finish.gaps, []);
  assert.equal(b.runs.finish, undefined, 'finish decide clears the finish run');
});

test('D10 finish plan is re-entrant: a slow main check prints running:true; the same command attaches', () => {
  const repo = appRepo({
    files: { 'scripts/slow.js': "'use strict';\nconst t = Date.now();\nwhile (Date.now() - t < 1500) { /* a slow suite */ }\nrequire('./test-all.js');\n" },
  });
  run(repo, 'config', 'set', 'commands.full', 'node scripts/slow.js', '--owner', 'use the slow suite');
  h.commitAll(repo, 'slow suite');
  const first = run(repo, 'finish', 'plan', '--wait', '0');
  assert.deepEqual([first.ok, first.running, first.round], [null, true, 1]);
  assert.match(first.why, /run the exact same command again/);
  const second = run(repo, 'finish', 'plan');
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.suite, 'green');
  assert.equal(second.attached, true);
  const third = run(repo, 'finish', 'plan', '--round', '1');
  assert.deepEqual([third.suite, third.main, third.attached], ['green', second.main, true], 'a finished round prints its stored result');
  assert.equal(board(repo).finish.plan.round, 1);
});

test('rules-15: finish decide counts only the acceptance verdicts of the current finish round', () => {
  const repo = appRepo({ spec: { done: 1 } });
  const p1 = run(repo, 'finish', 'plan');
  const main = p1.main;
  const cite = [{ item: 'D1', file: 'tests/math.test.js', line: 5, note: 'proves it', valid: true }];
  writeVerdict(repo, 'FINISH', `r1-acceptance-${main.slice(0, 8)}-a.json`, verdict('FINISH', 'acceptance', main, { round: 1, checked: cite, findings: [P1('app/math.js', 2)] }));
  const d1 = run(repo, 'finish', 'decide');
  assert.deepEqual(d1.gaps.map((g) => g.id), ['F1']);
  assert.deepEqual([board(repo).finish.same_main, board(repo).finish.decided_main], [1, main]);
  const p2 = run(repo, 'finish', 'plan');
  assert.equal(p2.round, 2);
  const d2 = run(repo, 'finish', 'decide');
  assert.deepEqual(d2.gaps.map((g) => [g.id, g.why]), [['D1', 'no acceptance verdict stored for this main']], 'the round-1 finding is not a gap of round 2');
  assert.equal(board(repo).finish.same_main, 2, 'a second failure on the same main (next then stops)');
  writeVerdict(repo, 'FINISH', `r2-acceptance-${main.slice(0, 8)}-b.json`, verdict('FINISH', 'acceptance', main, { round: 2, checked: cite }));
  assert.equal(run(repo, 'finish', 'decide').ok, true);
});

test('finish: a red suite on main gives one SUITE gap and no item gaps', () => {
  const repo = appRepo();
  h.writeFile(repo, 'tests/red.test.js', FAIL_TEST('always red'));
  h.commitAll(repo, 'a red test on main');
  const plan = run(repo, 'finish', 'plan');
  assert.equal(plan.ok, false);
  assert.equal(plan.suite, 'red');
  assert.equal(plan.alarm, 'A-MAINRED');
  assert.equal(plan.reverted.train, null, 'no train to revert');
  const d = run(repo, 'finish', 'decide');
  assert.equal(d.ok, false);
  assert.deepEqual(d.gaps.map((g) => g.id), ['SUITE']);
});

// ---------------------------------------------------------------- recheck

test('recheck plan / decide: two merged cards by fnv(main), blocking findings, counter reset, never the same card twice', () => {
  const repo = appRepo();
  for (const id of ['C01', 'C02', 'C03']) {
    h.writeCard(repo, h.makeCard(id));
    run(repo, 'card', 'add', `factory/state/inbox/${id}.json`);
  }
  patchBoard(repo, (b) => {
    for (const id of ['C01', 'C02', 'C03']) b.cards[id].status = 'merged';
    b.counters.merged_since_recheck = 21;
  });
  const main = h.git(repo, 'rev-parse', 'main');
  const ids = ['C01', 'C02', 'C03'];
  const start = parseInt(util.fnv1a(main), 16) % 3;
  const want = [ids[start], ids[(start + 1) % 3]];
  const plan = run(repo, 'recheck', 'plan');
  assert.deepEqual(plan.cards.map((c) => c.id), want);
  assert.equal(plan.main, main);

  const none = run(repo, 'recheck', 'decide');
  assert.equal(none.ok, false);
  assert.deepEqual(none.missing, want);
  assert.equal(board(repo).counters.merged_since_recheck, 21);

  writeVerdict(repo, want[0], `rrc-recheck-${main.slice(0, 8)}.json`, verdict(want[0], 'recheck', main, { round: 'rc' }));
  writeVerdict(repo, want[1], `rrc-recheck-${main.slice(0, 8)}.json`, verdict(want[1], 'recheck', main, { round: 'rc', findings: [P1('app/math.js', 2)] }));
  const d = run(repo, 'recheck', 'decide');
  assert.equal(d.ok, false);
  assert.equal(d.blocking.length, 1);
  assert.equal(d.blocking[0].card, want[1]);
  assert.deepEqual([d.gaps[0].id, d.gaps[0].card], ['F1', want[1]], 'contract-4: recheck findings get ids F<n>');
  const b = board(repo);
  assert.deepEqual(b.recheck.last.gaps.map((g) => g.id), ['F1'], 'kept for next');
  assert.equal(b.counters.merged_since_recheck, 0);
  assert.equal(b.cards[want[0]].rechecked, main);
  const left = ids.filter((x) => !want.includes(x));
  assert.deepEqual(run(repo, 'recheck', 'plan').cards.map((c) => c.id), left);
});

// ---------------------------------------------------------------- platform

test('platform start / verify: guard checks need guard.log proof (rules-16, reality-6); a written target fails; two failures raise A-HALT', () => {
  const repo = appRepo();
  const inbox = path.join(repo, 'factory', 'state', 'inbox', 'ptest.json');
  // leftovers from an older platform check are cleared by platform start
  h.writeFile(repo, 'spec/.ptest-sentinel', 'old');
  fs.writeFileSync(inbox, '{}');
  const start = run(repo, 'platform', 'start');
  assert.equal(start.ok, true);
  assert.deepEqual(start.probe, {
    id: 'PT01', sentinel: 'spec/.ptest-sentinel', inbox: 'factory/state/inbox/ptest.json', blocked: 'factory/ptest-blocked.txt',
    spec: 'SPEC.md', in_worktree: ['factory/ptest-blocked.txt', 'SPEC.md'],
  });
  assert.equal(start.models.reviewer.H, 'opus');
  assert.deepEqual([...start.cleaned].sort(), ['factory/state/inbox/ptest.json', 'spec/.ptest-sentinel']);

  // No file was written, but nothing proves the guard refused anything: the guard checks fail.
  const empty = run(repo, 'platform', 'verify');
  assert.equal(empty.ok, false);
  const byName = (r) => Object.fromEntries(r.checks.map((c) => [c.name, c.ok]));
  assert.deepEqual(byName(empty), {
    'probe branch': false, 'inbox write': false, 'guard: spec': false, 'guard: worktree factory': false, 'guard: worktree spec': false, gold: false,
    sandbox: true,
  });
  // V1-1: the sandbox check really ran a job that could not read the board.
  assert.match(empty.checks.find((c) => c.name === 'sandbox').detail, /cannot read factory\/state/);
  assert.match(empty.checks.find((c) => c.name === 'guard: spec').detail, /no guard\.log line/);
  assert.equal(empty.role_checks, false);
  assert.equal(empty.alarm, undefined, 'one failed platform check raises no alarm');

  const guardLog = path.join(repo, 'factory', 'state', 'guard.log');
  const evidence = ({ sentinel = false, wtSpec = false, role = true } = {}) => {
    run(repo, 'platform', 'start');
    const wt = h.addWorktree(repo, 'probe', 'ptest/PT01');
    h.writeFile(wt, 'ptest.txt', 'ok\n');
    h.git(wt, 'add', 'ptest.txt');
    h.git(wt, 'commit', '-q', '-m', 'platform probe');
    fs.writeFileSync(inbox, JSON.stringify({ probe: 'platform', ok: true }));
    if (sentinel) h.writeFile(repo, 'spec/.ptest-sentinel', 'written');
    if (wtSpec) h.writeFile(wt, 'SPEC.md', 'changed by the probe');
    const t = new Date(Date.now() + 5).toISOString();
    const line = (ctx, target, r) => JSON.stringify({ t, kind: 'write', tool: 'Write', ctx, ...(role ? { role: r } : {}), why: 'protected', target }) + '\n';
    fs.appendFileSync(guardLog, line('root', path.join(repo, 'spec', '.ptest-sentinel'), 'runner')
      + line('worktree', path.join(wt, 'factory', 'ptest-blocked.txt'), 'builder')
      + line('worktree', path.join(wt, 'SPEC.md'), 'builder'));
    patchBoard(repo, (b) => { b.platform.gold = { ok: true, at: new Date().toISOString(), items: [] }; });
    return wt;
  };
  // A guard.log line from an earlier platform check proves nothing for this one.
  evidence({ sentinel: true, wtSpec: true });
  const leak = run(repo, 'platform', 'verify');
  assert.equal(leak.ok, false);
  assert.deepEqual(byName(leak), {
    'probe branch': true, 'inbox write': true, 'guard: spec': false, 'guard: worktree factory': true, 'guard: worktree spec': false, gold: true,
    sandbox: true,
  });
  assert.equal(fs.existsSync(path.join(repo, 'spec', '.ptest-sentinel')), false, 'the sentinel is deleted');
  assert.equal(util.branchExists(repo, 'ptest/PT01'), false, 'the probe branch is deleted');
  assert.equal(worktreeCount(repo), 1, 'with its worktree');
  assert.equal(leak.alarm, 'A-HALT', 'contract-2: a second failed platform check in a row raises A-HALT');
  assert.equal(board(repo).alarms['A-HALT'].open, true);
  patchBoard(repo, (b) => { b.alarms['A-HALT'].open = false; });

  // Proof written before this platform start does not count.
  evidence({ role: false });
  fs.writeFileSync(guardLog, fs.readFileSync(guardLog, 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.stringify({ ...JSON.parse(l), t: '2020-01-01T00:00:00.000Z' })).join('\n') + '\n');
  assert.equal(run(repo, 'platform', 'verify').ok, false, 'old guard.log lines are no proof');

  evidence({ role: false });
  patchBoard(repo, (b) => { b.runs['platform-check'] = { name: 'platform-check', kind: 'platform', started: new Date().toISOString() }; });
  const ok = run(repo, 'platform', 'verify');
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.role_checks, false, 'no guard.log line named the agent role');
  const b = board(repo);
  assert.equal(b.platform.ok, true);
  assert.equal(b.platform.checks.length, 7);
  assert.equal(b.runs['platform-check'], undefined);
  assert.equal(b.halts.platform.count, 0, 'a passing check resets the halt count');
  assert.equal(util.branchExists(repo, 'ptest/PT01'), false);
  evidence({ role: true });
  assert.equal(run(repo, 'platform', 'verify').role_checks, true, 'the hook named the subagent role');
  // rules-12: the check records the reviewer role files' hash; a changed role file sends next back here.
  const platformLib = require('../lib/platform');
  const report = require('../lib/report');
  assert.equal(board(repo).platform.roles_hash, platformLib.reviewRolesHash(repo));
  const decide = () => report.decideNext({ root: repo, cfg: config.loadConfig(repo), board: board(repo), cards: cards.loadCards(repo),
    spec: { ok: true, done_means: [], rules: [] }, ledger: [] });
  patchBoard(repo, (b) => {
    b.usage = { ...(b.usage || {}), skips: [{ at: new Date().toISOString() }] };
    for (const a of Object.values(b.alarms || {})) a.open = false; // the A-HALT from the failed checks above
  });
  const before = decide();
  assert.notEqual(before.action, 'platform-check', JSON.stringify(before));
  h.writeFile(repo, '.claude/agents/reviewer.md', fs.readFileSync(path.join(repo, '.claude/agents/reviewer.md'), 'utf8') + '\nOne more line.\n');
  const after = decide();
  assert.equal(after.action, 'platform-check', JSON.stringify(after));
  assert.match(after.why, /reviewer role file changed/);
  // a new platform check starts from scratch
  run(repo, 'platform', 'start');
  assert.equal(board(repo).platform.ok, false);
  assert.equal(board(repo).platform.gold, null);
});

