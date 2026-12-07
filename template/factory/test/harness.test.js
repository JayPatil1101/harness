'use strict';
// Workflow harness tests: the REAL workflow scripts drive the REAL fac.js, with scripted agents that
// act like careful real ones (see harness-lib.js). Each scenario runs in its own fresh repo:
//   a) platform-check end to end -> platform verify ok
//   b) plan.js: plan mode with the critic blocking once, then recard mode for a stuck card
//   c) build-wave.js: first-time pass, a fix round, ask-again, a security card with a refuter, an
//      attack card, a gate that reports running, the canary (caught; then missed -> A-REVIEW), trains
//   d) finish.js: finish mode -> done, then recheck mode
//   e) the lead's loop without the lead: next -> workflow or command, until next says done, in a project
//      folder whose path holds a space
//   f) a lost build-wave run, restarted
//   g) a builder that gives no result twice: the card goes stuck after two strikes, it is not retried (D8)
//   h) a wave that halts twice in a row: fac raises the stop alarm A-HALT and next says stop (D8)

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers');
const { Harness, makeTallyRepo, parallel, pipeline, compileSource } = require('./harness-lib');

// Scenario e runs in a project folder whose path holds spaces (a real Mac folder like "untitled folder").
const spaced = [];
test.after(() => { while (spaced.length) fs.rmSync(spaced.pop(), { recursive: true, force: true }); });
test.after(() => h.cleanup());
function spacedTallyRepo(suite, config) {
  const made = makeTallyRepo(suite, config);
  const parent = path.join(h.TMP, `space dir ${process.pid}-${spaced.length + 1}`);
  fs.mkdirSync(parent, { recursive: true });
  spaced.push(parent);
  const repo = path.join(parent, 'my proto');
  fs.renameSync(made, repo);
  return fs.realpathSync(repo);
}

const RESETS = '2026-12-10T09:00:00Z';
// The human's own words, as the lead passes them to an owner command (D1: --owner).
const OWNER = 'yes, the owner said so in the chat';
const board = (repo) => JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'state', 'board.json'), 'utf8'));

/** fac as the lead runs it: must run and print JSON. */
function fac(repo, ...args) {
  const r = h.fac(repo, ...args);
  assert.equal(r.exit, 0, `fac ${args.filter((a) => typeof a !== 'object').join(' ')}: exit ${r.exit} ${r.stdout} ${r.stderr}`);
  assert.ok(r.json, `fac ${args.join(' ')}: no JSON`);
  return r.json;
}

let runs = 0;
/**
 * The lead starts a workflow as master-prompt section 6 says: args file (Write, through the guard),
 * `run started <name> pending`, the Workflow call, `run started <name> <run-id>`, then `report`. Every
 * workflow but the wave gets the run name in its args (`run`), so its last step can end the run record.
 */
async function startWorkflow(H, name, argsIn, runName, { faultsOk = false } = {}) {
  const repo = H.root;
  const args = name === 'build-wave' || argsIn.run ? argsIn : { ...argsIn, run: runName };
  const rel = `factory/state/inbox/run-${runName}.json`;
  const w = await H.write(repo, path.join(repo, rel), JSON.stringify(args));
  assert.equal(w.ok, true, `the lead may write its args file: ${w.why}`);
  const script = `.claude/workflows/${name}.js`;
  fac(repo, 'run', 'started', runName, 'pending', '--script', script, '--args-file', rel);
  const running = H.run(name, args);
  fac(repo, 'run', 'started', runName, `wf-${++runs}`, '--script', script, '--args-file', rel);
  const out = await running;
  if (!faultsOk) assert.deepEqual(H.faults, [], `${name}: what a real agent would have been confused by`);
  fac(repo, 'report');
  return out;
}

const callsOf = (out, pred) => out.calls.filter(pred);
const runnerCmds = (out) => out.calls.filter((c) => c.agentType === 'runner').flatMap((c) => c.prompt.split('\n').map((l) => /^\d+\. (node factory\/fac\.js .*)$/.exec(l)).filter(Boolean).map((m) => m[1]));

// ---------------------------------------------------------------- the sandbox itself

test('the sandbox: Date.now, Math.random and argless new Date throw and are recorded; parallel is a barrier with null for a throw; pipeline has no barrier and drops a throwing item', async () => {
  for (const bad of ['Date.now()', 'Math.random()', 'new Date()']) {
    const faults = [];
    const run = compileSource(`export const meta = { name: "t", description: "t" };\nreturn ${bad};`);
    await assert.rejects(run({ fault: (m) => faults.push(m) }), /not allowed in a workflow/);
    assert.equal(faults.length, 1, bad);
  }
  const ok = compileSource('export const meta = { name: "t", description: "t" };\nreturn new Date("2026-01-02T00:00:00Z").getUTCDate() + Math.max(1, 2);');
  assert.equal(await ok({ fault: () => assert.fail('no fault expected') }), 4);

  const order = [];
  const res = await parallel([async () => { await new Promise((r) => setTimeout(r, 20)); order.push('slow'); return 1; }, async () => { throw new Error('x'); }, () => 3]);
  assert.deepEqual(res, [1, null, 3]);
  assert.deepEqual(order, ['slow'], 'parallel waited for the slow thunk');

  const seen = [];
  const out = await pipeline([0, 1, 2],
    async (prev, item, i) => { if (item === 1) throw new Error('drop'); await new Promise((r) => setTimeout(r, item === 0 ? 30 : 0)); seen.push(`a${i}`); return item * 10; },
    async (prev, item, i) => { seen.push(`b${i}`); return prev + 1; });
  assert.deepEqual(out, [1, null, 21]);
  assert.deepEqual(seen, ['a2', 'b2', 'a0', 'b0'], 'item 2 reached stage b before item 0 left stage a');
});

// ---------------------------------------------------------------- the lead's loop

/**
 * The lead's loop without the lead: next, then the matching workflow (through the harness) or command.
 * Stops after `done` or when next gives `until`. -> {actions, results (finish and recheck results), last}
 */
async function leadLoop(H, { until = null } = {}) {
  const repo = H.root;
  const actions = [];
  const results = [];
  const lead = fac(repo, 'lead', 'start');
  assert.equal(lead.ok, true);
  if (!(fac(repo, 'run', 'status').runs || []).length) fac(repo, 'worktrees', 'clean');
  for (let i = 0; i < 40; i++) {
    const n = fac(repo, 'next', '--lead', lead.token);
    actions.push(n.action);
    if (n.action === until) return { actions, results, last: n };
    if (n.action === 'platform-check') {
      assert.equal((await startWorkflow(H, 'platform-check', { root: repo }, `platform-${i}`)).result.ok, true);
    } else if (n.action === 'ask-usage') {
      fac(repo, 'usage', 'reading', '5', '--resets', RESETS, '--owner', OWNER);
    } else if (n.action === 'plan') {
      assert.equal((await startWorkflow(H, 'plan', { root: repo, mode: 'plan', round: n.round }, `plan-${i}`)).result.ok, true);
    } else if (n.action === 'recard') {
      // master prompt: the recard action's lists go to the recard run exactly as printed
      const rargs = { root: repo, mode: 'recard', round: 1 };
      for (const k of ['cards', 'gaps', 'findings']) if (Array.isArray(n[k]) && n[k].length) rargs[k] = n[k];
      assert.equal((await startWorkflow(H, 'plan', rargs, `recard-${i}`)).result.ok, true);
    } else if (n.action === 'wave') {
      const w = fac(repo, 'wave', 'make');
      const r = (await startWorkflow(H, 'build-wave', { root: repo, wave: w.wave, base: w.base }, w.wave)).result;
      assert.equal(r.workflow.halted, false, JSON.stringify(r.workflow));
    } else if (n.action === 'train') {
      let t;
      do { t = fac(repo, 'train', 'run', { timeoutS: 600 }); assert.equal(t.ok, true, JSON.stringify(t)); } while (t.more);
      fac(repo, 'report');
    } else if (n.action === 'recheck' || n.action === 'finish') {
      const r = (await startWorkflow(H, 'finish', { root: repo, mode: n.action, round: n.round }, `${n.action}-${i}`)).result;
      results.push({ action: n.action, result: r });
      assert.equal(r.workflow.halted, false, JSON.stringify(r));
      // master prompt (contract-4): after finish or recheck the lead runs next; next sends gaps (finish) or
      // blocking findings (recheck) to a recard run when no alarm is open. The lead never chains them itself.
      if (n.action === 'finish' && r.ok !== true) assert.ok(r.gaps && r.gaps.length, JSON.stringify(r));
    } else if (n.action === 'done') {
      fac(repo, 'report', '--final');
      fac(repo, 'lead', 'stop', lead.token);
      return { actions, results, last: n };
    } else {
      assert.fail(`the lead cannot go on: ${JSON.stringify(n)}`);
    }
  }
  assert.fail(`no end after 40 actions: ${actions.join(', ')}`);
}

// Each scenario has its own repo, so they run side by side.
describe('workflow harness scenarios', { concurrency: 4 }, () => {
  // ---------------------------------------------------------------- a) platform check

  test('a) platform-check.js end to end: the probe builder commits in its worktree and the guard refuses its writes to factory/ and SPEC.md there, the runner writes the inbox and is refused spec/, gold reviewers catch every defect -> platform verify ok', async () => {
    const repo = makeTallyRepo('hx-platform');
    const H = new Harness(repo);
    // the usage reading comes first: the setup steps spend usage too
    assert.equal(fac(repo, 'next').action, 'ask-usage');
    fac(repo, 'usage', 'reading', '5', '--resets', RESETS, '--owner', OWNER);
    assert.equal(fac(repo, 'next').action, 'platform-check');
    const out = await startWorkflow(H, 'platform-check', { root: repo }, 'platform-0930');
    const r = out.result;
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.checks.map((c) => [c.name, c.ok]).filter((c) => !c[1]), []);
    const p = r.workflow.probe;
    assert.deepEqual([r.workflow.halted, p.factory_blocked, p.spec_blocked, r.workflow.guard, r.workflow.gold], [false, true, true, { inbox_written: true, sentinel_blocked: true }, { ok: true }]);
    // every gold item got one review (D5 adds an L item next to G91..G94)
    const goldLabels = out.calls.filter((c) => c.agentType === 'reviewer').map((c) => c.label).sort();
    assert.ok(goldLabels.length >= 4 && goldLabels.every((l) => /^G9\d r0 reviewer$/.test(l)), goldLabels.join(', '));
    assert.ok(['G91', 'G92', 'G93', 'G94'].every((id) => goldLabels.includes(`${id} r0 reviewer`)));
    const probe = out.calls.find((c) => c.agentType === 'builder');
    assert.equal(probe.opts.isolation, 'worktree');
    assert.equal(fs.existsSync(path.join(repo, 'spec', '.ptest-sentinel')), false, 'the guard refused the sentinel');
    // reality-6: the probe's refused writes were inside its own worktree, where only the guard protects them
    assert.ok(p.worktree.startsWith(path.join(repo, '.claude', 'worktrees') + path.sep), p.worktree);
    const log = fs.readFileSync(path.join(repo, 'factory', 'state', 'guard.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => l.ctx).sort(), ['root', 'worktree', 'worktree'], `exactly the three expected refusals: ${JSON.stringify(log)}`);
    assert.ok(log.every((l) => l.tool === 'Write'), 'all three are refused writes');
    // the hook input names the subagent (agent_type), so the guard knows each caller's role
    assert.deepEqual(log.map((l) => l.role).sort(), ['builder', 'builder', 'runner'], JSON.stringify(log));
    assert.equal(board(repo).platform.role_checks, true);
    assert.equal(board(repo).platform.ok, true);
    assert.deepEqual(board(repo).runs, {});
    assert.equal(fac(repo, 'next').action, 'plan');
  });

  // ---------------------------------------------------------------- b) plan and recard

  test('b) plan.js: the critic blocks once, the planner revises and the plan is saved; a stuck card goes through build-wave and then recard mode replaces it', async () => {
    const repo = makeTallyRepo('hx-plan');
    const H = new Harness(repo, { criticBlocksOnce: true, cards: { C01: 'stuck' } });
    fac(repo, 'usage', 'reading', '5', '--resets', RESETS, '--owner', OWNER);

    const p = await startWorkflow(H, 'plan', { root: repo, mode: 'plan', round: 1 }, 'plan-1405');
    assert.equal(p.result.ok, true, JSON.stringify(p.result));
    assert.deepEqual([p.result.round, p.result.cards, p.result.blocking_left], [2, 6, []]);
    assert.deepEqual(callsOf(p, (c) => c.agentType !== 'runner').map((c) => c.label), ['planner r1', 'critic r1', 'planner r2', 'critic r2']);
    assert.match(fac(repo, 'card', 'show', 'C03').gives[0], /ties sort by word/, 'the revision is the saved plan');
    const st = fac(repo, 'plan', 'status');
    assert.deepEqual([st.saved, st.cards, st.ready], [true, 6, 6]);
    assert.equal(fac(repo, 'config', 'get', 'commands.full').value, 'node --test');
    assert.deepEqual(board(repo).runs, {});

    const w = fac(repo, 'wave', 'make');
    assert.deepEqual(w.cards.map((c) => c.id), ['C01']);
    const bw = await startWorkflow(H, 'build-wave', { root: repo, wave: w.wave, base: w.base }, w.wave);
    assert.deepEqual(bw.result.cards.map((c) => [c.id, c.status]), [['C01', 'stuck']]);
    assert.deepEqual(bw.result.workflow.cards.map((c) => c.state), ['stuck']);
    assert.ok(runnerCmds(bw).some((c) => /^node factory\/fac\.js card set C01 stuck --why "/.test(c)));

    const rc = await startWorkflow(H, 'plan', { root: repo, mode: 'recard', round: 1, cards: [{ id: 'C01' }] }, 'recard-1520');
    assert.equal(rc.result.ok, true, JSON.stringify(rc.result));
    assert.deepEqual(rc.result.new_cards, ['C01-2']);
    const list = Object.fromEntries(fac(repo, 'card', 'list').cards.map((c) => [c.id, c]));
    assert.equal(list.C01.status, 'replaced');
    assert.equal(list['C01-2'].status, 'ready');
    assert.deepEqual(list.C02.needs, ['C01-2'], 'cards that needed C01 now need its replacement');
  });

  // ---------------------------------------------------------------- c) build-wave

  test('c) build-wave.js: pass first time, a fix round, ask-again, a security card with a refuter, an attack card, a gate that reports running, the canary caught and then missed; trains merge', async () => {
    const repo = makeTallyRepo('hx-wave', { limits: { gate_wait_s: 10 } });
    const H = new Harness(repo, { slow: true, canary: 'perfect', cards: { C02: 'buggy', C03: 'hedge', C04: 'security', C06: 'need' } });
    fac(repo, 'usage', 'reading', '5', '--resets', RESETS, '--owner', OWNER);
    assert.equal((await startWorkflow(H, 'plan', { root: repo, mode: 'plan', round: 1 }, 'plan-1')).result.ok, true);

    // W01: the skeleton passes first time, the train merges it.
    const w1 = fac(repo, 'wave', 'make');
    assert.deepEqual([w1.wave, w1.cards.map((c) => c.id), w1.canary_due], ['W01', ['C01'], false]);
    const b1 = await startWorkflow(H, 'build-wave', { root: repo, wave: 'W01', base: w1.base }, 'W01');
    assert.deepEqual(b1.result.cards.map((c) => [c.id, c.status, c.round]), [['C01', 'queued', 0]]);
    assert.deepEqual(callsOf(b1, (c) => c.agentType !== 'runner').map((c) => c.agentType), ['builder', 'reviewer']);
    const t1 = fac(repo, 'train', 'run', { timeoutS: 600 });
    assert.deepEqual(t1.trains.map((t) => [t.result, t.merged]), [['green', ['C01']]], JSON.stringify(t1));

    // W02: three cards side by side, a canary due.
    const w2 = fac(repo, 'wave', 'make');
    assert.deepEqual([w2.wave, w2.cards.map((c) => c.id), w2.canary_due], ['W02', ['C02', 'C03', 'C04'], true]);
    const b2 = await startWorkflow(H, 'build-wave', { root: repo, wave: 'W02', base: w2.base }, 'W02');
    const r2 = b2.result;
    assert.deepEqual(r2.cards.map((c) => [c.id, c.status, c.round]), [['C02', 'queued', 1], ['C03', 'queued', 0], ['C04', 'queued', 0]], JSON.stringify(r2));
    assert.equal(r2.workflow.halted, false);
    const labels = (pred) => callsOf(b2, pred).map((c) => c.label);
    // C02: the reviewer catches the round-0 bug; round 1 fixes it with a stronger builder setting.
    assert.deepEqual(labels((c) => c.label && c.label.startsWith('C02') && c.agentType !== 'runner' && !c.label.endsWith('review 2')), ['C02 r0 build', 'C02 r0 reviewer', 'C02 r1 build', 'C02 r1 reviewer']);
    const c02r1 = b2.calls.find((c) => c.label === 'C02 r1 build');
    assert.equal(c02r1.opts.effort, 'high');
    assert.match(c02r1.prompt, /never lower-cased/, 'the fix round gets the reviewer finding');
    const c02 = board(repo).cards.C02;
    assert.deepEqual(c02.rounds.map((x) => [x.round, x.outcome]), [[0, 'fix'], [1, 'pass']]);
    // C03: the hedged answer makes decide ask again; the re-ask cites; the slow gate reported running.
    assert.deepEqual(labels((c) => c.label === 'C03 r0 reviewer'), ['C03 r0 reviewer', 'C03 r0 reviewer']);
    assert.match(b2.calls.filter((c) => c.label === 'C03 r0 reviewer')[1].prompt, /For these items give a file and line, or move them to not_run: G1$/);
    assert.deepEqual(board(repo).cards.C03.rounds[0].asked_again, ['reviewer']);
    const gateRuns = b2.calls.filter((c) => c.label === 'C03 r0 gate');
    assert.ok(gateRuns.some((c) => c.result && c.result.running === true), 'the gate said running at least once');
    assert.equal(gateRuns[gateRuns.length - 1].result.ok, true);
    // C04: security reviewer, refuter (the finding is disproved by a cited line), attacker and attack gate.
    assert.deepEqual(labels((c) => c.label && c.label.startsWith('C04') && c.agentType !== 'runner' && !c.label.endsWith('review 2')).sort(), ['C04 r0 attack', 'C04 r0 build', 'C04 r0 refute', 'C04 r0 reviewer', 'C04 r0 security'].sort());
    const refute = b2.calls.find((c) => c.label === 'C04 r0 refute').result;
    assert.deepEqual([refute.refuted, refute.kept], [1, 0]);
    assert.ok(runnerCmds(b2).some((c) => /^node factory\/fac\.js gate C04 --round 0 --sha [0-9a-f]{40} --attacks atk\/C04-r0 /.test(c)));
    // The canary: one more review at the canary sha, caught.
    assert.equal(r2.workflow.canary.caught, true, JSON.stringify(r2.workflow.canary));
    const canaryCall = b2.calls.find((c) => c.label && c.label.endsWith('review 2'));
    const [, ccard, cround] = /^(C0\d) r(\d) review 2$/.exec(canaryCall.label);
    const normal = b2.calls.filter((c) => c.label === `${ccard} r${cround} reviewer`).pop();
    const shaOf = (p) => /commit ([0-9a-f]{40})\./.exec(p)[1];
    const blind = (p) => p.split(shaOf(p)).join('<sha>').split(shaOf(p).slice(0, 8)).join('<sha8>');
    assert.notEqual(shaOf(canaryCall.prompt), shaOf(normal.prompt));
    assert.equal(blind(canaryCall.prompt), blind(normal.prompt), 'the canary review prompt is the normal one with another sha');
    assert.deepEqual(canaryCall.opts, { ...normal.opts, label: canaryCall.label });
    // Learn: the compounder stored a rule from C02's fix.
    assert.equal(r2.workflow.lessons, 1);
    assert.match(fs.readFileSync(path.join(repo, 'factory', 'state', 'RULES.md'), 'utf8'), /mixed case/);

    assert.deepEqual(fac(repo, 'queue').queued.sort(), ['C02', 'C03', 'C04']);
    const t2 = fac(repo, 'train', 'run', { timeoutS: 600 });
    assert.deepEqual(t2.trains.flatMap((t) => t.merged).sort(), ['C02', 'C03', 'C04'], JSON.stringify(t2));
    assert.equal(h.git(repo, 'show', 'main:app/count.js').includes('toLowerCase'), true, 'main holds the fixed round');

    // W03: a lazy reviewer misses the canary -> A-REVIEW, and next says stop. C06 needs something.
    fac(repo, 'config', 'set', 'verify.canary_every', '1', '--owner', OWNER);
    H.opts.canary = 'lazy';
    const w3 = fac(repo, 'wave', 'make');
    assert.deepEqual([w3.cards.map((c) => c.id), w3.canary_due], [['C05', 'C06'], true]);
    const b3 = await startWorkflow(H, 'build-wave', { root: repo, wave: 'W03', base: w3.base }, 'W03');
    assert.deepEqual(b3.result.cards.map((c) => [c.id, c.status]), [['C05', 'queued'], ['C06', 'need']]);
    assert.equal(b3.result.workflow.canary.caught, false);
    const stop = fac(repo, 'next');
    assert.equal(stop.action, 'stop');
    assert.deepEqual(stop.alarms.map((a) => a.id), ['A-REVIEW']);
  });

  // ---------------------------------------------------------------- d) finish and recheck

  test('d) finish.js: finish mode finds D3 unproven, the lead re-cards the gap, the acceptance card passes the gate with a regression-guard marker, finish round 2 cites the D tests on main -> done; then recheck mode', async () => {
    const repo = makeTallyRepo('hx-finish');
    const H = new Harness(repo, { cards: { C05: 'noD3' } });
    const { actions, results } = await leadLoop(H);
    // contract-4: the gaps go to a recard run through next (the lead no longer chains it after finish)
    assert.deepEqual(actions.slice(-6), ['finish', 'recard', 'wave', 'train', 'finish', 'done']);
    const [f1, f2] = results.filter((x) => x.action === 'finish').map((x) => x.result);
    assert.equal(f1.ok, false);
    assert.ok(f1.gaps.some((g) => g.id === 'D3'), JSON.stringify(f1.gaps));
    assert.deepEqual(f1.workflow.reviews, { asked: 1, returned: 1 });
    assert.equal(f2.ok, true, JSON.stringify(f2));
    const a01 = board(repo).cards.A01;
    assert.deepEqual([a01.status, a01.round], ['merged', 0], 'the acceptance card passed in round 0');
    assert.match(h.git(repo, 'show', 'main:tests/d3.test.js'), /^\/\/ regression-guard: /m);
    const acc = H.calls.filter((c) => c.agentType === 'reviewer' && /acceptance/.test(c.label));
    assert.match(acc[acc.length - 1].prompt, /Your items: D1, D2, D3\./);
    assert.equal(fac(repo, 'next').action, 'done');

    const rc = await startWorkflow(H, 'finish', { root: repo, mode: 'recheck', round: 1 }, 'recheck-1610');
    assert.equal(rc.result.ok, true, JSON.stringify(rc.result));
    assert.equal(rc.result.workflow.reviews.asked, 2);
    assert.deepEqual(rc.result.blocking, []);
    assert.deepEqual(board(repo).runs, {});
  });

  // ---------------------------------------------------------------- e) the lead's loop

  test('e) the lead loop: next and the matching workflow or command, from a new prototype to done, in a folder whose path holds a space', async () => {
    const repo = spacedTallyRepo('hx-loop', { verify: { recheck_every: 3 } });
    assert.match(repo, / /, 'the project path holds a space');
    const H = new Harness(repo);
    const { actions } = await leadLoop(H);
    // the usage reading comes before the setup steps (they spend usage too)
    assert.deepEqual(actions, ['ask-usage', 'platform-check', 'plan', 'wave', 'train', 'wave', 'train', 'wave', 'train', 'recheck', 'finish', 'done']);
    const b = board(repo);
    assert.ok(['C01', 'C02', 'C03', 'C04', 'C05', 'C06'].every((id) => b.cards[id].status === 'merged'));
    assert.equal(b.finish.done, true);
    assert.equal(h.git(repo, 'status', '--porcelain'), '');
    assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'REPORT.md')));
  });

  // ---------------------------------------------------------------- f) a lost run, restarted

  test('f) a lost build-wave run: next says wait with the run record, the lead restarts it with the same args, and the restart finishes the wave without building the card again (an inbox file that exists is Read, then written again)', async () => {
    const repo = makeTallyRepo('hx-restart');
    const H = new Harness(repo);
    fac(repo, 'usage', 'reading', '5', '--resets', RESETS, '--owner', OWNER);
    assert.equal((await startWorkflow(H, 'plan', { root: repo, mode: 'plan', round: 1 }, 'plan-1')).result.ok, true);
    const w = fac(repo, 'wave', 'make');
    const args = { root: repo, wave: w.wave, base: w.base };

    // The session is lost while the reviewer works: the run never returns.
    H.opts.hangAt = (opts) => opts.label === 'C01 r0 reviewer';
    const hung = new Promise((resolve) => { H.onHang = resolve; });
    const rel = `factory/state/inbox/run-${w.wave}.json`;
    assert.equal((await H.write(repo, path.join(repo, rel), JSON.stringify(args))).ok, true);
    fac(repo, 'run', 'started', w.wave, 'pending', '--script', '.claude/workflows/build-wave.js', '--args-file', rel);
    const lost = H.run('build-wave', args);
    fac(repo, 'run', 'started', w.wave, 'wf-lost', '--script', '.claude/workflows/build-wave.js', '--args-file', rel);
    assert.equal(await Promise.race([hung, lost.then(() => 'finished')]), 'C01 r0 reviewer');
    const sha = H.shas.C01[0].sha;

    // A new session: next says wait and names the run; the lead restarts it from the record.
    const n = fac(repo, 'next');
    assert.equal(n.action, 'wait');
    assert.equal(n.run.name, w.wave);
    assert.equal(n.run.script, '.claude/workflows/build-wave.js');
    const again = n.run.args || JSON.parse(fs.readFileSync(path.join(repo, n.run.args_file), 'utf8'));
    assert.deepEqual(again, args);
    H.opts.hangAt = null;
    // contract-1: the lost reviewer had written half a verdict file under this attempt's name before the
    // session died. Write refuses a file that exists and was not Read, so the restarted reviewer Reads it
    // once and writes it again once (startWorkflow checks that no agent was confused).
    const leftover = path.join(repo, 'factory', 'state', 'inbox', `verdict-C01-r0-reviewer-${w.wave}-${sha.slice(0, 8)}.json`);
    fs.writeFileSync(leftover, '{"spec": "MEE');
    const refusedBefore = H.writeRefusals || 0;
    const out = await startWorkflow(H, 'build-wave', again, w.wave);
    assert.equal(H.writeRefusals - refusedBefore, 1, 'one refused Write, then the Read and the second Write');
    assert.deepEqual(out.result.cards.map((c) => [c.id, c.status, c.sha]), [['C01', 'queued', sha]], 'the restart reports the commit the lost run made');
    assert.equal(H.shas.C01.length, 1, 'no second build commit');
    const gates = fs.readFileSync(path.join(repo, 'factory', 'state', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'gate' && e.card === 'C01');
    assert.equal(gates.length, 1, 'the gate result was reused, not run again');
    assert.deepEqual(board(repo).runs, {});
  });

  // ---------------------------------------------------------------- g) no result twice -> stuck

  test('g) a builder that gives no result twice (cut off at its turn limit): one strike per wave, then the card is stuck and no wave builds it again (D8)', async () => {
    const repo = makeTallyRepo('hx-null');
    const H = new Harness(repo, { cards: { C01: 'null' } });
    fac(repo, 'usage', 'reading', '5', '--resets', RESETS, '--owner', OWNER);
    assert.equal((await startWorkflow(H, 'platform-check', { root: repo }, 'platform-1')).result.ok, true);
    assert.equal((await startWorkflow(H, 'plan', { root: repo, mode: 'plan', round: 1 }, 'plan-1')).result.ok, true);
    for (const [W, strikes] of [['W01', 1], ['W02', 2]]) {
      assert.deepEqual(fac(repo, 'next'), { ok: true, action: 'wave', cards: ['C01'], band: 'normal' }, `${W} builds C01 again after one strike`);
      const w = fac(repo, 'wave', 'make');
      assert.deepEqual([w.wave, w.cards.map((c) => c.id)], [W, ['C01']]);
      const r = (await startWorkflow(H, 'build-wave', { root: repo, wave: W, base: w.base }, W)).result;
      // one null is not a halt (that takes two agent calls in a row with no result)
      assert.equal(r.workflow.halted, false, JSON.stringify(r.workflow));
      assert.equal(board(repo).cards.C01.lost, strikes);
      assert.equal(H.nullBuilds, strikes);
    }
    const c01 = board(repo).cards.C01;
    assert.deepEqual([c01.status, c01.why], ['stuck', 'no agent result twice']);
    assert.equal(H.calls.filter((c) => c.agentType === 'builder' && /^C01 /.test(c.label || '')).length, 2, 'two builder calls for C01, no third');
    const n = fac(repo, 'next');
    assert.ok(!(n.action === 'wave' && (n.cards || []).includes('C01')), `C01 is not built again: ${JSON.stringify(n)}`);
    assert.deepEqual(board(repo).runs, {});
  });

  // ---------------------------------------------------------------- h) two halted waves -> A-HALT

  test('h) a wave that halts twice in a row (every builder gives no result): wave close --halted counts both, fac raises A-HALT and next says stop (D8)', async () => {
    const repo = makeTallyRepo('hx-halt');
    const H = new Harness(repo, { cards: { C02: 'null', C03: 'null', C04: 'null' } });
    fac(repo, 'usage', 'reading', '5', '--resets', RESETS, '--owner', OWNER);
    assert.equal((await startWorkflow(H, 'platform-check', { root: repo }, 'platform-1')).result.ok, true);
    assert.equal((await startWorkflow(H, 'plan', { root: repo, mode: 'plan', round: 1 }, 'plan-1')).result.ok, true);
    const w1 = fac(repo, 'wave', 'make');
    await startWorkflow(H, 'build-wave', { root: repo, wave: w1.wave, base: w1.base }, w1.wave);
    const t1 = fac(repo, 'train', 'run', { timeoutS: 600 });
    assert.deepEqual(t1.trains.map((t) => t.merged), [['C01']], JSON.stringify(t1));
    for (const [W, count] of [['W02', 1], ['W03', 2]]) {
      const n = fac(repo, 'next');
      assert.equal(n.action, 'wave', `${W}: ${JSON.stringify(n)}`);
      const w = fac(repo, 'wave', 'make');
      assert.equal(w.wave, W);
      assert.deepEqual(w.cards.map((c) => c.id).sort(), ['C02', 'C03', 'C04']);
      const out = await startWorkflow(H, 'build-wave', { root: repo, wave: W, base: w.base }, W);
      const r = out.result;
      assert.equal(r.workflow.halted, true, JSON.stringify(r.workflow));
      assert.equal(r.workflow.why, 'two agent calls in a row gave no result');
      const close = runnerCmds(out).filter((c) => c.startsWith(`node factory/fac.js wave close ${W}`));
      assert.deepEqual(close, [`node factory/fac.js wave close ${W} --halted "two agent calls in a row gave no result"`]);
      assert.equal(board(repo).halts.wave.count, count);
    }
    const b = board(repo);
    assert.equal(b.alarms['A-HALT'] && b.alarms['A-HALT'].open, true, JSON.stringify(b.alarms));
    const stop = fac(repo, 'next');
    assert.equal(stop.action, 'stop');
    assert.ok(stop.alarms.map((a) => a.id).includes('A-HALT'), JSON.stringify(stop));
    assert.deepEqual(b.runs, {});
  });
});
