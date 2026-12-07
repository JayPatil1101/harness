'use strict';
// Finish and re-check (blueprint 4.6).
//
// finish plan: the full suite twice on main (main check, which reverts the newest train on a
// double red), then the done-means items in groups of at most 5 for the acceptance reviewers.
// Re-entrant (every call returns within --wait seconds, default 150): the first call starts a
// detached worker (status in .factory/finish/r<round>.status.json) and waits; while it runs a call
// prints {ok:null, running:true}; the same command again attaches; a finished round prints its
// stored result.
// Each reviewer stores `verdict add <file> --card FINISH --round <n> --role acceptance --sha <main>`.
// finish decide: pass when the suite was green at this main, every D item is checked with a valid
// citation (a test file that exists at main, a line inside it), and no P0/P1 finding is open.
// Only the acceptance verdicts of this finish round count. A finding becomes gap D<n> (when it
// names a done-means item) or F<n>; only D/F gaps go to a recard run (next decides).
// board.finish = {done, round, gaps, at, decided_main, same_main, recarded, recard_tries,
//                 plan:{round, main, suite, groups, at}}
//
// recheck plan: up to 2 merged cards not re-checked before, chosen by fnv(main sha). Reviewers
// store `--role recheck --round rc --sha <main>`. recheck decide: P0/P1 findings are blocking;
// the cards are marked re-checked and merged_since_recheck goes back to 0; the findings are kept as
// board.recheck.last.gaps (ids F<n>) for next's recard step.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const U = require('./util');
const { loadBoard, mutate } = require('./state');
const { parseSpec } = require('./spec');
const { loadCard } = require('./cards');
const { mainBranch, mainCheck, clearRunsOfKind } = require('./train');
const { readVerdicts, blockingOf } = require('./canary');

const GROUP_SIZE = 5;
const MAX_WAIT_S = 150; // every call returns well inside Claude Code's 3-minute Bash limit
const POLL_MS = 200;
const FAC = path.join(__dirname, '..', 'fac.js');

function chunk(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** Round flag as a whole number >= 1, or null when absent. */
function roundFlag(flags) {
  if (flags.round === undefined) return null;
  const r = U.flagInt(flags, 'round', null);
  if (r < 0) U.usage('--round must be 0 or more');
  return r;
}

/** Checks a citation at a commit: the file exists there and the line is inside it. -> null or why */
function citationProblem(root, sha, file, line) {
  if (typeof file !== 'string' || !file.trim()) return 'no file given';
  const n = Number(line);
  if (!Number.isInteger(n) || n < 1) return `${file}: no valid line number`;
  const text = U.fileAt(root, sha, file);
  if (text === null) return `${file} does not exist at main ${sha.slice(0, 8)}`;
  const count = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
  if (n > count) return `${file}:${n} is past the end of the file (${count} lines)`;
  return null;
}

/** A gap entry for a P0/P1 finding. */
function findingGap(f, k) {
  const id = (/\b(D\d{1,3})\b/.exec(String(f.scenario || '')) || [])[1] || `F${k}`;
  const rule = typeof f.rule === 'string' && f.rule ? `rule ${f.rule}; ` : '';
  return {
    id,
    text: U.clip(f.scenario || '(no scenario)', 300),
    why: U.clip(`${rule}${f.severity} at ${f.file || '?'}:${f.line || '?'}${f.fix ? `; fix: ${f.fix}` : ''}`, 300),
  };
}

// ---------------------------------------------------------------- finish

/** The finish plan work itself: main check (may revert), then the groups. -> result */
async function finishPlanWork(ctx, round) {
  const { root, cfg } = ctx;
  const spec = parseSpec(root);
  if (!spec.ok) return { ok: false, round, main: U.headSha(root, mainBranch(cfg)), suite: 'red', groups: [], problems: spec.problems };
  const mc = await mainCheck(ctx, { revert: true });
  const main = U.headSha(root, mainBranch(cfg));
  const suite = mc.green && mc.main === main ? 'green' : 'red';
  const groups = chunk(spec.done_means.map((d) => d.id), GROUP_SIZE);
  await mutate(root, (b) => {
    b.finish.plan = { round, main, suite, groups, tested: mc.main, at: U.nowISO() };
    return { ev: 'finish-plan', round, main, suite, groups: groups.length };
  });
  return {
    ok: suite === 'green', round, main, suite, groups, runs: mc.runs,
    ...(mc.flaky ? { flaky: true } : {}),
    ...(mc.reverted ? { reverted: mc.reverted, alarm: mc.alarm } : {}),
    ...(mc.problems ? { problems: mc.problems } : {}),
    ...(suite === 'red' && mc.tail ? { tail: mc.tail } : {}),
  };
}

function finishDir(root) { return path.join(root, '.factory', 'finish'); }
function finishStatusPath(root, round) { return path.join(finishDir(root), `r${round}.status.json`); }

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Starts the detached worker for a round (call while holding the state lock). -> status */
function startFinishWorker(root, round) {
  fs.mkdirSync(finishDir(root), { recursive: true });
  const log = path.join(finishDir(root), `r${round}.log`);
  const fd = fs.openSync(log, 'a');
  let child;
  try {
    child = spawn(process.execPath, [FAC, 'finish', 'plan', '--round', String(round), '--worker'], {
      cwd: root, detached: true, stdio: ['ignore', fd, fd], env: process.env,
    });
  } finally { fs.closeSync(fd); }
  child.unref();
  const st = { state: 'running', round, pid: child.pid, started: U.nowISO(), log };
  U.writeJSON(finishStatusPath(root, round), st);
  return st;
}

async function cmdFinishPlan(argv, ctx) {
  const { root } = ctx;
  const board = loadBoard(root);
  const round = roundFlag(ctx.flags) ?? ((board.finish && board.finish.round) || 0) + 1;
  // The worker (started by a finish plan call) does the work and stores the result.
  if (ctx.flags.worker === true) {
    const file = finishStatusPath(root, round);
    const st = U.readJSON(file, null) || { round };
    try {
      const result = await finishPlanWork(ctx, round);
      U.writeJSON(file, { ...st, state: 'done', pid: process.pid, finished: U.nowISO(), result });
      return result;
    } catch (e) {
      U.writeJSON(file, { ...st, state: 'failed', pid: process.pid, finished: U.nowISO(), error: U.clip(e.message, 600) });
      throw e;
    }
  }
  const waitS = Math.min(MAX_WAIT_S, Math.max(0, U.flagInt(ctx.flags, 'wait', MAX_WAIT_S)));
  let started = false;
  const early = await U.withLock(root, () => {
    const st = U.readJSON(finishStatusPath(root, round), null);
    if (st && st.state === 'done' && st.result) return { ...st.result, attached: true };
    if (st && st.state === 'running' && pidAlive(st.pid)) return null;
    startFinishWorker(root, round); // none yet, or a failed or lost one: start again
    started = true;
    return null;
  });
  if (early) return early;
  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    const st = U.readJSON(finishStatusPath(root, round), null);
    if (st && st.state === 'done' && st.result) return { ...st.result, ...(started ? {} : { attached: true }) };
    if (st && st.state === 'failed') throw new Error(`finish worker failed: ${st.error || 'no detail'} (log: ${st.log || '?'})`);
    if (!st || !pidAlive(st.pid)) {
      await U.sleep(300);
      const again = U.readJSON(finishStatusPath(root, round), null);
      if (again && again.state === 'done' && again.result) return again.result;
      throw new Error(`the finish worker exited without a result (log: ${(st && st.log) || '?'}); run the same command again to restart it`);
    }
    if (Date.now() >= deadline) {
      return {
        ok: null, running: true, round,
        why: 'the main check is still running: run the exact same command again to wait for it',
      };
    }
    await U.sleep(Math.min(POLL_MS, Math.max(10, deadline - Date.now())));
  }
}

/** Runs `report --final` through lib/report.js when it is there. -> {path, headline} or {error} */
async function finalReport(ctx) {
  let rep;
  try { rep = require('./report'); } catch (e) { return { error: `lib/report.js did not load: ${U.clip(e.message, 200)}` }; }
  const fn = rep && rep.commands && rep.commands.report;
  if (typeof fn !== 'function') return { error: 'no report command' };
  try {
    const r = await fn(['--final'], { ...ctx, flags: { ...ctx.flags, final: true }, positional: [] });
    return { path: r && r.path, headline: r && r.headline };
  } catch (e) {
    return { error: `report --final failed: ${U.clip(e.message, 200)}` };
  }
}

async function cmdFinishDecide(argv, ctx) {
  const { root, cfg } = ctx;
  const board = loadBoard(root);
  const plan = board.finish && board.finish.plan;
  const main = U.headSha(root, mainBranch(cfg));
  const round = roundFlag(ctx.flags) ?? (plan && plan.round) ?? ((board.finish && board.finish.round) || 0) + 1;
  const spec = parseSpec(root);
  const gaps = [];
  if (!plan) gaps.push({ id: 'PLAN', text: 'finish plan has not run', why: 'run the finish workflow (finish plan first)' });
  else if (plan.main !== main) gaps.push({ id: 'MAIN', text: 'main changed after finish plan', why: `planned at ${String(plan.main).slice(0, 8)}, main is now ${main.slice(0, 8)}: run finish again` });
  else if (plan.suite !== 'green') gaps.push({ id: 'SUITE', text: 'the full test suite on main', why: `red on main ${main.slice(0, 8)} (it must pass twice in a row)` });
  if (!spec.ok) gaps.push({ id: 'SPEC', text: 'SPEC.md', why: U.clip(spec.problems.join('; '), 300) });

  let checkedCount = 0;
  if (!gaps.length) {
    const found = readVerdicts(root, 'FINISH', { role: 'acceptance', sha: main, round: Number.isInteger(round) ? round : null });
    const verdicts = found.map((f) => f.verdict);
    for (const d of spec.done_means) {
      let why = verdicts.length ? `no acceptance verdict checks ${d.id}` : 'no acceptance verdict stored for this main';
      let ok = false;
      for (const v of verdicts) {
        const unknown = new Set((v.unknown_items || []).map(String));
        const notRun = new Set((v.not_run || []).map(String));
        if (notRun.has(d.id)) { why = `${d.id} is in not_run`; continue; }
        for (const c of (v.checked || []).filter((x) => x && x.item === d.id)) {
          if (unknown.has(d.id)) { why = `${d.id} is unknown (a hedged note without a valid line)`; continue; }
          if (c.valid === false) { why = `citation ${c.file || '?'}:${c.line ?? '?'} is not valid at main`; continue; }
          const bad = citationProblem(root, main, c.file, c.line);
          if (bad) { why = `citation ${bad}`; continue; }
          if (!U.matchAny(cfg.test_globs, c.file)) { why = `${c.file} is not a test file (test_globs): cite the test that proves it`; continue; }
          ok = true;
          break;
        }
        if (ok) break;
      }
      if (ok) checkedCount++;
      else gaps.push({ id: d.id, text: d.text, why });
    }
    let k = 0;
    for (const v of verdicts) for (const f of blockingOf(v)) gaps.push(findingGap(f, ++k));
    if (!gaps.length && verdicts.some((v) => v.spec === 'MISSES')) {
      gaps.push({ id: 'ACCEPT', text: 'acceptance', why: 'an acceptance reviewer says the prototype misses the spec but names no item' });
    }
  }

  const done = gaps.length === 0;
  await mutate(root, (b) => {
    const sameMain = !done && b.finish.decided_main === main && b.finish.done === false;
    if (b.finish.decided_main !== main) b.finish.recard_tries = 0; // main moved: earlier recards did something
    b.finish.done = done;
    b.finish.round = Math.max(Number(b.finish.round) || 0, Number.isInteger(round) ? round : 0);
    b.finish.gaps = gaps.slice(0, 40);
    b.finish.at = U.nowISO();
    b.finish.same_main = done ? 0 : sameMain ? (Number(b.finish.same_main) || 1) + 1 : 1;
    b.finish.decided_main = main;
    const gone = clearRunsOfKind(b, 'finish');
    return { ev: 'finish-decide', round, main, done, gaps: gaps.length, ...(gone.length ? { runs: gone } : {}) };
  });
  if (!done) return { ok: false, round, main, gaps: gaps.slice(0, 40) };
  const report = await finalReport(ctx);
  return {
    ok: true, round, main, checked: checkedCount,
    report: report.path || null,
    ...(report.headline ? { headline: report.headline } : {}),
    ...(report.error ? { warnings: [report.error] } : {}),
  };
}

// ---------------------------------------------------------------- recheck

async function cmdRecheckPlan(argv, ctx) {
  const { root, cfg } = ctx;
  const main = U.headSha(root, mainBranch(cfg));
  const board = loadBoard(root);
  const cands = Object.entries(board.cards)
    .filter(([id, e]) => e && e.status === 'merged' && !e.rechecked && loadCard(root, id))
    .map(([id]) => id).sort();
  const picked = [];
  if (cands.length) {
    const start = parseInt(U.fnv1a(main), 16) % cands.length;
    for (let i = 0; i < Math.min(2, cands.length); i++) picked.push(cands[(start + i) % cands.length]);
  }
  await mutate(root, (b) => {
    b.recheck = { ...(U.isPlainObject(b.recheck) ? b.recheck : {}), plan: { main, cards: picked, at: U.nowISO() } };
    return { ev: 'recheck-plan', main, cards: picked };
  });
  return { ok: true, cards: picked.map((id) => ({ id, risk: (loadCard(root, id) || {}).risk || 'M' })), main };
}

async function cmdRecheckDecide(argv, ctx) {
  const { root } = ctx;
  const board = loadBoard(root);
  const plan = board.recheck && board.recheck.plan;
  if (!plan) return { ok: false, blocking: [], problems: ['run recheck plan first'] };
  const blocking = [];
  const missing = [];
  for (const id of plan.cards) {
    const found = readVerdicts(root, id, { role: 'recheck', sha: plan.main });
    if (!found.length) { missing.push(id); continue; }
    const v = found[0].verdict;
    const bl = blockingOf(v);
    for (const f of bl) {
      blocking.push({ card: id, source: 'recheck', severity: f.severity, file: f.file || null, line: f.line ?? null, scenario: U.clip(f.scenario || '', 400), fix: U.clip(f.fix || '', 300) });
    }
    if (!bl.length && v.spec === 'MISSES') {
      blocking.push({ card: id, source: 'recheck', severity: 'P1', file: null, line: null, scenario: `the re-check says ${id}'s gives no longer hold on main`, fix: 'make the card\'s gives true again on main' });
    }
  }
  if (missing.length) {
    return { ok: false, blocking, missing, main: plan.main, problems: [`no recheck verdict stored yet for ${missing.join(', ')}`] };
  }
  const gaps = blocking.map((x, i) => ({
    id: `F${i + 1}`, card: x.card, text: U.clip(`${x.card}: ${x.scenario}`, 300),
    why: U.clip(`${x.severity} at ${x.file || '?'}:${x.line ?? '?'}${x.fix ? `; fix: ${x.fix}` : ''}`, 300),
  }));
  await mutate(root, (b) => {
    for (const id of plan.cards) if (b.cards[id]) b.cards[id].rechecked = plan.main;
    b.counters.merged_since_recheck = 0;
    b.counters.rechecks = (b.counters.rechecks || 0) + 1; // next gives the next recheck round = rechecks + 1
    b.recheck = { ...(b.recheck || {}), plan: null, last: { main: plan.main, cards: plan.cards, blocking: blocking.length, gaps: gaps.slice(0, 20), at: U.nowISO() } };
    const gone = clearRunsOfKind(b, 'recheck');
    return { ev: 'recheck-decide', main: plan.main, cards: plan.cards, blocking: blocking.length, ...(gone.length ? { runs: gone } : {}) };
  });
  return { ok: blocking.length === 0, blocking, gaps, cards: plan.cards, main: plan.main };
}

const commands = {
  'finish plan': cmdFinishPlan,
  'finish decide': cmdFinishDecide,
  'recheck plan': cmdRecheckPlan,
  'recheck decide': cmdRecheckDecide,
};

const help = {
  'finish plan': 'finish plan [--round n] [--wait 150]',
  'finish decide': 'finish decide',
  'recheck plan': 'recheck plan',
  'recheck decide': 'recheck decide',
};

const booleans = ['worker'];

module.exports = { citationProblem, chunk, commands, help, booleans };
