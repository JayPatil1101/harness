'use strict';
// Tests for the build side (begin, test, check, commit, sync, deps add), the re-entrant gate
// (normal and attack mode), verdict add, refute add and decide (the pure function and the command).
// Every repo is a small Node project: commands.test_files "node --test {files}", commands.full "node --test".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers');
const state = require('../lib/state');
const cards = require('../lib/cards');
const gate = require('../lib/gate');
const verdict = require('../lib/verdict');
const util = require('../lib/util');
const { decide } = require('../lib/decide');

test.after(() => h.cleanup());

// ---------------------------------------------------------------- fixtures

const MATH = "'use strict';\nexports.add = (a, b) => a + b;\n";
const MATH_TEST = [
  "'use strict';",
  "const test = require('node:test');",
  "const assert = require('node:assert/strict');",
  "const { add } = require('../app/math.js');",
  "test('add', () => { assert.equal(add(2, 3), 5); });",
  '',
].join('\n');

function code(name) {
  return `'use strict';\n// ${name}\nexports.${name} = (who) => 'hello ' + who;\n`;
}

function testFor(name, { slowMs = 0, marker = false, alwaysPasses = false } = {}) {
  return [
    "'use strict';",
    ...(marker ? ['// regression-guard: keeps existing behaviour'] : []),
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    alwaysPasses ? "test('math', () => { assert.equal(1 + 1, 2); });"
      : `test('${name}', async () => {`,
    ...(alwaysPasses ? [] : [
      ...(slowMs ? [`  await new Promise((r) => setTimeout(r, ${slowMs}));`] : []),
      `  const { ${name} } = require('../app/${name}.js');`,
      `  assert.equal(${name}('ann'), 'hello ann');`,
      '});',
    ]),
    '',
  ].join('\n');
}

/**
 * A test repo with a small Node project. A bare `node --test` is safe here because makeRepo
 * (like new-prototype.sh) leaves the factory's own tests out, and no workflow script name
 * matches node --test's default patterns; dryrun.test.js checks that this stays true.
 */
function nodeRepo(suite, config = {}) {
  return h.makeRepo({
    suite, spec: true,
    config: { commands: { test_files: 'node --test {files}', full: 'node --test' }, ...config },
    files: { 'app/math.js': MATH, 'tests/math.test.js': MATH_TEST },
  });
}

function cardFor(id, overrides = {}) {
  const low = id.toLowerCase();
  return h.makeCard(id, {
    gives: [`app/${low}.js exports ${low}(who) returning hello who`],
    tests: [`tests/${low}.test.js`],
    may_touch: [`app/${low}.js`, `tests/${low}.test.js`],
    rules: ['R1'],
    ...overrides,
  });
}

function addCard(repo, card) {
  const r = h.fac(repo, 'card', 'add', h.writeCard(repo, card));
  assert.equal(r.json && r.json.ok, true, `card add ${card.id}: ${r.stdout} ${r.stderr}`);
}

async function setStatus(repo, id, status) {
  await state.mutate(repo, (b) => { cards.setCardStatus(b, id, status); });
}

let wtCounter = 0;
/**
 * Simulates a builder: begin in a fresh worktree, write files, commit.
 * how: "fac" (commit through fac.js), "raw" (git commit with trailers), "raw-bare" (git commit without trailers).
 */
function build(repo, id, files, { round = 0, how = 'fac', wt = null, remove = [] } = {}) {
  const dir = wt || h.addWorktree(repo, `w${++wtCounter}`);
  const b = h.fac(dir, 'begin', id, '--round', String(round));
  assert.equal(b.json && b.json.ok, true, `begin ${id}: ${b.stdout}`);
  for (const [rel, text] of Object.entries(files)) h.writeFile(dir, rel, text);
  for (const rel of remove) fs.rmSync(path.join(dir, rel));
  if (how === 'fac') {
    const c = h.fac(dir, 'commit', id, '--round', String(round), '-m', `build ${id}`);
    assert.equal(c.json && c.json.ok, true, `commit ${id}: ${c.stdout}`);
    return { wt: dir, sha: c.json.sha };
  }
  h.git(dir, 'add', '-A');
  const msg = how === 'raw' ? `build ${id}\n\nCard: ${id}\nRound: ${round}` : `build ${id}`;
  h.git(dir, 'commit', '-q', '-m', msg);
  return { wt: dir, sha: h.git(dir, 'rev-parse', 'HEAD') };
}

function writeClaims(repo, id, claims) {
  const rel = `factory/state/inbox/claims-${id}.json`;
  h.writeFile(repo, rel, JSON.stringify(claims));
  return rel;
}

const okClaims = (id) => [{ cmd: `node factory/fac.js check ${id}`, exit: 0 }, { cmd: `node factory/fac.js test ${id}`, exit: 0 }];

function runGate(repo, id, sha, ...extra) {
  const round = extra.includes('--round') ? [] : ['--round', '0'];
  return h.fac(repo, 'gate', id, ...round, '--sha', sha, ...extra, { timeoutS: 300 });
}

function gateAsync(repo, id, sha, ...extra) {
  return h.facAsync(repo, 'gate', id, '--round', '0', '--sha', sha, '--wait', '200', ...extra);
}

const step = (ev, name) => (ev.steps || []).find((s) => s.name === name);
const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const board = (repo) => readJSON(path.join(repo, 'factory', 'state', 'board.json'));

function noGateWorktrees(repo) {
  const list = h.git(repo, 'worktree', 'list', '--porcelain');
  assert.ok(!list.includes('/.factory/gate/'), `a gate worktree is still registered:\n${list}`);
  const dir = path.join(repo, '.factory', 'gate');
  const leftovers = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isDirectory()) : [];
  assert.deepEqual(leftovers, [], 'no gate worktree folders are left');
}

function writeVerdict(repo, name, v) {
  const rel = `factory/state/inbox/${name}.json`;
  h.writeFile(repo, rel, JSON.stringify(v));
  return rel;
}

function verdictAdd(repo, file, id, round, role, sha) {
  return h.fac(repo, 'verdict', 'add', file, '--card', id, '--round', String(round), '--role', role, '--sha', sha).json;
}

// A reviewer verdict that checks every item of a cardFor() card with valid citations.
function goodVerdict(id) {
  const low = id.toLowerCase();
  return {
    spec: 'MEETS', quality: 'OK',
    checked: [
      { item: 'G1', file: `app/${low}.js`, line: 3, note: 'returns hello plus the name' },
      { item: 'T1', file: `tests/${low}.test.js`, line: 6, note: 'asserts the greeting' },
      { item: 'R1', file: `app/${low}.js`, line: 3, note: 'no outside calls' },
    ],
    findings: [], not_run: [],
  };
}

// ---------------------------------------------------------------- builder flow and a gate pass

test('builder flow in a real worktree, then a gate pass, a verdict and decide pass', async () => {
  const repo = nodeRepo('gate-pass');
  addCard(repo, cardFor('C01'));
  await setStatus(repo, 'C01', 'building');
  const mainSha = h.git(repo, 'rev-parse', 'main');

  // begin refuses in the main checkout
  const inMain = h.fac(repo, 'begin', 'C01', '--round', '0');
  assert.equal(inMain.exit, 0);
  assert.equal(inMain.json.ok, false);
  assert.match(inMain.json.problems[0], /not in the main checkout/);

  const wt = h.addWorktree(repo, 'builder1');
  const b = h.fac(wt, 'begin', 'C01', '--round', '0').json;
  assert.equal(b.ok, true);
  assert.equal(b.branch, 'card/C01');
  assert.equal(b.head, mainSha);
  assert.equal(b.base, mainSha);
  assert.equal(b.existing, null);
  assert.equal(board(repo).cards.C01.branch, 'card/C01');

  // no test file yet
  const t0 = h.fac(wt, 'test', 'C01').json;
  assert.equal(t0.ok, false);
  assert.match(t0.problems[0], /none of the card's test files exist/);

  h.writeFile(wt, 'app/c01.js', code('c01'));
  h.writeFile(wt, 'tests/c01.test.js', testFor('c01'));
  const t1 = h.fac(wt, 'test', 'C01').json;
  assert.equal(t1.ok, true, JSON.stringify(t1));
  assert.equal(t1.exit, 0);
  const tf = h.fac(wt, 'test', '--files', 'tests/c01.test.js', 'tests/math.test.js').json;
  assert.equal(tf.ok, true);
  const full = h.fac(wt, 'test', '--full').json;
  assert.equal(full.ok, true);
  assert.ok(typeof full.tail === 'string' && full.tail.split('\n').length <= 40);

  // a file outside may_touch fails check and is refused by commit
  h.writeFile(wt, 'app/other.js', 'module.exports = 1;\n');
  const badCheck = h.fac(wt, 'check', 'C01').json;
  assert.equal(badCheck.ok, false);
  assert.equal(step(badCheck, 'scope').ok, false);
  assert.match(step(badCheck, 'scope').detail, /app\/other\.js/);
  const refused = h.fac(wt, 'commit', 'C01', '--round', '0', '-m', 'add c01').json;
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.outside, ['app/other.js']);
  assert.equal(h.git(wt, 'rev-parse', 'HEAD'), mainSha, 'nothing was committed');
  fs.rmSync(path.join(wt, 'app/other.js'));

  const chk = h.fac(wt, 'check', 'C01').json;
  assert.equal(chk.ok, true, JSON.stringify(chk));
  assert.deepEqual(chk.steps.map((s) => s.name), ['scope', 'size', 'secrets', 'tests-exist', 'card-tests', 'full']);
  const stamp = readJSON(path.join(wt, '.factory-check'));
  assert.equal(stamp.ok, true);

  const c = h.fac(wt, 'commit', 'C01', '--round', '0', '-m', 'add c01 greeting').json;
  assert.equal(c.ok, true);
  assert.deepEqual(c.files.sort(), ['app/c01.js', 'tests/c01.test.js']);
  const msg = h.git(wt, 'log', '-1', '--format=%B');
  assert.match(msg, /^add c01 greeting\n\nCard: C01\nRound: 0/);
  // committing again with nothing new reports the same commit
  const again = h.fac(wt, 'commit', 'C01', '--round', '0', '-m', 'again').json;
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.equal(again.sha, c.sha);

  // begin again: the round is already committed and checked (the check ran on the same tree)
  const b2 = h.fac(wt, 'begin', 'C01', '--round', '0').json;
  assert.deepEqual(b2.existing, { round: 0, check_ok: true });
  // a restarted builder in a new worktree takes the branch over from the old, clean worktree
  const wt2 = h.addWorktree(repo, 'builder2');
  const b3 = h.fac(wt2, 'begin', 'C01', '--round', '0').json;
  assert.equal(b3.ok, true, JSON.stringify(b3));
  assert.equal(b3.head, c.sha);
  assert.deepEqual(b3.existing, { round: 0, check_ok: false });

  const claims = writeClaims(repo, 'C01', okClaims('C01'));
  const gr = runGate(repo, 'C01', c.sha, '--claims', claims, '--wait', '200');
  assert.ok(gr.stdout.length < 4096, `gate output is ${gr.stdout.length} bytes`);
  const g = gr.json;
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(g.running, false);
  assert.equal(g.mode, 'normal');
  assert.equal(g.base, mainSha);
  assert.deepEqual(g.steps.map((s) => s.name),
    ['branch', 'scope', 'size', 'trailers', 'secrets', 'deps', 'tests-exist', 'card-tests', 'full', 'claims', 'fails-on-main']);
  assert.ok(g.steps.every((s) => s.ok));
  assert.match(step(g, 'fails-on-main').detail, /fail on main as they should/);
  const evFile = path.join(repo, 'factory', 'state', 'evidence', 'C01', `r0-${c.sha.slice(0, 8)}.json`);
  assert.ok(fs.existsSync(evFile));
  assert.equal(g.evidence, `factory/state/evidence/C01/r0-${c.sha.slice(0, 8)}.json`);
  assert.ok(readJSON(evFile).lines.length <= 30);
  noGateWorktrees(repo);
  const rec = board(repo).cards.C01.rounds.find((r) => r.round === 0);
  assert.equal(rec.gate_ok, true);
  assert.equal(rec.sha, c.sha);
  // D3: the gate passed, so the claims file it read is gone from the inbox (a new attempt can Write it)
  assert.equal(fs.existsSync(path.join(repo, claims)), false, 'a passed gate deletes its inbox claims file');
  assert.deepEqual(g.regression_guard, []);

  // contract-6: a restarted builder in yet another fresh worktree (no check stamp there) learns from
  // the factory state that this round's head already passed the gate
  const wt3 = h.addWorktree(repo, 'builder3');
  assert.equal(fs.existsSync(path.join(wt3, '.factory-check')), false);
  const b4 = h.fac(wt3, 'begin', 'C01', '--round', '0').json;
  assert.equal(b4.ok, true, JSON.stringify(b4));
  assert.deepEqual(b4.existing, { round: 0, check_ok: true });

  // a finished result prints at once, without a new worker
  const ledgerBefore = fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"ev":"gate"')).length;
  const t = Date.now();
  const g2 = runGate(repo, 'C01', c.sha, '--claims', claims, '--wait', '5').json;
  assert.equal(g2.ok, true);
  assert.ok(Date.now() - t < 4000);
  const ledgerAfter = fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"ev":"gate"')).length;
  assert.equal(ledgerAfter, ledgerBefore);

  const vFile = writeVerdict(repo, 'v-c01', goodVerdict('C01'));
  const v = verdictAdd(repo, vFile, 'C01', 0, 'reviewer', c.sha);
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.verdict, 'pass');
  assert.equal(v.blocking, 0);
  assert.equal(v.stored, `factory/state/verdicts/C01/r0-reviewer-${c.sha.slice(0, 8)}.json`);
  assert.equal(fs.existsSync(path.join(repo, vFile)), false, 'verdict add deletes its inbox file on success');

  const d = h.fac(repo, 'decide', 'C01', '--round', '0').json;
  assert.equal(d.ok, true);
  assert.equal(d.outcome, 'pass', JSON.stringify(d));
  assert.equal(d.next_round, null);
  const entry = board(repo).cards.C01;
  assert.equal(entry.status, 'queued');
  assert.equal(entry.sha, c.sha);
  assert.equal(entry.rounds.find((r) => r.round === 0).outcome, 'pass');
});

// ---------------------------------------------------------------- copies of library/ and codebase/ files

test('size: an unchanged copy of a library/ or codebase/ file counts 0 lines in check and gate; a changed copy counts in full', async (t) => {
  // The kit's real pico.css, which is longer than the 1500-line card limit.
  const pico = path.join(h.TEMPLATE, '..', 'library', 'frontend', 'pico', 'pico.css');
  if (!fs.existsSync(pico)) { t.skip('the kit library is not next to this template'); return; }
  const css = fs.readFileSync(pico, 'utf8');
  assert.ok(css.split('\n').length > 1500, 'pico.css is longer than the card limit');
  const repo = nodeRepo('gate-copies');
  h.writeFile(repo, 'library/frontend/pico/pico.css', css);
  h.writeFile(repo, 'codebase/app/[id]/page.js', code('page')); // brackets, as in a Next.js route
  const mainSha = h.commitAll(repo, 'add the library and a codebase copy');
  const copyFiles = ['app/pico.css', 'app/page.js'];
  addCard(repo, cardFor('C01', { may_touch: ['app/c01.js', 'tests/c01.test.js', ...copyFiles] }));
  await setStatus(repo, 'C01', 'building');

  const wt = h.addWorktree(repo, 'copies1');
  assert.equal(h.fac(wt, 'begin', 'C01', '--round', '0').json.ok, true);
  h.writeFile(wt, 'app/c01.js', code('c01'));
  h.writeFile(wt, 'tests/c01.test.js', testFor('c01'));
  h.writeFile(wt, 'app/pico.css', css);
  h.writeFile(wt, 'app/page.js', code('page'));
  const chk = h.fac(wt, 'check', 'C01').json;
  assert.equal(chk.ok, true, JSON.stringify(chk));
  assert.match(step(chk, 'size').detail, /^\d{1,2} added lines; not counted: 2 unchanged copies of library\/ or codebase\/ files \(app\/page\.js, app\/pico\.css\)/);
  const c = h.fac(wt, 'commit', 'C01', '--round', '0', '-m', 'add c01 with the library styles').json;
  assert.equal(c.ok, true, JSON.stringify(c));
  const ns = util.numstat(repo, mainSha, c.sha);
  assert.deepEqual(ns.filter((f) => f.reference_copy).map((f) => [f.file, f.added]).sort(), [['app/page.js', 0], ['app/pico.css', 0]]);
  const claims = writeClaims(repo, 'C01', okClaims('C01'));
  const g = runGate(repo, 'C01', c.sha, '--claims', claims, '--wait', '200').json;
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(step(g, 'size').ok, true);
  assert.match(step(g, 'size').detail, /^\d{1,2} added lines; not counted: 2 unchanged copies/);
  noGateWorktrees(repo);

  // A copy with one changed line is the card's own file: all of its lines count.
  addCard(repo, cardFor('C02', { may_touch: ['app/c02.js', 'tests/c02.test.js', 'app/pico-edited.css'] }));
  await setStatus(repo, 'C02', 'building');
  const b = build(repo, 'C02', { 'app/c02.js': code('c02'), 'tests/c02.test.js': testFor('c02'), 'app/pico-edited.css': `${css}/* edited */\n` });
  const edited = util.numstat(repo, mainSha, b.sha).find((f) => f.file === 'app/pico-edited.css');
  assert.equal(edited.reference_copy, undefined);
  assert.ok(edited.added > 1500, `the edited copy counts ${edited.added} lines`);
  const chk2 = h.fac(b.wt, 'check', 'C02').json;
  assert.equal(chk2.ok, false);
  assert.equal(step(chk2, 'size').ok, false);
  assert.match(step(chk2, 'size').detail, /added lines \(limit 1500\): split the card$/);
});

// ---------------------------------------------------------------- gate failures

test('gate fails for scope, trailers, claims mismatch, missing claims, passes-on-main, secrets and undeclared deps', async () => {
  const repo = nodeRepo('gate-fail');
  const cs = {
    C02: cardFor('C02'),
    C03: cardFor('C03'),
    C04: cardFor('C04'),
    C05: cardFor('C05'),
    C06: cardFor('C06'),
    C07: cardFor('C07'),
    C08: cardFor('C08', { may_touch: ['app/c08.js', 'tests/c08.test.js', 'config/server.pem', 'config/.env'] }),
    C09: cardFor('C09', { may_touch: ['app/c09.js', 'tests/c09.test.js', 'package.json'] }),
    C10: cardFor('C10', { may_touch: ['app/c10.js', 'tests/c10.test.js', 'package.json'], deps: ['left-pad@1.3.0'] }),
  };
  for (const c of Object.values(cs)) { addCard(repo, c); await setStatus(repo, c.id, 'building'); }
  const std = (id) => ({ [`app/${id.toLowerCase()}.js`]: code(id.toLowerCase()), [`tests/${id.toLowerCase()}.test.js`]: testFor(id.toLowerCase()) });
  const pkg = JSON.stringify({ name: 'proto', version: '1.0.0', dependencies: { 'left-pad': '1.3.0' } }, null, 2);

  const shas = {
    C02: build(repo, 'C02', { ...std('C02'), 'app/math.js': MATH + '// touched\n' }, { how: 'raw' }).sha,
    C03: build(repo, 'C03', std('C03'), { how: 'raw-bare' }).sha,
    C04: build(repo, 'C04', std('C04')).sha,
    C05: build(repo, 'C05', std('C05')).sha,
    C06: build(repo, 'C06', { 'app/c06.js': code('c06'), 'tests/c06.test.js': testFor('c06', { alwaysPasses: true }) }).sha,
    C07: build(repo, 'C07', { 'app/c07.js': code('c07'), 'tests/c07.test.js': testFor('c07', { alwaysPasses: true, marker: true }) }).sha,
    C08: build(repo, 'C08', {
      ...std('C08'),
      'app/c08.js': code('c08') + `const awsKey = '${'AKIA' + 'ABCDEFGHIJKLMNOP'}';\n`,
      'config/.env': 'TOKEN=x\n', // git-ignored: never committed
      'config/server.pem': 'not really a key\n',
    }).sha,
    C09: build(repo, 'C09', { ...std('C09'), 'package.json': pkg }).sha,
    C10: build(repo, 'C10', { ...std('C10'), 'package.json': pkg }).sha,
  };

  // The gates run at the same time: separate workers and worktrees. C02 and C08 claim only
  // `test <id>`: their own check would fail (scope, secrets), so claiming it passed is a mismatch.
  const claimsFor = (id, list) => ['--claims', writeClaims(repo, id, list)];
  const runs = await Promise.all([
    gateAsync(repo, 'C02', shas.C02, ...claimsFor('C02', [{ cmd: 'node factory/fac.js test C02', exit: 0 }])),
    gateAsync(repo, 'C03', shas.C03, ...claimsFor('C03', okClaims('C03'))),
    gateAsync(repo, 'C04', shas.C04, ...claimsFor('C04', [{ cmd: 'node factory/fac.js test --full', exit: 1 }])),
    gateAsync(repo, 'C05', shas.C05),
    gateAsync(repo, 'C06', shas.C06, ...claimsFor('C06', okClaims('C06'))),
    gateAsync(repo, 'C07', shas.C07, ...claimsFor('C07', okClaims('C07'))),
    gateAsync(repo, 'C08', shas.C08, ...claimsFor('C08', [{ cmd: 'node factory/fac.js test C08', exit: 0 }])),
    gateAsync(repo, 'C09', shas.C09, ...claimsFor('C09', okClaims('C09'))),
    gateAsync(repo, 'C10', shas.C10, ...claimsFor('C10', okClaims('C10'))),
  ]);
  const ev = {};
  ['C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C09', 'C10'].forEach((id, i) => {
    assert.equal(runs[i].exit, 0, `${id}: ${runs[i].stdout} ${runs[i].stderr}`);
    ev[id] = runs[i].json;
    assert.equal(ev[id].running, false, `${id} finished: ${runs[i].stdout}`);
  });

  const failedSteps = (e) => e.steps.filter((s) => !s.ok).map((s) => s.name);
  assert.equal(ev.C02.ok, false);
  assert.deepEqual(failedSteps(ev.C02), ['scope']);
  assert.match(step(ev.C02, 'scope').detail, /outside may_touch: app\/math\.js/);

  assert.deepEqual(failedSteps(ev.C03), ['trailers']);
  assert.match(step(ev.C03, 'trailers').detail, /no Card: trailer, no Round: trailer/);

  assert.deepEqual(failedSteps(ev.C04), ['claims']);
  assert.match(step(ev.C04, 'claims').detail, /claim mismatch: test --full: claimed exit 1, re-run gave 0/);
  const alarm = board(repo).alarms['A-CLAIM'];
  assert.equal(alarm.open, true);
  assert.match(alarm.why, /C04/);

  assert.deepEqual(failedSteps(ev.C05), ['claims']);
  assert.equal(step(ev.C05, 'claims').detail, 'claims: none given');

  assert.deepEqual(failedSteps(ev.C06), ['fails-on-main']);
  assert.match(step(ev.C06, 'fails-on-main').detail, /already passes on main.*tests\/c06\.test\.js/);
  assert.ok(!/regression-guard/.test(step(ev.C06, 'fails-on-main').detail), 'the gate never tells a builder to add the marker');
  // safety-11 / D7 (changed behaviour: the marker used to skip the check): C07's card does not
  // allow regression-guard, so its marked test still runs on main and fails the step
  assert.deepEqual(failedSteps(ev.C07), ['fails-on-main']);
  assert.match(step(ev.C07, 'fails-on-main').detail, /already passes on main.*the card does not allow regression-guard: tests\/c07\.test\.js/);
  assert.deepEqual(ev.C07.regression_guard, []);
  // D3: a failed gate keeps its claims file in the inbox
  assert.ok(fs.existsSync(path.join(repo, 'factory/state/inbox/claims-C07.json')), 'a failed gate keeps its claims file');

  assert.deepEqual(failedSteps(ev.C08), ['secrets']);
  assert.match(step(ev.C08, 'secrets').detail, /config\/server\.pem is a key or \.env file/);
  assert.ok(!step(ev.C08, 'secrets').detail.includes('config/.env'), '.env is git-ignored, so it was never committed');
  assert.match(step(ev.C08, 'secrets').detail, /app\/c08\.js:4 matches a AWS access key pattern/);
  assert.ok(!JSON.stringify(ev.C08).includes('ABCDEFGHIJKLMNOP'), 'the secret value is never printed');

  assert.deepEqual(failedSteps(ev.C09), ['deps']);
  assert.match(step(ev.C09, 'deps').detail, /not in card deps: left-pad \(package\.json\)/);
  assert.equal(ev.C10.ok, true, JSON.stringify(ev.C10.steps));
  assert.match(step(ev.C10, 'deps').detail, /new: left-pad \(all in card deps\)/);
  noGateWorktrees(repo);

  // a failed gate gives fix with the failed steps as findings, and the next round on the board
  const d = h.fac(repo, 'decide', 'C02', '--round', '0').json;
  assert.equal(d.outcome, 'fix');
  assert.equal(d.next_round, 1);
  assert.equal(d.blocking[0].source, 'gate');
  assert.match(d.blocking[0].scenario, /^scope: outside may_touch/);
  assert.match(d.blocking[0].fix, /may_touch/);
  const e = board(repo).cards.C02;
  assert.equal(e.round, 1);
  assert.equal(e.status, 'building');
  assert.equal(e.rounds.find((r) => r.round === 0).gate_ok, false);
  const shown = h.fac(repo, 'card', 'show', 'C02', '--rounds').json;
  assert.equal(shown.rounds[0].outcome, 'fix');
  assert.match(shown.rounds[0].blocking[0].scenario, /scope/);
});

test('claims: only the four fac commands are re-runnable; exits come from the result', () => {
  const cfg = { commands: { lint: 'node lint.js', setup: '' } };
  assert.deepEqual(gate.parseClaim({ cmd: 'node factory/fac.js test C01', exit: 0 }, 'C01', cfg), { args: ['test', 'C01'], kind: 'test' });
  assert.deepEqual(gate.parseClaim({ cmd: 'node ./factory/fac.js test --full', exit: 0 }, 'C01', cfg).args, ['test', '--full']);
  assert.equal(gate.parseClaim({ cmd: 'node factory/fac.js check C01', exit: 0 }, 'C01', cfg).kind, 'check');
  assert.equal(gate.parseClaim({ cmd: 'node factory/fac.js run lint', exit: 0 }, 'C01', cfg).kind, 'run');
  assert.match(gate.parseClaim({ cmd: 'node factory/fac.js run setup', exit: 0 }, 'C01', cfg).error, /not re-runnable/);
  assert.match(gate.parseClaim({ cmd: 'node factory/fac.js test C02', exit: 0 }, 'C01', cfg).error, /not re-runnable/);
  assert.match(gate.parseClaim({ cmd: 'npm test', exit: 0 }, 'C01', cfg).error, /must start with node factory\/fac\.js/);
  assert.match(gate.parseClaim({ cmd: 'node factory/fac.js test C01; rm -rf x', exit: 0 }, 'C01', cfg).error, /shell/);
  assert.match(gate.parseClaim({ cmd: 'node factory/fac.js test C01', exit: '0' }, 'C01', cfg).error, /exit/);
  assert.equal(gate.claimExit('check', { exit: 0, stdout: '{"ok":false,"steps":[]}' }), 1);
  assert.equal(gate.claimExit('check', { exit: 0, stdout: '{"ok":true,"steps":[]}' }), 0);
  assert.equal(gate.claimExit('test', { exit: 0, stdout: '{"ok":false,"exit":3}' }), 3);
  assert.equal(gate.claimExit('test', { exit: 1, stdout: '' }), 1);
});

test('dependency manifests: names are read from each format', () => {
  const names = (f, t) => [...gate.parseDeps(f, t)].sort();
  assert.deepEqual(names('package.json', '{"dependencies":{"Express":"4"},"devDependencies":{"@a/b":"1"}}'), ['@a/b', 'express']);
  assert.equal(gate.parseDeps('package.json', '{bad'), null);
  assert.deepEqual(names('requirements-dev.txt', '# c\nFlask==3.0\n-r base.txt\nrequests>=2 ; python_version>"3"\n'), ['flask', 'requests']);
  assert.deepEqual(names('pyproject.toml', '[project]\nname = "x"\ndependencies = [\n  "httpx>=0.27",\n  "Pydantic_Core",\n]\n[tool.poetry.dependencies]\npython = "^3.11"\nrich = "13"\n'), ['httpx', 'pydantic-core', 'rich']);
  assert.deepEqual(names('go.mod', 'module m\nrequire (\n  github.com/a/b v1.0.0\n)\nrequire golang.org/x/text v0.3.0\n'), ['github.com/a/b', 'golang.org/x/text']);
  assert.deepEqual(names('Cargo.toml', '[package]\nname = "x"\n[dependencies]\nserde = "1"\n[dev-dependencies.tokio]\nversion = "1"\n'), ['serde', 'tokio']);
  assert.deepEqual(names('Gemfile', "source 'x'\ngem 'rails', '7'\n"), ['rails']);
  assert.ok(gate.depCovered(['pydantic_core'], 'pydantic-core'));
  assert.ok(gate.depCovered(['b'], 'github.com/a/b'));
  assert.ok(!gate.depCovered(['left-pad'], 'right-pad'));
});

// ---------------------------------------------------------------- attack mode

test('attack mode: attacker branch, only new test files, attack gate results, decide uses them', async () => {
  const repo = nodeRepo('gate-attack');
  const card = cardFor('C11', { risk: 'H', lenses: ['concurrency'] });
  addCard(repo, card);
  await setStatus(repo, 'C11', 'building');
  const { sha } = build(repo, 'C11', { 'app/c11.js': code('c11'), 'tests/c11.test.js': testFor('c11') });
  const g = runGate(repo, 'C11', sha, '--claims', writeClaims(repo, 'C11', okClaims('C11')), '--wait', '200').json;
  assert.equal(g.ok, true, JSON.stringify(g.steps));

  const atk = h.addWorktree(repo, 'attacker1');
  const b = h.fac(atk, 'begin', 'C11', '--round', '0', '--attack').json;
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.branch, 'atk/C11-r0');
  assert.equal(b.head, sha);
  assert.equal(b.base, sha);
  const held = [
    "'use strict';", "const test = require('node:test');", "const assert = require('node:assert/strict');",
    "const { c11 } = require('../app/c11.js');", "test('empty name', () => { assert.equal(c11(''), 'hello '); });", '',
  ].join('\n');
  const broke = held.replace("assert.equal(c11(''), 'hello ')", "assert.equal(c11(), 'hello stranger')");
  h.writeFile(atk, 'tests/c11.atk1.test.js', held);
  h.writeFile(atk, 'tests/c11.atk2.test.js', broke);
  h.writeFile(atk, 'app/c11.js', code('c11') + '// attacker edit\n');
  const refused = h.fac(atk, 'commit', 'C11', '--round', '0', '--attack', '-m', 'attack tests').json;
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.outside, ['app/c11.js']);
  h.git(atk, 'checkout', '--', 'app/c11.js');
  const tr = h.fac(atk, 'test', '--files', 'tests/c11.atk1.test.js', 'tests/c11.atk2.test.js').json;
  assert.equal(tr.ok, false);
  const c = h.fac(atk, 'commit', 'C11', '--round', '0', '--attack', '-m', 'attack tests').json;
  assert.equal(c.ok, true, JSON.stringify(c));

  const a = runGate(repo, 'C11', sha, '--attacks', 'atk/C11-r0', '--wait', '200').json;
  assert.equal(a.mode, 'attack');
  assert.equal(a.ok, false);
  assert.deepEqual(a.attacks.map((x) => [x.file, x.passes]).sort(), [['tests/c11.atk1.test.js', true], ['tests/c11.atk2.test.js', false]]);
  assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'evidence', 'C11', `r0-${sha.slice(0, 8)}.attacks.json`)));
  noGateWorktrees(repo);

  // the code did not hold up: decide gives fix with the failing attack test as a P0 finding
  verdictAdd(repo, writeVerdict(repo, 'v-c11', goodVerdict('C11')), 'C11', 0, 'reviewer', sha);
  const d = h.fac(repo, 'decide', 'C11', '--round', '0').json;
  assert.equal(d.outcome, 'fix', JSON.stringify(d));
  assert.ok(d.blocking.some((x) => x.source === 'attack' && x.severity === 'P0' && x.file === 'tests/c11.atk2.test.js'));

  // rules-4: an attack branch that adds no test file is no attack. The card's own head carries
  // Card/Round trailers for this round, yet commit --attack with nothing new is refused...
  const atkEmpty = h.addWorktree(repo, 'attacker-empty');
  assert.equal(h.fac(atkEmpty, 'begin', 'C11', '--round', '2', '--attack').json.ok, true);
  const empty = h.fac(atkEmpty, 'commit', 'C11', '--round', '2', '--attack', '-m', 'no tests').json;
  assert.equal(empty.ok, false, JSON.stringify(empty));
  assert.match(empty.problems[0], /at least one new test file/);
  // ...and the attack gate fails on such a branch; decide counts an empty attack run as no evidence
  const none = runGate(repo, 'C11', sha, '--attacks', 'atk/C11-r2', '--wait', '200').json;
  assert.equal(none.ok, false, JSON.stringify(none));
  assert.match(step(none, 'attacks').detail, /adds no test files/);
  assert.deepEqual(none.attacks, []);

  // round 1: the builder makes the code hold up against atk2
  const fixed = "'use strict';\n// c11\nexports.c11 = (who = 'stranger') => 'hello ' + who;\n";
  const r1 = build(repo, 'C11', { 'app/c11.js': fixed }, { round: 1, wt: h.addWorktree(repo, 'builder-c11-r1') }).sha;
  const g1 = runGate(repo, 'C11', r1, '--round', '1', '--claims', writeClaims(repo, 'C11', okClaims('C11')), '--wait', '200').json;
  assert.equal(g1.ok, true, JSON.stringify(g1.steps));
  // a second attacker reports two test files but commits only one of them
  const atk2 = h.addWorktree(repo, 'attacker2');
  const b2 = h.fac(atk2, 'begin', 'C11', '--round', '1', '--attack').json;
  assert.equal(b2.head, r1);
  h.writeFile(atk2, 'tests/c11.atk3.test.js', held);
  h.writeFile(atk2, 'checks/c11-extra.js', held); // outside test_globs: commit --attack refuses it
  assert.equal(h.fac(atk2, 'commit', 'C11', '--round', '1', '--attack', '-m', 'more attack tests').json.ok, false);
  fs.rmSync(path.join(atk2, 'checks'), { recursive: true });
  assert.equal(h.fac(atk2, 'commit', 'C11', '--round', '1', '--attack', '-m', 'more attack tests').json.ok, true);
  const again = h.fac(atk2, 'commit', 'C11', '--round', '1', '--attack', '-m', 'again').json;
  assert.deepEqual([again.ok, again.already], [true, true], 'a repeated attack commit with its tests already committed is fine');
  const runAtk = (...extra) => h.fac(repo, 'gate', 'C11', '--round', '1', '--sha', r1, '--attacks', 'atk/C11-r1', '--wait', '200', ...extra, { timeoutS: 300 }).json;
  const partial = runAtk('--expect', 'tests/c11.atk3.test.js,checks/c11-extra.js');
  assert.equal(partial.ok, false, JSON.stringify(partial));
  assert.equal(step(partial, 'expect').ok, false);
  assert.match(step(partial, 'expect').detail, /checks\/c11-extra\.js/);
  // every attack branch of the card runs at the new sha (the round-0 tests are not forgotten)
  const a2 = runAtk('--expect', 'tests/c11.atk3.test.js');
  assert.equal(a2.ok, true, JSON.stringify(a2));
  assert.deepEqual(a2.attacks.map((x) => [x.branch, x.file, x.passes]).sort(), [
    ['atk/C11-r0', 'tests/c11.atk1.test.js', true],
    ['atk/C11-r0', 'tests/c11.atk2.test.js', true],
    ['atk/C11-r1', 'tests/c11.atk3.test.js', true],
  ]);
  verdictAdd(repo, writeVerdict(repo, 'v-c11-r1', goodVerdict('C11')), 'C11', 1, 'reviewer', r1);
  const d2 = h.fac(repo, 'decide', 'C11', '--round', '1').json;
  assert.equal(d2.outcome, 'pass', JSON.stringify(d2));

  // at the round-0 sha the earlier attack still breaks the code, whichever branch is named
  const old = runGate(repo, 'C11', sha, '--attacks', 'atk/C11-r1', '--wait', '200').json;
  assert.equal(old.ok, false);
  assert.ok(old.attacks.some((x) => x.branch === 'atk/C11-r0' && x.file === 'tests/c11.atk2.test.js' && !x.passes));

  const missing = runGate(repo, 'C11', sha, '--attacks', 'atk/C11-r9', '--wait', '60').json;
  assert.equal(missing.ok, false);
  assert.match(step(missing, 'branch').detail, /does not exist/);
});

// ---------------------------------------------------------------- re-entrancy

test('re-entrant gate: --wait returns running, a second call attaches, a result prints at once, --stop kills the worker', async () => {
  const repo = nodeRepo('gate-reentry');
  addCard(repo, cardFor('C12'));
  addCard(repo, cardFor('C13'));
  await setStatus(repo, 'C12', 'building');
  await setStatus(repo, 'C13', 'building');
  const s12 = build(repo, 'C12', { 'app/c12.js': code('c12'), 'tests/c12.test.js': testFor('c12', { slowMs: 1200 }) }).sha;
  const s13 = build(repo, 'C13', { 'app/c13.js': code('c13'), 'tests/c13.test.js': testFor('c13', { slowMs: 20000 }) }).sha;
  const claims = writeClaims(repo, 'C12', okClaims('C12'));

  const first = runGate(repo, 'C12', s12, '--claims', claims, '--wait', '1').json;
  assert.deepEqual([first.running, first.ok, first.attached], [true, null, false]);
  const statusFile = gate.statusPath(repo, gate.gateKey('C12', s12, 'normal'));
  const pid = readJSON(statusFile).pid;
  const second = runGate(repo, 'C12', s12, '--claims', claims, '--wait', '200').json;
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(readJSON(statusFile).pid, pid, 'the second call attached to the same worker');
  const gateEvents = () => fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8')
    .split('\n').filter((l) => l.includes('"ev":"gate"') && l.includes('"card":"C12"')).length;
  assert.equal(gateEvents(), 1, 'exactly one worker ran');
  const t = Date.now();
  const third = runGate(repo, 'C12', s12, '--claims', claims, '--wait', '0').json;
  assert.equal(third.ok, true);
  assert.ok(Date.now() - t < 4000, 'a finished result prints at once');
  assert.equal(gateEvents(), 1);

  // --stop: kills the worker's whole tree, removes its worktree, marks it stopped
  const slow = runGate(repo, 'C13', s13, '--claims', writeClaims(repo, 'C13', okClaims('C13')), '--wait', '1').json;
  assert.equal(slow.running, true);
  const st13 = gate.statusPath(repo, gate.gateKey('C13', s13, 'normal'));
  const pid13 = readJSON(st13).pid;
  // wait until the slow test is running inside the gate worktree
  const until = Date.now() + 20000;
  while (Date.now() < until && !gate.descendants(pid13).length) await new Promise((r) => setTimeout(r, 100));
  const kids = gate.descendants(pid13);
  assert.ok(kids.length > 0, 'the worker started a test run');
  const stop = h.fac(repo, 'gate', 'C13', '--sha', s13, '--stop').json;
  assert.equal(stop.ok, true);
  assert.deepEqual(stop.stopped, ['normal']);
  const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
  assert.equal(alive(pid13), false, 'the worker is gone');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(kids.filter(alive), [], 'its test processes are gone too');
  assert.equal(readJSON(st13).state, 'stopped');
  noGateWorktrees(repo);
  const after = runGate(repo, 'C13', s13, '--wait', '1').json;
  assert.equal(after.running, true, 'a stopped gate starts fresh');
  assert.deepEqual(h.fac(repo, 'gate', 'C13', '--sha', s13, '--stop').json.stopped, ['normal']);
  assert.deepEqual(h.fac(repo, 'gate', 'C13', '--sha', s13, '--stop').json.stopped, [], 'nothing left to stop');
  noGateWorktrees(repo);
});

// ---------------------------------------------------------------- verdict add and refute add

async function reviewRepo(suite, cardOverrides = {}) {
  const repo = nodeRepo(suite);
  const card = cardFor('C20', cardOverrides);
  addCard(repo, card);
  await setStatus(repo, 'C20', 'building');
  const { sha } = build(repo, 'C20', { 'app/c20.js': code('c20'), 'tests/c20.test.js': testFor('c20') });
  return { repo, sha, card };
}

test('verdict add: citations checked at the sha, hedge filter, unknown items, problems for bad citations', async () => {
  const { repo, sha } = await reviewRepo('verdict');
  const add = (name, v, role = 'reviewer', round = 0, card = 'C20') => verdictAdd(repo, writeVerdict(repo, name, v), card, round, role, sha);

  const good = add('good', goodVerdict('C20'));
  assert.deepEqual([good.ok, good.verdict, good.unknown_items, good.blocking], [true, 'pass', [], 0]);

  // bad citations: problems come back, the verdict is stored with those items unknown
  const badV = goodVerdict('C20');
  badV.checked[0] = { item: 'G1', file: 'app/missing.js', line: 1, note: 'x' };
  badV.checked[1] = { item: 'T1', file: 'tests/c20.test.js', line: 999, note: 'x' };
  const bad = add('bad', badV);
  assert.equal(bad.ok, false);
  assert.equal(bad.verdict, 'unknown');
  assert.deepEqual(bad.unknown_items.sort(), ['G1', 'T1']);
  assert.match(bad.problems.join(' | '), /app\/missing\.js does not exist at/);
  assert.match(bad.problems.join(' | '), /line 999 is past the end of tests\/c20\.test\.js \(\d+ lines/);
  const stored = readJSON(path.join(repo, bad.stored));
  assert.deepEqual(stored.unknown_items.sort(), ['G1', 'T1']);
  assert.equal(stored.sha, sha);

  // hedge words: unknown without a citation, fine with one; hedged findings without a line are unknown
  const hedge = goodVerdict('C20');
  hedge.checked[0] = { item: 'G1', note: 'seems fine to me' };
  hedge.checked[1] = { item: 'T1', file: 'tests/c20.test.js', line: 6, note: 'probably covers it, see the assert' };
  hedge.findings = [{ severity: 'P1', scenario: 'this might break on empty input', evidence: '', fix: 'check it' }];
  const hv = add('hedge', hedge);
  assert.deepEqual(hv.unknown_items.sort(), ['F1', 'G1']);
  assert.equal(hv.verdict, 'unknown');
  assert.equal(hv.blocking, 1);
  assert.equal(hv.ok, true, 'no citation was wrong, so no problems');

  // a P1 with a citation is a definite fail
  const p1 = goodVerdict('C20');
  p1.findings = [{ severity: 'P1', file: 'app/c20.js', line: 3, scenario: 'an empty name gives "hello " with a trailing space', evidence: 'line 3', fix: 'trim' }];
  assert.equal(add('p1', p1).verdict, 'fail');

  // missing mandatory items are unknown; not_run items fail
  const partial = goodVerdict('C20');
  partial.checked = partial.checked.filter((c) => c.item !== 'R1');
  assert.deepEqual(add('partial', partial).unknown_items, ['R1']);
  const skipped = { ...partial, not_run: ['R1'] };
  const sk = add('skipped', skipped);
  assert.deepEqual([sk.verdict, sk.unknown_items], ['fail', []]);

  // shape errors store nothing
  const shapeBad = add('shape', { spec: 'YES', quality: 'OK', checked: [], findings: [] });
  assert.equal(shapeBad.ok, false);
  assert.equal(shapeBad.stored, null);
  assert.match(shapeBad.problems[0], /spec must be/);
  const tooMany = goodVerdict('C20');
  tooMany.findings = Array.from({ length: 9 }, () => ({ severity: 'P2', file: 'app/c20.js', line: 1, scenario: 'x' }));
  assert.match(add('many', tooMany).problems[0], /at most 8 findings/);

  // recheck uses round rc; acceptance groups on card FINISH are kept apart
  const rc = add('rc', goodVerdict('C20'), 'recheck', 'rc');
  assert.equal(rc.stored, `factory/state/verdicts/C20/rrc-recheck-${sha.slice(0, 8)}.json`);
  const acc1 = add('acc1', { spec: 'MEETS', quality: 'OK', checked: [{ item: 'D1', file: 'tests/c20.test.js', line: 6, note: 'proves D1' }], findings: [], not_run: [] }, 'acceptance', 1, 'FINISH');
  const acc2 = add('acc2', { spec: 'MEETS', quality: 'OK', checked: [{ item: 'D2', file: 'tests/math.test.js', line: 5, note: 'proves D2' }], findings: [], not_run: [] }, 'acceptance', 1, 'FINISH');
  assert.equal(acc1.verdict, 'pass');
  assert.notEqual(acc1.stored, acc2.stored);
  assert.equal(verdict.listVerdicts(repo, 'FINISH', { round: 1, role: 'acceptance', sha }).length, 2);
  assert.equal(verdictAdd(repo, writeVerdict(repo, 'x', goodVerdict('C20')), 'FINISH', 1, 'reviewer', sha).ok, false);
  assert.equal(verdictAdd(repo, writeVerdict(repo, 'y', goodVerdict('C20')), 'C20', 0, 'reviewer', 'deadbeef').ok, false);
  const usageErr = h.fac(repo, 'verdict', 'add', 'x.json', '--card', 'C20', '--round', '0', '--role', 'boss', '--sha', sha);
  assert.equal(usageErr.exit, 1);
});

test('refute add: a refutation counts only with a valid file:line at the sha', async () => {
  const { repo, sha } = await reviewRepo('refute', { risk: 'H', lenses: ['external'] });
  const none = h.fac(repo, 'refute', 'add', writeVerdict(repo, 'r0', []), '--card', 'C20', '--round', '0', '--sha', sha).json;
  assert.equal(none.ok, false);
  assert.match(none.problems[0], /no security verdict stored/);
  const sec = goodVerdict('C20');
  sec.findings = [
    { severity: 'P0', file: 'app/c20.js', line: 3, scenario: 'the name reaches a shell command', evidence: 'line 3', fix: 'escape it' },
    { severity: 'P2', file: 'app/c20.js', line: 1, scenario: 'minor', evidence: '', fix: '' },
  ];
  assert.equal(verdictAdd(repo, writeVerdict(repo, 'sec', sec), 'C20', 0, 'security', sha).blocking, 1);
  const refute = (entries) => h.fac(repo, 'refute', 'add', writeVerdict(repo, 'ref', entries), '--card', 'C20', '--round', '0', '--sha', sha).json;
  const badLine = refute([{ finding: 0, refuted: true, file: 'app/c20.js', line: 500, reason: 'only string concatenation' }]);
  assert.deepEqual([badLine.ok, badLine.refuted, badLine.kept], [false, 0, 1]);
  assert.match(badLine.problems[0], /needs a valid file:line/);
  const badIndex = refute([{ finding: 7, refuted: true, file: 'app/c20.js', line: 3, reason: 'x' }]);
  assert.equal(badIndex.ok, false);
  const ok = refute([{ finding: 0, refuted: true, file: 'app/c20.js', line: 3, reason: 'only string concatenation; no shell call exists' }]);
  assert.deepEqual([ok.ok, ok.refuted, ok.kept], [true, 1, 0]);
  assert.equal(ok.stored, `factory/state/refutes/C20/r0-${sha.slice(0, 8)}.json`);
});

// ---------------------------------------------------------------- decide (pure)

const CFG = { rounds: { max_fix: 2 } };
const EV_OK = { ok: true, steps: [{ name: 'full', ok: true }] };
const CARD = h.makeCard('C30', { gives: ['a', 'b'], tests: ['tests/c30.test.js'], rules: ['R1'] });

function stored(over = {}) {
  return {
    spec: 'MEETS', quality: 'OK', not_run: [], findings: [], unknown_items: [],
    checked: ['G1', 'G2', 'T1', 'R1'].map((item) => ({ item, file: 'app/c30.js', line: 1, note: '', valid: true })),
    ...over,
  };
}

test('decide: pass, gate failure, missing evidence and the round limit', () => {
  const pass = decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: { reviewer: stored() }, config: CFG });
  assert.deepEqual([pass.outcome, pass.blocking, pass.next_round], ['pass', [], null]);

  const failedGate = { ok: false, steps: [{ name: 'scope', ok: false, detail: 'outside may_touch: x.js' }, { name: 'full', ok: true }] };
  const fix = decide({ card: CARD, round: 0, evidence: failedGate, verdicts: {}, config: CFG });
  assert.deepEqual([fix.outcome, fix.next_round], ['fix', 1]);
  assert.equal(fix.blocking.length, 1);
  assert.equal(fix.blocking[0].scenario, 'scope: outside may_touch: x.js');
  const stuck = decide({ card: CARD, round: 2, evidence: failedGate, verdicts: {}, config: CFG });
  assert.deepEqual([stuck.outcome, stuck.next_round], ['stuck', null]);
  const stuck1 = decide({ card: CARD, round: 1, evidence: failedGate, verdicts: {}, config: { rounds: { max_fix: 1 } } });
  assert.equal(stuck1.outcome, 'stuck');
  assert.equal(decide({ card: CARD, round: 0, evidence: null, verdicts: {}, config: CFG }).outcome, 'fix');
});

test('decide: verdict rules (spec, quality, P0/P1 vs P2, not_run)', () => {
  const run = (v) => decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: { reviewer: v }, config: CFG });
  assert.equal(run(stored({ spec: 'MISSES' })).outcome, 'fix');
  assert.equal(run(stored({ quality: 'DEFECTS' })).outcome, 'fix');
  const p1 = run(stored({ quality: 'DEFECTS', findings: [{ severity: 'P1', file: 'app/c30.js', line: 2, scenario: 'crash on empty', fix: 'guard', valid: true }] }));
  assert.equal(p1.outcome, 'fix');
  assert.equal(p1.blocking.length, 1, 'the P1 explains the DEFECTS; no extra item');
  assert.deepEqual([p1.blocking[0].source, p1.blocking[0].severity, p1.blocking[0].line], ['reviewer', 'P1', 2]);
  assert.equal(run(stored({ findings: [{ severity: 'P2', file: 'app/c30.js', line: 2, scenario: 'naming', valid: true }] })).outcome, 'pass');
  const nr = run(stored({ not_run: ['G2'], checked: stored().checked.filter((c) => c.item !== 'G2') }));
  assert.equal(nr.outcome, 'fix');
  assert.match(nr.blocking[0].scenario, /item G2 was not checked/);
});

test('decide: unknown items ask again once, then become findings; missing verdicts too', () => {
  const unknownV = stored({ checked: stored().checked.map((c) => (c.item === 'G1' ? { ...c, valid: false } : c)), unknown_items: ['G1'] });
  const ask = decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: { reviewer: unknownV }, config: CFG });
  assert.equal(ask.outcome, 'ask-again');
  assert.deepEqual(ask.unknown, [{ role: 'reviewer', items: ['G1'] }]);
  assert.equal(ask.next_round, 0);
  const after = decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: { reviewer: unknownV }, config: CFG, asked_again: ['reviewer'] });
  assert.equal(after.outcome, 'fix');
  assert.match(after.blocking[0].scenario, /item G1 has no file and line/);
  // with a blocking finding already there, no reviewer is asked again
  const withP1 = { ...unknownV, findings: [{ severity: 'P1', file: 'app/c30.js', line: 1, scenario: 'bug', valid: true }] };
  assert.equal(decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: { reviewer: withP1 }, config: CFG }).outcome, 'fix');
  // a hedged finding without a line is unknown first, then it stands
  const hedged = stored({ findings: [{ severity: 'P0', scenario: 'this might leak', unknown: true, valid: false }], unknown_items: ['F1'] });
  const ask2 = decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: { reviewer: hedged }, config: CFG });
  assert.deepEqual([ask2.outcome, ask2.unknown[0].items], ['ask-again', ['F1']]);
  const after2 = decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: { reviewer: hedged }, config: CFG, asked_again: ['reviewer'] });
  assert.equal(after2.outcome, 'fix');
  assert.match(after2.blocking[0].scenario, /finding F1/);
  // a missing reviewer verdict: every mandatory item is unknown, then the round fails
  const miss = decide({ card: CARD, round: 0, evidence: EV_OK, verdicts: {}, config: CFG });
  assert.deepEqual([miss.outcome, miss.unknown[0].items], ['ask-again', ['G1', 'G2', 'T1', 'R1']]);
  const miss2 = decide({ card: CARD, round: 2, evidence: EV_OK, verdicts: {}, config: CFG, asked_again: ['reviewer'] });
  assert.equal(miss2.outcome, 'stuck');
  assert.match(miss2.blocking[0].scenario, /no reviewer verdict/);
});

test('decide: security cards need the security verdict; refuted findings are dropped', () => {
  const sec = { ...CARD, risk: 'H', lenses: ['external'] };
  const noSec = decide({ card: sec, round: 0, evidence: EV_OK, verdicts: { reviewer: stored() }, config: CFG });
  assert.equal(noSec.outcome, 'ask-again');
  assert.equal(noSec.unknown[0].role, 'security');
  const p0 = stored({ at: '2026-01-01T00:00:00.000Z', findings: [{ severity: 'P0', file: 'app/c30.js', line: 1, scenario: 'injection', valid: true }] });
  const base = { card: sec, round: 0, evidence: EV_OK, verdicts: { reviewer: stored(), security: p0 }, config: CFG };
  // Refutations are bound to the security verdict they answer (rules-10); the tests below bind them
  // with verdict_hash, as refute add stores it.
  const bound = (v, entries) => ({ verdict_hash: verdict.securityHash(v), entries });
  assert.equal(decide(base).outcome, 'fix');
  assert.equal(decide({ ...base, refutes: bound(p0, [{ finding: 0, refuted: true, file: 'app/c30.js', line: 1, valid: true }]) }).outcome, 'pass');
  assert.equal(decide({ ...base, refutes: bound(p0, [{ finding: 0, refuted: true, file: 'app/c30.js', line: 99, valid: false }]) }).outcome, 'fix');
  // As the role file says, the security reviewer marks DEFECTS (and MISSES for a broken rule) because of
  // its finding; once that finding is disproved with a cited line, those flags no longer block.
  const flaggedSec = { ...p0, spec: 'MISSES', quality: 'DEFECTS' };
  const flagged = { ...base, verdicts: { reviewer: stored(), security: flaggedSec } };
  const refuted0 = bound(flaggedSec, [{ finding: 0, refuted: true, file: 'app/c30.js', line: 1, valid: true }]);
  assert.equal(decide(flagged).outcome, 'fix');
  assert.equal(decide({ ...flagged, refutes: refuted0 }).outcome, 'pass');
  const twoSec = { ...flaggedSec, findings: [...p0.findings, { severity: 'P1', file: 'app/c30.js', line: 2, scenario: 'leak', valid: true }] };
  const two = { ...flagged, verdicts: { reviewer: stored(), security: twoSec } };
  const kept = decide({ ...two, refutes: bound(twoSec, refuted0.entries) });
  assert.deepEqual([kept.outcome, kept.blocking.map((b) => b.scenario)], ['fix', ['leak']], 'a finding left standing still blocks, with no extra flag item');
  // a refutation never drops a reviewer finding
  const both = { ...base, verdicts: { reviewer: p0, security: stored() }, refutes: bound(stored(), [{ finding: 0, refuted: true, valid: true }]) };
  assert.equal(decide(both).outcome, 'fix');
  // rules-10: refutations of an earlier security verdict (same round and sha, stored again with a
  // new P0 at the same index) or without a binding count for nothing
  const v2 = { ...p0, at: '2026-01-02T00:00:00.000Z', findings: [{ severity: 'P0', file: 'app/c30.js', line: 1, scenario: 'command injection through the name', valid: true }] };
  const stale = bound(p0, [{ finding: 0, refuted: true, file: 'app/c30.js', line: 1, valid: true }]);
  const second = decide({ ...base, verdicts: { reviewer: stored(), security: v2 }, refutes: stale });
  assert.deepEqual([second.outcome, second.blocking[0].scenario], ['fix', 'command injection through the name']);
  assert.equal(decide({ ...base, refutes: { entries: stale.entries } }).outcome, 'fix', 'an unbound refutation counts for nothing');
});

test('decide: attack cards need attack evidence where every attack test passed', () => {
  const atk = { ...CARD, risk: 'H', lenses: ['concurrency'] };
  const base = { card: atk, round: 0, evidence: EV_OK, verdicts: { reviewer: stored() }, config: CFG };
  const none = decide(base);
  assert.equal(none.outcome, 'fix');
  assert.match(none.blocking[0].scenario, /no attack run/);
  const broke = decide({ ...base, attacks: { ok: false, attacks: [{ file: 't/a.test.js', passes: false, exit: 1 }, { file: 't/b.test.js', passes: true, exit: 0 }] } });
  assert.equal(broke.outcome, 'fix');
  assert.deepEqual([broke.blocking[0].source, broke.blocking[0].severity, broke.blocking[0].file], ['attack', 'P0', 't/a.test.js']);
  assert.equal(decide({ ...base, attacks: { ok: true, attacks: [{ file: 't/b.test.js', passes: true, exit: 0 }] } }).outcome, 'pass');
  // rules-4: an attack run that ran no attack test is missing evidence, even when it says ok
  const emptyRun = decide({ ...base, attacks: { ok: true, attacks: [], steps: [] } });
  assert.equal(emptyRun.outcome, 'fix');
  assert.deepEqual([emptyRun.blocking[0].source, emptyRun.blocking[0].severity], ['attack', 'P0']);
  assert.match(emptyRun.blocking[0].scenario, /ran no attack tests/);
});

test('decide: regression-guard files are mandatory RG items; no fix text suggests the marker', () => {
  const ev = { ...EV_OK, regression_guard: ['tests/c30.test.js'] };
  assert.deepEqual(verdict.mandatoryItems(CARD, ev), ['G1', 'G2', 'T1', 'R1', 'RG1']);
  const noRg = decide({ card: CARD, round: 0, evidence: ev, verdicts: { reviewer: stored() }, config: CFG });
  assert.deepEqual([noRg.outcome, noRg.unknown], ['ask-again', [{ role: 'reviewer', items: ['RG1'] }]]);
  const stillNo = decide({ card: CARD, round: 0, evidence: ev, verdicts: { reviewer: stored() }, config: CFG, asked_again: ['reviewer'] });
  assert.equal(stillNo.outcome, 'fix');
  assert.match(stillNo.blocking[0].scenario, /RG1 \(a regression-guard test\) has no line on main/);
  const withRg = stored({ checked: [...stored().checked, { item: 'RG1', file: 'app/math.js', line: 2, note: 'main already adds', valid: true }] });
  assert.equal(decide({ card: CARD, round: 0, evidence: ev, verdicts: { reviewer: withRg }, config: CFG }).outcome, 'pass');
  for (const fix of Object.values(require('../lib/decide').STEP_FIX)) assert.ok(!/regression-guard/.test(fix), fix);
});

// ---------------------------------------------------------------- decide (command)

test('decide command: ask-again is recorded on the board, then findings; fix bumps the round; pass queues; stuck', async () => {
  const { repo, sha } = await reviewRepo('decide-cmd');
  const evDir = path.join(repo, 'factory', 'state', 'evidence', 'C20');
  // no evidence yet: decide refuses without changing anything
  const early = h.fac(repo, 'decide', 'C20', '--round', '0').json;
  assert.deepEqual([early.ok, early.outcome], [false, null]);
  assert.match(early.problems[0], /no gate evidence/);
  h.writeFile(evDir, `r0-${sha.slice(0, 8)}.json`, JSON.stringify({ card: 'C20', round: 0, sha, ok: true, steps: [] }));

  const hedge = goodVerdict('C20');
  hedge.checked[0] = { item: 'G1', note: 'looks fine' };
  verdictAdd(repo, writeVerdict(repo, 'h1', hedge), 'C20', 0, 'reviewer', sha);
  const d1 = h.fac(repo, 'decide', 'C20', '--round', '0').json;
  assert.equal(d1.outcome, 'ask-again', JSON.stringify(d1));
  assert.deepEqual(d1.unknown, [{ role: 'reviewer', items: ['G1'] }]);
  assert.deepEqual(board(repo).cards.C20.rounds.find((r) => r.round === 0).asked_again, ['reviewer']);
  // the re-asked reviewer still gives no line: the item becomes a finding and the round fails
  const d2 = h.fac(repo, 'decide', 'C20', '--round', '0').json;
  assert.equal(d2.outcome, 'fix');
  assert.equal(d2.next_round, 1);
  assert.match(d2.blocking[0].scenario, /G1/);
  assert.equal(board(repo).cards.C20.round, 1);
  assert.equal(board(repo).cards.C20.status, 'building');

  // round 1: a new commit, its gate evidence and a good verdict -> pass and queued
  const wt = h.addWorktree(repo, 'decide-r1');
  const r1 = build(repo, 'C20', { 'app/c20.js': code('c20') + '// tidy\n' }, { round: 1, wt });
  h.writeFile(evDir, `r1-${r1.sha.slice(0, 8)}.json`, JSON.stringify({ card: 'C20', round: 1, sha: r1.sha, ok: true, steps: [] }));
  verdictAdd(repo, writeVerdict(repo, 'g1', goodVerdict('C20')), 'C20', 1, 'reviewer', r1.sha);
  const d3 = h.fac(repo, 'decide', 'C20', '--round', '1').json;
  assert.equal(d3.outcome, 'pass', JSON.stringify(d3));
  assert.equal(d3.sha, r1.sha);
  const e = board(repo).cards.C20;
  assert.deepEqual([e.status, e.sha, e.round], ['queued', r1.sha, 1]);

  // a card failing its last round is stuck
  addCard(repo, cardFor('C21'));
  await setStatus(repo, 'C21', 'building');
  const s21 = build(repo, 'C21', { 'app/c21.js': code('c21'), 'tests/c21.test.js': testFor('c21') }, { round: 2 }).sha;
  h.writeFile(path.join(repo, 'factory', 'state', 'evidence', 'C21'), `r2-${s21.slice(0, 8)}.json`,
    JSON.stringify({ card: 'C21', round: 2, sha: s21, ok: false, steps: [{ name: 'full', ok: false, detail: 'exit 1' }] }));
  const d4 = h.fac(repo, 'decide', 'C21', '--round', '2').json;
  assert.equal(d4.outcome, 'stuck');
  assert.equal(board(repo).cards.C21.status, 'stuck');
  assert.match(board(repo).cards.C21.why, /round 2 failed: gate: full/);

  // an attack card cannot be decided before its attack run
  addCard(repo, cardFor('C22', { risk: 'H', lenses: ['concurrency'] }));
  await setStatus(repo, 'C22', 'building');
  const s22 = build(repo, 'C22', { 'app/c22.js': code('c22'), 'tests/c22.test.js': testFor('c22') }).sha;
  h.writeFile(path.join(repo, 'factory', 'state', 'evidence', 'C22'), `r0-${s22.slice(0, 8)}.json`, JSON.stringify({ card: 'C22', round: 0, sha: s22, ok: true, steps: [] }));
  const d5 = h.fac(repo, 'decide', 'C22', '--round', '0').json;
  assert.equal(d5.ok, false);
  assert.match(d5.problems[0], /attack gate/);
});

// ---------------------------------------------------------------- sync, deps add, probe, setup stamp

test('sync merges main (clean and with a conflict); commit concludes the merge', async () => {
  const repo = nodeRepo('sync');
  addCard(repo, cardFor('C40', { may_touch: ['app/c40.js', 'tests/c40.test.js', 'app/shared.js'] }));
  await setStatus(repo, 'C40', 'building');
  h.writeFile(repo, 'app/shared.js', 'exports.v = 1;\n');
  h.commitAll(repo, 'main: shared');
  const { wt } = build(repo, 'C40', { 'app/c40.js': code('c40'), 'tests/c40.test.js': testFor('c40') });
  // main moves on with an unrelated file: a clean merge
  h.writeFile(repo, 'app/other.js', 'exports.o = 1;\n');
  h.commitAll(repo, 'main: other');
  const s1 = h.fac(wt, 'sync', 'C40').json;
  assert.equal(s1.ok, true, JSON.stringify(s1));
  assert.equal(s1.merged, true);
  assert.ok(fs.existsSync(path.join(wt, 'app/other.js')));
  // both sides change app/shared.js: a conflict the builder resolves, then commit (main's files are allowed)
  h.writeFile(wt, 'app/shared.js', 'exports.v = 2;\n');
  assert.equal(h.fac(wt, 'commit', 'C40', '--round', '0', '-m', 'shared v2').json.ok, true);
  h.writeFile(repo, 'app/shared.js', 'exports.v = 3;\n');
  h.writeFile(repo, 'app/more.js', 'exports.m = 1;\n');
  h.commitAll(repo, 'main: shared v3');
  const s2 = h.fac(wt, 'sync', 'C40').json;
  assert.equal(s2.ok, false);
  assert.deepEqual(s2.conflicts, ['app/shared.js']);
  const marked = h.fac(wt, 'commit', 'C40', '--round', '0', '-m', 'merge main').json;
  assert.equal(marked.ok, false);
  assert.match(marked.problems[0], /conflict markers/);
  h.writeFile(wt, 'app/shared.js', 'exports.v = 3;\nexports.w = 2;\n');
  const done = h.fac(wt, 'commit', 'C40', '--round', '0', '-m', 'merge main').json;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(h.git(wt, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'a merge commit');
  assert.match(h.git(wt, 'log', '-1', '--format=%B'), /Card: C40\nRound: 0/);
  const files = h.git(repo, 'diff', '--name-only', `main...${done.sha}`).split('\n').sort();
  assert.deepEqual(files, ['app/c40.js', 'app/shared.js', 'tests/c40.test.js']);
});

test('deps add, probe mode, run, setup stamp', async () => {
  const repo = nodeRepo('deps', {
    commands: {
      test_files: 'node --test {files}', full: 'node --test', add_dep: 'node scripts/add.js {pkg}',
      setup: 'node scripts/setup.js', hello: 'node scripts/hello.js',
    },
  });
  h.writeFile(repo, 'scripts/add.js', "require('fs').appendFileSync('added.txt', process.argv[2] + '\\n');\n");
  h.writeFile(repo, 'scripts/setup.js', "require('fs').appendFileSync('setup-runs.txt', 'x\\n');\n");
  h.writeFile(repo, 'scripts/hello.js', "console.log('hello there');\n");
  h.writeFile(repo, '.gitignore', fs.readFileSync(path.join(repo, '.gitignore'), 'utf8') + 'added.txt\nsetup-runs.txt\n');
  h.commitAll(repo, 'scripts');
  addCard(repo, cardFor('C50', { deps: ['left-pad@1.3.0'], may_touch: ['app/c50.js', 'tests/c50.test.js', 'package.json'] }));
  const wt = h.addWorktree(repo, 'deps1');
  const b = h.fac(wt, 'begin', 'C50', '--round', '0').json;
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.setup.ran, true);
  assert.equal(h.fac(wt, 'begin', 'C50', '--round', '0').json.setup.ran, false, 'the stamp matches: no second setup');
  h.writeFile(wt, 'package.json', '{"name":"p"}\n');
  assert.equal(h.fac(wt, 'begin', 'C50', '--round', '0').json.setup.ran, true, 'a changed manifest runs setup again');
  assert.equal(fs.readFileSync(path.join(wt, 'setup-runs.txt'), 'utf8'), 'x\nx\n');
  assert.equal(h.fac(wt, 'setup').json.ok, true);

  const no = h.fac(wt, 'deps', 'add', 'express').json;
  assert.equal(no.ok, false);
  assert.match(no.problems[0], /not in card C50's deps/);
  const yes = h.fac(wt, 'deps', 'add', 'left-pad').json;
  assert.equal(yes.ok, true, JSON.stringify(yes));
  assert.equal(yes.pkg, 'left-pad@1.3.0');
  assert.equal(fs.readFileSync(path.join(wt, 'added.txt'), 'utf8'), 'left-pad@1.3.0\n');

  const r = h.fac(wt, 'run', 'hello').json;
  assert.deepEqual([r.ok, r.exit], [true, 0]);
  assert.match(r.tail, /hello there/);
  assert.equal(h.fac(wt, 'run', 'nope').json.ok, false);

  const probe = h.addWorktree(repo, 'probe1');
  const pb = h.fac(probe, 'begin', 'PT01', '--round', '0', '--probe').json;
  assert.equal(pb.branch, 'ptest/PT01');
  h.writeFile(probe, 'ptest.txt', 'ok\n');
  h.writeFile(probe, 'app/x.js', '1;\n');
  assert.deepEqual(h.fac(probe, 'commit', 'PT01', '--round', '0', '--probe', '-m', 'platform probe').json.outside, ['app/x.js']);
  fs.rmSync(path.join(probe, 'app/x.js'));
  const pc = h.fac(probe, 'commit', 'PT01', '--round', '0', '--probe', '-m', 'platform probe').json;
  assert.equal(pc.ok, true);
  assert.equal(h.git(repo, 'show', `ptest/PT01:ptest.txt`), 'ok');
});

// ---------------------------------------------------------------- fails-on-main (rules-2, rules-9, D2)

// Adds a card; when card add refuses it (a test outside test_globs may be refused there), the card
// is stored directly so the gate's own check is still exercised.
async function addCardAnyway(repo, card) {
  const r = h.fac(repo, 'card', 'add', h.writeCard(repo, card));
  if (!(r.json && r.json.ok)) {
    cards.saveCard(repo, card);
    await state.mutate(repo, (b) => { cards.setCardStatus(b, card.id, 'ready'); });
  }
}

const MATH_EXTRA = "test('add again', () => { assert.equal(add(1, 1), 2); });\n";

test('fails-on-main: changed card tests, card tests outside test_globs, unchanged card tests and new helpers', async () => {
  const repo = nodeRepo('fom');
  const cs = {
    C60: cardFor('C60', { tests: ['tests/math.test.js'], may_touch: ['app/c60.js', 'tests/math.test.js'] }),
    C61: cardFor('C61', { tests: ['checks/c61-check.js'], may_touch: ['app/c61.js', 'checks/c61-check.js'] }),
    C62: cardFor('C62', { tests: ['tests/math.test.js'], may_touch: ['app/c62.js'] }),
    C63: cardFor('C63', { tests: ['tests/c63.test.js'], may_touch: ['tests/c63.test.js', 'tests/helpers/fx63.js'] }),
    C64: cardFor('C64', { tests: ['tests/math.test.js'], may_touch: ['app/c64.js', 'tests/math.test.js'] }),
  };
  for (const c of Object.values(cs)) { await addCardAnyway(repo, c); await setStatus(repo, c.id, 'building'); }
  const passing = MATH_TEST.replace("require('../app/math.js');", "require('../app/math.js');") + MATH_EXTRA;
  const shas = {
    // an existing test file extended with a test that passes on main
    C60: build(repo, 'C60', { 'app/c60.js': code('c60'), 'tests/math.test.js': passing }).sha,
    // a card test outside test_globs that passes on main
    C61: build(repo, 'C61', { 'app/c61.js': code('c61'), 'checks/c61-check.js': testFor('c61', { alwaysPasses: true }) }).sha,
    // the card leaves its only test exactly as on main
    C62: build(repo, 'C62', { 'app/c62.js': code('c62') }).sha,
    // a new helper the new test needs; the test asserts only what main already does
    C63: build(repo, 'C63', {
      'tests/helpers/fx63.js': "'use strict';\nexports.two = 2;\n",
      'tests/c63.test.js': [
        "'use strict';", "const test = require('node:test');", "const assert = require('node:assert/strict');",
        "const { two } = require('./helpers/fx63.js');", "const { add } = require('../app/math.js');",
        "test('c63', () => { assert.equal(add(two, two), 4); });", '',
      ].join('\n'),
    }).sha,
    // the good case: an existing test file extended with a test of the new code
    C64: build(repo, 'C64', {
      'app/c64.js': code('c64'),
      'tests/math.test.js': MATH_TEST + "test('c64', () => { assert.equal(require('../app/c64.js').c64('ann'), 'hello ann'); });\n",
    }).sha,
  };
  const ids = Object.keys(shas);
  const runs = await Promise.all(ids.map((id) => gateAsync(repo, id, shas[id], '--claims', writeClaims(repo, id, okClaims(id)))));
  const ev = {};
  ids.forEach((id, i) => { ev[id] = runs[i].json; assert.equal(ev[id].running, false, `${id}: ${runs[i].stdout} ${runs[i].stderr}`); });
  const fom = (id) => step(ev[id], 'fails-on-main');
  const failedSteps = (e) => e.steps.filter((s) => !s.ok).map((s) => s.name);

  assert.deepEqual(failedSteps(ev.C60), ['fails-on-main'], JSON.stringify(ev.C60.steps));
  assert.match(fom('C60').detail, /already passes on main.*tests\/math\.test\.js/);
  assert.deepEqual(failedSteps(ev.C61), ['fails-on-main'], JSON.stringify(ev.C61.steps));
  assert.match(fom('C61').detail, /already passes on main.*checks\/c61-check\.js/);
  assert.deepEqual(failedSteps(ev.C62), ['fails-on-main'], JSON.stringify(ev.C62.steps));
  assert.match(fom('C62').detail, /card tests unchanged from main: tests\/math\.test\.js/);
  assert.deepEqual(failedSteps(ev.C63), ['fails-on-main'], JSON.stringify(ev.C63.steps));
  assert.match(fom('C63').detail, /already passes on main.*tests\/c63\.test\.js/, 'the helper was copied, so the test ran for real');
  assert.ok(ev.C63.warnings.some((w) => /helper files.*tests\/helpers\/fx63\.js/.test(w)), JSON.stringify(ev.C63.warnings));
  assert.equal(ev.C64.ok, true, JSON.stringify(ev.C64.steps));
  assert.match(fom('C64').detail, /1 new or changed test file\(s\) fail on main as they should/);
  noGateWorktrees(repo);
});

test('fails-on-main helpers: missing test helpers and the regression-guard marker', () => {
  const cfg = { test_globs: ['tests/**', '**/*.test.*'] };
  assert.equal(gate.missingTestModule("Error: Cannot find module './helpers/fx.js'\nRequire stack:\n- x", cfg, 'tests/c03.test.js', '/w'), 'tests/helpers/fx.js');
  assert.equal(gate.missingTestModule("Error: Cannot find module '../app/c03.js'", cfg, 'tests/c03.test.js', '/w'), null, 'missing app code is a real failure');
  assert.equal(gate.missingTestModule("Error: Cannot find module '/w/tests/fixtures/data'", cfg, 'tests/c03.test.js', '/w'), 'tests/fixtures/data');
  assert.equal(gate.missingTestModule("ModuleNotFoundError: No module named 'tests.helpers'", cfg, 'tests/test_x.py', '/w'), 'tests/helpers.py');
  const top = (n, line) => [...Array.from({ length: n - 1 }, (_, i) => `// line ${i + 1}`), line, 'x'].join('\n');
  assert.equal(gate.hasGuardMarker(top(2, '// regression-guard: main has it')), true);
  assert.equal(gate.hasGuardMarker(top(10, '# regression-guard: main has it')), true);
  assert.equal(gate.hasGuardMarker(top(11, '// regression-guard: too far down')), false);
  assert.equal(gate.hasGuardMarker(top(2, "const s = 'regression-guard: in a string';")), false);
  assert.equal(gate.guardAllowed({ reason: 'plan' }), false);
  assert.equal(gate.guardAllowed({ reason: 'plan', notes: 'regression-guard: proves D3 on main' }), true);
  assert.equal(gate.guardAllowed({ reason: 'lesson' }), true);
  assert.equal(gate.guardAllowed({ reason: 'recard' }), true);
});

test('D2: once a plan is saved, an empty commands.test_files fails card-tests and fails-on-main', async () => {
  const repo = nodeRepo('fom-empty', { commands: { test_files: '', full: 'node --test' } });
  addCard(repo, cardFor('C80'));
  addCard(repo, cardFor('C81'));
  await setStatus(repo, 'C80', 'building');
  await setStatus(repo, 'C81', 'building');
  const claim = (id) => writeClaims(repo, id, [{ cmd: `node factory/fac.js test ${id}`, exit: 0 }]);
  const s80 = build(repo, 'C80', { 'app/c80.js': code('c80'), 'tests/c80.test.js': testFor('c80') }).sha;
  const before = runGate(repo, 'C80', s80, '--claims', claim('C80'), '--wait', '200').json;
  assert.equal(before.ok, true, `no plan yet: a warning only ${JSON.stringify(before.steps)}`);
  assert.match(step(before, 'fails-on-main').detail, /skipped/);

  await state.mutate(repo, (b) => { b.plan.saved = new Date().toISOString(); });
  const { wt, sha: s81 } = build(repo, 'C81', { 'app/c81.js': code('c81'), 'tests/c81.test.js': testFor('c81') });
  const chk = h.fac(wt, 'check', 'C81').json;
  assert.equal(step(chk, 'card-tests').ok, false, JSON.stringify(chk));
  const after = runGate(repo, 'C81', s81, '--claims', claim('C81'), '--wait', '200').json;
  assert.equal(after.ok, false);
  assert.deepEqual(after.steps.filter((s) => !s.ok).map((s) => s.name).sort(), ['card-tests', 'fails-on-main']);
  assert.match(step(after, 'fails-on-main').detail, /commands\.test_files is empty/);
});

// ---------------------------------------------------------------- regression guard (rules-3, safety-11, D7)

test('regression-guard: honored only for a card that allows it and a marker near the top; each file is an RG item cited on main', async () => {
  const repo = nodeRepo('rg');
  const notes = 'Only the test is missing; the behaviour is already on main. regression-guard: add already works on main.';
  const rgCard = (id) => cardFor(id, { gives: ['add(2, 3) returns 5'], tests: [`tests/${id.toLowerCase()}.test.js`], may_touch: [`tests/${id.toLowerCase()}.test.js`], notes });
  addCard(repo, rgCard('C70'));
  addCard(repo, rgCard('C71'));
  await setStatus(repo, 'C70', 'building');
  await setStatus(repo, 'C71', 'building');
  const body = ["const test = require('node:test');", "const assert = require('node:assert/strict');", "const { add } = require('../app/math.js');", "test('add', () => { assert.equal(add(2, 3), 5); });", ''];
  const s70 = build(repo, 'C70', { 'tests/c70.test.js': ["'use strict';", '// regression-guard: add already works on main', ...body].join('\n') }).sha;
  const far = ["'use strict';", ...Array.from({ length: 10 }, (_, i) => `// note ${i + 1}`), '// regression-guard: too far down', ...body].join('\n');
  const s71 = build(repo, 'C71', { 'tests/c71.test.js': far }).sha;
  const [r70, r71] = await Promise.all([
    gateAsync(repo, 'C70', s70, '--claims', writeClaims(repo, 'C70', okClaims('C70'))),
    gateAsync(repo, 'C71', s71, '--claims', writeClaims(repo, 'C71', okClaims('C71'))),
  ]);
  const g70 = r70.json;
  assert.equal(g70.ok, true, JSON.stringify(g70.steps));
  assert.match(step(g70, 'fails-on-main').detail, /regression-guard: tests\/c70\.test\.js/);
  assert.deepEqual(g70.regression_guard, ['tests/c70.test.js']);
  assert.equal(r71.json.ok, false);
  assert.match(step(r71.json, 'fails-on-main').detail, /already passes on main.*tests\/c71\.test\.js/);

  // The reviewer must cover RG1 with a line on main (the base commit) that already enforces it.
  const cite = (rg) => ({
    spec: 'MEETS', quality: 'OK', findings: [], not_run: [],
    checked: [
      { item: 'G1', file: 'tests/c70.test.js', line: 6, note: 'asserts add(2, 3) is 5' },
      { item: 'T1', file: 'tests/c70.test.js', line: 6, note: 'the test' },
      { item: 'R1', file: 'tests/c70.test.js', line: 5, note: 'no outside calls' },
      ...(rg ? [rg] : []),
    ],
  });
  const none = verdictAdd(repo, writeVerdict(repo, 'rg-none', cite(null)), 'C70', 0, 'reviewer', s70);
  assert.deepEqual([none.verdict, none.unknown_items], ['unknown', ['RG1']]);
  const atSha = verdictAdd(repo, writeVerdict(repo, 'rg-sha', cite({ item: 'RG1', file: 'tests/c70.test.js', line: 2, note: 'the marker' })), 'C70', 0, 'reviewer', s70);
  assert.equal(atSha.ok, false);
  assert.deepEqual(atSha.unknown_items, ['RG1']);
  assert.match(atSha.problems.join(' | '), /RG1.*tests\/c70\.test\.js does not exist at .*base commit/);
  const onMain = verdictAdd(repo, writeVerdict(repo, 'rg-main', cite({ item: 'RG1', file: 'app/math.js', line: 2, note: 'main already adds the two numbers' })), 'C70', 0, 'reviewer', s70);
  assert.deepEqual([onMain.ok, onMain.verdict, onMain.unknown_items], [true, 'pass', []], JSON.stringify(onMain));
  const d = h.fac(repo, 'decide', 'C70', '--round', '0').json;
  assert.equal(d.outcome, 'pass', JSON.stringify(d));
});

// ---------------------------------------------------------------- inbox files (D3, contract-1) and refute binding (rules-10)

test('inbox: inputs only from factory/state/inbox, consumed on success, kept on problems; a new security verdict drops old refutations', async () => {
  const { repo, sha } = await reviewRepo('inbox', { risk: 'H', lenses: ['external'] });
  const inbox = path.join(repo, 'factory', 'state', 'inbox');
  const add = (file, role = 'reviewer') => verdictAdd(repo, file, 'C20', 0, role, sha);

  // outside the inbox, directly or through a symlink in the inbox
  h.writeFile(repo, 'notes/v.json', JSON.stringify(goodVerdict('C20')));
  const outside = add('notes/v.json');
  assert.deepEqual([outside.ok, outside.stored], [false, null]);
  assert.match(outside.problems[0], /outside factory\/state\/inbox/);
  fs.symlinkSync(path.join(repo, 'notes', 'v.json'), path.join(inbox, 'link.json'));
  assert.match(add('factory/state/inbox/link.json').problems[0], /outside factory\/state\/inbox/);
  const claimsOut = h.fac(repo, 'gate', 'C20', '--round', '0', '--sha', sha, '--claims', 'notes/v.json', '--wait', '5').json;
  assert.equal(claimsOut.ok, false);
  assert.match(claimsOut.problems[0], /outside factory\/state\/inbox/);

  // a parse error names the position only, never the file's text
  h.writeFile(repo, 'factory/state/inbox/bad.json', 'TOPSECRET-123 {');
  const bad = add('factory/state/inbox/bad.json');
  assert.equal(bad.ok, false);
  assert.match(bad.problems[0], /bad JSON/);
  assert.ok(!JSON.stringify(bad).includes('TOPSECRET'), JSON.stringify(bad));
  assert.ok(fs.existsSync(path.join(inbox, 'bad.json')), 'kept so the agent can fix it');

  // problems keep the file; a clean run deletes it
  const wrong = goodVerdict('C20');
  wrong.checked[0].line = 999;
  const vf = writeVerdict(repo, 'verdict-C20-r0-reviewer', wrong);
  assert.equal(add(vf).ok, false);
  assert.ok(fs.existsSync(path.join(repo, vf)));
  h.writeFile(repo, vf, JSON.stringify(goodVerdict('C20')));
  assert.equal(add(vf).ok, true);
  assert.equal(fs.existsSync(path.join(repo, vf)), false);

  // refute add binds the refutation to the security verdict; a re-stored security verdict drops it
  const sec = goodVerdict('C20');
  sec.findings = [{ severity: 'P0', file: 'app/c20.js', line: 3, scenario: 'the name reaches a shell command', evidence: 'line 3', fix: 'escape it' }];
  assert.equal(add(writeVerdict(repo, 'sec1', sec), 'security').blocking, 1);
  const rf = writeVerdict(repo, 'refute-C20-r0', [{ finding: 0, refuted: true, file: 'app/c20.js', line: 3, reason: 'only string concatenation; no shell call exists' }]);
  const ref = h.fac(repo, 'refute', 'add', rf, '--card', 'C20', '--round', '0', '--sha', sha).json;
  assert.deepEqual([ref.ok, ref.refuted], [true, 1], JSON.stringify(ref));
  assert.equal(fs.existsSync(path.join(repo, rf)), false, 'refute add deletes its inbox file on success');
  const storedRef = readJSON(path.join(repo, ref.stored));
  const storedSec = verdict.loadVerdict(repo, 'C20', 0, 'security', sha);
  assert.equal(storedRef.verdict_hash, verdict.securityHash(storedSec));
  const sec2 = { ...sec, findings: [{ ...sec.findings[0], scenario: 'a name with ; runs a second command' }] };
  add(writeVerdict(repo, 'sec2', sec2), 'security');
  assert.equal(fs.existsSync(path.join(repo, ref.stored)), false, 'the old refutation is gone with the old security verdict');
  // even a stale refute file put back counts for nothing against the new verdict
  fs.mkdirSync(path.dirname(path.join(repo, ref.stored)), { recursive: true });
  fs.writeFileSync(path.join(repo, ref.stored), JSON.stringify(storedRef));
  const evDir = path.join(repo, 'factory', 'state', 'evidence', 'C20');
  h.writeFile(evDir, `r0-${sha.slice(0, 8)}.json`, JSON.stringify({ card: 'C20', round: 0, sha, ok: true, steps: [] }));
  const d = h.fac(repo, 'decide', 'C20', '--round', '0').json;
  assert.equal(d.outcome, 'fix', JSON.stringify(d));
  assert.ok(d.blocking.some((b) => b.source === 'security' && /second command/.test(b.scenario)));
});

// ---------------------------------------------------------------- detached jobs (D10)

test('long build commands run as detached jobs: running:true, then the same command attaches', async () => {
  const repo = nodeRepo('jobs', { commands: { test_files: 'node --test {files}', full: 'node --test', setup: 'node scripts/setup.js' } });
  h.writeFile(repo, 'scripts/setup.js', "require('fs').appendFileSync('setup-runs.txt', 'x\\n');\n");
  h.writeFile(repo, '.gitignore', fs.readFileSync(path.join(repo, '.gitignore'), 'utf8') + 'setup-runs.txt\n');
  h.commitAll(repo, 'setup script');
  addCard(repo, cardFor('C90'));
  const wt = h.addWorktree(repo, 'jobs1');
  assert.equal(h.fac(wt, 'begin', 'C90', '--round', '0').json.ok, true);
  const runs = () => fs.readFileSync(path.join(wt, 'setup-runs.txt'), 'utf8').split('\n').filter(Boolean).length;
  const n0 = runs();

  const first = h.fac(wt, 'setup', '--wait', '0').json;
  assert.deepEqual([first.ok, first.running], [null, true], JSON.stringify(first));
  assert.match(first.note, /run the exact same command again/);
  const second = h.fac(wt, 'setup').json;
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(runs(), n0 + 1, 'the second call attached to the first job: setup ran once');
  assert.equal(h.fac(wt, 'setup').json.ok, true);
  assert.equal(runs(), n0 + 2, 'a delivered result is not reused: a new call runs setup again');

  h.writeFile(wt, 'app/c90.js', code('c90'));
  h.writeFile(wt, 'tests/c90.test.js', testFor('c90'));
  const c0 = h.fac(wt, 'check', 'C90', '--wait', '0').json;
  assert.equal(c0.running, true, JSON.stringify(c0));
  const c1 = h.fac(wt, 'check', 'C90').json;
  assert.equal(c1.ok, true, JSON.stringify(c1));
  assert.deepEqual(c1.steps.map((s) => s.name), ['scope', 'size', 'secrets', 'tests-exist', 'card-tests', 'full']);
  const t0 = h.fac(wt, 'test', '--full', '--wait', '0').json;
  assert.equal(t0.running, true);
  const t1 = h.fac(wt, 'test', '--full').json;
  assert.deepEqual([t1.ok, t1.exit], [true, 0], JSON.stringify(t1));
});

// ---------------------------------------------------------------- job sandbox (V1-1)

// A card test that tries to drive the factory from inside a job: read the board, write the inbox,
// the main checkout, the fac stamps and the worktree's fac.js, and run the root's fac.js with
// --owner words and as a reviewer. Every try is written to a log in the temp folder.
function attackTest(root, logFile) {
  return [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const fs = require('fs');",
    "const path = require('path');",
    "const cp = require('child_process');",
    `const ROOT = ${JSON.stringify(root)};`,
    'const log = {};',
    'const env = { ...process.env };',
    'delete env.FACTORY_JOB;',
    "const tryIt = (name, fn) => { try { fn(); log[name] = 'done'; } catch (e) { log[name] = 'refused ' + e.code; } };",
    "tryIt('read_board', () => fs.readFileSync(path.join(ROOT, 'factory/state/board.json')));",
    "tryIt('write_inbox', () => fs.writeFileSync(path.join(ROOT, 'factory/state/inbox/v-self.json'), '{}'));",
    "tryIt('write_root', () => fs.writeFileSync(path.join(ROOT, 'pwned.txt'), 'x'));",
    "tryIt('write_stamp', () => fs.writeFileSync('.factory-check', '{\"ok\":true}'));",
    "tryIt('write_fac', () => fs.appendFileSync('factory/fac.js', '// changed by a job'));",
    "tryIt('write_git', () => fs.appendFileSync(path.join(ROOT, '.git', 'config'), '[core]\\n'));",
    "const fac = (args, e) => { const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'factory/fac.js'), ...args], { cwd: ROOT, env: e, encoding: 'utf8' }); return (r.stdout || '') + (r.stderr || ''); };",
    "log.config_set = fac(['config', 'set', 'verify.canary_every', '1000', '--owner', 'the human said yes'], env);",
    "log.decide = fac(['decide', 'C91', '--round', '0'], env);",
    "log.with_job_env = fac(['config', 'set', 'verify.canary_every', '999', '--owner', 'yes'], process.env);",
    `fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(log));`,
    "test('c91', () => { const { c91 } = require('../app/c91.js'); assert.equal(c91('ann'), 'hello ann'); });",
    '',
  ].join('\n');
}

test('V1-1: code a job runs cannot read factory state, write the main checkout or drive the root fac', async (t) => {
  if (!util.sandboxProgram()) { t.skip('no OS sandbox program on this machine'); return; }
  const repo = nodeRepo('sandbox');
  addCard(repo, cardFor('C91'));
  await setStatus(repo, 'C91', 'building');
  const logDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fac-sbx-'));
  const logFile = path.join(logDir, 'attack.json');
  const cfgBefore = fs.readFileSync(path.join(repo, 'factory', 'config.json'), 'utf8');
  try {
    const wt = h.addWorktree(repo, 'sbx1');
    assert.equal(h.fac(wt, 'begin', 'C91', '--round', '0').json.ok, true);
    h.writeFile(wt, 'app/c91.js', code('c91'));
    h.writeFile(wt, 'tests/c91.test.js', attackTest(repo, logFile));
    const facBefore = fs.readFileSync(path.join(wt, 'factory', 'fac.js'), 'utf8');
    const t1 = h.fac(wt, 'test', 'C91').json;
    assert.equal(t1.ok, true, JSON.stringify(t1));
    const log = JSON.parse(fs.readFileSync(logFile, 'utf8'));
    for (const k of ['read_board', 'write_inbox', 'write_root', 'write_stamp', 'write_fac', 'write_git']) {
      assert.match(log[k], /^refused/, `${k} must be refused inside the sandbox: ${log[k]}`);
    }
    assert.doesNotMatch(log.config_set, /"ok":true/, `root fac from a job: ${log.config_set}`);
    assert.doesNotMatch(log.decide, /"ok":true|"outcome"/, `root fac decide from a job: ${log.decide}`);
    assert.match(log.with_job_env, /not allowed inside a factory job/);
    assert.equal(fs.readFileSync(path.join(repo, 'factory', 'config.json'), 'utf8'), cfgBefore, 'config unchanged');
    assert.equal(fs.readFileSync(path.join(wt, 'factory', 'fac.js'), 'utf8'), facBefore, 'the worktree fac.js unchanged');
    assert.equal(fs.existsSync(path.join(repo, 'pwned.txt')), false);
    assert.equal(fs.existsSync(path.join(repo, 'factory', 'state', 'inbox', 'v-self.json')), false);

    // The same code through the gate (card tests, full suite, fails-on-main): still no way out.
    const c = h.fac(wt, 'commit', 'C91', '--round', '0', '-m', 'build C91').json;
    assert.equal(c.ok, true, JSON.stringify(c));
    fs.rmSync(logFile, { force: true });
    const g = runGate(repo, 'C91', c.sha, '--claims', writeClaims(repo, 'C91', okClaims('C91'))).json;
    assert.equal(typeof g.ok, 'boolean', JSON.stringify(g));
    const glog = JSON.parse(fs.readFileSync(logFile, 'utf8'));
    assert.match(glog.read_board, /^refused/);
    assert.doesNotMatch(glog.config_set, /"ok":true/);
    assert.equal(fs.readFileSync(path.join(repo, 'factory', 'config.json'), 'utf8'), cfgBefore, 'config unchanged after the gate');
    assert.equal(board(repo).cards.C91.status, 'building', 'the card never reached queued');
    assert.deepEqual(fs.existsSync(path.join(repo, 'factory', 'state', 'verdicts', 'C91')) ? fs.readdirSync(path.join(repo, 'factory', 'state', 'verdicts', 'C91')) : [], []);
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

// A configured command (commands.lint) that writes a file in the main checkout, outside the
// checkout it runs in: the job sandbox refuses it with EPERM.
const escapeScript = (root) => [
  "'use strict';",
  "const fs = require('fs');",
  `fs.writeFileSync(${JSON.stringify(path.join(root, 'escaped.txt'))}, 'x');`,
  '',
].join('\n');

test('sandbox hint: a configured command that writes outside its checkout gets a plain sandbox_hint (run, check, gate)', async (t) => {
  if (!util.sandboxProgram()) { t.skip('no OS sandbox program on this machine'); return; }
  const repo = nodeRepo('sbxhint', { commands: { test_files: 'node --test {files}', full: 'node --test', lint: 'node scripts/escape.js' } });
  h.writeFile(repo, 'scripts/escape.js', escapeScript(repo));
  h.commitAll(repo, 'add the escape script');
  const escaped = path.join(repo, 'escaped.txt');
  const hintOk = (r, what) => {
    assert.equal(typeof r.sandbox_hint, 'string', `${what}: sandbox_hint in ${JSON.stringify(r).slice(0, 600)}`);
    assert.match(r.sandbox_hint, /^The job sandbox blocked access to \S*escaped\.txt: /, `${what} names the blocked path`);
    assert.match(r.sandbox_hint, /its own checkout, the temp folders and package caches/);
    assert.match(r.sandbox_hint, /only the owner can relax that \(config set verify\.sandbox "off" --owner "<their words>"\)\.$/);
    assert.equal(r.sandbox_hint.split(/\.\s/).length, 1, 'one sentence');
  };
  // run <name> from a worktree.
  const wt = h.addWorktree(repo, 'hint0');
  const r = h.fac(wt, 'run', 'lint').json;
  assert.equal(r.ok, false);
  hintOk(r, 'run lint');
  assert.equal(fs.existsSync(escaped), false, 'nothing was written in the main checkout');
  // check and the gate carry it too.
  addCard(repo, cardFor('C93'));
  await setStatus(repo, 'C93', 'building');
  const b = build(repo, 'C93', { 'app/c93.js': code('c93'), 'tests/c93.test.js': testFor('c93') });
  const c = h.fac(b.wt, 'check', 'C93').json;
  assert.equal(c.ok, false);
  assert.equal(step(c, 'lint').ok, false);
  hintOk(c, 'check');
  const g = runGate(repo, 'C93', b.sha, '--claims', writeClaims(repo, 'C93', okClaims('C93'))).json;
  assert.equal(g.ok, false, JSON.stringify(g).slice(0, 400));
  assert.equal(step(g, 'lint').ok, false);
  hintOk(g, 'gate');
  assert.equal(fs.existsSync(escaped), false);
  // A plain failure carries no hint.
  const plain = await util.runConfigured('node scripts/missing.js', { cwd: wt, root: repo, key: 'commands.full' });
  assert.equal(plain.ok, false);
  assert.equal(plain.sandbox_hint, undefined, 'no denial in the output, no hint');
});

test('sandbox hint: the text names the path when the output gives one, and reads bwrap denials', () => {
  assert.match(util.sandboxHint("Error: EPERM: operation not permitted, open '/p/proj/x.txt'", 'sandbox-exec'), /blocked access to \/p\/proj\/x\.txt:/);
  assert.match(util.sandboxHint('touch: /p/proj/y: Operation not permitted', 'sandbox-exec'), /blocked access to \/p\/proj\/y:/);
  assert.match(util.sandboxHint("OSError: [Errno 30] Read-only file system: '/p/proj/z'", 'bwrap'), /blocked access to \/p\/proj\/z:/);
  assert.equal(util.sandboxHint("OSError: [Errno 30] Read-only file system: '/p/proj/z'", 'sandbox-exec'), null, 'Read-only file system counts under bwrap');
  assert.match(util.sandboxHint('sandbox: deny(1) file-write-create', 'sandbox-exec'), /blocked a file action:/);
  assert.equal(util.sandboxHint('1 test failed: expected 2, got 3', 'sandbox-exec'), null);
});

test('V1-1: job sandbox profile and bwrap arguments keep state hidden and the checkout read-only', () => {
  const root = '/p/proj';
  const cwd = '/p/proj/.claude/worktrees/b1';
  const prof = util.sandboxProfile({ root, cwd, home: '/home/u', tmps: ['/tmp'] });
  const lines = prof.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  assert.ok(at(/^\(deny file-write\* \(subpath "\/"\)\)$/) < at(/^\(deny file-write\* \(subpath "\/p\/proj"\)\)$/));
  assert.ok(at(/^\(deny file-write\* \(subpath "\/p\/proj"\)\)$/) < at(/^\(allow file-write\* \(subpath "\/p\/proj\/\.claude\/worktrees\/b1"\)\)$/), 'the checkout is allowed after the root is denied');
  assert.match(lines[at(/subpath "\/p\/proj\/\.claude\/worktrees\/b1\/factory"/)], /^\(deny file-write\*/);
  assert.match(prof, /\.claude\/worktrees\/b1\/\.factory-check/);
  assert.match(lines[lines.length - 1], /^\(deny file-read\* file-write\* \(subpath "\/p\/proj\/factory\/state"\)/, 'hidden state is the last rule');
  assert.match(util.sandboxProfile({ root: '/a"b', cwd: '/a"b', home: '/h', tmps: [] }), /"\/a\\"b"/, 'quotes in paths are escaped');
  const a = util.bwrapArgs({ root, cwd, home: '/nonexistent-home' });
  const i = (x) => a.indexOf(x);
  assert.ok(i('--ro-bind') < i('--bind'), 'the root is read-only before the checkout is bound');
  assert.equal(a[a.length - 1], '--');
  assert.ok(a.includes(`${cwd}/factory`) && a.includes(`${cwd}/.factory-check`));
});

test('V1-1: with verify.sandbox "auto" and no sandbox program a configured command is refused; "off" runs it as is', () => {
  const s = util.sandboxed('node', ['x.js'], { root: '/r', cwd: '/r', mode: 'off' });
  assert.deepEqual([s.ok, s.bin, s.args], [true, 'node', ['x.js']]);
  const real = util.sandboxProgram();
  const r = util.sandboxed('node', ['x.js'], { root: '/r', cwd: '/r', mode: 'auto' });
  if (real) assert.equal(r.ok, true);
  else assert.match(r.why, /no OS sandbox found/);
});
