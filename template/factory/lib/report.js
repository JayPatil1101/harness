'use strict';
// What to do next, and what to tell people: `next`, `status` (STATE.md), `report` (REPORT.md) and `log`.
//
// `next` reads board.json as other modules write it (platform.ok, finish.done/round/gaps, recheck,
// card statuses and rounds, runs, counters, alarms) and returns ONE action: the first step that
// applies. Every loop is bounded: lost runs, halted runs (A-HALT), recards (recard tries), the time
// box, the finish loop, and the train preflight (a dirty main makes next stop instead of train).
// Before deciding it beats the lead lock (with --lead), raises A-SECRET for new guard blocks, runs
// the kill check when it is ready, and forgets runs whose result is already recorded.

const fs = require('node:fs');
const { nowISO, isPlainObject, clip, flagInt, writeFileAtomic, readJSON, usage } = require('./util');
const { statePath, mutate, readLedger } = require('./state');
const { parseSpec } = require('./spec');
const { loadCards, isLive } = require('./cards');
const gov = require('./governor');
const wave = require('./wave');
const plan = require('./plan');
const train = require('./train');
const platform = require('./platform');
const { codebaseState } = require('./codebase');

const STATE_MAX_LINES = 150;
const REPORT_MAX_LINES = 120;
const LOG_MAX_BYTES = 3600;

// ---------------------------------------------------------------- the 16 steps

/** Compact run record for the wait action (enough for a new session to restart it). */
function runView(r) {
  return {
    name: r.name, id: r.id || null, kind: r.kind, script: r.script || null, args_file: r.args_file || null,
    args: r.args || null, started: r.started || null, ...(r.synthetic ? { synthetic: true, why: r.why } : {}),
  };
}

/** Plain words for "nothing to do". */
function diagnose(board, cards, g, p) {
  const parts = [];
  const count = {};
  for (const [id, e] of Object.entries(board.cards)) if (cards[id] && isLive(e.status)) count[e.status] = (count[e.status] || 0) + 1;
  const why = wave.noWaveWhy(p, g, board);
  if (why !== 'no card is ready') parts.push(why);
  if (count.training) parts.push(`${count.training} card(s) are marked training although no train is running: run train run again`);
  if (count.building && !wave.openWave(board)) parts.push(`${count.building} card(s) are marked building but no wave is open`);
  const summary = Object.entries(count).map(([s, n]) => `${n} ${s}`).join(', ');
  parts.push(summary ? `cards: ${summary}` : 'no cards stored');
  return parts.join('; ');
}

/** Only done-means items (D<n>) and finding ids (F<n>) become recard gaps; SUITE, MAIN and the rest never do. */
const GAP_ID = /^[DF]\d{1,3}$/;

/** Finish gaps waiting for a recard run: D/F gaps of the newest finish round not re-carded yet. */
function finishGapsPending(board) {
  const f = board.finish || {};
  if (f.done === true || !Array.isArray(f.gaps)) return [];
  if (Number.isInteger(f.recarded) && f.recarded >= (Number(f.round) || 0)) return [];
  return f.gaps.filter((g) => g && GAP_ID.test(String(g.id)));
}

/** Recheck findings waiting for a recard run (board.recheck.last.gaps, not re-carded yet). */
function recheckFindingsPending(board) {
  const last = board.recheck && board.recheck.last;
  if (!isPlainObject(last) || last.recarded || !Array.isArray(last.gaps)) return [];
  return last.gaps.filter((g) => g && GAP_ID.test(String(g.id)));
}

/**
 * What the train would refuse right now, as a stop action, or null when train run may go.
 * Owner edits to SPEC.md and spec/ are fine: train run commits them first.
 */
function trainBlocked(root, cfg, board) {
  const pre = train.trainPreflight(root, cfg, board);
  if (!pre.problems.length) return null;
  if (pre.dirty.length) {
    return {
      action: 'stop', why: `main has uncommitted changes: ${pre.dirty.slice(0, 10).join(', ')}${pre.dirty.length > 10 ? ` and ${pre.dirty.length - 10} more` : ''}`,
      problems: pre.problems,
      ask: 'The main folder has changes nobody committed, so nothing can merge. Should they be kept (commit them yourself) or thrown away? Only edits to SPEC.md and spec/ are committed by the factory.',
    };
  }
  return { action: 'stop', why: `train run would refuse: ${clip(pre.problems.join('; '), 400)}`, problems: pre.problems };
}

/**
 * The one next action from a loaded board (no changes). ctx: {root, cfg}.
 * -> {action, ...} as blueprint 4.3 lists.
 */
function decideNext({ root, cfg, board, cards, spec, ledger }) {
  const g = gov.governor(board, cards, cfg, undefined, spec && spec.ok ? spec : null);
  // 1 open stop alarm
  const stops = gov.openStopAlarms(board);
  if (stops.length) {
    const list = stops.map((a) => `${a.id}: ${clip(a.why, 300)}`).join(' | ');
    return {
      action: 'stop', alarms: stops,
      ask: `The factory stopped on ${stops.map((a) => a.id).join(', ')} (${list}). Should it go on? If yes, tell me in your own words why it is safe; I will close the alarm with them.`,
    };
  }
  // 2 a run in flight without its result
  const flight = wave.runsInFlight(board, root, ledger);
  if (flight.length) return { action: 'wait', run: runView(flight[0]), ...(flight.length > 1 ? { others: flight.slice(1).map((r) => r.name) } : {}) };
  // 2b a run recorded as pending that never started (30 minutes without a real id): restart it,
  // unless it already failed to start twice.
  const lost = wave.lostRuns(board, root, ledger);
  if (lost.length) {
    const r = lost[0];
    if ((r.starts || 1) >= 2) {
      return {
        action: 'stop', run: runView(r),
        why: `the ${r.kind} workflow ${r.name} did not start twice (no run id after ${r.starts} tries)`,
        ask: 'The workflow would not start twice. Tell the human the last error the Workflow tool gave, and ask what to change before trying again.',
      };
    }
    return { action: 'restart', run: runView(r), why: `${r.name} was recorded as pending ${Math.round(wave.PENDING_LOST_MS / 60000)}+ minutes ago and never got a run id: start it again (same name, script and args)` };
  }
  // 3 spec
  if (!spec.ok) return { action: 'fix-spec', problems: spec.problems.slice(0, 20) };
  // 4 usage reading
  if (g.needs_reading) return { action: 'ask-usage', why: g.needs_reading_why, pct_est: g.pct_est };
  const setupDone = board.platform && board.platform.ok === true && board.plan && board.plan.saved;
  // 5 governor stop before the setup steps (they spend usage too)
  if (g.band === 'stop' && !setupDone) return { action: 'stop', why: `usage band stop: about ${g.pct_est}% of this week's limit is used (estimate). The platform check and the plan wait for the weekly reset.`, band: g.band, pct_est: g.pct_est };
  // 6 platform check (again when a reviewer role file changed since it passed: rules-12)
  if (!board.platform || board.platform.ok !== true) return { action: 'platform-check' };
  if (typeof board.platform.roles_hash === 'string' && board.platform.roles_hash !== platform.reviewRolesHash(root)) {
    return { action: 'platform-check', why: 'a reviewer role file changed since the platform check passed, so the gold calibration runs again' };
  }
  // 7 plan (study: true when codebase/ must be studied first; the plan workflow does that step)
  if (!board.plan || !board.plan.saved) return { action: 'plan', round: 1, ...(codebaseState(root, board).study ? { study: true } : {}) };
  // 8 time box
  const box = gov.timeBox(board, cfg, spec && spec.ok ? spec : null, undefined, readLedger(root, 0));
  if (box.over) {
    const n = box.config_hours;
    // V2-2: the limit is the smaller of the SPEC and config, so when the SPEC sets it only an edit
    // to SPEC.md lifts it; raising budget.max_hours would change nothing.
    const more = Math.max(box.limit, Math.ceil(box.hours)) + 4;
    return {
      action: 'stop', hours: box.hours, limit: box.limit, from: box.from,
      why: `time box reached: ${box.hours} h of build time (${box.from === 'spec' ? `the SPEC allows ${box.limit} h` : `budget.max_hours ${box.limit}`})`,
      ask: box.from === 'spec'
        ? `Give it more time? The SPEC sets this limit ("At most ${box.limit} hours" under Budget and limits), so the owner changes that line in SPEC.md themselves, then run next again.${more > n ? ` Above ${n} h, budget.max_hours must go up too: config set budget.max_hours ${more} --owner "<the human's words>".` : ''}`
        : `Give it more time? (config set budget.max_hours ${Math.max(n, Math.ceil(box.hours)) + 4} --owner "<the human's words>")`,
    };
  }
  const live = Object.entries(board.cards).filter(([id, e]) => cards[id] && isLive(e.status));
  const p = wave.pickWave(board, cards, cfg, g, {});
  // 9 stuck or need cards (and culprit/conflict cards with no fix round left)
  const recard = live.filter(([, e]) => e.status === 'stuck' || e.status === 'need')
    .map(([id, e]) => ({ id, status: e.status, why: clip(e.why || '', 200) }));
  for (const id of p.exhausted) recard.push({ id, status: board.cards[id].status, why: `${board.cards[id].status} with no fix round left` });
  if (recard.length) return { action: 'recard', cards: recard.sort((a, b) => (a.id < b.id ? -1 : 1)) };
  // 9b blocking findings of the last recheck: cards that fix them
  const findings = recheckFindingsPending(board);
  if (findings.length) return { action: 'recard', cards: [], findings: findings.slice(0, 20), from: 'recheck' };
  // 10 cards left in training by an interrupted train run
  const training = live.filter(([, e]) => e.status === 'training').map(([id]) => id).sort();
  const queued = live.filter(([, e]) => e.status === 'queued').map(([id]) => id).sort();
  const trainAction = (ids, extra = {}) => trainBlocked(root, cfg, board) || { action: 'train', queued: ids, ...extra };
  if (training.length) {
    const holder = train.trainLockHolder(root);
    if (holder) return { action: 'wait', why: `a train run is still going (pid ${holder.pid}, since ${String(holder.at).slice(0, 16)}): run next again in a few minutes`, train: { pid: holder.pid, at: holder.at } };
    return trainAction([...training, ...queued].sort(), { recover: training });
  }
  // 11 a train is due
  const canBuild = p.picked.length > 0;
  const trainMax = (cfg.trains && cfg.trains.max_cards) || 6;
  if (queued.length && (!canBuild || queued.length >= trainMax)) return trainAction(queued);
  // 12 governor stop
  if (g.band === 'stop') return { action: 'stop', why: `usage band stop: about ${g.pct_est}% of this week's limit is used (estimate). Building waits for the weekly reset.`, band: g.band, pct_est: g.pct_est };
  if (!canBuild && p.skipped_budget.length) {
    const lim = gov.cardLimit(cfg, spec && spec.ok ? spec : null);
    return {
      action: 'stop', limit: lim.max, from: lim.from,
      why: `card budget reached: ${g.cards_started} cards have started (card limit ${lim.max}${lim.from === 'spec' ? ', from the SPEC' : ''}); ${p.skipped_budget.length} card(s) never started.`,
      ask: lim.from === 'spec'
        ? `Allow more cards? The limit is "At most ${lim.max} cards" under Budget and limits in SPEC.md, so only the owner can raise it: they change that line in SPEC.md themselves, then run next again.`
        : `Allow more cards? (config set budget.max_cards <n> --owner "<the human's words>", only if the owner agrees)`,
    };
  }
  // 13 a wave
  if (canBuild) return { action: 'wave', cards: p.picked, band: g.band };
  // 14 the rest of the queue
  if (queued.length) return trainAction(queued);
  // 15 recheck
  const every = (cfg.verify && cfg.verify.recheck_every) || 20;
  const c = board.counters || {};
  if ((c.merged_since_recheck || 0) >= every) return { action: 'recheck', round: (c.rechecks || 0) + 1 };
  // 16 finish (gaps of done-means items or findings go to a recard run first; the loop is bounded)
  const f = board.finish || {};
  const allMerged = live.length > 0 && live.every(([, e]) => e.status === 'merged');
  if (allMerged && f.done !== true) {
    const gaps = finishGapsPending(board);
    const tries = Number(f.recard_tries) || 0;
    if (gaps.length && tries < 2) return { action: 'recard', cards: [], gaps: gaps.slice(0, 20), from: 'finish', round: Number(f.round) || 0 };
    if ((gaps.length && tries >= 2) || (Number(f.same_main) || 0) >= 2) {
      return {
        action: 'stop', gaps: (Array.isArray(f.gaps) ? f.gaps : []).slice(0, 10),
        why: `the finish check failed ${Number(f.same_main) || 1} time(s) on the same main${tries ? ` and ${tries} recard run(s) added no card` : ''}: more runs would repeat it`,
        ask: 'The finish check keeps finding the same gaps. Should a done-means item change in SPEC.md, or is something else needed? Tell me in your own words.',
      };
    }
    return { action: 'finish', round: (Number(f.round) || 0) + 1 };
  }
  // 17 done
  if (f.done === true) return { action: 'done', report: statePath(root, 'REPORT.md') };
  // 18 only parked cards (or cards waiting on them) are left
  const left = live.filter(([, e]) => e.status !== 'merged');
  const memo = new Map();
  const blockedByParked = (id) => {
    if (memo.has(id)) return memo.get(id);
    memo.set(id, false);
    const e = board.cards[id];
    const v = Boolean(e) && (e.status === 'parked'
      || (e.status !== 'merged' && (cards[id] ? cards[id].needs || [] : []).some((n) => board.cards[n] && board.cards[n].status !== 'merged' && blockedByParked(n))));
    memo.set(id, v);
    return v;
  };
  if (left.length && left.some(([, e]) => e.status === 'parked') && left.every(([id]) => blockedByParked(id))) {
    return {
      action: 'ask-owner',
      items: plan.openQuestions(root),
      parked: left.filter(([, e]) => e.status === 'parked').map(([id, e]) => ({ id, why: clip(e.why || '', 200) })),
    };
  }
  // 19 nothing applies
  return { action: 'stop', why: `nothing to do: ${diagnose(board, cards, g, p)}` };
}

/**
 * Housekeeping before deciding (inside a mutate): A-SECRET from guard.log, the kill check when it
 * is ready, and runs whose result is recorded. -> events
 */
function housekeep(root, cfg, board, cards, ledger) {
  const events = [...gov.checkSecretBlocks(root, board)];
  events.push(...gov.runKillCheck(board, cards, cfg).events);
  const gone = wave.clearRuns(board, (r) => wave.runHasResult(board, r, ledger));
  if (gone.length) events.push({ ev: 'run-clear', runs: gone });
  return events;
}

async function cmdNext(argv, ctx) {
  const { root, cfg } = ctx;
  const token = ctx.flags.lead;
  if (token === true) usage('--lead needs the token that lead start printed');
  let out = null;
  await mutate(root, (board) => {
    const before = JSON.stringify(board);
    const cards = loadCards(root);
    const ledger = readLedger(root, 400);
    const events = [];
    let lead = null;
    if (typeof token === 'string') {
      lead = gov.beatLead(board, token);
      if (lead.took) events.push({ ev: 'lead-start', lead: board.lead.id, by: 'next' });
    }
    events.push(...housekeep(root, cfg, board, cards, ledger));
    if (lead && !lead.ok) {
      out = { ok: true, action: 'stop', why: `another lead session holds this prototype (last beat ${lead.age_min} min ago); the lock frees itself ${gov.LEAD_STALE_MIN} min after its last beat`, held_by: lead.held_by };
    } else {
      out = { ok: true, ...decideNext({ root, cfg, board, cards, spec: parseSpec(root), ledger }) };
    }
    if (events.length) return events;
    return JSON.stringify(board) === before ? false : true;
  });
  return out;
}

// ---------------------------------------------------------------- summaries

function cap(lines, max, what) {
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max - 1), `(${what} cut to ${max} lines; run node factory/fac.js card list for every card)`];
}

function minutesText(min) {
  if (min < 60) return `about ${min} min`;
  return `about ${Math.floor(min / 60)} h ${min % 60} min`;
}

function cardStats(board, cards) {
  const live = Object.entries(board.cards).filter(([id, e]) => cards[id] && isLive(e.status));
  const count = {};
  for (const [, e] of live) count[e.status] = (count[e.status] || 0) + 1;
  let firstTry = 0;
  let decidedR0 = 0;
  let fixRounds = 0;
  for (const [, e] of Object.entries(board.cards)) {
    const recs = Array.isArray(e.rounds) ? e.rounds : [];
    const r0 = recs.find((r) => r && r.round === 0 && ['pass', 'fix', 'stuck'].includes(r.outcome));
    if (r0) { decidedR0++; if (r0.outcome === 'pass') firstTry++; }
    fixRounds += recs.filter((r) => r && r.round >= 1).length;
  }
  return { live, count, firstTry, decidedR0, fixRounds, merged: count.merged || 0 };
}

/** Build time left in minutes (estimate): waves of remaining cards plus a train each, plus finish. */
function etaToDone(board, cards, cfg) {
  const left = Object.entries(board.cards).filter(([id, e]) => cards[id] && isLive(e.status) && !['merged', 'parked'].includes(e.status));
  const finishMin = board.finish && board.finish.done ? 0 : 15;
  if (!left.length) return finishMin;
  const ids = new Set(left.map(([id]) => id));
  const memo = new Map();
  const depth = (id) => {
    if (memo.has(id)) return memo.get(id);
    memo.set(id, 1);
    const d = 1 + Math.max(0, ...(cards[id].needs || []).filter((n) => ids.has(n)).map(depth));
    memo.set(id, d);
    return d;
  };
  const chain = Math.max(...[...ids].map(depth));
  const size = (cfg.waves && cfg.waves.max_cards) || 6;
  const waves = Math.max(chain, Math.ceil(left.length / size));
  const mins = cfg.budget.min_per_card || {};
  const per = Math.max(...left.map(([id]) => mins[cards[id].risk] || 10));
  return waves * (Math.ceil(per * 1.3 + 3) + 10) + finishMin;
}

function needsYou(board, cards, cfg, g, root) {
  const out = [];
  for (const a of gov.openStopAlarms(board)) out.push(`Alarm ${a.id} is open: ${clip(a.why, 200)} (close it with: node factory/fac.js alarm close ${a.id} "<your words>")`);
  for (const q of plan.openQuestions(root)) out.push(`Question ${q.n}${q.blocking ? ' (blocking)' : ''}: ${clip(q.text, 200)} (answer: node factory/fac.js decision answer ${q.n} "<your words>")`);
  const parked = Object.entries(board.cards).filter(([id, e]) => cards[id] && e.status === 'parked').map(([id]) => id);
  if (parked.length) out.push(`Parked cards wait for you: ${parked.join(', ')}`);
  if (g.needs_reading) out.push(`A usage reading is due (${g.needs_reading_why.join('; ')}): type /usage and give the lead the percent and reset time`);
  if (g.band === 'stop') out.push(`Usage band stop (about ${g.pct_est}%): building waits for the weekly reset`);
  return out;
}

function headlineFor(board, st, nextAction, final, cfg) {
  const name = (cfg.project && cfg.project.name) || 'the prototype';
  const total = st.live.length;
  if (board.finish && board.finish.done) return `Done: ${name} is built: all ${st.merged} cards merged and the finish check passed.`;
  if (!board.plan || !board.plan.saved) return `${final ? 'Final: ' : ''}No plan saved yet; next: ${nextAction.action}.`;
  const bits = [`${st.merged} of ${total} cards merged`];
  if (st.count.building) bits.push(`${st.count.building} building`);
  if (st.count.queued) bits.push(`${st.count.queued} queued`);
  const stuck = (st.count.stuck || 0) + (st.count.need || 0);
  if (stuck) bits.push(`${stuck} stuck`);
  if (st.count.parked) bits.push(`${st.count.parked} parked`);
  return `${final ? 'Final: ' : ''}${bits.join(', ')}; next: ${nextAction.action}${nextAction.action === 'stop' && nextAction.alarms ? ` (${nextAction.alarms.map((a) => a.id).join(', ')})` : ''}.`;
}

function listOf(v) {
  if (Array.isArray(v)) return v.length;
  if (typeof v === 'number') return v;
  return 0;
}

function waveLines(root, board, n) {
  return Object.keys(board.waves).sort().slice(-n).map((W) => {
    const w = board.waves[W];
    const res = w.status === 'closed' ? readJSON(statePath(root, 'waves', `${W}.result.json`), null) : null;
    const counts = res && res.counts ? Object.entries(res.counts).map(([s, k]) => `${k} ${s}`).join(', ') : '';
    return `- ${W}: ${w.status}, ${(w.cards || []).length} cards${counts ? ` (${counts})` : ''}${w.made ? `, made ${String(w.made).slice(0, 16)}` : ''}`;
  });
}

function trainLines(board, n) {
  return Object.keys(board.trains || {}).sort().slice(-n).map((T) => {
    const t = isPlainObject(board.trains[T]) ? board.trains[T] : {};
    const result = t.result || t.status || 'unknown';
    const merged = listOf(t.merged);
    const culprits = listOf(t.culprits);
    return `- ${T}: ${result}, ${listOf(t.cards)} cards${merged ? `, ${merged} merged` : ''}${culprits ? `, ${culprits} culprit(s)` : ''}`;
  });
}

function usageLines(board, cards, cfg, g) {
  const out = [`- Now: band ${g.band}, about ${g.pct_est}% of this week's limit (estimate: last reading + ${g.est_since_reading}% for ${g.rounds_since_reading} build rounds since).`];
  const readings = (board.usage.readings || []).slice(-5);
  if (!readings.length) out.push('- No /usage reading yet.');
  const rounds = gov.buildRounds(board, cards);
  for (let i = 0; i < readings.length; i++) {
    const r = readings[i];
    let cmp = '';
    if (i > 0) {
      const a = Date.parse(readings[i - 1].at);
      const b = Date.parse(r.at);
      const est = rounds.filter((x) => x.at > a && x.at <= b).reduce((s, x) => s + gov.roundPct(cfg, x.risk), 0);
      cmp = `; change ${Math.round((r.pct - readings[i - 1].pct) * 100) / 100}% vs estimate ${Math.round(est * 100) / 100}%`;
    }
    out.push(`- Reading ${r.pct}% at ${String(r.at).slice(0, 16)}${r.resets ? ` (resets ${String(r.resets).slice(0, 16)})` : ''}${cmp}`);
  }
  const k = g.kill_check;
  if (k.status === 'passed' || k.status === 'failed') out.push(`- Kill check ${k.status}: real ${k.actual_pct}% vs estimate ${k.est_pct}% over ${k.rounds} rounds (ratio ${k.ratio}, limit ${k.limit}).`);
  else out.push(`- Kill check: ${k.status}${k.why ? ` (${k.why})` : ''}; runs after ${k.after} merged cards (${k.merged} so far).`);
  return out;
}

function howToRun(cfg) {
  const p = cfg.project || {};
  const out = [];
  if (p.name) out.push(`- Name: ${p.name}`);
  if (p.stack) out.push(`- Stack: ${p.stack}`);
  if (p.start) out.push(`- Start: \`${p.start}\``);
  if (p.how_to_run) out.push(`- How to run: ${p.how_to_run}`);
  if (cfg.commands && cfg.commands.full) out.push(`- All tests: \`${Array.isArray(cfg.commands.full) ? cfg.commands.full.join(' && ') : cfg.commands.full}\``);
  return out.length ? out : ['- Not set yet (the plan sets it).'];
}

/** Writes REPORT.md (and the daily copy). -> {path, headline, needs_you, lines, dated} */
function writeReport(root, cfg, board, cards, nextAction, final) {
  const g = gov.governor(board, cards, cfg);
  const st = cardStats(board, cards);
  const headline = headlineFor(board, st, nextAction, final, cfg);
  const needs = needsYou(board, cards, cfg, g, root);
  const eta = etaToDone(board, cards, cfg);
  const c = board.counters || {};
  const alarms = Object.entries(board.alarms || {});
  const rate = st.decidedR0 ? `${st.firstTry} of ${st.decidedR0} cards (${Math.round((st.firstTry / st.decidedR0) * 100)}%)` : 'no card decided yet';
  const lines = [
    `# Factory report${final ? ' (final)' : ''}`,
    '',
    `${headline}`,
    '',
    `Written ${nowISO().slice(0, 16)} by node factory/fac.js report. Numbers come from the factory's own records.`,
    '',
    '## Counts',
    `- Cards: ${st.live.length} live; ${Object.entries(st.count).map(([s, n]) => `${n} ${s}`).join(', ') || 'none'}`,
    `- Waves: ${c.wave || 0}; trains: ${c.train || 0}; merged: ${st.merged}; canaries: ${c.canaries || 0}`,
    `- First-try pass rate: ${rate}`,
    `- Fix rounds: ${st.fixRounds}`,
    `- Next action: ${nextAction.action}${nextAction.why ? ` (${clip(nextAction.why, 200)})` : ''}`,
    `- ETA to done: ${eta ? `${minutesText(eta)} of build time (estimate)` : 'nothing left'}`,
    '',
    '## What needs you',
    ...(needs.length ? needs.slice(0, 12).map((s) => `- ${s}`) : ['- Nothing right now.']),
    '',
    '## Waves (latest 10)',
    ...(Object.keys(board.waves).length ? waveLines(root, board, 10) : ['- None yet.']),
    '',
    '## Trains (latest 10)',
    ...(Object.keys(board.trains || {}).length ? trainLines(board, 10) : ['- None yet.']),
    '',
    '## Usage',
    ...usageLines(board, cards, cfg, g),
    '',
    '## Alarms',
    ...(alarms.length ? alarms.slice(-10).map(([id, a]) => `- ${id}: ${a.open ? 'OPEN' : 'closed'}: ${clip(a.why || '', 160)}${a.words ? ` (closed with: "${clip(a.words, 80)}")` : ''}`) : ['- None.']),
    '',
    '## How to run the prototype',
    ...howToRun(cfg),
    '',
  ];
  const text = cap(lines, REPORT_MAX_LINES, 'report').join('\n');
  const file = statePath(root, 'REPORT.md');
  writeFileAtomic(file, text);
  const day = nowISO().slice(0, 10);
  const dated = statePath(root, 'reports', `REPORT-${day}.md`);
  let wroteDated = false;
  if (final || !fs.existsSync(dated)) { writeFileAtomic(dated, text); wroteDated = true; }
  return { path: file, headline, needs_you: needs, lines: text.split('\n').length, dated: wroteDated ? dated : null };
}

/** Writes STATE.md. -> {path, lines, summary} */
function writeState(root, cfg, board, cards, nextAction, ledger) {
  const g = gov.governor(board, cards, cfg);
  const st = cardStats(board, cards);
  const open = wave.openWave(board);
  const flight = wave.runsInFlight(board, root, ledger);
  const stops = gov.openStopAlarms(board);
  const lead = board.lead && gov.leadLive(board.lead) ? `held by ${board.lead.id} (last beat ${Math.floor(gov.leadAgeMin(board.lead))} min ago)` : 'none';
  const head = [
    '# Factory state',
    '',
    `Updated ${nowISO().slice(0, 16)} by node factory/fac.js status. Only fac.js writes this file.`,
    '',
    '## Now',
    `- Next action: ${nextAction.action}${nextAction.why ? ` (${clip(nextAction.why, 200)})` : ''}`,
    `- Plan: ${board.plan.saved ? `round ${board.plan.round}, saved ${String(board.plan.saved).slice(0, 16)}` : 'not saved'}`,
    `- Platform check: ${board.platform.ok ? 'passed' : 'not passed yet'}`,
    `- Usage: band ${g.band}, about ${g.pct_est}% (estimate)${g.needs_reading ? '; a reading is due' : ''}; kill check ${g.kill_check.status}`,
    `- Lead: ${lead}`,
    `- Open wave: ${open ? `${open} (${(board.waves[open].cards || []).join(', ')})` : 'none'}`,
    `- Runs in flight: ${flight.length ? flight.map((r) => `${r.name} (${r.kind})`).join(', ') : 'none'}`,
    `- Stop alarms open: ${stops.length ? stops.map((a) => a.id).join(', ') : 'none'}`,
    `- Finish: ${board.finish.done ? 'passed' : `not passed (round ${board.finish.round || 0})`}`,
    `- Counters: ${Object.entries(board.counters || {}).map(([k, v]) => `${k} ${v}`).join(', ')}`,
    '',
  ];
  const events = readLedger(root, 10).map((e) => {
    const { t, ev, ...rest } = e;
    return `- ${String(t).slice(0, 19)} ${ev} ${clip(JSON.stringify(rest), 140)}`;
  });
  const tail = ['', '## Recent events', ...(events.length ? events : ['- None.']), ''];
  const room = STATE_MAX_LINES - head.length - tail.length - 4;
  const rows = st.live.sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, e]) => `| ${id} | ${e.status} | ${e.round || 0} | ${cards[id].risk} | ${clip(cards[id].title, 60).replace(/\|/g, '/')} |`);
  const shown = rows.length > room ? [...rows.slice(0, room - 1), `| ... | ${rows.length - room + 1} more cards | | | |`] : rows;
  const body = [`## Cards (${st.live.length} live)`, '', '| id | status | round | risk | title |', '|---|---|---|---|---|', ...shown];
  const text = cap([...head, ...body, ...tail], STATE_MAX_LINES, 'state').join('\n');
  const file = statePath(root, 'STATE.md');
  writeFileAtomic(file, text);
  return {
    path: file,
    lines: text.split('\n').length,
    summary: {
      plan: { saved: Boolean(board.plan.saved), round: board.plan.round || 0 },
      cards: { live: st.live.length, by_status: st.count },
      wave_open: open,
      runs: flight.map((r) => r.name),
      alarms_open: Object.entries(board.alarms).filter(([, a]) => a.open).map(([id]) => id),
      usage: { band: g.band, pct_est: g.pct_est, needs_reading: g.needs_reading },
      platform_ok: Boolean(board.platform.ok),
      finish_done: Boolean(board.finish.done),
    },
  };
}

async function cmdStatus(argv, ctx) {
  const { root, cfg } = ctx;
  let out = null;
  await mutate(root, (board) => {
    const before = JSON.stringify(board);
    const cards = loadCards(root);
    const ledger = readLedger(root, 400);
    const events = housekeep(root, cfg, board, cards, ledger);
    const nextAction = decideNext({ root, cfg, board, cards, spec: parseSpec(root), ledger });
    const s = writeState(root, cfg, board, cards, nextAction, ledger);
    const st = cardStats(board, cards);
    out = {
      ok: true, headline: headlineFor(board, st, nextAction, false, cfg), ...s.summary,
      next: nextAction.action, ...(nextAction.why ? { why: clip(nextAction.why, 300) } : {}),
      ...(events.some((e) => e.alarm === 'A-SECRET') ? { raised: ['A-SECRET'] } : {}), state_file: s.path,
    };
    if (events.length) return events;
    return JSON.stringify(board) === before ? false : true;
  });
  return out;
}

async function cmdReport(argv, ctx) {
  const { root, cfg } = ctx;
  const final = ctx.flags.final === true;
  let out = null;
  await mutate(root, (board) => {
    const cards = loadCards(root);
    const ledger = readLedger(root, 400);
    const nextAction = decideNext({ root, cfg, board, cards, spec: parseSpec(root), ledger });
    const r = writeReport(root, cfg, board, cards, nextAction, final);
    out = { ok: true, path: r.path, headline: r.headline, needs_you: r.needs_you, ...(r.dated ? { dated: r.dated } : {}) };
    return final ? { ev: 'report-final', headline: clip(r.headline, 200) } : false;
  });
  return out;
}

async function cmdLog(argv, ctx) {
  const n = flagInt(ctx.flags, 'n', 20);
  if (n < 1 || n > 200) return { ok: false, problems: ['--n must be from 1 to 200'] };
  const shorten = (v) => {
    if (typeof v === 'string') return clip(v, 200);
    if (Array.isArray(v)) return v.length > 12 ? [...v.slice(0, 12).map(shorten), `+${v.length - 12} more`] : v.map(shorten);
    if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x)]));
    return v;
  };
  let events = readLedger(ctx.root, n).map(shorten);
  let dropped = 0;
  while (events.length > 1 && JSON.stringify(events).length > LOG_MAX_BYTES) { events = events.slice(1); dropped++; }
  return { ok: true, events, ...(dropped ? { dropped_oldest: dropped } : {}) };
}

const commands = {
  next: cmdNext,
  status: cmdStatus,
  report: cmdReport,
  log: cmdLog,
};

const help = {
  next: 'next [--lead <token>]',
  status: 'status',
  report: 'report [--final]',
  log: 'log [--n 20]',
};

module.exports = { decideNext, housekeep, writeReport, writeState, etaToDone, commands, help };
