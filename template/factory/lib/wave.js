'use strict';
// Waves, the queue and workflow runs.
//
// A wave is a set of cards built at once by build-wave.js. `wave make` picks cards whose needs are
// all merged (culprit first, then conflict, then ready; id order inside each), never two cards whose
// may_touch globs may overlap, up to min(waves.max_cards, the governor's wave_limit, --max).
// board.waves[W] = {status: "open"|"closed", made, closed, base, cards:[ids], canary_due}.
// Files: waves/W<nn>.json (what make printed) and waves/W<nn>.result.json (what close printed).
// Lost agents: wave close gives a strike (cards[id].lost += 1) to every card still building with no
// round record from this wave; a record resets it; at 2 strikes the card goes stuck.
//
// Runs: board.runs[<name>] = {name, id, kind, script, args_file, args, started, starts}. kind is one
// of wave, plan, recard, platform, finish, recheck (from the script and the run's name or args). A
// wave run ends at wave close; platform, finish and recheck runs also end when their result is
// recorded (platform verify, finish decide, recheck decide); plan and recard runs end only at
// `run done <name>`, the workflow's last step. Ended runs are kept in board.ended_runs (the newest
// 20) so a late `run done` still knows their kind. A run still "pending" (no real id) 30 minutes
// after it was recorded is lost: next says restart it.
// Halts: `wave close <W> --halted "<why>"` and `run done <name> --halted "<why>"` count halted runs
// per kind in board.halts; 2 in a row raise the stop alarm A-HALT; a run that completes resets it.

const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');
const { nowISO, usage, isPlainObject, readJSON, writeJSON, headSha, mayOverlap, clip, flagInt } = U;
const { statePath, loadBoard, mutate, readLedger } = require('./state');
const { loadCards, isAttack, isSecurity, setCardStatus, isLive } = require('./cards');
const { parseSpec } = require('./spec');
const gov = require('./governor');

const WAVE_RE = /^W\d{2,4}$/;
const BUILDABLE = Object.freeze(['culprit', 'conflict', 'ready']); // pick order
const RESULT_LIMIT = 2048;
const LOST_STRIKES = 2; // wave closes with no agent result before a card goes stuck
const HALTS_FOR_ALARM = 2; // halted runs of one kind in a row before A-HALT
const PENDING_LOST_MS = 30 * 60000; // a "pending" run record older than this never started
const ENDED_KEEP = 20;

const nowMs = () => Date.parse(nowISO());

// ---------------------------------------------------------------- inbox files

/**
 * Resolves an agent-written input file: it must resolve (symlinks followed) inside
 * <root>/factory/state/inbox/ (util.inboxPath: one inbox rule in one place).
 * -> {ok:true, path} | {ok:false, problem}
 */
function inboxFile(root, arg, opts = {}) { return U.inboxPath(root, arg, opts); }

/** Reads a JSON file; a parse error names only the position, never the text. -> value (throws Error) */
function readInboxJSON(file) {
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); } catch (e) {
    const m = /position (\d+)/.exec(String(e && e.message));
    throw new Error(`${path.basename(file)} is not valid JSON${m ? ` (at position ${m[1]})` : ''}`);
  }
}

/** Deletes a consumed inbox file or folder (only inside the inbox; best effort). */
function consumeInbox(root, p) { U.removeInbox(root, p); }

// ---------------------------------------------------------------- halts

/**
 * Notes how a run of `kind` ended (inside a mutate). Halted (or failed) runs of one kind count up;
 * the second in a row raises A-HALT. A completed run resets the count. One run is counted once.
 * -> events
 */
function noteRunEnd(board, kind, name, halted, why) {
  if (!kind || kind === 'other') return [];
  if (!isPlainObject(board.halts)) board.halts = {};
  const h = isPlainObject(board.halts[kind]) ? board.halts[kind] : { count: 0, runs: [] };
  if (!Array.isArray(h.runs)) h.runs = [];
  board.halts[kind] = h;
  if (h.runs.includes(name)) return [];
  if (!halted) {
    if (!h.count) return [];
    h.count = 0;
    h.runs = [];
    h.reset = nowISO();
    return [{ ev: 'halt-reset', kind, run: name }];
  }
  h.count = (h.count || 0) + 1;
  h.runs = [...h.runs, name].slice(-5);
  h.why = clip(String(why || 'no reason given'), 300);
  h.last = nowISO();
  const events = [{ ev: 'run-halted', kind, run: name, count: h.count, why: h.why }];
  if (h.count >= HALTS_FOR_ALARM) {
    events.push(gov.raiseAlarm(board, 'A-HALT', `${h.count} ${kind} runs in a row halted or failed (last: ${h.why}). Something keeps failing (an agent type, a model, a tool or the guard); find out what before going on, then close this alarm.`));
  }
  return events;
}

/** "W3", "3" or "W03" -> "W03"; null when not a wave id. */
function waveId(raw) {
  const m = /^W?(\d{1,4})$/i.exec(String(raw || '').trim());
  return m ? `W${String(parseInt(m[1], 10)).padStart(2, '0')}` : null;
}

/** The open wave id, or null. */
function openWave(board) {
  const open = Object.entries(board.waves || {}).filter(([, w]) => w && w.status === 'open').map(([id]) => id).sort();
  return open.length ? open[0] : null;
}

/** The round a card builds next: culprit and conflict cards go one round past their last one. */
function nextRound(entry) {
  const recs = Array.isArray(entry.rounds) ? entry.rounds : [];
  const lastRec = recs.length ? recs[recs.length - 1].round : null;
  const cur = Number.isInteger(entry.round) ? entry.round : 0;
  if (entry.status === 'culprit' || entry.status === 'conflict') return Math.max(cur, Number.isInteger(lastRec) ? lastRec : 0) + 1;
  return cur;
}

function needsMerged(card, board) {
  return (card.needs || []).every((n) => board.cards[n] && board.cards[n].status === 'merged');
}

function overlaps(a, b) {
  return (a.may_touch || []).some((x) => (b.may_touch || []).some((y) => mayOverlap(x, y)));
}

/**
 * Chooses the cards of the next wave without changing anything.
 * opts: {max} (an extra cap). g: the governor view (gov.governor()).
 * -> {picked:[ids], exhausted:[ids] (culprit/conflict cards with no fix round left),
 *     skipped_band:[ids], skipped_budget:[ids], skipped_overlap:[ids], skipped_limit:[ids],
 *     blocked:[{id, waiting_on}], limit}
 */
function pickWave(board, cards, cfg, g, opts = {}) {
  const maxFix = cfg.rounds && Number.isInteger(cfg.rounds.max_fix) ? cfg.rounds.max_fix : 2;
  let limit = Math.min((cfg.waves && cfg.waves.max_cards) || 6, g.wave_limit);
  if (Number.isInteger(opts.max) && opts.max > 0) limit = Math.min(limit, opts.max);
  const out = { picked: [], exhausted: [], skipped_band: [], skipped_budget: [], skipped_overlap: [], skipped_limit: [], blocked: [], limit };
  const cands = [];
  for (const [id, e] of Object.entries(board.cards || {})) {
    if (!BUILDABLE.includes(e.status) || !cards[id]) continue;
    if (!needsMerged(cards[id], board)) {
      out.blocked.push({ id, waiting_on: (cards[id].needs || []).filter((n) => !board.cards[n] || board.cards[n].status !== 'merged') });
      continue;
    }
    cands.push(id);
  }
  cands.sort((a, b) => BUILDABLE.indexOf(board.cards[a].status) - BUILDABLE.indexOf(board.cards[b].status) || (a < b ? -1 : 1));
  out.blocked.sort((a, b) => (a.id < b.id ? -1 : 1));
  let budgetLeft = g.max_cards_left;
  for (const id of cands) {
    const e = board.cards[id];
    const fresh = !gov.hasStarted(e);
    if (e.status !== 'ready' && nextRound(e) > maxFix) { out.exhausted.push(id); continue; }
    if (g.band === 'stop' || (g.band === 'finish' && e.status === 'ready')) { out.skipped_band.push(id); continue; }
    if (fresh && budgetLeft <= 0) { out.skipped_budget.push(id); continue; }
    if (out.picked.length >= limit) { out.skipped_limit.push(id); continue; }
    if (out.picked.some((p) => overlaps(cards[p], cards[id]))) { out.skipped_overlap.push(id); continue; }
    out.picked.push(id);
    if (fresh) budgetLeft--;
  }
  return out;
}

/**
 * True when no canary has been checked yet, or enough cards merged since the last check. Only a
 * checked canary counts (counters.canaries_checked, set by canary check): one that was made but
 * never reviewed leaves the next wave due again.
 */
function canaryDue(board, cfg, waveSize) {
  const c = board.counters || {};
  const every = (cfg.verify && cfg.verify.canary_every) || 10;
  if ((c.merged_since_canary || 0) >= every) return true;
  if ((c.canaries_checked || 0) > 0) return false;
  const queuedBefore = (c.merged || 0) > 0 || Object.values(board.cards || {}).some((e) =>
    ['queued', 'training', 'merged'].includes(e.status) || (e.rounds || []).some((r) => r && r.outcome === 'pass'));
  return queuedBefore || waveSize >= 2;
}

// ---------------------------------------------------------------- runs

const SCRIPT_KIND = { 'build-wave': 'wave', plan: 'plan', 'platform-check': 'platform', finish: 'finish' };

/** The kind of a run from its script, args and name. */
function runKind(name, script, args) {
  // The script path (.claude/workflows/build-wave.js) or the workflow name (factory-build-wave, D11).
  const base = script ? path.basename(String(script)).replace(/\.js$/, '').replace(/^factory-/, '') : '';
  let kind = SCRIPT_KIND[base] || null;
  const a = isPlainObject(args) ? args : {};
  if (kind === 'plan' && a.mode === 'recard') kind = 'recard';
  if (kind === 'finish' && a.mode === 'recheck') kind = 'recheck';
  if (kind) return kind;
  if (WAVE_RE.test(name)) return 'wave';
  const prefix = String(name).split(/[-_]/)[0].toLowerCase();
  if (['plan', 'recard', 'platform', 'finish', 'recheck'].includes(prefix)) return prefix;
  if (prefix === 'ptest') return 'platform';
  return 'other';
}

/** Moves a run from board.runs to board.ended_runs (the newest ENDED_KEEP stay). */
function endRun(board, name, how) {
  const r = board.runs && board.runs[name];
  if (!r) return false;
  delete board.runs[name];
  if (!isPlainObject(board.ended_runs)) board.ended_runs = {};
  board.ended_runs[name] = { name, kind: r.kind || null, args: r.args || null, started: r.started || null, ended: nowISO(), how: how || 'cleared' };
  const names = Object.keys(board.ended_runs).sort((a, b) => String(board.ended_runs[a].ended).localeCompare(String(board.ended_runs[b].ended)));
  for (const n of names.slice(0, Math.max(0, names.length - ENDED_KEEP))) delete board.ended_runs[n];
  return true;
}

/** Ends runs matching a test in a loaded board (kept in ended_runs). -> names removed */
function clearRuns(board, test, how) {
  const gone = [];
  for (const [name, r] of Object.entries(board.runs || {})) {
    if (test(r || {}, name)) { endRun(board, name, how); gone.push(name); }
  }
  return gone;
}

// Ledger events (after a run started) that show a run of this kind has recorded its result.
// Plan and recard runs have none: they end only at `run done` (the plan workflow saves the plan
// before its critic runs, so a plan save is not the end).
const DONE_EVENTS = {
  wave: ['wave-close'], platform: ['platform-verify'], finish: ['finish-decide'], recheck: ['recheck-decide'],
};

/**
 * True when a run's result is already recorded, so it is no longer in flight:
 * wave: its wave is closed; platform: platform.at is newer; finish/recheck: board.finish or a
 * ledger event shows a decide after it started. Plan, recard and other runs end only at run done.
 */
function runHasResult(board, run, ledger) {
  const started = Date.parse(run.started || '') || 0;
  const after = (iso) => { const t = Date.parse(iso || ''); return !Number.isNaN(t) && t >= started; };
  const a = isPlainObject(run.args) ? run.args : {};
  switch (run.kind) {
    case 'wave': {
      const w = board.waves[waveId(a.wave) || run.name];
      if (w && w.status === 'closed') return true;
      break;
    }
    case 'platform': if (board.platform && after(board.platform.at)) return true; break;
    case 'finish': {
      const f = board.finish || {};
      if (f.done === true || after(f.at) || after(f.decided) || after(f.updated)) return true;
      break;
    }
    default: break;
  }
  const evs = DONE_EVENTS[run.kind];
  if (evs && ledger) return ledger.some((e) => evs.includes(e.ev) && after(e.t) && (run.kind !== 'wave' || !e.wave || e.wave === (waveId(a.wave) || run.name)));
  return false;
}

/** True when a run was recorded as pending (no real id) more than 30 minutes ago: it never started. */
function runLost(run, now = nowMs()) {
  if (!run || run.id !== 'pending') return false;
  const t = Date.parse(run.started || '');
  return Number.isNaN(t) || now - t > PENDING_LOST_MS;
}

/** Lost runs (pending for more than 30 minutes, no result), oldest first. */
function lostRuns(board, root, ledger = readLedger(root, 400)) {
  return Object.values(board.runs || {}).filter((r) => r && runLost(r) && !runHasResult(board, r, ledger))
    .sort((a, b) => String(a.started).localeCompare(String(b.started)));
}

/** Runs still in flight (oldest first); an open wave with no run counts as one (restart build-wave). */
function runsInFlight(board, root, ledger = readLedger(root, 400)) {
  const list = Object.values(board.runs || {}).filter((r) => r && !runLost(r) && !runHasResult(board, r, ledger))
    .sort((a, b) => String(a.started).localeCompare(String(b.started)));
  const w = openWave(board);
  if (w && !list.some((r) => r.kind === 'wave' && (waveId((r.args || {}).wave) || r.name) === w)) {
    list.push({
      name: w, id: null, kind: 'wave', script: '.claude/workflows/build-wave.js', args_file: null,
      args: { root, wave: w, base: board.waves[w].base }, started: board.waves[w].made, synthetic: true,
      why: `wave ${w} is open but no workflow run is recorded for it`,
    });
  }
  return list;
}

// ---------------------------------------------------------------- commands

async function cmdQueue(argv, ctx) {
  const board = loadBoard(ctx.root);
  const cards = loadCards(ctx.root);
  const g = gov.governor(board, cards, ctx.cfg);
  const p = pickWave(board, cards, ctx.cfg, { ...g, wave_limit: Infinity, max_cards_left: Infinity }, {});
  const order = Object.entries(board.cards).filter(([id]) => cards[id]);
  const byStatus = (s) => order.filter(([, e]) => s.includes(e.status))
    .sort((a, b) => String(a[1].updated).localeCompare(String(b[1].updated)) || (a[0] < b[0] ? -1 : 1)).map(([id]) => id);
  return {
    ok: true,
    ready: [...p.picked, ...p.skipped_overlap, ...p.skipped_limit, ...p.skipped_band, ...p.skipped_budget, ...p.exhausted]
      .sort((a, b) => BUILDABLE.indexOf(board.cards[a].status) - BUILDABLE.indexOf(board.cards[b].status) || (a < b ? -1 : 1)),
    blocked: p.blocked,
    queued: byStatus(['queued']),
    in_flight: byStatus(['building', 'training']),
    parked: byStatus(['parked']),
    stuck: byStatus(['stuck', 'need']),
  };
}

async function cmdWaveMake(argv, ctx) {
  const max = flagInt(ctx.flags, 'max', null);
  if (max !== null && max < 1) usage('--max must be 1 or more');
  const main = (ctx.cfg.git && ctx.cfg.git.main) || 'main';
  const base = headSha(ctx.root, main);
  if (!base) return { ok: false, wave: null, why: `branch ${main} has no commit`, problems: [`branch ${main} has no commit`] };
  let out = null;
  await mutate(ctx.root, (board) => {
    const open = openWave(board);
    if (open) {
      out = { ok: false, wave: null, why: `wave ${open} is still open`, problems: [`wave ${open} is still open: finish build-wave.js for it, or run wave close ${open}`] };
      return false;
    }
    const cards = loadCards(ctx.root);
    const g = gov.governor(board, cards, ctx.cfg, undefined, parseSpec(ctx.root));
    const p = pickWave(board, cards, ctx.cfg, g, { max });
    const events = [];
    const maxFix = ctx.cfg.rounds.max_fix;
    // Culprit or conflict cards with no fix round left go stuck (then next sends them to recard).
    for (const id of p.exhausted) {
      setCardStatus(board, id, 'stuck', { why: `${board.cards[id].status} after round ${board.cards[id].round}: no fix round left (max ${maxFix})` });
      events.push({ ev: 'card-set', card: id, to: 'stuck', why: 'no fix round left' });
    }
    if (!p.picked.length) {
      out = { ok: true, wave: null, why: noWaveWhy(p, g, board), band: g.band, ...(p.exhausted.length ? { stuck: p.exhausted } : {}) };
      return events.length ? events : false;
    }
    board.counters.wave = (board.counters.wave || 0) + 1;
    const W = waveId(board.counters.wave);
    const picked = p.picked.map((id) => {
      const e = board.cards[id];
      const round = nextRound(e);
      setCardStatus(board, id, 'building', { wave: W, round });
      return { id, risk: cards[id].risk, round, title: cards[id].title };
    });
    const b = ctx.cfg.budget;
    const minutes = Math.max(...picked.map((c) => (b.min_per_card || {})[c.risk] || 10));
    const usd = picked.reduce((s, c) => s + ((b.usd_per_card || {})[c.risk] || 10), 0);
    const due = canaryDue(board, ctx.cfg, picked.length);
    const made = nowISO();
    const wave = {
      wave: W, base, made, cards: picked, builders: picked.length,
      eta_min: Math.ceil(minutes * 1.3 + 3),
      usage_pct_est: Math.round((usd / (b.week_usd || 2500)) * 100 * 1.3 * 100) / 100,
      canary_due: due, band: g.band,
    };
    writeJSON(statePath(ctx.root, 'waves', `${W}.json`), wave);
    // rounds: the round each card starts at, so wave close ignores round records of earlier waves.
    // recs: how many round records each card had, so wave close counts only this wave's records.
    board.waves[W] = {
      status: 'open', made, closed: null, base, cards: p.picked, rounds: Object.fromEntries(picked.map((c) => [c.id, c.round])),
      recs: Object.fromEntries(picked.map((c) => [c.id, (board.cards[c.id].rounds || []).length])), canary_due: due,
    };
    out = { ok: true, ...wave, ...(p.exhausted.length ? { stuck: p.exhausted } : {}) };
    events.push({ ev: 'wave-make', wave: W, cards: p.picked, base, band: g.band, canary_due: due });
    return events;
  });
  return out;
}

/** Plain words for why no card can be picked. */
function noWaveWhy(p, g, board) {
  const parts = [];
  if (p.skipped_band.length) {
    parts.push(g.band === 'stop'
      ? `usage band stop (about ${g.pct_est}% of the week used): no building until the weekly reset`
      : `usage band finish (about ${g.pct_est}%): only culprit and conflict cards may build; ${p.skipped_band.length} ready card(s) wait`);
  }
  if (p.skipped_budget.length) parts.push(`card budget reached (${g.cards_started} cards started, budget.max_cards); ${p.skipped_budget.length} card(s) wait`);
  if (p.exhausted.length) parts.push(`${p.exhausted.join(', ')} had no fix round left and went stuck`);
  if (p.blocked.length) {
    parts.push(`${p.blocked.length} card(s) wait on needs: ${p.blocked.slice(0, 4).map((b) => `${b.id} on ${b.waiting_on.map((n) => `${n} (${(board.cards[n] || {}).status || 'missing'})`).join(', ')}`).join('; ')}`);
  }
  return parts.length ? parts.join('; ') : 'no card is ready';
}

async function cmdWaveShow(argv, ctx) {
  const W = waveId(ctx.positional[0]);
  if (!W) usage('usage: wave show <W>   (like W03)');
  const board = loadBoard(ctx.root);
  const w = board.waves[W];
  if (!w) return { ok: false, wave: W, problems: [`no wave ${W}`] };
  const cards = loadCards(ctx.root);
  const m = ctx.cfg.models;
  const pick = (v, risk) => (isPlainObject(v) ? v[risk] || v.M : v) || null;
  return {
    ok: true,
    wave: W,
    status: w.status,
    base: w.base,
    gate_wait: ctx.cfg.limits.gate_wait_s,
    canary_due: Boolean(w.canary_due),
    builders: (w.cards || []).length,
    max_fix: ctx.cfg.rounds.max_fix,
    cards: (w.cards || []).map((id) => {
      const c = cards[id] || { id, risk: 'M', title: '(card file missing)', lenses: [] };
      const e = board.cards[id] || {};
      return {
        id, risk: c.risk, round: Number.isInteger(e.round) ? e.round : 0, status: e.status || 'unknown', title: c.title,
        lenses: c.lenses || [], attack: isAttack(c), security: isSecurity(c),
        models: {
          builder_r0: pick(m.builder, c.risk), builder_fix: m.builder_fix, reviewer: pick(m.reviewer, c.risk),
          security: m.security, attacker: m.attacker, refuter: m.refuter,
        },
      };
    }),
    models: { runner: m.runner, compounder: m.compounder, planner: m.planner, critic: m.critic },
  };
}

// Keeps a wave result under 2 KB: shortens shas, then drops card rows (counts stay whole).
function fitResult(result) {
  if (JSON.stringify(result).length <= RESULT_LIMIT) return result;
  const r = { ...result, cards: result.cards.map((c) => ({ ...c, sha: c.sha ? c.sha.slice(0, 12) : null })) };
  while (JSON.stringify(r).length > RESULT_LIMIT && r.cards.length > 1) {
    r.cards = r.cards.slice(0, -1);
    r.more = result.cards.length - r.cards.length;
  }
  return r;
}

/** The --halted flag: null when absent, else the why text. */
function haltedFlag(flags) {
  const v = flags.halted;
  if (v === undefined) return null;
  return typeof v === 'string' && v.trim() ? clip(v.trim(), 300) : 'halted (no reason given)';
}

async function cmdWaveClose(argv, ctx) {
  const W = waveId(ctx.positional[0]);
  if (!W) usage('usage: wave close <W> [--halted "<why>"]   (like W03)');
  const halted = haltedFlag(ctx.flags);
  const file = statePath(ctx.root, 'waves', `${W}.result.json`);
  let out = null;
  await mutate(ctx.root, (board) => {
    const w = board.waves[W];
    if (!w) { out = { ok: false, wave: W, problems: [`no wave ${W}`] }; return false; }
    if (w.status === 'closed') {
      const prev = readJSON(file, null);
      const gone = clearRuns(board, (r, name) => r.kind === 'wave' && (waveId((r.args || {}).wave) || name) === W, 'wave-close');
      const events = halted ? noteRunEnd(board, 'wave', W, true, halted) : [];
      if (gone.length) events.push({ ev: 'run-clear', runs: gone });
      const alarm = board.alarms['A-HALT'] && board.alarms['A-HALT'].open && events.some((e) => e.alarm === 'A-HALT');
      out = { ok: true, ...(prev || { wave: W, cards: [], counts: {} }), ...(alarm ? { alarm: 'A-HALT' } : {}) };
      return events.length ? events : false;
    }
    const maxFix = ctx.cfg.rounds.max_fix;
    const rows = [];
    const events = [];
    const startRounds = isPlainObject(w.rounds) ? w.rounds : {};
    for (const id of w.cards || []) {
      const e = board.cards[id];
      if (!e) continue;
      if (e.status === 'building') {
        // Only records of this wave count (a culprit re-built here keeps its old round-0 pass record).
        const from = Number.isInteger(startRounds[id]) ? startRounds[id] : 0;
        const skip = isPlainObject(w.recs) && Number.isInteger(w.recs[id]) ? w.recs[id] : 0;
        const recs = (Array.isArray(e.rounds) ? e.rounds : []).slice(skip).filter((r) => r && Number.isInteger(r.round) && r.round >= from);
        const rec = recs.length ? recs[recs.length - 1] : null;
        const outcome = rec ? rec.outcome : null;
        if (!rec) {
          // No agent result for this card in this wave: a strike. Two strikes in a row: stuck.
          const lost = (Number.isInteger(e.lost) ? e.lost : 0) + 1;
          if (lost >= LOST_STRIKES) setCardStatus(board, id, 'stuck', { lost, why: 'no agent result twice' });
          else setCardStatus(board, id, 'ready', { lost, round: Math.max(from, Number.isInteger(e.round) ? e.round : 0) });
        } else {
          e.lost = 0;
          if (outcome === 'pass') setCardStatus(board, id, 'queued', { sha: rec.sha || e.sha, round: rec.round });
          else if (outcome === 'stuck') setCardStatus(board, id, 'stuck', { why: e.why || `stuck after round ${rec.round}` });
          else if (outcome === 'fix') {
            const nr = rec.round + 1;
            if (nr > maxFix) setCardStatus(board, id, 'stuck', { why: `round ${rec.round} needed a fix and no fix round is left` });
            else setCardStatus(board, id, 'ready', { round: Math.max(nr, e.round || 0) });
          } else setCardStatus(board, id, 'ready', { round: rec.round }); // ask-again or a round cut short: build it again
        }
        events.push({ ev: 'card-close', card: id, wave: W, to: board.cards[id].status, round: board.cards[id].round, ...(rec ? {} : { lost: board.cards[id].lost }) });
      }
      const now = board.cards[id];
      const recs = Array.isArray(now.rounds) ? now.rounds : [];
      const rec = recs.length ? recs[recs.length - 1] : null;
      const blocking = rec ? (Array.isArray(rec.blocking) ? rec.blocking.length : Number(rec.blocking) || 0) : 0;
      rows.push({ id, status: now.status, round: Number.isInteger(now.round) ? now.round : 0, sha: now.sha || (rec && rec.sha) || null, blocking });
    }
    const counts = {};
    for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
    const result = fitResult({ wave: W, cards: rows, counts, ...(halted ? { halted } : {}) });
    writeJSON(file, result);
    w.status = 'closed';
    w.closed = nowISO();
    if (halted) w.halted = halted;
    const gone = clearRuns(board, (r, name) => r.kind === 'wave' && (waveId((r.args || {}).wave) || name) === W, 'wave-close');
    events.push({ ev: 'wave-close', wave: W, counts, ...(halted ? { halted } : {}), ...(gone.length ? { runs: gone } : {}) });
    const halts = noteRunEnd(board, 'wave', W, Boolean(halted), halted);
    events.push(...halts);
    out = { ok: true, ...result, ...(halts.some((e) => e.alarm === 'A-HALT') ? { alarm: 'A-HALT' } : {}) };
    return events;
  });
  return out;
}

async function cmdRunStarted(argv, ctx) {
  const [name, id] = ctx.positional;
  if (!name || !id) usage('usage: run started <name> <run-id> [--script S] [--args-file F]');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(name)) usage(`bad run name "${name}": use letters, digits, - and _ (like W03 or plan-1405)`);
  const script = typeof ctx.flags.script === 'string' ? ctx.flags.script : null;
  const argsFile = typeof ctx.flags['args-file'] === 'string' ? ctx.flags['args-file'] : null;
  const warnings = [];
  let args = null;
  let consumed = null;
  let argsProblem = null;
  if (argsFile) {
    const f = inboxFile(ctx.root, argsFile, { kind: 'file' });
    if (!f.ok) {
      // A missing file is only a warning (the pending record's args carry over); a path outside
      // the inbox is refused.
      if (f.missing) argsProblem = f.problem;
      else return { ok: false, run: null, problems: [`--args-file: ${f.problem}`] };
    } else {
      try { args = readInboxJSON(f.path); consumed = f.path; } catch (e) { argsProblem = clip(e.message, 200); }
    }
  }
  if (script && !fs.existsSync(path.resolve(ctx.root, script))) warnings.push(`script ${script} does not exist in the prototype`);
  let out = null;
  await mutate(ctx.root, (board) => {
    const prev = board.runs[name];
    // The lead records "pending" just before the Workflow call and the real id right after, often
    // with the same args file: the first call consumed it, so the stored args carry over.
    if (!args && argsFile && prev && isPlainObject(prev.args)) args = prev.args;
    else if (argsProblem) warnings.push(`could not read the args file: ${argsProblem}`);
    const kind = runKind(name, script, args);
    const others = Object.keys(board.runs).filter((n) => n !== name);
    if (others.length) warnings.push(`other runs are still recorded in flight: ${others.join(', ')}`);
    const run = { name, id: String(id), kind, script, args_file: argsFile, args, started: nowISO(), starts: 1 };
    // V2-1: a new start under a name whose run got a real id and never recorded its end (wave close
    // or run done) means that run ended without its final step: count it as a halted run, so two
    // such restarts in a row raise A-HALT instead of looping forever. Each restart is its own entry.
    let restartEvents = [];
    if (prev && prev.id && prev.id !== 'pending' && prev.id !== String(id) && !runHasResult(board, prev, readLedger(ctx.root, 400))) {
      run.restarts = (Number.isInteger(prev.restarts) ? prev.restarts : 0) + 1;
      restartEvents = noteRunEnd(board, prev.kind || kind, `${name}@${prev.started || prev.id}`, true,
        `restarted: the ${name} run (${clip(prev.id, 40)}) ended without its final step`);
    } else if (prev && Number.isInteger(prev.restarts)) run.restarts = prev.restarts;
    if (prev && prev.kind === kind) {
      if (prev.id === 'pending' && String(id) !== 'pending') {
        // The real id for the pending record: keep its start, so a result recorded in between counts.
        run.started = prev.started || run.started;
        run.starts = Number.isInteger(prev.starts) ? prev.starts : 1;
      } else if (prev.id === 'pending' && String(id) === 'pending') {
        // A new start after a start that never got a real id (an error or a lost call).
        run.starts = (Number.isInteger(prev.starts) ? prev.starts : 1) + 1;
      }
    }
    board.runs[name] = run;
    const alarm = restartEvents.some((e) => e.alarm === 'A-HALT');
    out = { ok: true, run, ...(run.restarts ? { restarts: run.restarts } : {}), ...(alarm ? { alarm: 'A-HALT' } : {}), ...(warnings.length ? { warnings } : {}) };
    return [{ ev: 'run-started', run: name, id: String(id), kind, script, ...(run.starts > 1 ? { starts: run.starts } : {}), ...(run.restarts ? { restarts: run.restarts } : {}) }, ...restartEvents];
  });
  if (consumed) consumeInbox(ctx.root, consumed);
  return out;
}

/** Ids of the cards a recard run was about (its args), or null when its args do not say. */
function recardTargets(args) {
  if (!isPlainObject(args) || !Array.isArray(args.cards)) return null;
  return args.cards.map((x) => (typeof x === 'string' ? x : x && x.id)).filter((x) => typeof x === 'string');
}

/**
 * The end of a recard run (inside a mutate): every card it was about that is still stuck or need
 * gets a recard try; at 2 tries the card is parked with a blocking question for the owner. A run
 * for finish gaps or recheck findings marks them handled. -> events
 */
function endRecard(root, board, run, ledger) {
  const events = [];
  const started = Date.parse(run.started || '') || 0;
  const targets = recardTargets(run.args);
  const want = targets ? new Set(targets) : null;
  const still = ['stuck', 'need', 'culprit', 'conflict'];
  const parked = [];
  for (const [id, e] of Object.entries(board.cards)) {
    if (!e || !still.includes(e.status)) continue;
    if (want ? !want.has(id) : !(e.status === 'stuck' || e.status === 'need')) continue;
    e.recard_tries = (Number.isInteger(e.recard_tries) ? e.recard_tries : 0) + 1;
    events.push({ ev: 'recard-try', card: id, tries: e.recard_tries, status: e.status });
    if (e.recard_tries >= 2) {
      const why = clip(e.why || `${e.status} after round ${e.round || 0}`, 200);
      const text = `Card ${id} could not be re-carded in 2 tries (${why}). What should happen to it: drop it, change the spec, or give the builder a hint?`;
      const plan = require('./plan');
      const d = plan.loadDecisions(root);
      const item = plan.addDecision(d, { kind: 'question', text: clip(text, 600), blocking: true, cards: [id], source: 'factory' });
      plan.saveDecisions(root, d);
      setCardStatus(board, id, 'parked', { why: `re-carded twice: waiting for the owner (decision ${item.n})` });
      parked.push(id);
      events.push({ ev: 'card-set', card: id, to: 'parked', why: 'recard tries', decision: item.n });
    }
  }
  const a = isPlainObject(run.args) ? run.args : {};
  const added = (ledger || []).filter((e) => (e.ev === 'card-add' || e.ev === 'card-replace') && Date.parse(e.t) >= started).length;
  const hasGaps = Array.isArray(a.gaps) && a.gaps.length > 0;
  const hasFindings = Array.isArray(a.findings) && a.findings.length > 0;
  const f = board.finish || {};
  if (hasGaps && !f.done) {
    f.recarded = Number(f.round) || 0;
    if (!added) f.recard_tries = (Number(f.recard_tries) || 0) + 1;
    events.push({ ev: 'finish-gaps-recarded', round: f.recarded, added, tries: f.recard_tries || 0 });
  }
  if (hasFindings && isPlainObject(board.recheck) && isPlainObject(board.recheck.last)) {
    board.recheck.last.recarded = nowISO();
    events.push({ ev: 'recheck-recarded', added });
  }
  return { events, parked };
}

async function cmdRunDone(argv, ctx) {
  const name = ctx.positional[0];
  if (!name) usage('usage: run done <name> [--halted "<why>"]');
  const halted = haltedFlag(ctx.flags);
  let out = null;
  await mutate(ctx.root, (board) => {
    const ledger = readLedger(ctx.root, 400);
    const live = board.runs[name];
    const ended = isPlainObject(board.ended_runs) ? board.ended_runs[name] : null;
    const rec = live || ended || null;
    const kind = rec && rec.kind ? rec.kind : runKind(name, null, null);
    const warnings = [];
    if (!rec) warnings.push(`no run ${name} is recorded; counted as a ${kind} run from its name`);
    const events = [];
    if (live) endRun(board, name, halted ? 'halted' : 'done');
    events.push({ ev: 'run-done', run: name, kind, ...(halted ? { halted } : {}) });
    let parked = [];
    // A recard run's end is judged once: a repeated run done for an ended run changes no card.
    const fresh = live || (ended && !['done', 'halted'].includes(ended.how));
    if (kind === 'recard' && fresh) {
      const r = endRecard(ctx.root, board, rec, ledger);
      events.push(...r.events);
      parked = r.parked;
    }
    const halts = noteRunEnd(board, kind, name, Boolean(halted), halted);
    events.push(...halts);
    const h = isPlainObject(board.halts) && board.halts[kind] ? board.halts[kind].count || 0 : 0;
    out = {
      ok: true, run: name, kind, halted: Boolean(halted), halts_in_a_row: h,
      ...(halts.some((e) => e.alarm === 'A-HALT') ? { alarm: 'A-HALT' } : {}),
      ...(parked.length ? { parked } : {}), ...(warnings.length ? { warnings } : {}),
    };
    return events;
  });
  return out;
}

async function cmdRunStatus(argv, ctx) {
  const board = loadBoard(ctx.root);
  const ledger = readLedger(ctx.root, 400);
  const runs = Object.values(board.runs).map((r) => ({ ...r, has_result: runHasResult(board, r, ledger), ...(runLost(r) ? { lost: true } : {}) }));
  const flight = runsInFlight(board, ctx.root, ledger);
  const lost = lostRuns(board, ctx.root, ledger);
  return { ok: true, runs, in_flight: flight.map((r) => r.name), ...(lost.length ? { lost: lost.map((r) => r.name) } : {}) };
}

const commands = {
  queue: cmdQueue,
  'wave make': cmdWaveMake,
  'wave show': cmdWaveShow,
  'wave close': cmdWaveClose,
  'run started': cmdRunStarted,
  'run done': cmdRunDone,
  'run status': cmdRunStatus,
};

const help = {
  queue: 'queue',
  'wave make': 'wave make [--max N]',
  'wave show': 'wave show <W>',
  'wave close': 'wave close <W> [--halted "<why>"]',
  'run started': 'run started <name> <run-id> [--script S] [--args-file F]',
  'run done': 'run done <name> [--halted "<why>"]',
  'run status': 'run status',
};

module.exports = {
  waveId, openWave, nextRound, needsMerged, pickWave, canaryDue, runKind, endRun, clearRuns, runHasResult, runLost,
  lostRuns, runsInFlight, noWaveWhy, noteRunEnd, inboxFile, readInboxJSON, consumeInbox, PENDING_LOST_MS, commands, help,
};
