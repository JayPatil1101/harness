'use strict';
// The governor: usage readings and bands, the kill check, alarms and the lead lock.
//
// Usage (board.usage = {readings:[{pct, at, resets}], skips:[{at}], start, kill}):
//   pct_est = the last reading's pct + the estimated pct of every build round decided since it.
//   A build round is one record in board.cards[id].rounds; its estimate is
//   budget.usd_per_card[risk] / budget.week_usd x 100. When the stored reset time has passed, the
//   reading belongs to last week: the base is 0 and rounds count from the reset.
//   Bands: < 80 normal, 80-85 small, 85-stop_at_pct finish, >= stop_at_pct (97) stop.
// Kill check (board.usage.kill): once budget.kill_check_after cards have merged and a reading newer
// than that point exists, compare the real usage change between two readings of one week with the
// estimate for the build rounds between them. Real > kill_ratio x estimate -> failed + alarm A-COST.
// Alarms (board.alarms[id] = {open, why, opened, closed, words, count}): stop alarms block waves
// until the owner closes them with their own words.
// Lead lock (board.lead = {id, token, started, beat}): one lead session per prototype; stale after
// 120 minutes without a beat. `lead start --take --owner "<words>"` replaces a live lock (the owner
// said no other session works on this folder).
// Time box: active build time = closed waves (closed - made) + train seconds + the open wave and a
// running train so far; above the smaller of budget.max_hours and the SPEC's "at most N hours",
// next stops.
// Closing A-REVIEW or A-CALIB sends the cards queued on reviews since the last caught canary back
// for a fresh review (their reviewer verdicts are set aside and the pass record is removed).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { nowISO, usage, isPlainObject, clip } = require('./util');
const { statePath, loadBoard, mutate } = require('./state');
const { loadCards } = require('./cards');

/** Alarms that stop waves (next answers stop) until the owner closes them. */
const STOP_ALARMS = Object.freeze(['A-REVIEW', 'A-CALIB', 'A-COST', 'A-MAINRED', 'A-TREE', 'A-SECRET', 'A-HALT']);
const ALARM_ID_RE = /^A-[A-Z0-9]{2,20}(-[A-Z0-9]{1,10})?$/;
const HOUR = 3600 * 1000;
const READING_FRESH_MS = 12 * HOUR; // a reading or a skip covers 12 hours
const ROUNDS_PER_READING = 10; // 10 build rounds since the reading -> ask again
const LEAD_STALE_MIN = 120;
const KILL_MIN_ROUNDS = 3; // fewer build rounds between two readings is too noisy to judge

const nowMs = () => Date.parse(nowISO());
const round2 = (x) => Math.round(x * 100) / 100;
function ms(iso) {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

// ---------------------------------------------------------------- usage

/** Estimated percent of the weekly limit one build round of a card with this risk uses. */
function roundPct(cfg, risk) {
  const b = cfg.budget || {};
  const usd = (b.usd_per_card || {})[risk] ?? (b.usd_per_card || {}).M ?? 10;
  const week = b.week_usd > 0 ? b.week_usd : 2500;
  return (usd / week) * 100;
}

/** Every build round recorded on the board: [{card, round, risk, at (ms)}], oldest first. */
function buildRounds(board, cards) {
  const out = [];
  for (const [id, e] of Object.entries(board.cards || {})) {
    const risk = (cards[id] && cards[id].risk) || 'M';
    for (const r of Array.isArray(e.rounds) ? e.rounds : []) {
      const at = ms(r && r.at) ?? ms(e.updated) ?? 0;
      out.push({ card: id, round: r ? r.round : null, risk, at });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

function estBetween(rounds, cfg, fromMs, toMs) {
  let pct = 0;
  let n = 0;
  for (const r of rounds) {
    if (r.at > fromMs && r.at <= toMs) { pct += roundPct(cfg, r.risk); n++; }
  }
  return { pct, n };
}

/** Merged cards ordered by the time they merged (their board `updated`). */
function mergedOrder(board) {
  return Object.entries(board.cards || {})
    .filter(([, e]) => e.status === 'merged')
    .map(([id, e]) => ({ id, at: ms(e.updated) ?? 0 }))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

/**
 * Picks the two readings the kill check compares: r1 = the newest reading after `pointMs`;
 * r0 = the oldest earlier reading of the same week (no reset between them, pct never drops).
 * -> {r0, r1, est, rounds, merged} or {why}
 */
function killWindow(board, cards, cfg, pointMs) {
  const readings = (board.usage.readings || []).filter((r) => ms(r.at) !== null);
  const r1 = [...readings].reverse().find((r) => ms(r.at) > pointMs);
  if (!r1) return { why: 'needs a usage reading taken after the merge that reached the kill check point', need_reading: true };
  const t1 = ms(r1.at);
  const before = readings.filter((r) => ms(r.at) < t1);
  let r0 = null;
  // Walk back from r1 while the readings stay in one week; the oldest one wins (widest window).
  let prev = r1;
  for (let i = before.length - 1; i >= 0; i--) {
    const r = before[i];
    const resetMs = ms(r.resets);
    if (resetMs !== null && resetMs <= ms(prev.at)) break; // a weekly reset lies between them
    if (Number(r.pct) > Number(prev.pct)) break; // usage dropped: a reset we were not told about
    r0 = r;
    prev = r;
  }
  if (!r0) return { why: 'needs two usage readings from the same week around the build (one before, one after)' };
  const rounds = buildRounds(board, cards);
  const est = estBetween(rounds, cfg, ms(r0.at), t1);
  if (est.n < KILL_MIN_ROUNDS || est.pct <= 0) {
    return { why: `only ${est.n} build rounds between the readings of ${r0.at} and ${r1.at}; needs at least ${KILL_MIN_ROUNDS}` };
  }
  const merged = mergedOrder(board).filter((m) => m.at > ms(r0.at) && m.at <= t1).length;
  return { r0, r1, est: est.pct, rounds: est.n, merged };
}

/** The kill check's state: {due, status, after, merged, point, why?, ...stored result}. */
function killState(board, cards, cfg) {
  const after = (cfg.budget && cfg.budget.kill_check_after) || 10;
  const order = mergedOrder(board);
  const stored = isPlainObject(board.usage.kill) ? board.usage.kill : null;
  const done = stored && (stored.status === 'passed' || stored.status === 'failed');
  if (done) return { due: false, after, merged: order.length, ...stored };
  if (order.length < after) return { due: false, status: 'not-due', after, merged: order.length };
  const point = order[after - 1];
  const w = killWindow(board, cards, cfg, point.at);
  return {
    due: true, status: w.why ? 'waiting' : 'ready', after, merged: order.length,
    point: new Date(point.at).toISOString(), ...(w.why ? { why: w.why } : {}), ...(w.need_reading ? { need_reading: true } : {}),
  };
}

/**
 * The governor's view of usage. -> {band, pct_est, last_reading, est_since_reading,
 * rounds_since_reading, wave_limit, needs_reading, needs_reading_why, kill_check, max_cards_left,
 * cards_started}
 */
function governor(board, cards, cfg, now = nowMs(), spec = null) {
  const u = board.usage || {};
  const readings = (u.readings || []).filter((r) => ms(r.at) !== null);
  const skips = (u.skips || []).filter((s) => ms(s && s.at) !== null);
  const last = readings.length ? readings[readings.length - 1] : null;
  const lastSkip = skips.length ? skips[skips.length - 1] : null;
  const rounds = buildRounds(board, cards);
  const resetMs = last ? ms(last.resets) : null;
  const resetPassed = resetMs !== null && now >= resetMs;
  let base = 0;
  let sinceMs = -Infinity;
  if (last && !resetPassed) { base = Number(last.pct) || 0; sinceMs = ms(last.at); } else if (last) sinceMs = resetMs;
  else if (ms(u.start) !== null) sinceMs = ms(u.start);
  const est = estBetween(rounds, cfg, sinceMs, Infinity);
  const pct = round2(base + est.pct);
  const stopAt = (cfg.budget && cfg.budget.stop_at_pct) || 97;
  let band = 'normal';
  if (pct >= stopAt) band = 'stop';
  else if (pct >= Math.min(85, stopAt)) band = 'finish';
  else if (pct >= Math.min(80, stopAt)) band = 'small';
  const maxCards = (cfg.waves && cfg.waves.max_cards) || 6;
  const waveLimit = { normal: maxCards, small: Math.min(3, maxCards), finish: maxCards, stop: 0 }[band];

  const roundsSince = last ? rounds.filter((r) => r.at > ms(last.at)).length : rounds.length;
  const kill = killState(board, cards, cfg);
  const why = [];
  const readingFresh = last && !resetPassed && now - ms(last.at) < READING_FRESH_MS;
  if (!last) why.push('no usage reading yet');
  else if (resetPassed) why.push('the weekly limit has reset since the last reading');
  else if (!readingFresh) why.push('the last usage reading is more than 12 hours old');
  if (last && roundsSince >= ROUNDS_PER_READING) why.push(`${roundsSince} build rounds since the last reading`);
  if (kill.due && kill.need_reading) why.push(`the kill check after ${kill.after} merged cards needs a new reading`);
  const skipFresh = lastSkip && now - ms(lastSkip.at) < READING_FRESH_MS;
  const needs = !skipFresh && why.length > 0;

  const started = cardsStarted(board);
  const maxTotal = cardBudget(cfg, spec);
  return {
    band,
    pct_est: pct,
    last_reading: last ? { pct: last.pct, at: last.at, resets: last.resets || null } : null,
    est_since_reading: round2(est.pct),
    rounds_since_reading: roundsSince,
    wave_limit: waveLimit,
    needs_reading: needs,
    needs_reading_why: needs ? why : [],
    ...(skipFresh ? { skipped_until: new Date(ms(lastSkip.at) + READING_FRESH_MS).toISOString() } : {}),
    kill_check: kill,
    max_cards_left: Math.max(0, maxTotal - started),
    cards_started: started,
  };
}

/** The card budget: the smaller of budget.max_cards and the SPEC's "at most N cards". */
function cardBudget(cfg, spec) {
  return cardLimit(cfg, spec).max;
}

/** The card limit (the smaller of budget.max_cards and the SPEC's) and where it comes from: {max, from: "spec"|"config"}. */
function cardLimit(cfg, spec) {
  const c = (cfg.budget && cfg.budget.max_cards) || 60;
  const l = spec && isPlainObject(spec.limits) ? Number(spec.limits.max_cards) : NaN;
  return Number.isInteger(l) && l > 0 && l < c ? { max: l, from: 'spec' } : { max: c, from: 'config' };
}

// ---------------------------------------------------------------- time box

// A gap longer than this between a wave's ledger events is a pause (the app was closed, the
// owner was away): it does not count as build time.
const ACTIVE_GAP_MS = 30 * 60 * 1000;

/**
 * Active milliseconds of one wave: the gaps between its consecutive moments (made, its ledger
 * events, closed or now for an open wave), dropping any gap longer than 30 minutes. A wave's
 * events are those that name it (wave) or one of its cards (card), between made and its end.
 */
function waveActiveMs(id, w, ledger, now) {
  const a = ms(w.made);
  if (a === null) return 0;
  const end = w.status === 'closed' ? ms(w.closed) : now;
  if (end === null || end <= a) return 0;
  const cards = new Set(Array.isArray(w.cards) ? w.cards : []);
  const points = [a, end];
  for (const e of ledger) {
    if (!e || (e.wave !== id && !(typeof e.card === 'string' && cards.has(e.card)))) continue;
    const t = ms(e.t);
    if (t !== null && t > a && t < end) points.push(t);
  }
  points.sort((x, y) => x - y);
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const gap = points[i] - points[i - 1];
    if (gap <= ACTIVE_GAP_MS) sum += gap;
  }
  return sum;
}

/**
 * Active build hours so far: each wave's active time (see waveActiveMs; the open wave too) plus
 * train seconds. ledger: the ledger events, oldest first (readLedger(root, 0)).
 */
function buildHours(board, now = nowMs(), ledger = []) {
  let msSum = 0;
  for (const [id, w] of Object.entries(board.waves || {})) {
    if (w) msSum += waveActiveMs(id, w, ledger || [], now);
  }
  for (const t of Object.values(board.trains || {})) {
    if (!t) continue;
    if (typeof t.seconds === 'number' && t.seconds > 0) msSum += t.seconds * 1000;
    else if (t.result === 'running' && ms(t.started) !== null) msSum += Math.max(0, now - ms(t.started));
  }
  return msSum / HOUR;
}

/**
 * The time box: {hours, limit, from, over}. limit = min(budget.max_hours (default 8), SPEC hours).
 * ledger: the ledger events (for active wave time).
 */
function timeBox(board, cfg, spec, now = nowMs(), ledger = []) {
  const c = cfg.budget && Number(cfg.budget.max_hours) > 0 ? Number(cfg.budget.max_hours) : 8;
  const l = spec && isPlainObject(spec.limits) ? Number(spec.limits.max_hours) : NaN;
  const fromSpec = Number.isFinite(l) && l > 0 && l < c;
  const limit = fromSpec ? l : c;
  const hours = buildHours(board, now, ledger);
  return { hours: Math.round(hours * 10) / 10, limit, from: fromSpec ? 'spec' : 'config', config_hours: c, over: hours > limit };
}

const STARTED_STATUSES = new Set(['building', 'queued', 'training', 'merged', 'culprit', 'conflict', 'stuck', 'need']);

/** True when a card has used build effort (a round record, or a status past ready). */
function hasStarted(entry) {
  return Boolean(entry) && ((Array.isArray(entry.rounds) && entry.rounds.length > 0) || STARTED_STATUSES.has(entry.status));
}

/** Cards that used build effort: they count against budget.max_cards. */
function cardsStarted(board) {
  return Object.values(board.cards || {}).filter(hasStarted).length;
}

/**
 * Runs the kill check when it is due and two readings allow it. Changes board (usage.kill and
 * maybe alarm A-COST). -> {ran, kill, events}
 */
function runKillCheck(board, cards, cfg) {
  const state = killState(board, cards, cfg);
  if (!state.due) return { ran: false, kill: state, events: [] };
  if (state.status !== 'ready') return { ran: false, kill: state, events: [] };
  const w = killWindow(board, cards, cfg, ms(state.point));
  const actual = round2(Number(w.r1.pct) - Number(w.r0.pct));
  const est = round2(w.est);
  const ratio = round2(actual / w.est);
  const limit = (cfg.budget && cfg.budget.kill_ratio) || 2.5;
  const failed = actual / w.est > limit;
  const kill = {
    status: failed ? 'failed' : 'passed', at: nowISO(), after: state.after, point: state.point,
    from: w.r0.at, to: w.r1.at, actual_pct: actual, est_pct: est, ratio, limit, rounds: w.rounds,
    merged_in_window: w.merged,
    per_card_actual: w.merged ? round2(actual / w.merged) : null,
    per_card_est: w.merged ? round2(est / w.merged) : null,
  };
  board.usage.kill = kill;
  const events = [{ ev: 'kill-check', status: kill.status, ratio, actual_pct: actual, est_pct: est, rounds: w.rounds }];
  if (failed) {
    events.push(raiseAlarm(board, 'A-COST', `kill check failed: real usage ${actual}% vs estimate ${est}% over ${w.rounds} build rounds (ratio ${ratio}, limit ${limit}). The factory costs far more than planned; check the routing and card sizes before going on.`));
  }
  return { ran: true, kill: { due: false, ...kill }, events };
}

// ---------------------------------------------------------------- alarms

/** Opens (or re-opens) an alarm in a loaded board. -> the ledger event */
function raiseAlarm(board, id, why) {
  const now = nowISO();
  const a = board.alarms[id];
  const text = clip(String(why).replace(/\s+/g, ' ').trim(), 600);
  if (a && a.open) {
    a.why = text;
    a.count = (a.count || 1) + 1;
    a.last = now;
  } else {
    board.alarms[id] = { ...(isPlainObject(a) ? a : {}), open: true, why: text, opened: now, closed: null, words: null, count: 1, last: now };
  }
  return { ev: 'alarm-raise', alarm: id, why: clip(text, 300), stop: STOP_ALARMS.includes(id) };
}

/** Open stop alarms: [{id, why, opened}]. */
function openStopAlarms(board) {
  return Object.entries(board.alarms || {})
    .filter(([id, a]) => a && a.open && STOP_ALARMS.includes(id))
    .map(([id, a]) => ({ id, why: a.why, opened: a.opened }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * Raises A-SECRET when guard.log holds secret blocks not seen before. The guard writes one JSON
 * line per block ({kind: "secret", ...}); a line that is not JSON counts when it says "secret".
 * Changes board. -> events
 */
function checkSecretBlocks(root, board) {
  let text = '';
  try { text = fs.readFileSync(statePath(root, 'guard.log'), 'utf8'); } catch { return []; }
  const secret = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec = null;
    try { rec = JSON.parse(line); } catch { /* plain text line */ }
    if (rec && isPlainObject(rec) ? rec.kind === 'secret' : /\bsecret\b/i.test(line)) secret.push(rec || { why: line });
  }
  const a = board.alarms['A-SECRET'];
  const seen = a && Number.isInteger(a.seen) ? a.seen : 0;
  if (secret.length < seen) { if (a) a.seen = secret.length; return []; } // the log was cut
  if (secret.length === seen) return [];
  const lastRec = secret[secret.length - 1];
  const detail = clip([lastRec.tool, lastRec.why, lastRec.target].filter(Boolean).join(': '), 200);
  const n = secret.length - seen;
  const ev = raiseAlarm(board, 'A-SECRET', `the guard blocked ${n} new attempt${n === 1 ? '' : 's'} to read secrets (last: ${detail}). Find out which agent tried and why before going on.`);
  board.alarms['A-SECRET'].seen = secret.length;
  return [ev];
}

// ---------------------------------------------------------------- lead lock

function leadAgeMin(lead, now = nowMs()) {
  const beat = ms(lead && (lead.beat || lead.started));
  return beat === null ? Infinity : (now - beat) / 60000;
}

/** True when a lead lock exists and had a beat in the last 120 minutes. */
function leadLive(lead, now = nowMs()) {
  return isPlainObject(lead) && typeof lead.token === 'string' && leadAgeMin(lead, now) < LEAD_STALE_MIN;
}

/**
 * Beats the lead lock with a token inside a mutate. Takes a free or stale lock; refuses when
 * another live lead holds it. -> {ok, took?, held_by?, age_min?}
 */
function beatLead(board, token) {
  const now = nowISO();
  const lead = board.lead;
  if (isPlainObject(lead) && lead.token === token) { lead.beat = now; return { ok: true }; }
  if (leadLive(lead)) return { ok: false, held_by: lead.id, age_min: Math.floor(leadAgeMin(lead)) };
  board.lead = { id: `lead-${crypto.randomBytes(3).toString('hex')}`, token, started: now, beat: now };
  return { ok: true, took: true };
}

// ---------------------------------------------------------------- commands

function loadView(root) {
  const board = loadBoard(root);
  return { board, cards: loadCards(root) };
}

function usageStatus(board, cards, cfg) {
  const g = governor(board, cards, cfg);
  return {
    band: g.band, pct_est: g.pct_est, last_reading: g.last_reading, est_since_reading: g.est_since_reading,
    rounds_since_reading: g.rounds_since_reading, wave_limit: g.wave_limit, needs_reading: g.needs_reading,
    needs_reading_why: g.needs_reading_why, ...(g.skipped_until ? { skipped_until: g.skipped_until } : {}),
    kill_check: g.kill_check, max_cards_left: g.max_cards_left,
  };
}

async function cmdUsageReading(argv, ctx) {
  const raw = ctx.positional[0];
  if (raw === undefined) usage('usage: usage reading <pct> [--resets <ISO>]');
  const pct = Number(String(raw).replace(/%$/, ''));
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) usage(`the percent must be a number from 0 to 100, got "${raw}"`);
  let resets = null;
  if (ctx.flags.resets !== undefined) {
    const t = typeof ctx.flags.resets === 'string' ? Date.parse(ctx.flags.resets) : NaN;
    if (Number.isNaN(t)) usage(`--resets must be a date and time like 2026-12-08T09:00:00-08:00, got "${ctx.flags.resets}"`);
    resets = new Date(t).toISOString();
  }
  if (resets !== null && Date.parse(resets) <= nowMs()) {
    return { ok: false, problems: [`the reset time ${resets} is already past; ask the human again (the weekly reset is usually days ahead)`] };
  }
  let out = null;
  await mutate(ctx.root, (board) => {
    const cards = loadCards(ctx.root);
    const at = nowISO();
    if (!board.usage.start) board.usage.start = at;
    board.usage.readings.push({ pct, at, resets });
    const events = [{ ev: 'usage-reading', pct, resets }];
    const k = runKillCheck(board, cards, ctx.cfg);
    events.push(...k.events);
    out = { ok: true, reading: { pct, at, resets }, ...usageStatus(board, cards, ctx.cfg), ...(k.ran ? { kill_check_ran: true } : {}) };
    return events;
  });
  return out;
}

async function cmdUsageSkip(argv, ctx) {
  let out = null;
  await mutate(ctx.root, (board) => {
    const at = nowISO();
    if (!board.usage.start) board.usage.start = at;
    board.usage.skips.push({ at });
    out = { ok: true, skipped_at: at, skipped_until: new Date(Date.parse(at) + READING_FRESH_MS).toISOString() };
    return { ev: 'usage-skip' };
  });
  return out;
}

async function cmdUsageStatus(argv, ctx) {
  const { board, cards } = loadView(ctx.root);
  return { ok: true, ...usageStatus(board, cards, ctx.cfg) };
}

async function cmdUsageCalibrate(argv, ctx) {
  let out = null;
  await mutate(ctx.root, (board) => {
    const cards = loadCards(ctx.root);
    const before = killState(board, cards, ctx.cfg);
    if (!before.due) {
      out = { ok: true, ran: false, kill_check: before, why: before.status === 'not-due' ? `the kill check runs after ${before.after} merged cards (${before.merged} so far)` : `the kill check already ${before.status}` };
      return false;
    }
    const k = runKillCheck(board, cards, ctx.cfg);
    if (!k.ran) { out = { ok: false, ran: false, kill_check: k.kill, problems: [k.kill.why] }; return false; }
    out = { ok: true, ran: true, kill_check: k.kill, ...(k.kill.status === 'failed' ? { alarm: 'A-COST' } : {}) };
    return k.events;
  });
  return out;
}

async function cmdAlarmRaise(argv, ctx) {
  const [id, ...words] = ctx.positional;
  const why = words.join(' ').trim();
  if (!id || !why) usage('usage: alarm raise <id> "<why>"');
  if (!ALARM_ID_RE.test(id)) usage(`bad alarm id "${id}": use A- and capitals, like A-COST`);
  let out = null;
  await mutate(ctx.root, (board) => {
    const ev = raiseAlarm(board, id, why);
    out = { ok: true, id, open: true, stop: STOP_ALARMS.includes(id), why: board.alarms[id].why, count: board.alarms[id].count };
    return ev;
  });
  return out;
}

async function cmdAlarmClose(argv, ctx) {
  const [id, ...rest] = ctx.positional;
  const words = rest.join(' ').trim();
  if (!id || !words) usage('usage: alarm close <id> "<owner words>"');
  let out = null;
  await mutate(ctx.root, (board) => {
    const a = board.alarms[id];
    if (!a || !a.open) {
      const open = Object.keys(board.alarms).filter((k) => board.alarms[k].open);
      out = { ok: false, id, problems: [`alarm ${id} is not open (open alarms: ${open.join(', ') || 'none'})`] };
      return false;
    }
    a.open = false;
    a.closed = nowISO();
    a.words = clip(words, 600);
    const events = [{ ev: 'alarm-close', alarm: id, words: clip(words, 300) }];
    let requeued = [];
    if (REVIEW_ALARMS.includes(id)) {
      requeued = requeueUntrusted(ctx.root, board);
      if (requeued.length) events.push({ ev: 'review-requeue', alarm: id, cards: requeued });
    }
    out = { ok: true, id, open: false, closed: a.closed, words: a.words, ...(REVIEW_ALARMS.includes(id) ? { requeued } : {}) };
    return events;
  });
  return out;
}

/** Alarms that say the reviewer cannot be trusted: closing one re-asks the reviews it covered. */
const REVIEW_ALARMS = Object.freeze(['A-REVIEW', 'A-CALIB']);

/** Time (ms) of the newest canary a reviewer caught, or -Infinity. */
function lastCaughtCanary(root) {
  const dir = statePath(root, 'canaries');
  let best = -Infinity;
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^K\d+\.json$/.test(n)); } catch { return best; }
  for (const n of names) {
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
    const t = rec && rec.checked && rec.checked.caught === true ? ms(rec.checked.at) : null;
    if (t !== null && t > best) best = t;
  }
  return best;
}

/**
 * Sends every queued card (and a training card no train run holds) whose passing review came after
 * the last caught canary back to ready at the same round: the pass record moves to
 * entry.requeued and the reviewer verdicts at that sha move to verdicts/<card>/set-aside/, so the
 * rebuilt round asks the reviewer again. Changes board. -> card ids
 */
function requeueUntrusted(root, board) {
  const since = lastCaughtCanary(root);
  let trainHeld = false;
  try { trainHeld = Boolean(require('./train').trainLockHolder(root)); } catch { /* no train module */ }
  const out = [];
  for (const [id, e] of Object.entries(board.cards || {})) {
    if (!e || !(e.status === 'queued' || (e.status === 'training' && !trainHeld))) continue;
    const recs = Array.isArray(e.rounds) ? e.rounds : [];
    let idx = -1;
    for (let i = recs.length - 1; i >= 0; i--) if (recs[i] && recs[i].outcome === 'pass') { idx = i; break; }
    if (idx === -1) continue;
    const rec = recs[idx];
    const t = ms(rec.at);
    if (t !== null && t <= since) continue;
    const sha = rec.sha || e.sha;
    if (sha) setAsideVerdicts(root, id, sha);
    e.rounds = recs.filter((_, i) => i !== idx);
    e.requeued = [...(Array.isArray(e.requeued) ? e.requeued : []), { ...rec, requeued_at: nowISO() }].slice(-5);
    const round = Number.isInteger(rec.round) ? rec.round : (Number.isInteger(e.round) ? e.round : 0);
    Object.assign(e, { status: 'ready', round, train: null, why: 'reviewed while the reviewer was not trusted: review again', updated: nowISO() });
    out.push(id);
  }
  return out.sort();
}

/** Moves the reviewer and security verdicts of a card at a sha out of the way (decide ignores them). */
function setAsideVerdicts(root, card, sha) {
  const dir = statePath(root, 'verdicts', card);
  const sha8 = String(sha).slice(0, 8).toLowerCase();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  const re = new RegExp(`^r[A-Za-z0-9]+-(reviewer|security)-${sha8}`);
  for (const n of names) {
    if (!re.test(n)) continue;
    const to = path.join(dir, 'set-aside');
    try {
      fs.mkdirSync(to, { recursive: true });
      fs.renameSync(path.join(dir, n), path.join(to, `${Date.now()}-${n}`));
    } catch { /* best effort: the removed pass record already forces a new decision */ }
  }
}

async function cmdAlarmList(argv, ctx) {
  const board = loadBoard(ctx.root);
  const all = Object.entries(board.alarms || {}).map(([id, a]) => ({
    id, open: Boolean(a.open), stop: STOP_ALARMS.includes(id), why: clip(a.why || '', 300), opened: a.opened || null,
    closed: a.closed || null, ...(a.words ? { words: clip(a.words, 200) } : {}), count: a.count || 1,
  }));
  const open = all.filter((a) => a.open);
  const closed = all.filter((a) => !a.open).sort((a, b) => String(b.closed).localeCompare(String(a.closed))).slice(0, 10);
  return { ok: true, open, closed, stop_open: open.filter((a) => a.stop).map((a) => a.id) };
}

async function cmdLeadStart(argv, ctx) {
  const take = ctx.flags.take === true;
  const owner = typeof ctx.flags.owner === 'string' ? ctx.flags.owner.trim() : '';
  if (take && !owner) {
    return { ok: false, problems: ['lead start --take needs --owner "<the human\'s words>": ask the human first whether another Claude Code window works on this folder'] };
  }
  let out = null;
  await mutate(ctx.root, (board) => {
    const live = leadLive(board.lead);
    if (live && !take) {
      const age = Math.floor(leadAgeMin(board.lead));
      out = {
        ok: false, held_by: board.lead.id, age_min: age,
        problems: [`another lead session holds this prototype (last beat ${age} min ago); the lock frees itself ${LEAD_STALE_MIN} min after its last beat. If the human says no other Claude Code window works on this folder, run: lead start --take --owner "<their words>"`],
      };
      return false;
    }
    const prev = isPlainObject(board.lead) ? board.lead.id : null;
    const token = crypto.randomBytes(12).toString('hex');
    const now = nowISO();
    board.lead = { id: `lead-${crypto.randomBytes(3).toString('hex')}`, token, started: now, beat: now };
    const how = prev ? (live ? { taken_from: prev } : { replaced_stale: prev }) : {};
    out = { ok: true, token, id: board.lead.id, ...how };
    return { ev: 'lead-start', lead: board.lead.id, ...how, ...(live ? { owner: clip(owner, 300) } : {}) };
  });
  return out;
}

function tokenArg(ctx, name) {
  const token = ctx.positional[0];
  if (!token) usage(`usage: lead ${name} <token>`);
  return token;
}

async function cmdLeadBeat(argv, ctx) {
  const token = tokenArg(ctx, 'beat');
  let out = null;
  await mutate(ctx.root, (board) => {
    const r = beatLead(board, token);
    if (!r.ok) { out = { ok: false, held_by: r.held_by, age_min: r.age_min, problems: ['another lead session holds the lock'] }; return false; }
    out = { ok: true, beat: board.lead.beat, ...(r.took ? { took: true } : {}) };
    return r.took ? { ev: 'lead-start', lead: board.lead.id, by: 'beat' } : true;
  });
  return out;
}

async function cmdLeadStop(argv, ctx) {
  const token = tokenArg(ctx, 'stop');
  let out = null;
  await mutate(ctx.root, (board) => {
    if (!isPlainObject(board.lead)) { out = { ok: true, stopped: false, why: 'no lead lock was held' }; return false; }
    if (board.lead.token !== token) { out = { ok: false, problems: ['that token does not hold the lead lock'] }; return false; }
    const id = board.lead.id;
    board.lead = null;
    out = { ok: true, stopped: true };
    return { ev: 'lead-stop', lead: id };
  });
  return out;
}

const commands = {
  'usage reading': cmdUsageReading,
  'usage skip': cmdUsageSkip,
  'usage status': cmdUsageStatus,
  'usage calibrate': cmdUsageCalibrate,
  'alarm raise': cmdAlarmRaise,
  'alarm close': cmdAlarmClose,
  'alarm list': cmdAlarmList,
  'lead start': cmdLeadStart,
  'lead beat': cmdLeadBeat,
  'lead stop': cmdLeadStop,
};

const help = {
  'usage reading': 'usage reading <pct> [--resets <ISO>]',
  'usage skip': 'usage skip',
  'usage status': 'usage status',
  'usage calibrate': 'usage calibrate',
  'alarm raise': 'alarm raise <id> "<why>"',
  'alarm close': 'alarm close <id> "<owner words>"',
  'alarm list': 'alarm list',
  'lead start': 'lead start [--take --owner "<the human\'s words>"]',
  'lead beat': 'lead beat <token>',
  'lead stop': 'lead stop <token>',
};

const booleans = ['take'];

module.exports = {
  cardLimit,
  booleans, STOP_ALARMS, REVIEW_ALARMS, LEAD_STALE_MIN, roundPct, buildRounds, governor, cardBudget, buildHours, waveActiveMs, timeBox, requeueUntrusted,
  killState, runKillCheck, hasStarted, cardsStarted,
  raiseAlarm, openStopAlarms, checkSecretBlocks, leadLive, leadAgeMin, beatLead, usageStatus, commands, help,
};
