'use strict';
// decide (blueprint 4.5): code, never an agent, decides whether a card's round passes.
//
// decide({card, round, evidence, verdicts, refutes, attacks, config, asked_again}) is pure:
//   card        the card definition
//   round       the round number (0..config.rounds.max_fix)
//   evidence    the gate evidence for the round's sha, or null
//   verdicts    {reviewer: stored verdict|null, security: stored verdict|null}
//   refutes     stored refutations of the security verdict ({verdict_hash, entries:[...]}) or null;
//               they count only when verdict_hash matches the current security verdict
//   attacks     the attack-gate evidence for the sha, or null
//   config      the factory config (rounds.max_fix)
//   asked_again roles already asked once more this round (from the board's round record)
// -> {outcome: "pass"|"fix"|"stuck"|"ask-again", blocking:[{source, severity, file, line, scenario, fix}],
//     unknown:[{role, items}], next_round, why, ask:[roles]}
//
// pass only when: the gate passed; the reviewer verdict exists (and the security verdict on a
// security card); every verdict says MEETS and OK; no P0/P1 finding is left (security findings
// refuted with a valid citation are dropped); no mandatory item (every G, every T, every card
// rule id, and RG1..n for the regression-guard files in the gate evidence) is missing, unknown or
// in not_run; on an attack card the attack evidence exists, ran at least one attack test, and
// every attack test passed. Unknown items of a role not yet asked again this round give
// ask-again; once asked, they become findings. Otherwise fix while round < max_fix, else stuck.
// When the round already has blocking findings, unknown items do not delay the fix round.

const { clip, flagInt, usage, nowISO, headSha, readJSON } = require('./util');
const { loadCard, normalizeCard, isAttack, isSecurity, setCardStatus } = require('./cards');
const { mutate, loadBoard, statePath } = require('./state');
const { loadVerdict, loadRefutes, mandatoryItems, securityHash, sha8 } = require('./verdict');

/** What to do about each failed gate step. */
const STEP_FIX = Object.freeze({
  branch: 'commit on card/<id> with commit <id> and report the sha that commit printed',
  setup: 'make commands.setup work on a clean checkout',
  scope: 'change only files inside may_touch and never a protected path; undo the listed changes or report NEED',
  size: 'make the change smaller; a card this big must be split (report NEED)',
  trailers: 'commit with node factory/fac.js commit <id> --round <r> so the head commit carries Card and Round trailers',
  secrets: 'remove the key, token or .env file; use a fake value or read it from the environment',
  deps: 'add only packages listed in the card deps, with deps add; anything else needs a re-card (NEED)',
  'tests-exist': "add every test file the card lists in tests",
  'card-tests': "make the card's tests pass",
  lint: 'fix the lint errors',
  typecheck: 'fix the type errors',
  full: 'make the full test suite pass',
  claims: 'report as evidence only check commands you ran on the final commit, with their real exit codes',
  'fails-on-main': 'each new or changed card test must fail on main without your change: make it test the new behaviour the card gives',
  expect: 'commit every attack test you report as a new test file (matching test_globs) with commit --attack',
});

const OUT_SCENARIO = 300;
const OUT_FIX = 200;
const MAX_BLOCKING = 10;

function finding(source, severity, file, line, scenario, fix) {
  return {
    source, severity,
    file: file || null,
    line: Number.isInteger(line) ? line : null,
    scenario: clip(scenario || '', OUT_SCENARIO),
    fix: clip(fix || '', OUT_FIX),
  };
}

/** Findings from a failed gate's steps. */
function gateFindings(evidence, card, round) {
  const steps = Array.isArray(evidence && evidence.steps) ? evidence.steps : [];
  const failed = steps.filter((s) => s && s.ok === false);
  if (!failed.length) return [finding('gate', 'P1', null, null, 'the gate failed without a failed step', 'run the gate again')];
  return failed.map((s) => {
    const fix = (STEP_FIX[s.name] || `make the ${s.name} step pass`).replace(/<id>/g, card.id).replace(/<r>/g, String(round));
    return finding('gate', 'P1', null, null, `${s.name}: ${s.detail || `exit ${s.exit}`}`, fix);
  });
}

/**
 * Indexes of security findings refuted with a valid citation. Refutations of another security
 * verdict (an earlier one for the same round and sha) count for nothing.
 */
function refutedSet(refutes, security) {
  const set = new Set();
  if (!refutes || !security || refutes.verdict_hash !== securityHash(security)) return set;
  const entries = Array.isArray(refutes.entries) ? refutes.entries : [];
  for (const e of entries) if (e && e.refuted === true && e.valid === true && Number.isInteger(e.finding)) set.add(e.finding);
  return set;
}

/**
 * Reviews one role's verdict. -> {blocking:[], unknown:[]}
 * Missing verdict: every mandatory item is unknown (asking again re-runs that reviewer).
 */
function judgeRole(role, verdict, mandatory, refuted) {
  const blocking = [];
  if (!verdict) return { blocking, unknown: mandatory.length ? [...mandatory] : ['verdict'] };
  const findings = Array.isArray(verdict.findings) ? verdict.findings : [];
  const unknown = [];
  let blockers = 0;
  let disproved = 0;
  findings.forEach((f, i) => {
    if (!f || (f.severity !== 'P0' && f.severity !== 'P1')) return;
    if (role === 'security' && refuted.has(i)) { disproved++; return; }
    if (f.unknown === true) { unknown.push(`F${i + 1}`); return; }
    blockers++;
    blocking.push(finding(role, f.severity, f.file, f.line, f.scenario, f.fix));
  });
  // A security reviewer marks spec MISSES / quality DEFECTS because of its P0/P1 findings. When the
  // refuter disproved every one of them with a cited line, those flags have nothing left to stand on.
  const allDisproved = disproved > 0 && !blockers && !unknown.length;
  if (verdict.spec !== 'MEETS' && !blockers && !allDisproved) {
    blocking.push(finding(role, 'P1', null, null, `the ${role} says the code misses the spec (spec MISSES) without a P0/P1 finding`, 'meet every gives item of the card'));
  }
  if (verdict.quality !== 'OK' && !blockers && !allDisproved) {
    blocking.push(finding(role, 'P1', null, null, `the ${role} reports defects (quality DEFECTS) without a P0/P1 finding`, 'fix the defects the review names'));
  }
  const checked = Array.isArray(verdict.checked) ? verdict.checked : [];
  const valid = new Set(checked.filter((c) => c && c.valid === true).map((c) => c.item));
  const notRun = new Set(Array.isArray(verdict.not_run) ? verdict.not_run : []);
  const stored = new Set(Array.isArray(verdict.unknown_items) ? verdict.unknown_items : []);
  for (const item of mandatory) {
    if (valid.has(item)) continue;
    if (notRun.has(item)) {
      blocking.push(finding(role, 'P1', null, null, `item ${item} was not checked by the ${role} (not_run), so it is not proven`, `make ${item} provable from the code and its test`));
    } else unknown.push(item);
  }
  // Other unknown items the verdict carried (hedged checks of non-mandatory items are ignored).
  for (const x of stored) if (/^F\d+$/.test(x) && !unknown.includes(x)) {
    const f = findings[parseInt(x.slice(1), 10) - 1];
    if (f && (f.severity === 'P0' || f.severity === 'P1') && !(role === 'security' && refuted.has(parseInt(x.slice(1), 10) - 1))) unknown.push(x);
  }
  return { blocking, unknown };
}

/** Findings from the attack-gate evidence. */
function attackFindings(attacks) {
  if (!attacks) return [finding('attack', 'P0', null, null, 'no attack run for this sha: the attack tests were not run against this commit', 'run the attack gate')];
  const out = [];
  const list = Array.isArray(attacks.attacks) ? attacks.attacks : [];
  if (!list.length) {
    // An attack run that ran no attack test is no evidence that the code holds up.
    const failed = (attacks.steps || []).filter((s) => s && s.ok === false);
    const why = failed.map((s) => `${s.name}: ${s.detail}`).join('; ');
    return [finding('attack', 'P0', null, null, `the attack run ran no attack tests${why ? ` (${why})` : ''}: no attack was tried against this commit`, 'run the attacker again: it must commit at least one new attack test, then run the attack gate')];
  }
  for (const a of list) {
    if (a && a.passes !== true) {
      out.push(finding('attack', 'P0', a.file, null, `attack test ${a.file} fails at this commit (exit ${a.exit}): the code did not hold up`, `make the code handle what ${a.file} tries; never edit the attack test`));
    }
  }
  if (attacks.ok !== true && !out.length) {
    const failed = (attacks.steps || []).filter((s) => s && s.ok === false);
    out.push(finding('attack', 'P0', null, null, `the attack run failed: ${failed.map((s) => `${s.name}: ${s.detail}`).join('; ') || 'no detail'}`, 'make the attack tests runnable at this commit'));
  }
  return out;
}

/** The pure decision. See the header comment. */
function decide({ card, round, evidence, verdicts = {}, refutes = null, attacks = null, config = {}, asked_again = [] }) {
  const c = normalizeCard(card || {});
  const maxFix = config && config.rounds && Number.isInteger(config.rounds.max_fix) ? config.rounds.max_fix : 2;
  const failOrStuck = (blocking, why, unknown = []) => {
    const stuck = round >= maxFix;
    return {
      outcome: stuck ? 'stuck' : 'fix',
      blocking: blocking.slice(0, MAX_BLOCKING),
      unknown,
      next_round: stuck ? null : round + 1,
      why: stuck ? `${why}; round ${round} was the last fix round (max ${maxFix})` : `${why}; fix in round ${round + 1}`,
      ask: [],
    };
  };
  if (!evidence) return failOrStuck([finding('gate', 'P1', null, null, 'no gate evidence for this round', 'run the gate')], 'no gate evidence');
  if (evidence.ok !== true) {
    const bl = gateFindings(evidence, c, round);
    return failOrStuck(bl, `the gate failed (${bl.length} step${bl.length === 1 ? '' : 's'})`);
  }

  const mandatory = mandatoryItems(c, evidence);
  const roles = ['reviewer', ...(isSecurity(c) ? ['security'] : [])];
  const refuted = refutedSet(refutes, verdicts.security || null);
  const blocking = [];
  const unknown = [];
  for (const role of roles) {
    const r = judgeRole(role, verdicts[role] || null, mandatory, refuted);
    blocking.push(...r.blocking);
    if (r.unknown.length) unknown.push({ role, items: r.unknown, missing: !verdicts[role] });
  }
  if (isAttack(c)) blocking.push(...attackFindings(attacks));

  const asked = new Set(asked_again || []);
  const toAsk = unknown.filter((u) => !asked.has(u.role));
  const unknownView = unknown.map((u) => ({ role: u.role, items: u.items }));
  if (blocking.length) {
    // Unknown items of roles already asked join the findings; the fix round starts now.
    for (const u of unknown.filter((x) => asked.has(x.role))) blocking.push(...unknownFindings(u));
    return failOrStuck(blocking, `${blocking.length} blocking finding${blocking.length === 1 ? '' : 's'}`, unknownView);
  }
  if (toAsk.length) {
    return {
      outcome: 'ask-again',
      blocking: [],
      unknown: toAsk.map((u) => ({ role: u.role, items: u.items })),
      next_round: round,
      why: `unknown items: ${toAsk.map((u) => `${u.role} ${u.items.join(', ')}`).join('; ')}; ask each reviewer once more`,
      ask: toAsk.map((u) => u.role),
    };
  }
  if (unknown.length) {
    const bl = unknown.flatMap(unknownFindings);
    return failOrStuck(bl, 'items still unknown after asking again', unknownView);
  }
  return { outcome: 'pass', blocking: [], unknown: [], next_round: null, why: 'gate passed, every review passed, every item proven', ask: [] };
}

function unknownFindings(u) {
  if (u.missing) {
    return [finding(u.role, 'P1', null, null, `no ${u.role} verdict was stored for this commit, even after asking again`, 'make the change easy to review: small, with tests named after the items')];
  }
  return u.items.map((item) => {
    if (/^F\d+$/.test(item)) {
      return finding(u.role, 'P1', null, null, `the ${u.role}'s finding ${item} gave no file and line after asking again; it stands`, 'address the finding');
    }
    if (/^RG\d+$/.test(item)) {
      return finding(u.role, 'P1', null, null, `item ${item} (a regression-guard test) has no line on main that already enforces it, even after asking the ${u.role} again`, `make the ${item} test fail on main without the change, or show the main line that enforces it`);
    }
    return finding(u.role, 'P1', null, null, `item ${item} has no file and line that proves it, even after asking the ${u.role} again`, `make ${item} visible in the code and its test`);
  });
}

// ---------------------------------------------------------------- the command

const STATUS_CHANGE_FROM = new Set(['building', 'ready']);

async function cmdDecide(argv, ctx) {
  const { root, cfg, flags } = ctx;
  const id = ctx.positional[0];
  if (!id) usage('usage: decide <id> --round <r>');
  if (flags.round === undefined) usage('--round <r> is required');
  const round = flagInt(flags, 'round', null);
  if (round < 0) usage('--round must be 0 or more');
  const fail = (problems) => ({ ok: false, outcome: null, problems });
  const raw = loadCard(root, id);
  if (!raw) return fail([`no card ${id}`]);
  const card = normalizeCard(raw);
  const maxFix = cfg.rounds.max_fix;
  if (round > maxFix) return fail([`round ${round} is above rounds.max_fix ${maxFix}`]);
  const board = loadBoard(root);
  const entry = board.cards[id];
  if (!entry) return fail([`card ${id} has no board entry`]);
  const recs = (entry.rounds || []).filter((r) => r.round === round);
  const rec = recs.length ? recs[recs.length - 1] : null;
  const sha = (rec && rec.sha) || headSha(root, `card/${id}`);
  if (!sha) return fail([`no commit known for ${id} round ${round}: run the gate first`]);
  const evidence = readJSON(statePath(root, 'evidence', id, `r${round}-${sha8(sha)}.json`), null);
  if (!evidence) return fail([`no gate evidence for ${id} round ${round} at ${sha8(sha)}: run the gate first`]);
  const attacks = readJSON(statePath(root, 'evidence', id, `r${round}-${sha8(sha)}.attacks.json`), null);
  if (evidence.ok === true && isAttack(card) && !attacks) {
    return fail([`${id} is an attack card: run the attack gate (gate ${id} --round ${round} --sha ${sha} --attacks <branch>) before decide`]);
  }
  const verdicts = {
    reviewer: loadVerdict(root, id, round, 'reviewer', sha),
    security: isSecurity(card) ? loadVerdict(root, id, round, 'security', sha) : null,
  };
  const refutes = loadRefutes(root, id, round, sha);

  let result = null;
  await mutate(root, (b) => {
    const e = b.cards[id];
    if (!e) return false;
    if (!Array.isArray(e.rounds)) e.rounds = [];
    let r = e.rounds.filter((x) => x.round === round).pop();
    if (!r) {
      r = { round, sha, gate_ok: evidence.ok === true, outcome: null, blocking: [], asked_again: [], at: nowISO() };
      e.rounds.push(r);
    }
    if (!Array.isArray(r.asked_again)) r.asked_again = [];
    const d = decide({ card, round, evidence, verdicts, refutes, attacks, config: cfg, asked_again: r.asked_again });
    result = d;
    r.sha = sha;
    r.outcome = d.outcome;
    r.blocking = d.blocking;
    r.at = nowISO();
    if (d.outcome === 'ask-again') {
      for (const role of d.ask) if (!r.asked_again.includes(role)) r.asked_again.push(role);
    } else if (d.outcome === 'pass') {
      if (STATUS_CHANGE_FROM.has(e.status)) setCardStatus(b, id, 'queued', { sha, round, why: null });
    } else if (d.outcome === 'fix') {
      if (!Number.isInteger(e.round) || e.round < d.next_round) e.round = d.next_round;
      e.updated = nowISO();
    } else if (d.outcome === 'stuck') {
      if (STATUS_CHANGE_FROM.has(e.status)) {
        const first = d.blocking[0] ? `${d.blocking[0].source}: ${d.blocking[0].scenario}` : d.why;
        setCardStatus(b, id, 'stuck', { why: clip(`round ${round} failed: ${first}`, 600) });
      }
    }
    return { ev: 'decide', card: id, round, sha, outcome: d.outcome, blocking: d.blocking.length, ask: d.ask };
  });
  if (!result) return fail([`card ${id} vanished from the board`]);
  const { ask, ...out } = result;
  return { ok: true, card: id, round, sha, status: (loadBoard(root).cards[id] || {}).status, ...out };
}

const commands = { decide: cmdDecide };
const help = { decide: 'decide <id> --round <r>' };

module.exports = { decide, gateFindings, attackFindings, refutedSet, STEP_FIX, commands, help };
