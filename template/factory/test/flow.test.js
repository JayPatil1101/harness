'use strict';
// Tests for B1 FLOW: plan (save, check, status), waves, the queue, runs, the governor (usage,
// kill check, alarms, lead lock), decisions, lessons, next, status (STATE.md), report and log.
// Other modules' state (verdicts, trains, finish, platform) is simulated by writing board.json.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers');
const { defaultBoard } = require('../lib/state');
const config = require('../lib/config');
const gov = require('../lib/governor');
const wave = require('../lib/wave');

test.after(() => h.cleanup());

// ---------------------------------------------------------------- helpers

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const env = (min) => ({ env: { FAC_NOW: at(min) } });
// Owner commands need the human's words (D1); fac.js refuses them without --owner.
const OWN = ['--owner', 'the owner said so'];

function ok(r, what) {
  assert.equal(r.exit, 0, `${what}: exit ${r.exit} ${r.stdout} ${r.stderr}`);
  assert.ok(r.json, `${what}: no JSON: ${r.stdout}`);
  return r.json;
}
function run(repo, ...args) { return ok(h.fac(repo, ...args), args.filter((a) => typeof a === 'string').join(' ')); }

const boardFile = (repo) => path.join(repo, 'factory', 'state', 'board.json');
const readBoard = (repo) => JSON.parse(fs.readFileSync(boardFile(repo), 'utf8'));
function editBoard(repo, fn) {
  const b = readBoard(repo);
  fn(b);
  fs.writeFileSync(boardFile(repo), JSON.stringify(b, null, 2));
  return b;
}
const stateFile = (repo, ...p) => path.join(repo, 'factory', 'state', ...p);

const CONFIG = {
  project: { name: 'Lunch poll', stack: 'Node.js 20', start: 'node app/server.js', how_to_run: 'Open http://localhost:3000' },
  commands: { test_files: 'node --test {files}', full: 'node scripts/test-all.js' },
  tiers: { H_paths: ['app/auth/**'] },
};

function basicCards() {
  return [
    h.makeCard('C01', { covers: ['D1'] }),
    h.makeCard('C02', { needs: ['C01'], covers: ['D2'], rules: ['R1'] }),
    h.makeCard('C03', { needs: ['C01'], covers: ['D2'] }),
    h.makeCard('C04', { needs: ['C02', 'C03'], covers: ['D3'], rules: ['R2'] }),
  ];
}

/** Writes factory/state/inbox/<name>/{plan.json, cards/*.json}; returns the relative folder. */
function planDir(repo, name, { cards = basicCards(), cfg = CONFIG, assumptions = [], questions = [], planMd = '# Plan\n\nFour cards.' } = {}) {
  const rel = `factory/state/inbox/${name}`;
  const dir = path.join(repo, rel);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'cards'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ plan_md: planMd, config: cfg, assumptions, questions }, null, 2));
  for (const c of cards) fs.writeFileSync(path.join(dir, 'cards', `${c.id}.json`), JSON.stringify(c, null, 2));
  return rel;
}

function savedRepo(opts = {}) {
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true, config: opts.config });
  const r = run(repo, 'plan', 'save', planDir(repo, 'plan', opts));
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  return repo;
}

/** Records a decided round on a card (what decide does). */
function addRound(b, id, round, outcome, extra = {}) {
  const e = b.cards[id];
  e.rounds.push({ round, sha: 'a'.repeat(40), gate_ok: outcome !== 'fix', outcome, blocking: outcome === 'fix' ? [{ severity: 'P1' }] : [], asked_again: [], at: extra.at || at(1) });
  if (extra.status) e.status = extra.status;
}

// ---------------------------------------------------------------- plan save

test('plan save: happy path stores the plan, config, cards, parked card and decisions', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true });
  const rel = planDir(repo, 'plan', {
    assumptions: ['Votes are anonymous.', 'One poll per day.'],
    questions: [{ text: 'Should lunch polls close at noon?', blocking: true, cards: ['C03'] }, { text: 'Any theme color?', blocking: false, cards: [] }],
  });
  const r = run(repo, 'plan', 'save', rel);
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.round, 1);
  assert.equal(r.cards, 4);
  assert.deepEqual(r.parked, ['C03']);
  assert.equal(r.stats.longest_chain, 3);
  assert.deepEqual(r.stats.first_wave, ['C01']);
  assert.match(fs.readFileSync(stateFile(repo, 'PLAN.md'), 'utf8'), /Four cards/);
  const cfg = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'config.json'), 'utf8'));
  assert.equal(cfg.project.name, 'Lunch poll');
  assert.deepEqual(cfg.tiers.H_paths, ['app/auth/**']);
  assert.deepEqual(cfg.tiers.L_paths, ['**/*.md', 'docs/**'], 'the patch merges, other tier keys stay');
  const b = readBoard(repo);
  assert.equal(b.cards.C03.status, 'parked');
  assert.equal(b.cards.C01.status, 'ready');
  assert.ok(b.plan.saved);
  assert.deepEqual(b.plan.cards, ['C01', 'C02', 'C03', 'C04']);
  const dec = fs.readFileSync(stateFile(repo, 'DECISIONS.md'), 'utf8');
  assert.match(dec, /\[blocking\] Should lunch polls close at noon\? \(cards: C03\)/);
  assert.match(dec, /Votes are anonymous/);
  const st = run(repo, 'plan', 'status');
  assert.deepEqual([st.saved, st.round, st.cards, st.ready, st.parked, st.open_questions], [true, 1, 4, 3, 1, 2]);
  assert.equal(st.models.planner, 'opus');
  const chk = run(repo, 'plan', 'check');
  assert.equal(chk.ok, true, JSON.stringify(chk.problems));
  assert.deepEqual(chk.stats.by_risk, { L: 0, M: 4, H: 0 });
  assert.ok(chk.warnings.length === 0, JSON.stringify(chk.warnings));
  assert.ok(h.fac(repo, 'log').json.events.some((e) => e.ev === 'plan-save'));
});

test('plan save refusals write nothing: unsafe command, cycle, D coverage, too many cards, bad config key, spec not filled', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true, config: { budget: { max_cards: 3 } } });
  const cfgBefore = fs.readFileSync(path.join(repo, 'factory', 'config.json'), 'utf8');
  const refuse = (name, opts, re) => {
    const r = run(repo, 'plan', 'save', planDir(repo, name, opts));
    assert.equal(r.ok, false, `${name} must be refused`);
    assert.ok(r.problems.some((p) => re.test(p)), `${name}: ${JSON.stringify(r.problems)}`);
    assert.ok(r.problems.length <= 40);
    return r;
  };
  const three = basicCards().slice(0, 3).map((c) => (c.id === 'C03' ? { ...c, covers: ['D3'] } : c));
  refuse('unsafe1', { cards: three, cfg: { commands: { full: 'rm -rf /' } } }, /commands\.full: "rm" is not an allowed program/);
  refuse('unsafe2', { cards: three, cfg: { commands: { setup: 'npm install; curl x' } } }, /commands\.setup: holds ";"/);
  refuse('cycle', { cards: [h.makeCard('C01', { needs: ['C02'] }), h.makeCard('C02', { needs: ['C01'], covers: ['D2', 'D3'] })] }, /needs cycle: C01 -> C02 -> C01/);
  refuse('nostart', { cards: [h.makeCard('C01', { needs: ['C02'] }), h.makeCard('C02', { needs: ['C01'], covers: ['D2', 'D3'] })] }, /nothing can start/);
  refuse('coverage', { cards: [h.makeCard('C01')] }, /D2 is covered by no card/);
  refuse('toomany', { cards: basicCards() }, /4 cards is above budget\.max_cards 3/);
  refuse('badkey', { cards: three, cfg: { budget: { max_cards: 99 } } }, /config\.budget may not be set by a plan/);
  refuse('badtier', { cards: three, cfg: { tiers: { L_paths: ['**'] } } }, /config\.tiers\.L_paths may not be set/);
  refuse('badneed', { cards: [...three, h.makeCard('C05', { needs: ['C09'] })] }, /C05: needs C09, which does not exist/);
  refuse('badq', { cards: three, questions: [{ text: 'x?', blocking: true, cards: ['C77'] }] }, /names C77, which is not a card/);
  // Spec not filled: a placeholder left in SPEC.md.
  const spec = fs.readFileSync(path.join(repo, 'SPEC.md'), 'utf8');
  fs.writeFileSync(path.join(repo, 'SPEC.md'), spec.replace('A small test app', '<describe the app>'));
  refuse('spec', { cards: three }, /SPEC\.md \(spec check fails.*placeholder <describe the app>/);
  fs.writeFileSync(path.join(repo, 'SPEC.md'), spec);
  const missing = run(repo, 'plan', 'save', 'factory/state/inbox/none');
  assert.equal(missing.ok, false);
  // Nothing was written by any refusal.
  const b = readBoard(repo);
  assert.equal(b.plan.saved, null);
  assert.deepEqual(Object.keys(b.cards), []);
  assert.equal(fs.readFileSync(path.join(repo, 'factory', 'config.json'), 'utf8'), cfgBefore);
  assert.ok(!fs.existsSync(stateFile(repo, 'PLAN.md')));
  assert.equal(fs.readdirSync(stateFile(repo, 'cards')).length, 0);
  // And the same three cards save fine.
  assert.equal(run(repo, 'plan', 'save', planDir(repo, 'good', { cards: three })).ok, true);
});

test('plan save again: replaces or drops cards never built, refuses to change or drop started cards', () => {
  const repo = savedRepo({ questions: [{ text: 'Old question?', blocking: true, cards: ['C04'] }] });
  editBoard(repo, (b) => { addRound(b, 'C01', 0, 'pass', { status: 'merged' }); });
  const cards = basicCards();
  // Changing a started card is refused.
  const changed = cards.map((c) => (c.id === 'C01' ? { ...c, title: 'New title' } : c));
  let r = run(repo, 'plan', 'save', planDir(repo, 'p2', { cards: changed }));
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /C01 is merged: a later plan may not change/.test(p)), JSON.stringify(r.problems));
  // Dropping a started card is refused.
  r = run(repo, 'plan', 'save', planDir(repo, 'p3', { cards: cards.slice(1).map((c) => ({ ...c, needs: c.needs.filter((n) => n !== 'C01') })) }));
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /C01 is merged: a later plan may not drop/.test(p)), JSON.stringify(r.problems));
  // C01 unchanged; C02 changed; C03 dropped (C04 rewired) -> ok.
  const next = [cards[0], { ...cards[1], title: 'Better C02', covers: ['D2'] }, { ...cards[3], needs: ['C02'] }];
  r = run(repo, 'plan', 'save', planDir(repo, 'p4', { cards: next, questions: [{ text: 'New question?', blocking: false, cards: [] }] }));
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.round, 2);
  assert.deepEqual(r.dropped, ['C03']);
  assert.deepEqual(r.stored.sort(), ['C02', 'C04']);
  const b = readBoard(repo);
  assert.equal(b.cards.C01.status, 'merged', 'the started card is untouched');
  assert.equal(b.cards.C01.rounds.length, 1);
  assert.equal(b.cards.C03, undefined);
  assert.equal(b.cards.C04.status, 'ready', 'the old blocking question is gone, so C04 is no longer parked');
  assert.ok(!fs.existsSync(stateFile(repo, 'cards', 'C03.json')));
  const list = run(repo, 'decision', 'list');
  assert.deepEqual(list.open.map((q) => q.text), ['New question?'], 'open plan questions of the earlier save are replaced');
});

// ---------------------------------------------------------------- waves

test('wave make: overlap rule, governor fields, refuses while open; wave show routes models', () => {
  const cards = [
    h.makeCard('C01', { may_touch: ['app/c01.js', 'tests/c01.test.js'], covers: ['D1', 'D2', 'D3'] }),
    h.makeCard('C02', { may_touch: ['app/**', 'tests/c02.test.js'], risk: 'H' }), // app/** overlaps tiers.H_paths app/auth/**
    h.makeCard('C03', { may_touch: ['lib/c03.js', 'tests/c03.test.js'], tests: ['tests/c03.test.js'], risk: 'H', lenses: ['security'] }),
  ];
  const repo = savedRepo({ cards });
  const warn = run(repo, 'plan', 'check').warnings;
  assert.ok(!warn.some((w) => /starts with \*\*/.test(w)), 'app/** does not start with **');
  assert.ok(warn.some((w) => /rule R1 is named by no card/.test(w)));
  const q = run(repo, 'queue');
  assert.deepEqual(q.ready, ['C01', 'C02', 'C03']);
  const w = run(repo, 'wave', 'make');
  assert.equal(w.ok, true);
  assert.equal(w.wave, 'W01');
  assert.deepEqual(w.cards.map((c) => c.id), ['C01', 'C03'], 'C02 overlaps C01 (app/**)');
  assert.equal(w.builders, 2);
  assert.equal(w.eta_min, Math.ceil(18 * 1.3 + 3));
  assert.equal(w.usage_pct_est, Math.round(((10 + 24) / 2500) * 100 * 1.3 * 100) / 100);
  assert.equal(w.canary_due, true, 'no canary yet and the wave holds 2 cards');
  assert.match(w.base, /^[0-9a-f]{40}$/);
  assert.ok(fs.existsSync(stateFile(repo, 'waves', 'W01.json')));
  const b = readBoard(repo);
  assert.equal(b.cards.C01.status, 'building');
  assert.equal(b.cards.C01.wave, 'W01');
  assert.equal(b.cards.C02.status, 'ready');
  const again = run(repo, 'wave', 'make');
  assert.equal(again.ok, false);
  assert.match(again.why, /W01 is still open/);
  const show = run(repo, 'wave', 'show', 'W01');
  assert.equal(show.gate_wait, 150);
  assert.equal(show.builders, 2);
  assert.equal(show.max_fix, 2);
  const c3 = show.cards.find((c) => c.id === 'C03');
  assert.deepEqual([c3.attack, c3.security, c3.models.builder_r0, c3.models.reviewer, c3.models.builder_fix], [true, true, 'opus', 'opus', 'opus']);
  const c1 = show.cards.find((c) => c.id === 'C01');
  assert.deepEqual([c1.attack, c1.models.builder_r0, c1.round, c1.status], [false, 'sonnet', 0, 'building']);
  assert.deepEqual(show.models, { runner: 'haiku', compounder: 'sonnet', planner: 'opus', critic: 'opus' });
  assert.equal(run(repo, 'wave', 'show', '1').wave, 'W01', 'W1, 1 and W01 name the same wave');
  assert.equal(run(repo, 'wave', 'show', 'W09').ok, false);
  const q2 = run(repo, 'queue');
  assert.deepEqual(q2.in_flight.sort(), ['C01', 'C03']);
});

test('wave make: --max, small band limit, finish band takes only culprit cards, stop band, card budget', () => {
  const cards = ['C01', 'C02', 'C03', 'C04', 'C05'].map((id, i) => h.makeCard(id, { covers: i === 0 ? ['D1', 'D2', 'D3'] : ['D1'] }));
  const repo = savedRepo({ cards });
  assert.deepEqual(run(repo, 'wave', 'make', '--max', '2').cards.map((c) => c.id), ['C01', 'C02']);
  run(repo, 'wave', 'close', 'W01');
  run(repo, 'usage', 'reading', ...OWN, '82');
  const small = run(repo, 'wave', 'make');
  assert.equal(small.band, 'small');
  assert.equal(small.cards.length, 3, 'band small allows 3 cards');
  run(repo, 'wave', 'close', small.wave);
  // A culprit at round 0 builds round 1; in the finish band ready cards wait.
  editBoard(repo, (b) => { addRound(b, 'C05', 0, 'pass', { status: 'culprit' }); });
  run(repo, 'usage', 'reading', ...OWN, '90');
  const fin = run(repo, 'wave', 'make');
  assert.deepEqual(fin.cards.map((c) => [c.id, c.round]), [['C05', 1]]);
  assert.equal(fin.band, 'finish');
  const closed = run(repo, 'wave', 'close', fin.wave);
  assert.deepEqual(closed.cards.map((c) => [c.id, c.status, c.round]), [['C05', 'ready', 1]],
    'the old round-0 pass record of the culprit does not count in this wave');
  const none = run(repo, 'wave', 'make');
  assert.equal(none.wave, null);
  assert.match(none.why, /usage band finish/);
  run(repo, 'usage', 'reading', ...OWN, '98');
  const stop = run(repo, 'wave', 'make');
  assert.equal(stop.wave, null);
  assert.match(stop.why, /usage band stop/);
  // Card budget: only 2 cards may ever start, and 2 have started.
  run(repo, 'usage', 'reading', ...OWN, '10');
  editBoard(repo, (b) => { for (const id of ['C01', 'C02', 'C03', 'C04']) b.cards[id].rounds = []; b.cards.C05.status = 'merged'; b.cards.C01.status = 'merged'; });
  run(repo, 'config', 'set', ...OWN, 'budget.max_cards', '2');
  const budget = run(repo, 'wave', 'make');
  assert.equal(budget.wave, null);
  assert.match(budget.why, /card budget reached/);
  // A culprit at the last fix round goes stuck instead of a round 3.
  run(repo, 'config', 'set', ...OWN, 'budget.max_cards', '60');
  editBoard(repo, (b) => { b.cards.C02.status = 'culprit'; b.cards.C02.round = 2; b.cards.C03.status = 'merged'; b.cards.C04.status = 'merged'; });
  const ex = run(repo, 'wave', 'make');
  assert.equal(ex.wave, null);
  assert.deepEqual(ex.stuck, ['C02']);
  assert.equal(readBoard(repo).cards.C02.status, 'stuck');
});

test('governor: bands, wave_limit and canary_due (unit)', () => {
  const cfg = JSON.parse(JSON.stringify(config.DEFAULTS));
  const b = defaultBoard();
  const now = T0 + 60000;
  const g = (pct) => { b.usage.readings = [{ pct, at: at(0), resets: null }]; return gov.governor(b, {}, cfg, now); };
  assert.deepEqual([g(79.99).band, g(79.99).wave_limit], ['normal', 6]);
  assert.deepEqual([g(80).band, g(80).wave_limit], ['small', 3]);
  assert.deepEqual([g(85).band, g(85).wave_limit], ['finish', 6]);
  assert.deepEqual([g(97).band, g(97).wave_limit], ['stop', 0]);
  cfg.waves.max_cards = 2;
  assert.equal(g(81).wave_limit, 2, 'small is min(3, max_cards)');
  assert.equal(wave.canaryDue(b, cfg, 1), false, 'one card, nothing queued before');
  assert.equal(wave.canaryDue(b, cfg, 2), true, 'two cards and no canary yet');
  b.counters.merged = 1;
  assert.equal(wave.canaryDue(b, cfg, 1), true, 'a card queued before and no canary yet');
  b.counters.canaries = 1;
  b.counters.merged_since_canary = 9;
  assert.equal(wave.canaryDue(b, cfg, 3), true, 'rules-13: a canary made but never checked does not count; the next wave is due again');
  b.counters.canaries_checked = 1;
  assert.equal(wave.canaryDue(b, cfg, 3), false);
  b.counters.merged_since_canary = 10;
  assert.equal(wave.canaryDue(b, cfg, 1), true, 'canary_every reached');
});

test('wave close: outcomes from the last round record, run cleared, idempotent', () => {
  const cards = ['C01', 'C02', 'C03', 'C04'].map((id, i) => h.makeCard(id, { covers: i === 0 ? ['D1', 'D2', 'D3'] : ['D1'] }));
  const repo = savedRepo({ cards });
  const w = run(repo, 'wave', 'make');
  assert.equal(w.cards.length, 4);
  const argsFile = 'factory/state/inbox/run-W01.json';
  h.writeFile(repo, argsFile, JSON.stringify({ root: repo, wave: 'W01', base: w.base }));
  const started = run(repo, 'run', 'started', 'W01', 'run-abc', '--script', '.claude/workflows/build-wave.js', '--args-file', argsFile);
  assert.equal(started.run.kind, 'wave');
  assert.equal(started.run.args.wave, 'W01');
  assert.deepEqual(run(repo, 'run', 'status').in_flight, ['W01']);
  editBoard(repo, (b) => {
    addRound(b, 'C01', 0, 'pass');
    addRound(b, 'C02', 0, 'fix');
    addRound(b, 'C03', 0, 'fix');
    addRound(b, 'C03', 1, 'fix');
    addRound(b, 'C03', 2, 'fix');
  });
  const r1 = run(repo, 'wave', 'close', 'W01');
  const by = Object.fromEntries(r1.cards.map((c) => [c.id, c]));
  assert.deepEqual([by.C01.status, by.C01.sha], ['queued', 'a'.repeat(40)]);
  assert.deepEqual([by.C02.status, by.C02.round, by.C02.blocking], ['ready', 1, 1]);
  assert.equal(by.C03.status, 'stuck', 'a fix needed after round 2 has no round left');
  assert.deepEqual([by.C04.status, by.C04.round], ['ready', 0], 'no record: back to ready');
  assert.deepEqual(r1.counts, { queued: 1, ready: 2, stuck: 1 });
  assert.ok(JSON.stringify(r1).length < 2100);
  const b = readBoard(repo);
  assert.equal(b.waves.W01.status, 'closed');
  assert.deepEqual(b.runs, {}, 'wave close clears its run');
  const r2 = run(repo, 'wave', 'close', 'W01');
  assert.deepEqual(r2, r1, 'a second close prints the same result');
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile(repo, 'waves', 'W01.result.json'), 'utf8')), (({ ok, ...rest }) => rest)(r1));
  assert.equal(readBoard(repo).cards.C02.round, 1);
  const w2 = run(repo, 'wave', 'make');
  assert.equal(w2.wave, 'W02');
  assert.deepEqual(w2.cards.map((c) => [c.id, c.round]), [['C02', 1], ['C04', 0]]);
  assert.equal(run(repo, 'wave', 'close', 'W77').ok, false);
});

// ---------------------------------------------------------------- usage and the kill check

test('usage: needs_reading, skip, 12 hours, 10 rounds, reset, pct_est', () => {
  const repo = savedRepo();
  let u = run(repo, 'usage', 'status', env(0));
  assert.equal(u.needs_reading, true);
  assert.deepEqual(u.needs_reading_why, ['no usage reading yet']);
  run(repo, 'usage', 'skip', ...OWN, env(0));
  assert.equal(run(repo, 'usage', 'status', env(60)).needs_reading, false, 'a skip covers 12 hours');
  assert.equal(run(repo, 'usage', 'status', env(12 * 60 + 1)).needs_reading, true);
  const r = run(repo, 'usage', 'reading', ...OWN, '50', '--resets', '2026-12-03T10:00:00Z', env(13 * 60));
  assert.equal(r.band, 'normal');
  assert.equal(r.pct_est, 50);
  assert.equal(r.needs_reading, false);
  assert.equal(r.last_reading.resets, '2026-12-03T10:00:00.000Z');
  editBoard(repo, (b) => { for (let i = 0; i < 10; i++) addRound(b, i % 2 ? 'C02' : 'C03', 0, 'fix', { at: at(14 * 60 + i) }); });
  u = run(repo, 'usage', 'status', env(15 * 60));
  assert.equal(u.rounds_since_reading, 10);
  assert.equal(u.pct_est, 50 + 10 * 0.4);
  assert.equal(u.needs_reading, true);
  assert.match(u.needs_reading_why.join(' '), /10 build rounds since the last reading/);
  u = run(repo, 'usage', 'status', env(3 * 24 * 60));
  assert.match(u.needs_reading_why.join(' '), /weekly limit has reset/);
  assert.equal(u.pct_est, 0, 'after the reset the old reading no longer counts; rounds before the reset neither');
  assert.equal(h.fac(repo, 'usage', 'reading', ...OWN, '120').exit, 1, 'a percent above 100 is a usage error');
  assert.equal(h.fac(repo, 'usage', 'reading', ...OWN, '5', '--resets', 'soon').exit, 1);
});

function killRepo(lastPct) {
  const repo = savedRepo({ config: { budget: { kill_check_after: 2 } } });
  editBoard(repo, (b) => {
    b.usage.readings.push({ pct: 10, at: at(0), resets: null });
    addRound(b, 'C01', 0, 'pass', { at: at(10), status: 'merged' });
    addRound(b, 'C02', 0, 'fix', { at: at(20) });
    addRound(b, 'C02', 1, 'pass', { at: at(30), status: 'merged' });
    addRound(b, 'C03', 0, 'pass', { at: at(40) });
    b.cards.C01.updated = at(11);
    b.cards.C02.updated = at(31);
    b.platform.ok = true;
  });
  const before = run(repo, 'usage', 'status', env(50));
  assert.equal(before.kill_check.due, true);
  assert.equal(before.kill_check.status, 'waiting');
  assert.equal(before.needs_reading, true, 'the kill check asks for a reading after the point');
  const r = run(repo, 'usage', 'reading', ...OWN, String(lastPct), env(60));
  return { repo, r };
}

test('kill check: passes when real usage is near the estimate', () => {
  const { repo, r } = killRepo(12); // 4 M rounds = 1.6% estimated, 2% real
  assert.equal(r.kill_check_ran, true);
  assert.equal(r.kill_check.status, 'passed');
  assert.equal(r.kill_check.rounds, 4);
  assert.equal(r.kill_check.ratio, 1.25);
  assert.equal(readBoard(repo).alarms['A-COST'], undefined);
  const again = run(repo, 'usage', 'calibrate', env(70));
  assert.equal(again.ran, false, 'the kill check runs once');
});

test('kill check: fails above kill_ratio, raises A-COST and next stops', () => {
  const { repo, r } = killRepo(16); // 6% real vs 1.6% estimated
  assert.equal(r.kill_check.status, 'failed');
  assert.ok(r.kill_check.ratio > 2.5);
  const b = readBoard(repo);
  assert.equal(b.alarms['A-COST'].open, true);
  const n = run(repo, 'next', env(70));
  assert.equal(n.action, 'stop');
  assert.deepEqual(n.alarms.map((a) => a.id), ['A-COST']);
  assert.match(n.ask, /A-COST/);
  const list = run(repo, 'alarm', 'list');
  assert.deepEqual(list.stop_open, ['A-COST']);
});

test('usage calibrate: not due, and waiting without readings', () => {
  const repo = savedRepo();
  const r = run(repo, 'usage', 'calibrate');
  assert.equal(r.ran, false);
  assert.match(r.why, /after 10 merged cards \(0 so far\)/);
  run(repo, 'config', 'set', ...OWN, 'budget.kill_check_after', '1');
  editBoard(repo, (b) => { addRound(b, 'C01', 0, 'pass', { status: 'merged' }); });
  const w = run(repo, 'usage', 'calibrate');
  assert.equal(w.ok, false);
  assert.match(w.problems[0], /needs a usage reading/);
});

// ---------------------------------------------------------------- next

test('next: a scripted sequence of board states walks the steps', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true });
  const next = (...a) => run(repo, 'next', ...a);
  // The usage reading comes first now (firstrun-7): a stop band must stop before the setup steps.
  assert.equal(next().action, 'ask-usage');
  run(repo, 'usage', 'skip', ...OWN);
  assert.equal(next().action, 'platform-check');
  editBoard(repo, (b) => { b.platform = { ok: true, at: at(0), checks: [], gold: true }; });
  assert.deepEqual(next(), { ok: true, action: 'plan', round: 1 });
  // A plan run in flight: wait, until a plan save records its result.
  h.writeFile(repo, 'factory/state/inbox/run-plan-1405.json', JSON.stringify({ root: repo, mode: 'plan', round: 1 }));
  run(repo, 'run', 'started', 'plan-1405', 'r1', '--script', '.claude/workflows/plan.js', '--args-file', 'factory/state/inbox/run-plan-1405.json');
  const wt = next();
  assert.equal(wt.action, 'wait');
  assert.deepEqual([wt.run.name, wt.run.kind, wt.run.script, wt.run.args.mode], ['plan-1405', 'plan', '.claude/workflows/plan.js', 'plan']);
  assert.equal(run(repo, 'plan', 'save', planDir(repo, 'plan')).ok, true);
  assert.equal(next().action, 'wait', 'contract-3: a plan save does not end the plan run (its critic still runs)');
  run(repo, 'plan', 'status');
  run(repo, 'plan', 'status');
  assert.equal(next().action, 'wait', 'plan status only reads');
  const done = run(repo, 'run', 'done', 'plan-1405');
  assert.deepEqual([done.ok, done.kind, done.halted], [true, 'plan', false]);
  assert.deepEqual(readBoard(repo).runs, {}, 'run done ends the plan run');
  assert.deepEqual(next(), { ok: true, action: 'wave', cards: ['C01'], band: 'normal' });
  // An open wave with no run recorded: wait, with the build-wave restart.
  const w = run(repo, 'wave', 'make');
  let n = next();
  assert.equal(n.action, 'wait');
  assert.deepEqual([n.run.name, n.run.synthetic, n.run.script, n.run.args.wave, n.run.args.base], ['W01', true, '.claude/workflows/build-wave.js', 'W01', w.base]);
  editBoard(repo, (b) => { addRound(b, 'C01', 0, 'pass'); b.cards.C01.status = 'queued'; });
  run(repo, 'wave', 'close', 'W01');
  assert.deepEqual(next(), { ok: true, action: 'train', queued: ['C01'] }, 'C02 and C03 wait on C01, so the train goes first');
  editBoard(repo, (b) => { b.cards.C01.status = 'merged'; b.counters.merged = 1; b.counters.merged_since_canary = 1; });
  assert.deepEqual(next().cards, ['C02', 'C03']);
  // A stop alarm wins over everything after it.
  run(repo, 'alarm', 'raise', 'A-REVIEW', 'a canary passed review');
  n = next();
  assert.equal(n.action, 'stop');
  assert.equal(n.alarms[0].id, 'A-REVIEW');
  run(repo, 'alarm', 'raise', 'A-CLAIM', 'claims mismatch on C02');
  assert.equal(next().alarms.length, 1, 'A-CLAIM is not a stop alarm');
  run(repo, 'alarm', 'close', ...OWN, 'A-REVIEW', 'prompt fixed, go on');
  assert.equal(next().action, 'wave');
  // A broken spec (no run in flight): fix-spec.
  const spec = fs.readFileSync(path.join(repo, 'SPEC.md'), 'utf8');
  fs.writeFileSync(path.join(repo, 'SPEC.md'), spec.replace(/## Done means[\s\S]*?## Rules/, '## Rules'));
  n = next();
  assert.equal(n.action, 'fix-spec');
  assert.ok(n.problems.length > 0);
  fs.writeFileSync(path.join(repo, 'SPEC.md'), spec);
  // Stuck and need cards go to recard.
  editBoard(repo, (b) => { b.cards.C02.status = 'stuck'; b.cards.C02.why = 'tests keep failing'; b.cards.C03.status = 'need'; });
  n = next();
  assert.equal(n.action, 'recard');
  assert.deepEqual(n.cards.map((c) => [c.id, c.status]), [['C02', 'stuck'], ['C03', 'need']]);
  assert.equal(n.cards[0].why, 'tests keep failing');
  // Enough queued cards: a train even though a card could build.
  run(repo, 'config', 'set', 'trains.max_cards', '2');
  editBoard(repo, (b) => { b.cards.C02.status = 'queued'; b.cards.C03.status = 'queued'; });
  assert.equal(next().action, 'train');
  // Band stop: stop (after the train step, before a wave).
  editBoard(repo, (b) => { b.cards.C02.status = 'merged'; b.cards.C03.status = 'merged'; b.usage.readings.push({ pct: 98, at: new Date().toISOString(), resets: null }); });
  n = next();
  assert.equal(n.action, 'stop');
  assert.match(n.why, /usage band stop/);
  editBoard(repo, (b) => { b.usage.readings.push({ pct: 20, at: new Date().toISOString(), resets: null }); });
  assert.deepEqual(next().cards, ['C04']);
  // Recheck when enough cards merged since the last one.
  editBoard(repo, (b) => { b.cards.C04.status = 'merged'; b.counters.merged_since_recheck = 20; });
  assert.deepEqual(next(), { ok: true, action: 'recheck', round: 1 });
  // Every card merged: finish, then the next finish round after gaps, then done.
  editBoard(repo, (b) => { b.counters.merged_since_recheck = 0; b.counters.rechecks = 1; });
  assert.deepEqual(next(), { ok: true, action: 'finish', round: 1 });
  // contract-4: D/F gaps of the finish go to a recard run (next decides, not the lead); SUITE never.
  editBoard(repo, (b) => { b.finish = { done: false, round: 1, gaps: [{ id: 'D2', text: 'x', why: 'no test' }, { id: 'SUITE', text: 'suite', why: 'red' }] }; });
  n = next();
  assert.equal(n.action, 'recard');
  assert.deepEqual([n.from, n.cards, n.gaps.map((g) => g.id)], ['finish', [], ['D2']]);
  h.writeFile(repo, 'factory/state/inbox/run-recard-1.json', JSON.stringify({ root: repo, mode: 'recard', round: 1, gaps: n.gaps }));
  run(repo, 'run', 'started', 'recard-1', 'r2', '--script', '.claude/workflows/plan.js', '--args-file', 'factory/state/inbox/run-recard-1.json');
  assert.ok(!fs.existsSync(path.join(repo, 'factory/state/inbox/run-recard-1.json')), 'D3: the args file is consumed');
  assert.equal(next().action, 'wait');
  run(repo, 'run', 'done', 'recard-1');
  assert.deepEqual([readBoard(repo).finish.recarded, readBoard(repo).finish.recard_tries], [1, 1], 'gaps handled; no card was added: one try');
  assert.deepEqual(next(), { ok: true, action: 'finish', round: 2 });
  editBoard(repo, (b) => { b.finish = { done: false, round: 1, gaps: [{ id: 'SUITE', text: 'suite', why: 'red' }] }; });
  assert.deepEqual(next(), { ok: true, action: 'finish', round: 2 }, 'a SUITE gap is never re-carded');
  editBoard(repo, (b) => { b.finish = { done: true, round: 2, gaps: [] }; });
  n = next();
  assert.equal(n.action, 'done');
  assert.equal(n.report, stateFile(repo, 'REPORT.md'));
  // Only parked cards (or cards waiting on them) left: ask the owner.
  run(repo, 'decision', 'add', 'Which login provider?', '--blocking', '--cards', 'C03');
  editBoard(repo, (b) => { b.finish.done = false; b.cards.C03.status = 'parked'; b.cards.C04.status = 'ready'; b.cards.C04.rounds = []; });
  n = next();
  assert.equal(n.action, 'ask-owner');
  assert.deepEqual(n.items.map((i) => i.text), ['Which login provider?']);
  assert.deepEqual(n.parked.map((p) => p.id), ['C03']);
  // Nothing applies: a card marked building with no open wave blocks C04.
  editBoard(repo, (b) => { b.cards.C03.status = 'building'; });
  n = next();
  assert.equal(n.action, 'stop');
  assert.match(n.why, /^nothing to do: .*C04 on C03 \(building\).*marked building but no wave is open/);
});

test('next --lead beats the lock; another live lead makes next stop; a stale lock is taken', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true });
  const a = run(repo, 'lead', 'start', env(0));
  assert.equal(a.ok, true);
  assert.match(a.token, /^[0-9a-f]{24}$/);
  run(repo, 'next', '--lead', a.token, env(100));
  assert.equal(readBoard(repo).lead.beat, at(100), 'next --lead beats the lock');
  const other = run(repo, 'next', '--lead', 'not-the-token', env(150));
  assert.equal(other.action, 'stop');
  assert.match(other.why, /another lead session/);
  const late = run(repo, 'next', '--lead', 'not-the-token', env(100 + 121));
  assert.notEqual(late.action, 'stop', 'the lock went stale, so this lead takes it');
  assert.equal(readBoard(repo).lead.token, 'not-the-token');
  assert.equal(h.fac(repo, 'next', '--lead').exit, 1, '--lead without a token is a usage error');
});

// ---------------------------------------------------------------- lead lock

test('lead lock: held, stale after 120 minutes, beat and stop need the token', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true });
  const a = run(repo, 'lead', 'start', env(0));
  const b = run(repo, 'lead', 'start', env(30));
  assert.equal(b.ok, false);
  assert.equal(b.held_by, a.id);
  assert.equal(b.age_min, 30);
  assert.equal(run(repo, 'lead', 'beat', a.token, env(100)).ok, true);
  assert.equal(run(repo, 'lead', 'start', env(219)).ok, false, '119 minutes after the beat it is still held');
  const c = run(repo, 'lead', 'start', env(221));
  assert.equal(c.ok, true, 'stale after 120 minutes without a beat');
  assert.equal(c.replaced_stale, a.id);
  assert.equal(run(repo, 'lead', 'beat', a.token, env(222)).ok, false, 'the old token lost the lock');
  assert.equal(run(repo, 'lead', 'stop', a.token, env(223)).ok, false);
  assert.equal(run(repo, 'lead', 'stop', c.token, env(224)).stopped, true);
  assert.equal(readBoard(repo).lead, null);
  assert.equal(h.fac(repo, 'lead', 'beat').exit, 1, 'beat without a token is a usage error');
});

// ---------------------------------------------------------------- decisions and lessons

test('decisions: answer unparks linked cards with the owner words; two blocking questions; refusals', () => {
  const repo = savedRepo({ questions: [{ text: 'Close polls at noon?', blocking: true, cards: ['C03'] }] });
  const add = run(repo, 'decision', 'add', 'Which font?', '--blocking', '--cards', 'C02,C03');
  assert.deepEqual(add.parked, ['C02'], 'C03 is parked already');
  assert.equal(readBoard(repo).cards.C02.status, 'parked');
  const list = run(repo, 'decision', 'list');
  assert.deepEqual(list.open.map((q) => q.n), [1, 2]);
  assert.deepEqual(list.parked.map((p) => p.id).sort(), ['C02', 'C03']);
  const a1 = run(repo, 'decision', 'answer', ...OWN, '1', 'Yes, close at noon');
  assert.deepEqual(a1.unparked, []);
  assert.deepEqual(a1.still_parked, ['C03'], 'decision 2 still blocks C03');
  const a2 = run(repo, 'decision', 'answer', ...OWN, '2', 'Use the system font');
  assert.deepEqual(a2.unparked.sort(), ['C02', 'C03']);
  const b = readBoard(repo);
  assert.equal(b.cards.C03.status, 'ready');
  const c3 = JSON.parse(fs.readFileSync(stateFile(repo, 'cards', 'C03.json'), 'utf8'));
  assert.match(c3.notes, /Owner: Yes, close at noon\nOwner: Use the system font$/);
  assert.equal(run(repo, 'decision', 'answer', ...OWN, '2', 'again').ok, false);
  assert.equal(run(repo, 'decision', 'answer', ...OWN, '9', 'x').ok, false);
  assert.equal(run(repo, 'decision', 'add', 'x?', '--cards', 'C99').ok, false);
  assert.match(fs.readFileSync(stateFile(repo, 'DECISIONS.md'), 'utf8'), /## Answered[\s\S]*Use the system font/);
  assert.equal(h.fac(repo, 'decision', 'answer', ...OWN, 'one', 'x').exit, 1);
  // The owner's words fac appends to DECISIONS.md survive a later rewrite (G-CORE request 6).
  assert.equal(run(repo, 'alarm', 'raise', 'A-COST', 'usage above the estimate').ok, true);
  assert.equal(run(repo, 'alarm', 'close', 'A-COST', '--owner', 'go on, blue sky').ok, true);
  assert.match(fs.readFileSync(stateFile(repo, 'DECISIONS.md'), 'utf8'), /owner, alarm close A-COST: go on, blue sky/);
  assert.equal(run(repo, 'decision', 'add', 'Which colour?').ok, true);
  const md = fs.readFileSync(stateFile(repo, 'DECISIONS.md'), 'utf8');
  assert.match(md, /## Owner words\n[\s\S]*\n- \S+ owner, alarm close A-COST: go on, blue sky/);
  assert.match(md, /owner, decision answer 2: the owner said so/);
  assert.match(md, /Which colour\?/);
});

test('lesson add: rule, test and note forms; the 40-rule cap; bad lessons write nothing', () => {
  const repo = savedRepo();
  const base = { belief_before: 'Empty input is fine.', belief_after: 'Empty input must be refused.', evidence: { card: 'C02', round: 1, finding: 'POST with an empty name crashed' } };
  const write = (name, obj) => { h.writeFile(repo, `factory/state/inbox/${name}.json`, JSON.stringify(obj)); return `factory/state/inbox/${name}.json`; };
  const rule = run(repo, 'lesson', 'add', write('l1', { ...base, form: 'rule', rule_text: 'Refuse empty names with 400.' }));
  assert.equal(rule.ok, true);
  assert.match(fs.readFileSync(stateFile(repo, 'RULES.md'), 'utf8'), /^- Refuse empty names with 400\. \(lesson from C02 r1\)$/m);
  assert.equal(run(repo, 'lesson', 'add', write('l1b', { ...base, form: 'rule', rule_text: 'Refuse empty names with 400.' })).ok, false, 'a rule twice');
  const card = h.makeCard('L01', { title: 'Guard empty names', tests: ['tests/l01.test.js'], may_touch: ['tests/l01.test.js'], covers: [], reason: 'plan' });
  delete card.risk;
  const t = run(repo, 'lesson', 'add', write('l2', { ...base, form: 'test', card }));
  assert.equal(t.ok, true, JSON.stringify(t.problems));
  assert.equal(t.card, 'L01');
  const stored = JSON.parse(fs.readFileSync(stateFile(repo, 'cards', 'L01.json'), 'utf8'));
  assert.deepEqual([stored.reason, stored.risk], ['lesson', 'M'], 'reason lesson; risk from the tier rule (a test outside docs is M)');
  assert.match(stored.notes, /Lesson from C02 round 1/);
  assert.equal(readBoard(repo).cards.L01.status, 'ready');
  const noId = { ...card };
  delete noId.id;
  noId.tests = ['tests/l02.test.js'];
  noId.may_touch = ['tests/l02.test.js'];
  assert.equal(run(repo, 'lesson', 'add', write('l3', { ...base, form: 'test', card: noId })).card, 'L02', 'an id is given when missing');
  const note = run(repo, 'lesson', 'add', write('l4', { ...base, form: 'note' }));
  assert.equal(note.ok, true);
  const lessons = fs.readFileSync(stateFile(repo, 'LESSONS.md'), 'utf8');
  assert.equal((lessons.match(/^## /gm) || []).length, 4, 'every lesson goes to LESSONS.md');
  assert.match(lessons, /\(note\)\n- Before: Empty input is fine\.\n- After: Empty input must be refused\./);
  // Bad lessons: nothing written.
  const bad = run(repo, 'lesson', 'add', write('l5', { ...base, form: 'rule' }));
  assert.equal(bad.ok, false);
  const badCard = run(repo, 'lesson', 'add', write('l6', { ...base, form: 'test', card: { ...card, id: 'L09', may_touch: ['factory/x.js'] } }));
  assert.equal(badCard.ok, false);
  assert.equal(fs.readFileSync(stateFile(repo, 'LESSONS.md'), 'utf8'), lessons);
  // The cap: 40 rules.
  fs.writeFileSync(stateFile(repo, 'RULES.md'), Array.from({ length: 40 }, (_, i) => `- rule ${i}`).join('\n') + '\n');
  const full = run(repo, 'lesson', 'add', write('l7', { ...base, form: 'rule', rule_text: 'One more rule.' }));
  assert.equal(full.ok, false);
  assert.match(full.problems[0], /40 rules/);
});

// ---------------------------------------------------------------- status, report, log

test('status writes STATE.md and raises A-SECRET once per new guard block', () => {
  const repo = savedRepo();
  const s1 = run(repo, 'status');
  assert.equal(s1.ok, true);
  assert.equal(s1.next, 'ask-usage');
  assert.equal(s1.cards.live, 4);
  assert.ok(fs.existsSync(s1.state_file));
  const guard = stateFile(repo, 'guard.log');
  const line = (kind) => JSON.stringify({ t: at(0), kind, tool: 'Read', ctx: 'worktree', why: 'secret file', target: '.env' }) + '\n';
  fs.appendFileSync(guard, line('write') + line('secret'));
  const s2 = run(repo, 'status');
  assert.deepEqual(s2.raised, ['A-SECRET']);
  assert.equal(s2.next, 'stop');
  assert.equal(run(repo, 'status').raised, undefined, 'the same block is not raised twice');
  run(repo, 'alarm', 'close', ...OWN, 'A-SECRET', 'it was the probe test');
  assert.deepEqual(run(repo, 'status').alarms_open, []);
  fs.appendFileSync(guard, line('secret'));
  const n = run(repo, 'next');
  assert.equal(n.action, 'stop', 'next checks guard.log too');
  assert.equal(n.alarms[0].id, 'A-SECRET');
  assert.equal(readBoard(repo).alarms['A-SECRET'].seen, 2);
});

test('REPORT.md and STATE.md stay within 120 and 150 lines with a big board; report and log output', () => {
  const ids = Array.from({ length: 170 }, (_, i) => `C${String(i + 1).padStart(3, '0')}`);
  const cards = ids.map((id, i) => h.makeCard(id, { covers: i === 0 ? ['D1', 'D2', 'D3'] : ['D1'], needs: i ? ['C001'] : [] }));
  const questions = Array.from({ length: 20 }, (_, i) => ({ text: `Question ${i + 1}?`, blocking: i < 5, cards: [ids[i + 1]] }));
  const repo = savedRepo({ cards, questions, config: { budget: { max_cards: 200 } } });
  editBoard(repo, (b) => {
    for (let i = 1; i <= 15; i++) b.waves[`W${String(i).padStart(2, '0')}`] = { status: 'closed', made: at(i), closed: at(i + 1), base: 'b'.repeat(40), cards: ['C001'] };
    for (let i = 1; i <= 15; i++) b.trains[`T${String(i).padStart(2, '0')}`] = { result: 'green', cards: ['C001'], merged: ['C001'] };
    for (let i = 0; i < 15; i++) b.alarms[`A-X${i}`] = { open: i % 2 === 0, why: 'test alarm', opened: at(i), closed: null, words: null };
    b.alarms['A-HALT'] = { open: true, why: 'two nulls in a row', opened: at(0), closed: null, words: null };
    addRound(b, 'C001', 0, 'pass', { status: 'merged' });
    addRound(b, 'C002', 0, 'fix');
    b.usage.readings = Array.from({ length: 8 }, (_, i) => ({ pct: 10 + i, at: at(i * 10), resets: null }));
  });
  for (let i = 0; i < 12; i++) h.fac(repo, 'alarm', 'raise', `A-Y${i}`, 'x '.repeat(200));
  const s = run(repo, 'status');
  const stateLines = fs.readFileSync(s.state_file, 'utf8').split('\n').length;
  assert.ok(stateLines <= 150, `STATE.md has ${stateLines} lines`);
  assert.match(fs.readFileSync(s.state_file, 'utf8'), /more cards/);
  const r = run(repo, 'report');
  const text = fs.readFileSync(r.path, 'utf8');
  assert.ok(text.split('\n').length <= 120, `REPORT.md has ${text.split('\n').length} lines`);
  assert.match(r.headline, /1 of 170 cards merged/);
  assert.ok(r.needs_you.some((x) => /Alarm A-HALT/.test(x)));
  assert.match(text, /First-try pass rate: 1 of 2 cards \(50%\)/);
  assert.match(text, /Fix rounds: 0/);
  assert.match(text, /How to run the prototype\n- Name: Lunch poll/);
  assert.match(text, /ETA to done: about \d+ h \d+ min/);
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(r.dated, stateFile(repo, 'reports', `REPORT-${day}.md`));
  assert.equal(run(repo, 'report').dated, undefined, 'the dated copy is written once a day');
  assert.equal(run(repo, 'report', '--final').dated, r.dated, '--final rewrites it');
  assert.ok(h.fac(repo, 'report').stdout.length < 4096);
  const log = run(repo, 'log', '--n', '200');
  assert.ok(JSON.stringify(log).length < 4096);
  assert.ok(log.events.length > 0);
  assert.equal(run(repo, 'log', '--n', '2').events.length, 2);
  assert.equal(run(repo, 'log', '--n', '0').ok, false);
});

test('contract-3: plan status is read-only; only run done ends a recard run; run status lists runs', () => {
  const repo = savedRepo();
  run(repo, 'run', 'started', 'recard-1520', 'r9', '--script', '.claude/workflows/plan.js');
  editBoard(repo, (b) => { b.cards.C02.status = 'stuck'; b.runs['recard-1520'].args = { mode: 'recard' }; b.runs['recard-1520'].kind = 'recard'; });
  assert.equal(run(repo, 'next').action, 'wait');
  const before = fs.readFileSync(boardFile(repo), 'utf8');
  run(repo, 'plan', 'status');
  run(repo, 'plan', 'status');
  assert.equal(fs.readFileSync(boardFile(repo), 'utf8'), before, 'plan status changes nothing');
  assert.equal(run(repo, 'next').action, 'wait', 'the recard run is still in flight after two plan status calls');
  const done = run(repo, 'run', 'done', 'recard-1520');
  assert.equal(done.kind, 'recard');
  assert.deepEqual(readBoard(repo).runs, {}, 'run done ends it');
  assert.equal(readBoard(repo).cards.C02.recard_tries, 1, 'the card is still stuck after the recard run: one try');
  const rs = run(repo, 'run', 'started', 'finish-1710', 'r10', '--args-file', 'factory/state/inbox/nope.json');
  assert.equal(rs.run.kind, 'finish');
  assert.ok(rs.warnings.some((w) => /could not read the args file/.test(w)));
  editBoard(repo, (b) => { b.finish = { done: false, round: 1, gaps: [], at: new Date(Date.now() + 1000).toISOString() }; });
  const st = run(repo, 'run', 'status');
  assert.equal(st.runs[0].has_result, true, 'a finish decide recorded after the run started');
  assert.deepEqual(st.in_flight, []);
  assert.equal(h.fac(repo, 'run', 'started', 'bad name', 'x').exit, 1);
});

// ---------------------------------------------------------------- loop limits (D8), spec commits (D9), inbox files (D3)

/** A saved plan with four independent cards that never overlap, the platform passed and a usage skip. */
function loopRepo(opts = {}) {
  const cards = ['C01', 'C02', 'C03', 'C04'].map((id, i) => h.makeCard(id, { covers: i === 0 ? ['D1', 'D2', 'D3'] : ['D1'] }));
  const repo = savedRepo({ cards, ...opts });
  editBoard(repo, (b) => { b.platform = { ok: true, at: at(0), checks: [], gold: true }; });
  run(repo, 'usage', 'skip', ...OWN);
  return repo;
}

test('D8 lost agents: no agent result in two waves sends a card to stuck; a result resets the strikes', () => {
  const repo = loopRepo();
  assert.deepEqual(run(repo, 'wave', 'make', '--max', '2').cards.map((c) => c.id), ['C01', 'C02']);
  editBoard(repo, (b) => { addRound(b, 'C02', 0, 'fix'); });
  let c = run(repo, 'wave', 'close', 'W01');
  let b = readBoard(repo);
  assert.deepEqual([b.cards.C01.status, b.cards.C01.lost], ['ready', 1], 'one strike: built again');
  assert.deepEqual([b.cards.C02.status, b.cards.C02.lost, b.cards.C02.round], ['ready', 0, 1]);
  assert.deepEqual(run(repo, 'wave', 'make', '--max', '2').cards.map((x) => x.id), ['C01', 'C02']);
  c = run(repo, 'wave', 'close', 'W02');
  b = readBoard(repo);
  assert.deepEqual([b.cards.C01.status, b.cards.C01.why], ['stuck', 'no agent result twice'], 'two strikes: stuck, not built a third time');
  assert.deepEqual([b.cards.C02.status, b.cards.C02.lost], ['ready', 1]);
  assert.equal(c.counts.stuck, 1);
  const n = run(repo, 'next');
  assert.equal(n.action, 'recard');
  assert.deepEqual(n.cards.map((x) => x.id), ['C01']);
  // A result resets the strikes.
  editBoard(repo, (bb) => { bb.cards.C01.status = 'merged'; });
  run(repo, 'wave', 'make', '--max', '1');
  editBoard(repo, (bb) => { addRound(bb, 'C02', 1, 'ask'); });
  run(repo, 'wave', 'close', 'W03');
  assert.equal(readBoard(repo).cards.C02.lost, 0);
});

test('contract-2 A-HALT: two halted runs of one kind in a row raise it; a completed run resets the count', () => {
  const repo = loopRepo();
  const waveRound = (W, opts) => {
    const w = run(repo, 'wave', 'make', '--max', '1');
    assert.equal(w.wave, W);
    editBoard(repo, (b) => { for (const x of w.cards) addRound(b, x.id, x.round, 'ask'); });
    return run(repo, 'wave', 'close', W, ...(opts ? ['--halted', opts] : []));
  };
  let r = waveRound('W01', 'two nulls in a row');
  assert.equal(r.alarm, undefined);
  assert.equal(r.halted, 'two nulls in a row');
  assert.equal(readBoard(repo).halts.wave.count, 1);
  waveRound('W02', null);
  assert.equal(readBoard(repo).halts.wave.count, 0, 'a wave that completes resets the count');
  waveRound('W03', 'the builder model is not available');
  r = waveRound('W04', 'the builder model is not available');
  assert.equal(r.alarm, 'A-HALT');
  const n = run(repo, 'next');
  assert.equal(n.action, 'stop');
  assert.deepEqual(n.alarms.map((a) => a.id), ['A-HALT']);
  assert.match(n.alarms[0].why, /2 wave runs in a row halted.*builder model/);
  // The same wave closed again with --halted is not counted twice.
  run(repo, 'alarm', 'close', ...OWN, 'A-HALT', 'model fixed');
  run(repo, 'wave', 'close', 'W04', '--halted', 'again');
  assert.equal(readBoard(repo).halts.wave.count, 2);
  assert.equal(readBoard(repo).alarms['A-HALT'].open, false);
  // run done --halted counts other kinds (plan, platform, finish, recheck) the same way.
  run(repo, 'run', 'started', 'plan-1', 'r1', '--script', '.claude/workflows/plan.js');
  assert.equal(run(repo, 'run', 'done', 'plan-1', '--halted', 'planner gave no result').halts_in_a_row, 1);
  const unknown = run(repo, 'run', 'done', 'plan-2', '--halted', 'planner gave no result');
  assert.match(unknown.warnings[0], /no run plan-2 is recorded/);
  assert.equal(unknown.alarm, 'A-HALT');
  assert.equal(readBoard(repo).alarms['A-HALT'].open, true);
});

test('D8 recard tries: a card still stuck after two recard runs is parked with a blocking question', () => {
  const repo = loopRepo();
  editBoard(repo, (b) => { b.cards.C02.status = 'stuck'; b.cards.C02.why = 'needs a protected path'; });
  const recardRun = (name) => {
    const n = run(repo, 'next');
    assert.equal(n.action, 'recard');
    const rel = `factory/state/inbox/run-${name}.json`;
    h.writeFile(repo, rel, JSON.stringify({ root: repo, mode: 'recard', round: 1, cards: n.cards }));
    run(repo, 'run', 'started', name, 'pending', '--script', '.claude/workflows/plan.js', '--args-file', rel);
    const real = run(repo, 'run', 'started', name, `id-${name}`, '--script', '.claude/workflows/plan.js', '--args-file', rel);
    assert.equal(real.run.kind, 'recard', 'the args of the pending record carry over (the file was consumed)');
    assert.equal(run(repo, 'next').action, 'wait');
    return run(repo, 'run', 'done', name);
  };
  const first = recardRun('recard-1');
  assert.equal(first.parked, undefined);
  assert.equal(readBoard(repo).cards.C02.recard_tries, 1);
  const second = recardRun('recard-2');
  assert.deepEqual(second.parked, ['C02']);
  const b = readBoard(repo);
  assert.equal(b.cards.C02.status, 'parked');
  const q = run(repo, 'decision', 'list').open.find((x) => x.cards.includes('C02'));
  assert.ok(q && q.blocking, 'a blocking question for the owner');
  assert.notEqual(run(repo, 'next').action, 'recard', 'no third recard run');
  assert.equal(run(repo, 'run', 'done', 'recard-2').parked, undefined, 'a repeated run done changes no card');
});

// Ledger events for a wave every 20 minutes from minute a to minute b, so the whole span counts as
// active build time (V2-3: gaps over 30 minutes between a wave's events do not count).
function busyWave(repo, W, a, b) {
  const lines = [];
  for (let m = a; m <= b; m += 20) lines.push(JSON.stringify({ t: at(m), ev: 'gate', wave: W }));
  fs.appendFileSync(stateFile(repo, 'ledger.jsonl'), lines.join('\n') + '\n');
}

test('D8 time box: next stops past budget.max_hours (or the SPEC hours) of build time', () => {
  const repo = loopRepo();
  editBoard(repo, (b) => {
    b.waves.W01 = { status: 'closed', made: at(0), closed: at(300), base: 'b'.repeat(40), cards: [] };
    b.trains.T01 = { id: 'T01', result: 'green', cards: [], merged: [], seconds: 2 * 3600 };
    b.counters.wave = 1;
  });
  busyWave(repo, 'W01', 0, 300);
  assert.equal(run(repo, 'next').action, 'wave', '7 h is inside the default 8 h');
  editBoard(repo, (b) => { b.waves.W02 = { status: 'closed', made: at(400), closed: at(470), base: 'b'.repeat(40), cards: [] }; b.counters.wave = 2; });
  busyWave(repo, 'W02', 400, 470);
  const n = run(repo, 'next');
  assert.equal(n.action, 'stop');
  assert.match(n.why, /^time box reached: 8\.2 h of build time \(budget\.max_hours 8\)/);
  assert.match(n.ask, /config set budget\.max_hours 13 --owner/);
  run(repo, 'config', 'set', ...OWN, 'budget.max_hours', '12');
  assert.equal(run(repo, 'next').action, 'wave');
  // The SPEC's "at most N hours" wins when it is smaller.
  const ledger = require('../lib/state').readLedger(repo, 0);
  const unit = gov.timeBox(readBoard(repo), { budget: { max_hours: 12 } }, { limits: { max_hours: 6, max_cards: null } }, undefined, ledger);
  assert.deepEqual([unit.limit, unit.from, unit.over], [6, 'spec', true]);
});

test('V2-3: the time box counts active time only: a wave left open overnight does not count the night', () => {
  // The evidence scenario: a wave made 9 h ago, closed now with no work in between.
  const repo = loopRepo();
  assert.equal(h.fac(repo, 'wave', 'make', '--max', '1', env(0)).json.ok, true);
  run(repo, 'wave', 'close', 'W01');
  let n = run(repo, 'next');
  assert.ok(!(n.action === 'stop' && /time box/.test(n.why || '')), 'a wave closed after a long pause is not 9 h of build time: ' + JSON.stringify(n));
  // An open wave: 40 busy minutes in the evening, then the app was closed for the night.
  const repo2 = loopRepo();
  const T = Date.now();
  const iso = (min) => new Date(T + min * 60000).toISOString();
  editBoard(repo2, (b) => {
    b.waves.W01 = { status: 'open', made: iso(-600), base: 'b'.repeat(40), cards: ['C01'] };
    b.cards.C01.status = 'building';
    b.counters.wave = 1;
  });
  fs.appendFileSync(stateFile(repo2, 'ledger.jsonl'), [-600, -590, -575, -560].map((m) => JSON.stringify({ t: iso(m), ev: 'commit', card: 'C01' })).join('\n') + '\n');
  const box = gov.timeBox(readBoard(repo2), config.DEFAULTS, null, T, require('../lib/state').readLedger(repo2, 0));
  assert.equal(box.hours, 0.7, '40 active minutes, not 10 hours');
  assert.equal(box.over, false);
  // The unit rule: gaps over 30 minutes drop out, gaps up to 30 minutes count; events of other waves and cards do not count.
  const w = { status: 'closed', made: at(0), closed: at(200), cards: ['C01'] };
  const ev = [{ t: at(10), ev: 'begin', card: 'C01' }, { t: at(40), ev: 'commit', card: 'C01' }, { t: at(150), ev: 'gate', card: 'C01' },
    { t: at(180), ev: 'decide', card: 'C01' }, { t: at(100), ev: 'gate', card: 'C09' }, { t: at(120), ev: 'wave-make', wave: 'W02' }];
  assert.equal(gov.waveActiveMs('W01', w, ev, Date.now()) / 60000, 10 + 30 + 30 + 20, 'made..10, 10..40, 150..180, 180..200 (closed)');
  assert.equal(gov.waveActiveMs('W01', { ...w, status: 'open', closed: null }, ev, Date.parse(at(190))) / 60000, 10 + 30 + 30 + 10, 'an open wave counts up to now');
  assert.equal(gov.buildHours({ waves: { W01: w }, trains: { T01: { seconds: 3600 } } }, Date.now(), ev), 1 + 90 / 60, 'train seconds count as before');
});

test('V2-2: when the SPEC sets the time box or the card limit, the stop asks for a SPEC.md edit, not a config change that does nothing', () => {
  const repo = loopRepo();
  const specFile = path.join(repo, 'SPEC.md');
  const original = fs.readFileSync(specFile, 'utf8');
  const withLimits = (line) => fs.writeFileSync(specFile, `${original.replace(/\s*$/, '')}\n\n## Budget and limits\n\n- ${line}\n`);
  withLimits('At most 6 hours of build time.');
  editBoard(repo, (b) => {
    b.waves.W01 = { status: 'closed', made: at(0), closed: at(420), base: 'b'.repeat(40), cards: [] };
    b.counters.wave = 1;
  });
  busyWave(repo, 'W01', 0, 420);
  const n = run(repo, 'next');
  assert.deepEqual([n.action, n.limit, n.from], ['stop', 6, 'spec']);
  assert.match(n.why, /the SPEC allows 6 h/);
  assert.match(n.ask, /"At most 6 hours" under Budget and limits/);
  assert.match(n.ask, /SPEC\.md themselves/);
  // Raising only the config changes nothing, and the ask still says so.
  run(repo, 'config', 'set', ...OWN, 'budget.max_hours', '12');
  const again = run(repo, 'next');
  assert.deepEqual([again.action, again.limit, again.from], ['stop', 6, 'spec']);
  assert.match(again.ask, /SPEC\.md/);
  assert.doesNotMatch(again.ask, /^Give it more time\? \(config set/);
  // The owner edits the SPEC line: the factory goes on.
  withLimits('At most 20 hours of build time.');
  assert.equal(run(repo, 'next').action, 'wave');
  // The card limit from the SPEC asks for a SPEC edit too.
  const lim = gov.cardLimit(config.DEFAULTS, { limits: { max_cards: 3, max_hours: null } });
  assert.deepEqual(lim, { max: 3, from: 'spec' });
  assert.deepEqual(gov.cardLimit(config.DEFAULTS, { limits: { max_cards: 300, max_hours: null } }), { max: 60, from: 'config' });
  withLimits('At most 2 cards.');
  editBoard(repo, (b) => { b.cards.C01.status = 'merged'; b.cards.C02.status = 'merged'; });
  const cb = run(repo, 'next');
  assert.deepEqual([cb.action, cb.from], ['stop', 'spec'], JSON.stringify(cb));
  assert.match(cb.why, /card budget reached/);
  assert.match(cb.ask, /"At most 2 cards" under Budget and limits in SPEC\.md/);
});

test('D8 spec limits: plan check and the card budget use the smaller of SPEC and config', () => {
  const plan = require('../lib/plan');
  const cfg = JSON.parse(JSON.stringify(config.DEFAULTS));
  const set = Object.fromEntries(basicCards().map((c) => [c.id, { card: c, status: 'ready' }]));
  const spec = { ok: true, done_means: [], rules: [], limits: { max_cards: 3, max_hours: null } };
  const r = plan.planCheck(set, cfg, spec);
  assert.ok(r.problems.some((p) => /4 cards is above the SPEC limit of 3 cards/.test(p)), JSON.stringify(r.problems));
  assert.equal(gov.governor(defaultBoard(), {}, cfg, T0, spec).max_cards_left, 3);
  assert.equal(gov.governor(defaultBoard(), {}, cfg, T0, null).max_cards_left, 60);
});

test('D9 plan save commits SPEC.md and spec/ with the config ("spec frozen")', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true });
  // The owner edited SPEC.md and dropped a design page into spec/ without committing.
  fs.appendFileSync(path.join(repo, 'SPEC.md'), '\nOne more note from the owner.\n');
  h.writeFile(repo, 'spec/screens.md', '# Screens\n\nThe poll page.\n');
  const r = run(repo, 'plan', 'save', planDir(repo, 'plan'));
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(h.git(repo, 'log', '-1', '--format=%s'), 'factory: plan saved (spec frozen)');
  const files = h.git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort();
  assert.deepEqual(files, ['SPEC.md', 'factory/config.json', 'spec/screens.md']);
  assert.equal(h.git(repo, 'status', '--porcelain'), '', 'main is clean for the train');
  assert.ok(!fs.existsSync(path.join(repo, 'factory', 'state', 'inbox', 'plan')), 'D3: the plan folder is consumed');
});

// The codebase study notes the planner writes (the five headings codebase save asks for).
const NOTES = [
  '# Codebase notes', '', '## Stack', 'Node.js 20, Express 4, npm.', '', '## Folder map', '- src/: the server', '- web/: the pages', '',
  '## How to run and test', 'npm start; npm test', '', '## House style', 'camelCase, one module per file, node:test.', '',
  '## Frontend', 'web/components holds the buttons and forms; web/tokens.css the colours.', '',
].join('\n');

test('codebase study: plan status and next ask for it only while codebase/ exists and spec/codebase.md does not; codebase save stores it once; plan save commits it', () => {
  // No codebase/ folder: no study, and codebase save is refused.
  const plain = h.makeRepo({ suite: 'flow', spec: true, node: true });
  let st = run(plain, 'plan', 'status');
  assert.deepEqual([st.codebase, st.study], [false, false]);
  h.writeFile(plain, 'factory/state/inbox/codebase.md', NOTES);
  let r = run(plain, 'codebase', 'save', 'factory/state/inbox/codebase.md');
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /no codebase\/ folder/);
  assert.ok(!fs.existsSync(path.join(plain, 'spec', 'codebase.md')));

  // With codebase/ (committed in the first commit, as new-prototype.sh does).
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true, files: { 'codebase/README.md': '# Shop\n', 'codebase/src/app.js': 'module.exports = 1;\n' } });
  st = run(repo, 'plan', 'status');
  assert.deepEqual([st.codebase, st.study], [true, true]);
  run(repo, 'usage', 'skip', ...OWN);
  editBoard(repo, (b) => { b.platform = { ok: true, at: at(0), checks: [], gold: true }; });
  assert.deepEqual(run(repo, 'next'), { ok: true, action: 'plan', round: 1, study: true });

  // Bad notes: missing heading, a secret, a file outside the inbox. Nothing is written; the inbox file stays.
  h.writeFile(repo, 'factory/state/inbox/bad.md', NOTES.replace('## Frontend', '## Screens') + '\nconst k = "AKIA' + 'ABCDEFGHIJKLMNOP";\n');
  r = run(repo, 'codebase', 'save', 'factory/state/inbox/bad.md');
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /missing the heading "## Frontend"/.test(p)), JSON.stringify(r.problems));
  assert.ok(r.problems.some((p) => /looks like a secret \(AWS access key\)/.test(p)));
  assert.ok(!r.problems.some((p) => p.includes('AKIA')), 'the secret is never repeated');
  assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'inbox', 'bad.md')), 'kept for a fix');
  h.writeFile(repo, 'notes.md', NOTES);
  r = run(repo, 'codebase', 'save', 'notes.md');
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /outside factory\/state\/inbox/);
  assert.ok(!fs.existsSync(path.join(repo, 'spec', 'codebase.md')));
  fs.rmSync(path.join(repo, 'notes.md'));

  // Good notes: stored as spec/codebase.md, the inbox file consumed, the study done.
  h.writeFile(repo, 'factory/state/inbox/codebase.md', NOTES.replace(/\n/g, '\r\n'));
  r = run(repo, 'codebase', 'save', 'factory/state/inbox/codebase.md');
  assert.deepEqual([r.ok, r.file], [true, 'spec/codebase.md'], JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(repo, 'spec', 'codebase.md'), 'utf8'), NOTES.replace(/\s*$/, '\n'));
  assert.ok(!fs.existsSync(path.join(repo, 'factory', 'state', 'inbox', 'codebase.md')), 'consumed');
  st = run(repo, 'plan', 'status');
  assert.deepEqual([st.codebase, st.study], [true, false]);
  assert.deepEqual(run(repo, 'next'), { ok: true, action: 'plan', round: 1 });
  h.writeFile(repo, 'factory/state/inbox/again.md', NOTES);
  r = run(repo, 'codebase', 'save', 'factory/state/inbox/again.md');
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /exists already/);
  assert.ok(run(repo, 'log', '--n', '50').events.some((e) => e.ev === 'codebase-save'));

  // plan save commits the notes with the rest of the spec.
  assert.equal(run(repo, 'plan', 'save', planDir(repo, 'plan')).ok, true);
  const files = h.git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort();
  assert.ok(files.includes('spec/codebase.md'), files.join(', '));
  assert.equal(h.git(repo, 'status', '--porcelain'), '');

  // A plan saved before any study: the study is never asked for again, and codebase save is refused.
  const late = h.makeRepo({ suite: 'flow', spec: true, node: true, files: { 'codebase/README.md': '# Shop\n' } });
  assert.equal(run(late, 'plan', 'save', planDir(late, 'plan')).ok, true);
  st = run(late, 'plan', 'status');
  assert.deepEqual([st.codebase, st.study], [true, false]);
  h.writeFile(late, 'factory/state/inbox/codebase.md', NOTES);
  r = run(late, 'codebase', 'save', 'factory/state/inbox/codebase.md');
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /a plan is saved/);
});

test('library/ and codebase/ are protected: no card may touch them and a builder commit refuses them', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true });
  for (const g of ['library/frontend/x.css', 'codebase/**']) {
    const cards = basicCards();
    cards[1] = h.makeCard('C02', { needs: ['C01'], covers: ['D2'], rules: ['R1'], may_touch: ['app/c02.js', g] });
    const r = run(repo, 'plan', 'save', planDir(repo, 'plan', { cards }));
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes(`may_touch "${g}" is a protected path`)), JSON.stringify(r.problems));
  }
  const cfg = run(repo, 'config', 'get', 'protected').value;
  assert.ok(cfg.includes('library/**') && cfg.includes('codebase/**'));
  assert.deepEqual(config.BASE_PROTECTED.slice(-2), ['library/**', 'codebase/**']);
});

test('D9 next runs the train preflight: other dirty files stop it; owner spec edits do not', () => {
  const repo = loopRepo();
  editBoard(repo, (b) => { for (const id of ['C01', 'C02', 'C03', 'C04']) { addRound(b, id, 0, 'pass', { status: 'queued' }); } });
  h.writeFile(repo, 'notes.txt', 'stray');
  let n = run(repo, 'next');
  assert.equal(n.action, 'stop');
  assert.equal(n.why, 'main has uncommitted changes: notes.txt');
  assert.match(n.ask, /commit them yourself/);
  fs.rmSync(path.join(repo, 'notes.txt'));
  fs.appendFileSync(path.join(repo, 'SPEC.md'), '\nA typo fix.\n');
  n = run(repo, 'next');
  assert.equal(n.action, 'train', 'train run commits the owner\'s spec edits itself');
});

test('rules-14: cards left in training with no train run going send next to train (it recovers them)', () => {
  const repo = loopRepo();
  editBoard(repo, (b) => { addRound(b, 'C01', 0, 'pass', { status: 'training' }); b.cards.C01.train = 'T01'; });
  const n = run(repo, 'next');
  assert.deepEqual([n.action, n.queued, n.recover], ['train', ['C01'], ['C01']]);
});

test('contract-7: a pending run with no real id for 30 minutes is lost: next says restart, and stops after two failed starts', () => {
  const repo = loopRepo();
  run(repo, 'run', 'started', 'finish-1710', 'pending', '--script', '.claude/workflows/finish.js', env(0));
  assert.equal(run(repo, 'next', env(10)).action, 'wait');
  let n = run(repo, 'next', env(31));
  assert.equal(n.action, 'restart');
  assert.equal(n.run.name, 'finish-1710');
  assert.match(n.why, /never got a run id/);
  assert.deepEqual(run(repo, 'run', 'status', env(31)).lost, ['finish-1710']);
  const again = run(repo, 'run', 'started', 'finish-1710', 'pending', '--script', '.claude/workflows/finish.js', env(32));
  assert.equal(again.run.starts, 2);
  assert.equal(run(repo, 'next', env(40)).action, 'wait');
  n = run(repo, 'next', env(70));
  assert.equal(n.action, 'stop');
  assert.match(n.why, /did not start twice/);
});

test('V2-1: a run that got a real id and ended without its final step counts as halted when restarted; two raise A-HALT', () => {
  const repo = loopRepo();
  const S = ['--script', '.claude/workflows/finish.js'];
  run(repo, 'run', 'started', 'finish-1', 'pending', ...S, env(0));
  const first = run(repo, 'run', 'started', 'finish-1', 'wf-1', ...S, env(1));
  assert.equal(first.restarts, undefined, 'the real id for a pending record is no restart');
  assert.equal(run(repo, 'run', 'started', 'finish-1', 'wf-1', ...S, env(1)).restarts, undefined, 'the same id twice is no restart');
  assert.equal(run(repo, 'next', env(2)).action, 'wait');
  // The workflow died before run done; the lead restarts it under the same name.
  const p1 = run(repo, 'run', 'started', 'finish-1', 'pending', ...S, env(3));
  assert.deepEqual([p1.restarts, p1.alarm], [1, undefined], 'one restart raises nothing');
  const r1 = run(repo, 'run', 'started', 'finish-1', 'wf-2', ...S, env(4));
  assert.equal(r1.restarts, 1, 'the real id keeps the restart count');
  assert.equal(readBoard(repo).halts.finish.count, 1);
  assert.equal(run(repo, 'next', env(5)).action, 'wait');
  const p2 = run(repo, 'run', 'started', 'finish-1', 'pending', ...S, env(6));
  assert.deepEqual([p2.restarts, p2.alarm], [2, 'A-HALT']);
  run(repo, 'run', 'started', 'finish-1', 'wf-3', ...S, env(7));
  const n = run(repo, 'next', env(8));
  assert.equal(n.action, 'stop', 'the loop ends: next says stop, not wait');
  assert.deepEqual(n.alarms.map((a) => a.id), ['A-HALT']);
  assert.match(n.alarms[0].why, /ended without its final step/);
  // A run that ends properly resets the count.
  editBoard(repo, (b) => { b.alarms['A-HALT'].open = false; });
  run(repo, 'run', 'done', 'finish-1', env(9));
  assert.equal(readBoard(repo).halts.finish.count, 0);
});

test('an owner unpark (decision answer or card unpark) starts the lost-agent strikes over', () => {
  const repo = loopRepo();
  editBoard(repo, (b) => { for (const id of ['C01', 'C02']) { b.cards[id].status = 'parked'; b.cards[id].lost = 2; } });
  const d = run(repo, 'decision', 'add', 'Should C01 keep its scope?', '--blocking', '--cards', 'C01');
  run(repo, 'decision', 'answer', ...OWN, String(d.n), 'Yes, build it as written');
  run(repo, 'card', 'unpark', 'C02', ...OWN);
  const b = readBoard(repo);
  assert.deepEqual([b.cards.C01.status, b.cards.C01.lost, b.cards.C02.status, b.cards.C02.lost], ['ready', 0, 'ready', 0]);
});

test('contract-4: blocking recheck findings go to a recard run once', () => {
  const repo = loopRepo();
  editBoard(repo, (b) => {
    for (const id of ['C01', 'C02', 'C03', 'C04']) addRound(b, id, 0, 'pass', { status: 'merged' });
    b.recheck = { plan: null, last: { main: 'a'.repeat(40), cards: ['C01'], blocking: 1, gaps: [{ id: 'F1', card: 'C01', text: 'C01: crash on empty name', why: 'P1 at app/c01.js:3' }], at: at(0) } };
  });
  const n = run(repo, 'next');
  assert.deepEqual([n.action, n.from, n.cards, n.findings.map((f) => f.id)], ['recard', 'recheck', [], ['F1']]);
  run(repo, 'run', 'started', 'recard-9', 'r9', '--script', '.claude/workflows/plan.js');
  editBoard(repo, (b) => { b.runs['recard-9'].args = { mode: 'recard', findings: n.findings }; b.runs['recard-9'].kind = 'recard'; });
  run(repo, 'run', 'done', 'recard-9');
  assert.equal(run(repo, 'next').action, 'finish', 'handled: no second recard for the same findings');
});

test('finish loop bound: the finish check failing twice on the same main stops instead of a third round', () => {
  const repo = loopRepo();
  editBoard(repo, (b) => {
    for (const id of ['C01', 'C02', 'C03', 'C04']) addRound(b, id, 0, 'pass', { status: 'merged' });
    b.finish = { done: false, round: 2, gaps: [{ id: 'ACCEPT', text: 'acceptance', why: 'misses the spec' }], same_main: 2 };
  });
  const n = run(repo, 'next');
  assert.equal(n.action, 'stop');
  assert.match(n.why, /finish check failed 2 time\(s\) on the same main/);
  editBoard(repo, (b) => { b.finish = { done: false, round: 3, gaps: [{ id: 'D2', text: 'x', why: 'y' }], same_main: 1, recarded: 2, recard_tries: 2 }; });
  assert.equal(run(repo, 'next').action, 'stop', 'two recard runs that added no card: stop');
});

test('firstrun-7: at the stop band next stops before the platform check and the plan', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true, node: true });
  run(repo, 'usage', 'reading', ...OWN, '99');
  const n = run(repo, 'next');
  assert.equal(n.action, 'stop');
  assert.match(n.why, /usage band stop/);
});

test('firstrun-3: a reset time already past is refused and nothing is stored', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true });
  const r = run(repo, 'usage', 'reading', ...OWN, '96', '--resets', at(-180), env(0));
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /already past; ask the human again/);
  assert.deepEqual(readBoard(repo).usage.readings, []);
  assert.equal(run(repo, 'usage', 'reading', ...OWN, '96', '--resets', at(60 * 24), env(0)).ok, true);
});

test('firstrun-2: lead start --take with the owner\'s words replaces a live lock', () => {
  const repo = h.makeRepo({ suite: 'flow', spec: true });
  const a = run(repo, 'lead', 'start', env(0));
  const held = run(repo, 'lead', 'start', env(3));
  assert.equal(held.ok, false);
  assert.match(held.problems[0], /lead start --take --owner/);
  const noWords = h.fac(repo, 'lead', 'start', '--take', env(4));
  assert.ok(noWords.exit === 1 || (noWords.json && noWords.json.ok === false), 'take needs --owner');
  const b = run(repo, 'lead', 'start', '--take', '--owner', 'no other window is open', env(5));
  assert.equal(b.ok, true);
  assert.equal(b.taken_from, a.id);
  assert.equal(readBoard(repo).lead.token, b.token);
  assert.equal(run(repo, 'lead', 'beat', a.token, env(6)).ok, false, 'the old session lost the lock');
  assert.ok(h.fac(repo, 'log').json.events.some((e) => e.ev === 'lead-start' && e.taken_from === a.id));
});

test('D3: lesson add, plan save and run started read only inbox files; consumed on success; bad JSON never echoed', () => {
  const repo = savedRepo();
  const lesson = { belief_before: 'a', belief_after: 'b', evidence: { card: 'C01', round: 0, finding: 'x' }, form: 'note' };
  h.writeFile(repo, 'notes/lesson.json', JSON.stringify(lesson));
  const out = run(repo, 'lesson', 'add', 'notes/lesson.json');
  assert.equal(out.ok, false);
  assert.match(out.problems[0], /(outside|not inside) factory\/state\/inbox/);
  fs.symlinkSync(path.join(repo, 'notes', 'lesson.json'), path.join(repo, 'factory', 'state', 'inbox', 'link.json'));
  assert.equal(run(repo, 'lesson', 'add', 'factory/state/inbox/link.json').ok, false, 'a symlink out of the inbox is refused');
  h.writeFile(repo, 'factory/state/inbox/bad.json', '{"secret_text": nope}');
  const bad = run(repo, 'lesson', 'add', 'factory/state/inbox/bad.json');
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes('secret_text'), 'the parse error never shows the file text');
  assert.ok(fs.existsSync(path.join(repo, 'factory/state/inbox/bad.json')), 'kept on failure so the agent can fix it');
  h.writeFile(repo, 'factory/state/inbox/l1.json', JSON.stringify(lesson));
  assert.equal(run(repo, 'lesson', 'add', 'factory/state/inbox/l1.json').ok, true);
  assert.ok(!fs.existsSync(path.join(repo, 'factory/state/inbox/l1.json')), 'consumed on success');
  // plan save from a folder outside the inbox
  const rel = planDir(repo, 'p9');
  fs.renameSync(path.join(repo, rel), path.join(repo, 'notes', 'p9'));
  assert.match(run(repo, 'plan', 'save', 'notes/p9').problems[0], /(outside|not inside) factory\/state\/inbox/);
  // run started --args-file outside the inbox
  const rs = run(repo, 'run', 'started', 'plan-1', 'r1', '--args-file', 'notes/lesson.json');
  assert.equal(rs.ok, false);
  assert.equal(readBoard(repo).runs['plan-1'], undefined);
});

test('D2: once a card has been built, a plan re-save may not change commands, test_globs or H paths', () => {
  const repo = savedRepo();
  editBoard(repo, (b) => { addRound(b, 'C01', 0, 'pass', { status: 'queued' }); b.cards.C01.sha = 'a'.repeat(40); });
  const r = run(repo, 'plan', 'save', planDir(repo, 'p2', { cfg: { ...CONFIG, commands: { ...CONFIG.commands, full: 'node scripts/other.js' } } }));
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /config\.commands\.full may not change once a card has been built/.test(p)), JSON.stringify(r.problems));
  assert.equal(run(repo, 'plan', 'save', planDir(repo, 'p3')).ok, true, 'the same commands are fine');
});
