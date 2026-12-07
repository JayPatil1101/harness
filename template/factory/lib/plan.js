'use strict';
// The plan (plan save, plan check, plan status), owner decisions and lessons.
//
// plan save <dir> reads <dir>/plan.json and <dir>/cards/*.json (the folder must be inside
// factory/state/inbox/) and stores everything or nothing; on success it deletes the folder and
// commits SPEC.md, spec/ and factory/config.json on main ("factory: plan saved (spec frozen)").
// A later save may replace or drop cards that are still ready (or parked) and never built; every
// other card must come back unchanged. Once a card has been built, a save may no longer change
// commands.*, test_globs or tiers.H_paths. plan status only reads; its codebase and study fields
// say whether codebase/ exists and must be studied first (codebase.js).
//
// Decisions live in factory/state/decisions.json (the source of truth, written only here) and are
// rendered to DECISIONS.md for people: {next, items:[{n, kind:"question"|"assumption", text,
// blocking, cards, open, at, source, answer, answered}]}. Open questions from an earlier plan save
// are replaced by the next save's; answered ones stay.
// Lessons: every lesson goes to LESSONS.md; a rule also to RULES.md (max 40); a test becomes a card.

const fs = require('node:fs');
const path = require('node:path');
const {
  readJSON, writeJSON, writeFileAtomic, nowISO, usage, isPlainObject, clone, deepMerge, clip,
  normPath, mayOverlap,
} = require('./util');
const { statePath, loadBoard, mutate } = require('./state');
const { validateConfig, applyConfigPatch } = require('./config');
const { parseSpec } = require('./spec');
const {
  ID_RE, loadExisting, validateCard, validateSet, findCycle, saveCard, setCardStatus, newCardEntry, normalizeCard,
  computeTier, riskRank, loadCards, loadCard, cardPath, readCardFile, isLive,
} = require('./cards');
const gov = require('./governor');
const { inboxFile, readInboxJSON, consumeInbox } = require('./wave');
const { commitPaths, dirtyFiles } = require('./train');
const { codebaseState } = require('./codebase');

const PLAN_MD_MAX = 12000;
const MAX_ASSUMPTIONS = 30;
const MAX_QUESTIONS = 20;
const MAX_PROBLEMS = 40;
const MAX_RULES = 40;
/** The config keys a plan may set. */
const PLAN_CONFIG_KEYS = Object.freeze(['project', 'commands', 'tiers', 'test_globs']);
/** Spec files plan save commits on main (the spec is frozen from then on). */
const isSpecFile = (f) => f === 'SPEC.md' || f.startsWith('spec/');

/** The card limit: the smaller of budget.max_cards and the SPEC's "at most N cards". -> {max, from} */
function cardLimit(cfg, spec) {
  const c = (cfg.budget && cfg.budget.max_cards) || 60;
  const l = spec && isPlainObject(spec.limits) ? Number(spec.limits.max_cards) : NaN;
  return Number.isInteger(l) && l > 0 && l < c ? { max: l, from: 'spec' } : { max: c, from: 'config' };
}

// ---------------------------------------------------------------- plan check

const wide = (g) => normPath(g).startsWith('**');
const notStarted = (status) => status === 'ready' || status === 'parked';

/**
 * Checks a whole set of cards. set: {id: {card, status}} (replaced cards are history and ignored).
 * Cards not yet started are validated in full; started cards only for needs, cycles and coverage.
 * -> {ok, problems, warnings, stats:{cards, by_risk, longest_chain, first_wave}}
 */
function planCheck(set, cfg, spec) {
  const problems = [];
  const warnings = [];
  const live = Object.entries(set).filter(([, x]) => isLive(x.status)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const liveIds = new Set(live.map(([id]) => id));
  if (!live.length) problems.push('no cards: write the plan with plan save <dir>');
  for (const [id, x] of live) {
    if (notStarted(x.status)) problems.push(...validateCard(x.card, { cfg, spec }));
    for (const n of x.card.needs || []) {
      if (liveIds.has(n)) continue;
      if (set[n] && set[n].status === 'replaced') problems.push(`${id}: needs ${n}, which was replaced; name its replacement`);
      else problems.push(`${id}: needs ${n}, which does not exist`);
    }
  }
  const graph = new Map(live.map(([id, x]) => [id, (x.card.needs || []).filter((n) => liveIds.has(n))]));
  const cycle = findCycle(graph);
  if (cycle) problems.push(`needs cycle: ${cycle.join(' -> ')}; break it by removing one of these needs`);
  if (live.length && !live.some(([, x]) => !(x.card.needs || []).length)) {
    problems.push('every card needs another card, so nothing can start: the first card (the skeleton) must have needs []');
  }
  const covered = new Set(live.flatMap(([, x]) => x.card.covers || []));
  for (const d of (spec && spec.done_means) || []) {
    if (!covered.has(d.id)) problems.push(`${d.id} is covered by no card: give a card covers ["${d.id}"] and a test that proves "${clip(d.text, 80)}"`);
  }
  const lim = cardLimit(cfg, spec);
  if (live.length > lim.max) {
    problems.push(`${live.length} cards is above ${lim.from === 'spec' ? `the SPEC limit of ${lim.max} cards (Budget and limits)` : `budget.max_cards ${lim.max}`}: merge small cards or cut scope`);
  }
  const named = new Set(live.flatMap(([, x]) => x.card.rules || []));
  for (const r of (spec && spec.rules) || []) {
    if (!named.has(r.id)) warnings.push(`rule ${r.id} is named by no card: give it to the card(s) whose code must obey it`);
  }
  for (const [id, x] of live) {
    if (!notStarted(x.status)) continue;
    const w = (x.card.may_touch || []).filter(wide);
    if (w.length) warnings.push(`${id}: may_touch ${w.map((g) => `"${g}"`).join(', ')} starts with **, so it overlaps every card and builds alone`);
  }
  const byRisk = { L: 0, M: 0, H: 0 };
  for (const [, x] of live) if (byRisk[x.card.risk] !== undefined) byRisk[x.card.risk]++;
  const uniq = (a) => [...new Set(a)];
  return {
    ok: problems.length === 0,
    problems: uniq(problems).slice(0, MAX_PROBLEMS),
    warnings: uniq(warnings).slice(0, 20),
    stats: { cards: live.length, by_risk: byRisk, longest_chain: cycle ? 0 : longestChain(graph), first_wave: firstWave(live, set, cfg) },
  };
}

/** Cards in the longest needs chain (graph without cycles). */
function longestChain(graph) {
  const memo = new Map();
  const depth = (id) => {
    if (memo.has(id)) return memo.get(id);
    memo.set(id, 1); // guards against a cycle that slipped through
    const d = 1 + Math.max(0, ...(graph.get(id) || []).map(depth));
    memo.set(id, d);
    return d;
  };
  return Math.max(0, ...[...graph.keys()].map(depth));
}

/** The cards wave make would pick first: buildable with all needs merged, no overlap, up to waves.max_cards. */
function firstWave(live, set, cfg) {
  const limit = (cfg.waves && cfg.waves.max_cards) || 6;
  const order = ['culprit', 'conflict', 'ready'];
  const cands = live.filter(([, x]) => order.includes(x.status)
    && (x.card.needs || []).every((n) => set[n] && set[n].status === 'merged'))
    .sort((a, b) => order.indexOf(a[1].status) - order.indexOf(b[1].status) || (a[0] < b[0] ? -1 : 1));
  const picked = [];
  for (const [id, x] of cands) {
    if (picked.length >= limit) break;
    const clash = picked.some((p) => (set[p].card.may_touch || []).some((a) => (x.card.may_touch || []).some((b) => mayOverlap(a, b))));
    if (!clash) picked.push(id);
  }
  return picked;
}

// ---------------------------------------------------------------- decisions

function decisionsPath(root) { return statePath(root, 'decisions.json'); }

function loadDecisions(root) {
  const d = readJSON(decisionsPath(root), null);
  if (!isPlainObject(d) || !Array.isArray(d.items)) return { next: 1, items: [] };
  return { next: Number.isInteger(d.next) ? d.next : d.items.length + 1, items: d.items };
}

/** Writes decisions.json and DECISIONS.md (call under the state lock). */
function saveDecisions(root, d) {
  writeJSON(decisionsPath(root), d);
  writeFileAtomic(statePath(root, 'DECISIONS.md'), renderDecisions(d, ownerWordLines(root)));
}

// The owner's own words that fac.js appends to DECISIONS.md (decision answer, alarm close) are not in
// decisions.json, so a rewrite keeps them: every such line of the old file goes to "## Owner words".
const OWNER_LINE = /^- \d{4}-\d\d-\d\dT\S* owner, (decision answer|alarm close) /;
function ownerWordLines(root) {
  let text = '';
  try { text = fs.readFileSync(statePath(root, 'DECISIONS.md'), 'utf8'); } catch { return []; }
  return text.split('\n').filter((l) => OWNER_LINE.test(l));
}

function renderDecisions(d, ownerLines = []) {
  const open = d.items.filter((i) => i.kind === 'question' && i.open);
  const answered = d.items.filter((i) => !i.open && i.answer);
  const assumptions = d.items.filter((i) => i.kind === 'assumption' && i.open);
  const line = (i) => `${i.n}. ${i.blocking ? '[blocking] ' : ''}${i.text}${(i.cards || []).length ? ` (cards: ${i.cards.join(', ')})` : ''}`;
  const out = ['# Decisions', '', 'Questions for the owner and the assumptions the planner made.',
    'Answer a question (or overrule an assumption) with: node factory/fac.js decision answer <n> --owner "<your words>"', ''];
  out.push('## Open questions', '', ...(open.length ? open.map(line) : ['None.']), '');
  out.push('## Assumptions', '', ...(assumptions.length ? assumptions.map(line) : ['None.']), '');
  out.push('## Answered', '', ...(answered.length ? answered.map((i) => `${line(i)}\n   Answer (${String(i.answered).slice(0, 10)}): ${i.answer}`) : ['None.']), '');
  if (ownerLines.length) out.push('## Owner words', '', ...ownerLines, '');
  return out.join('\n');
}

function addDecision(d, item) {
  const full = { n: d.next++, kind: 'question', text: '', blocking: false, cards: [], open: true, at: nowISO(), source: 'owner', answer: null, answered: null, ...item };
  d.items.push(full);
  return full;
}

/** Open questions (and their linked cards), for next and report. */
function openQuestions(root) {
  return loadDecisions(root).items.filter((i) => i.kind === 'question' && i.open)
    .map((i) => ({ n: i.n, text: i.text, blocking: Boolean(i.blocking), cards: i.cards || [] }));
}

// ---------------------------------------------------------------- plan save

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
const sameCard = (a, b) => stable(normalizeCard(a)) === stable(normalizeCard(b));

/** Checks plan.json apart from the cards. -> {problems, patch, assumptions, questions} */
function checkPlanJson(plan) {
  const problems = [];
  if (!isPlainObject(plan)) return { problems: ['plan.json must hold a JSON object {plan_md, config, assumptions, questions}'] };
  for (const k of Object.keys(plan)) if (!['plan_md', 'config', 'assumptions', 'questions'].includes(k)) problems.push(`plan.json: unknown field ${k} (allowed: plan_md, config, assumptions, questions)`);
  if (typeof plan.plan_md !== 'string' || !plan.plan_md.trim()) problems.push('plan.json: plan_md must be the plan in markdown (non-empty text)');
  else if (plan.plan_md.length > PLAN_MD_MAX) problems.push(`plan.json: plan_md is ${plan.plan_md.length} chars (max ${PLAN_MD_MAX}): shorten it`);
  const patch = plan.config === undefined ? {} : plan.config;
  if (!isPlainObject(patch)) problems.push('plan.json: config must be an object');
  else {
    for (const k of Object.keys(patch)) if (!PLAN_CONFIG_KEYS.includes(k)) problems.push(`plan.json: config.${k} may not be set by a plan (allowed: ${PLAN_CONFIG_KEYS.join(', ')})`);
    if (patch.tiers !== undefined) {
      if (!isPlainObject(patch.tiers)) problems.push('plan.json: config.tiers must be an object');
      else for (const k of Object.keys(patch.tiers)) if (k !== 'H_paths') problems.push(`plan.json: config.tiers.${k} may not be set by a plan (only H_paths)`);
    }
    problems.push(...validateConfig(Object.fromEntries(Object.entries(patch).filter(([k]) => PLAN_CONFIG_KEYS.includes(k)))).map((p) => `plan.json config: ${p}`));
  }
  const assumptions = plan.assumptions === undefined ? [] : plan.assumptions;
  if (!Array.isArray(assumptions)) problems.push('plan.json: assumptions must be an array of strings');
  else {
    if (assumptions.length > MAX_ASSUMPTIONS) problems.push(`plan.json: ${assumptions.length} assumptions (max ${MAX_ASSUMPTIONS})`);
    assumptions.forEach((a, i) => { if (typeof a !== 'string' || !a.trim() || a.length > 600) problems.push(`plan.json: assumptions[${i}] must be text of 1-600 chars`); });
  }
  const questions = plan.questions === undefined ? [] : plan.questions;
  if (!Array.isArray(questions)) problems.push('plan.json: questions must be an array of {text, blocking, cards}');
  else {
    if (questions.length > MAX_QUESTIONS) problems.push(`plan.json: ${questions.length} questions (max ${MAX_QUESTIONS}): make assumptions instead`);
    questions.forEach((q, i) => {
      if (!isPlainObject(q)) { problems.push(`plan.json: questions[${i}] must be {text, blocking, cards}`); return; }
      if (typeof q.text !== 'string' || !q.text.trim() || q.text.length > 600) problems.push(`plan.json: questions[${i}].text must be text of 1-600 chars`);
      if (q.blocking !== undefined && typeof q.blocking !== 'boolean') problems.push(`plan.json: questions[${i}].blocking must be true or false`);
      if (q.cards !== undefined && (!Array.isArray(q.cards) || q.cards.some((c) => typeof c !== 'string'))) problems.push(`plan.json: questions[${i}].cards must be an array of card ids`);
    });
  }
  return { problems, patch: isPlainObject(patch) ? patch : {}, assumptions: Array.isArray(assumptions) ? assumptions : [], questions: Array.isArray(questions) ? questions : [] };
}

/** Reads every card in <dir>/cards/*.json (each file one card or an array). -> {cards, problems} */
function readPlanCards(dir) {
  const cdir = path.join(dir, 'cards');
  let names;
  try { names = fs.readdirSync(cdir).filter((n) => n.endsWith('.json')).sort(); } catch {
    return { cards: [], problems: [`no cards folder: write each card to ${path.join(dir, 'cards')}/<id>.json`] };
  }
  if (!names.length) return { cards: [], problems: [`${cdir} holds no *.json card files`] };
  const cards = [];
  const problems = [];
  for (const n of names) {
    const r = readCardFile(path.join(cdir, n));
    cards.push(...r.cards);
    problems.push(...r.problems);
  }
  return { cards, problems };
}

async function cmdPlanSave(argv, ctx) {
  const dirArg = ctx.positional[0];
  if (!dirArg) usage('usage: plan save <dir>   (the folder holding plan.json and cards/)');
  const { root } = ctx;
  const fail = (problems, extra = {}) => ({ ok: false, problems: [...new Set(problems)].slice(0, MAX_PROBLEMS), ...extra });
  const where = inboxFile(root, dirArg, { kind: 'dir' });
  if (!where.ok) return fail([where.missing ? `folder not found: ${dirArg}` : where.problem]);
  const dir = where.path;
  if (!fs.statSync(dir).isDirectory()) return fail([`${dirArg} is not a folder: give the folder holding plan.json and cards/`]);
  const spec = parseSpec(root);
  if (!spec.ok) return fail(spec.problems.map((p) => `SPEC.md (spec check fails, so no plan can be saved): ${p}`));
  let plan;
  try { plan = readInboxJSON(path.join(dir, 'plan.json')); } catch (e) {
    return fail([e.code === 'ENOENT' ? `no plan.json in ${dirArg}` : `plan.json: ${clip(e.message, 300)}`]);
  }
  const pj = checkPlanJson(plan);
  const read = readPlanCards(dir);
  const early = [...pj.problems, ...read.problems];
  if (read.cards.some((c) => !isPlainObject(c))) early.push('every card must be a JSON object');
  if (early.length) return fail(early);
  const cfgNext = deepMerge(ctx.cfg, pj.patch);
  const batch = read.cards;
  const batchIds = batch.map((c) => c.id);

  let result = null;
  await mutate(root, async (board) => {
    const existing = loadExisting(root, board);
    const problems = [];
    const replaceable = new Set();
    const keepSame = new Set();
    for (const [id, ex] of Object.entries(existing)) {
      const e = board.cards[id];
      if (notStarted(ex.status) && !gov.hasStarted(e) && !(e && e.sha)) { replaceable.add(id); continue; }
      const inBatch = batch.find((c) => c.id === id);
      if (inBatch) {
        if (sameCard(inBatch, ex.card)) keepSame.add(id);
        else problems.push(`${id} is ${ex.status}: a later plan may not change a card that has started; copy it unchanged from factory/state/cards/${id}.json`);
      } else if (ex.status !== 'replaced') {
        problems.push(`${id} is ${ex.status}: a later plan may not drop a card that has started; include it unchanged`);
      }
    }
    // Once a card has been built, the commands and test globs it was built and judged with stay.
    if (Object.values(board.cards).some((e) => gov.hasStarted(e))) {
      const same = (a, b) => stable(a === undefined ? null : a) === stable(b === undefined ? null : b);
      const cmds = isPlainObject(pj.patch.commands) ? pj.patch.commands : {};
      for (const k of Object.keys(cmds)) {
        if (!same(cmds[k], (ctx.cfg.commands || {})[k])) problems.push(`plan.json: config.commands.${k} may not change once a card has been built (ask the owner to change it with config set)`);
      }
      if (pj.patch.test_globs !== undefined && !same(pj.patch.test_globs, ctx.cfg.test_globs)) problems.push('plan.json: config.test_globs may not change once a card has been built');
      const hp = isPlainObject(pj.patch.tiers) ? pj.patch.tiers.H_paths : undefined;
      if (hp !== undefined && !same(hp, (ctx.cfg.tiers || {}).H_paths)) problems.push('plan.json: config.tiers.H_paths may not change once a card has been built');
    }
    const dropped = [...replaceable].filter((id) => !batchIds.includes(id));
    const fresh = batch.filter((c) => !keepSame.has(c.id));
    if (fresh.length) {
      problems.push(...validateSet(fresh, { cfg: cfgNext, spec, existing, replacing: batchIds.filter((id) => replaceable.has(id)), removed: dropped }));
    }
    // The set as it will be after the save.
    const finalSet = {};
    for (const [id, ex] of Object.entries(existing)) if (!dropped.includes(id)) finalSet[id] = { card: ex.card, status: ex.status };
    for (const c of fresh) if (typeof c.id === 'string') finalSet[c.id] = { card: normalizeCard(c), status: 'ready' };
    const parkFor = new Map();
    pj.questions.forEach((q, i) => {
      for (const id of q.cards || []) {
        if (!finalSet[id] || !isLive(finalSet[id].status)) problems.push(`plan.json: questions[${i}] names ${id}, which is not a card in this plan`);
        else if (q.blocking && fresh.some((c) => c.id === id)) parkFor.set(id, q.text);
        else if (q.blocking) problems.push(`plan.json: questions[${i}] is blocking and names ${id}, which has started and cannot be parked by a plan`);
      }
    });
    for (const [id] of parkFor) finalSet[id].status = 'parked';
    const check = planCheck(finalSet, cfgNext, spec);
    problems.push(...check.problems);
    if (problems.length) { result = fail(problems, { warnings: check.warnings }); return false; }

    // Everything checked: write it all while holding the lock.
    writeFileAtomic(statePath(root, 'PLAN.md'), plan.plan_md.replace(/\s*$/, '\n'));
    const round = (board.plan.round || 0) + 1;
    if (Object.keys(pj.patch).length) {
      const applied = await applyConfigPatch(root, pj.patch, { allowed: ['project.*', 'commands.*', 'tiers.H_paths', 'test_globs'] });
      if (!applied.ok) throw new Error(`config patch failed after validation: ${applied.problems.join('; ')}`);
    }
    // The spec is frozen: SPEC.md, spec/ and the config are committed on main, so builders (whose
    // worktrees start from main) read the same spec, and the train finds main clean.
    const toCommit = dirtyFiles(root).filter((f) => isSpecFile(f) || f === 'factory/config.json');
    const configCommit = commitPaths(root, ctx.cfg, toCommit, 'factory: plan saved (spec frozen)');
    for (const id of dropped) {
      try { fs.unlinkSync(cardPath(root, id)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      delete board.cards[id];
    }
    for (const c of fresh) {
      saveCard(root, c);
      board.cards[c.id] = newCardEntry('ready');
      if (parkFor.has(c.id)) setCardStatus(board, c.id, 'parked', { why: `waiting for the owner: ${clip(parkFor.get(c.id), 300)}` });
    }
    const d = loadDecisions(root);
    d.items = d.items.filter((i) => !(i.source === 'plan' && i.open && !i.answer)); // superseded by this save
    for (const a of pj.assumptions) addDecision(d, { kind: 'assumption', text: a.trim(), source: 'plan', plan_round: round });
    for (const q of pj.questions) addDecision(d, { kind: 'question', text: q.text.trim(), blocking: Boolean(q.blocking), cards: q.cards || [], source: 'plan', plan_round: round });
    saveDecisions(root, d);
    board.plan = { round, saved: nowISO(), cards: Object.keys(finalSet).filter((id) => isLive(finalSet[id].status)).sort() };
    result = {
      ok: true, round, cards: board.plan.cards.length, stored: fresh.map((c) => c.id), dropped,
      parked: [...parkFor.keys()], assumptions: pj.assumptions.length, questions: pj.questions.length,
      problems: [], warnings: configCommit.warning ? [...check.warnings, configCommit.warning] : check.warnings, stats: check.stats,
      ...(configCommit.commit ? { config_commit: configCommit.commit, committed: toCommit } : {}),
    };
    return { ev: 'plan-save', round, cards: board.plan.cards.length, stored: fresh.length, dropped, parked: [...parkFor.keys()], ...(configCommit.commit ? { commit: configCommit.commit, files: toCommit.slice(0, 20) } : {}) };
  });
  if (result && result.ok) consumeInbox(root, dir);
  return result;
}

function currentSet(root, board) {
  const set = {};
  for (const [id, ex] of Object.entries(loadExisting(root, board))) set[id] = { card: ex.card, status: ex.status };
  return set;
}

async function cmdPlanCheck(argv, ctx) {
  const board = loadBoard(ctx.root);
  const spec = parseSpec(ctx.root);
  const r = planCheck(currentSet(ctx.root, board), ctx.cfg, spec);
  if (!spec.ok) r.problems.unshift(...spec.problems.slice(0, 5).map((p) => `SPEC.md: ${p}`));
  return { ok: r.problems.length === 0, problems: r.problems.slice(0, MAX_PROBLEMS), warnings: r.warnings, stats: r.stats };
}

async function cmdPlanStatus(argv, ctx) {
  // Read-only: plan and recard runs end only at `run done <name>` (the plan workflow's last step).
  const { root } = ctx;
  const board = loadBoard(root);
  const cards = loadCards(root);
  const live = Object.keys(cards).filter((id) => board.cards[id] && isLive(board.cards[id].status));
  const count = (s) => live.filter((id) => board.cards[id].status === s).length;
  const cb = codebaseState(root, board);
  return {
    ok: true,
    saved: Boolean(board.plan.saved),
    saved_at: board.plan.saved || null,
    round: board.plan.round || 0,
    cards: live.length,
    ready: count('ready'),
    parked: count('parked'),
    open_questions: openQuestions(root).length,
    codebase: cb.codebase,
    study: cb.study,
    models: ctx.cfg.models,
  };
}

// ---------------------------------------------------------------- decision commands

function parseCardList(raw) {
  if (raw === undefined) return [];
  if (raw === true) usage('--cards needs a list like C01,C02');
  return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
}

async function cmdDecisionAdd(argv, ctx) {
  const text = ctx.positional.join(' ').trim();
  if (!text) usage('usage: decision add "<text>" [--blocking] [--cards C1,C2]');
  if (text.length > 600) usage('decision text is at most 600 chars');
  const ids = parseCardList(ctx.flags.cards);
  const blocking = ctx.flags.blocking === true;
  let out = null;
  await mutate(ctx.root, (board) => {
    const bad = ids.filter((id) => !ID_RE.test(id) || !board.cards[id] || !loadCard(ctx.root, id));
    if (bad.length) { out = { ok: false, problems: [`no card ${bad.join(', ')}`] }; return false; }
    const d = loadDecisions(ctx.root);
    const item = addDecision(d, { kind: 'question', text, blocking, cards: ids, source: 'owner' });
    // A blocking question parks its cards that have not started building.
    const parked = [];
    if (blocking) {
      for (const id of ids) {
        if (board.cards[id].status === 'ready') { setCardStatus(board, id, 'parked', { why: `waiting for the owner: decision ${item.n}` }); parked.push(id); }
      }
    }
    saveDecisions(ctx.root, d);
    out = { ok: true, n: item.n, blocking, cards: ids, parked };
    return { ev: 'decision-add', n: item.n, blocking, cards: ids, parked };
  });
  return out;
}

async function cmdDecisionList(argv, ctx) {
  const d = loadDecisions(ctx.root);
  const open = d.items.filter((i) => i.kind === 'question' && i.open).map((i) => ({ n: i.n, text: clip(i.text, 300), blocking: Boolean(i.blocking), cards: i.cards || [] }));
  const assumptions = d.items.filter((i) => i.kind === 'assumption' && i.open).map((i) => ({ n: i.n, text: clip(i.text, 160) }));
  const board = loadBoard(ctx.root);
  const parked = Object.entries(board.cards).filter(([, e]) => e.status === 'parked').map(([id, e]) => ({ id, why: clip(e.why || '', 160) }));
  return {
    ok: true, open, assumptions: assumptions.slice(0, 30), answered: d.items.filter((i) => !i.open).length, parked,
    file: statePath(ctx.root, 'DECISIONS.md'),
  };
}

async function cmdDecisionAnswer(argv, ctx) {
  const [nRaw, ...rest] = ctx.positional;
  const words = rest.join(' ').trim();
  if (!nRaw || !words) usage('usage: decision answer <n> --owner "<words>"');
  if (!/^\d+$/.test(nRaw)) usage(`<n> is the decision number, got "${nRaw}"`);
  const n = parseInt(nRaw, 10);
  let out = null;
  await mutate(ctx.root, (board) => {
    const d = loadDecisions(ctx.root);
    const item = d.items.find((i) => i.n === n);
    if (!item) { out = { ok: false, n, problems: [`no decision ${n} (see decision list)`] }; return false; }
    if (!item.open) { out = { ok: false, n, problems: [`decision ${n} is already answered: ${clip(item.answer || '', 200)}`] }; return false; }
    item.open = false;
    item.answer = clip(words, 1000);
    item.answered = nowISO();
    const unparked = [];
    const stillParked = [];
    for (const id of item.cards || []) {
      const e = board.cards[id];
      const card = loadCard(ctx.root, id);
      if (!e || !card) continue;
      // The owner's words go into the card's notes (newest kept within 600 chars), as card unpark does.
      const add = `Owner: ${words}`.slice(0, 600);
      let notes = card.notes ? `${card.notes}\n${add}` : add;
      if (notes.length > 600) notes = notes.slice(notes.length - 600);
      saveCard(ctx.root, { ...card, notes });
      if (e.status !== 'parked' && e.status !== 'need') continue;
      const otherOpen = d.items.some((i) => i.open && i.blocking && i.kind === 'question' && (i.cards || []).includes(id));
      if (otherOpen) { stillParked.push(id); continue; }
      setCardStatus(board, id, 'ready', { why: null });
      e.lost = 0; // the owner's go starts the lost-agent strikes over (D8)
      unparked.push(id);
    }
    saveDecisions(ctx.root, d);
    out = { ok: true, n, unparked, ...(stillParked.length ? { still_parked: stillParked } : {}) };
    return { ev: 'decision-answer', n, unparked, words: clip(words, 300) };
  });
  return out;
}

// ---------------------------------------------------------------- lessons

function rulesCount(text) {
  return String(text).split('\n').filter((l) => /^\s*[-*]\s+\S/.test(l)).length;
}

function checkLesson(l) {
  const p = [];
  if (!isPlainObject(l)) return ['a lesson must be a JSON object {belief_before, belief_after, evidence, form}'];
  for (const k of ['belief_before', 'belief_after']) if (typeof l[k] !== 'string' || !l[k].trim() || l[k].length > 400) p.push(`${k} must be text of 1-400 chars`);
  const e = l.evidence;
  if (!isPlainObject(e)) p.push('evidence must be {card, round, finding}');
  else {
    if (typeof e.card !== 'string' || !ID_RE.test(e.card)) p.push('evidence.card must be a card id');
    if (!Number.isInteger(e.round) || e.round < 0) p.push('evidence.round must be a whole number');
    if (typeof e.finding !== 'string' || !e.finding.trim() || e.finding.length > 400) p.push('evidence.finding must be text of 1-400 chars');
  }
  if (!['test', 'rule', 'note'].includes(l.form)) p.push('form must be test, rule or note');
  if (l.form === 'rule' && (typeof l.rule_text !== 'string' || !l.rule_text.trim() || l.rule_text.length > 240 || /\n/.test(l.rule_text))) {
    p.push('a rule lesson needs rule_text: one line of 1-240 chars');
  }
  if (l.form === 'test' && !isPlainObject(l.card)) p.push('a test lesson needs card: a card definition whose test guards the corrected belief');
  return p;
}

function nextLessonId(root, board) {
  const used = new Set([...Object.keys(board.cards), ...Object.keys(loadCards(root))]);
  for (let i = 1; i < 1000; i++) {
    const id = `L${String(i).padStart(2, '0')}`;
    if (!used.has(id)) return id;
  }
  return null;
}

async function cmdLessonAdd(argv, ctx) {
  const fileArg = ctx.positional[0];
  if (!fileArg) usage('usage: lesson add <file>');
  const where = inboxFile(ctx.root, fileArg, { kind: 'file' });
  if (!where.ok) return { ok: false, problems: [where.problem] };
  let lesson;
  try { lesson = readInboxJSON(where.path); } catch (e) {
    return { ok: false, problems: [e.code === 'ENOENT' ? `file not found: ${fileArg}` : clip(e.message, 300)] };
  }
  const problems = checkLesson(lesson);
  if (problems.length) return { ok: false, problems };
  const { root } = ctx;
  let out = null;
  await mutate(root, (board) => {
    const ev = lesson.evidence;
    const at = nowISO();
    let resultLine = 'kept as a note';
    const extra = {};
    const events = [];
    if (lesson.form === 'rule') {
      const file = statePath(root, 'RULES.md');
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const rule = lesson.rule_text.trim();
      if (rulesCount(text) >= MAX_RULES) {
        out = { ok: false, problems: [`RULES.md already holds ${MAX_RULES} rules: write this lesson as a test or a note`] };
        return false;
      }
      if (text.split('\n').some((l) => l.replace(/^\s*[-*]\s+/, '').startsWith(rule))) {
        out = { ok: false, problems: ['RULES.md already holds this rule'] };
        return false;
      }
      const lineText = `- ${rule} (lesson from ${ev.card} r${ev.round})`;
      writeFileAtomic(file, (text && !text.endsWith('\n') ? `${text}\n` : text) + `${lineText}\n`);
      resultLine = `rule added to RULES.md: ${rule}`;
      extra.rule = lineText;
    } else if (lesson.form === 'test') {
      const card = clone(lesson.card);
      if (card.id === undefined) card.id = nextLessonId(root, board);
      card.reason = 'lesson';
      if (card.risk === undefined) {
        // The normal tier rule decides (a test outside docs is M); never below L.
        const tier = computeTier(card.may_touch || [], ctx.cfg);
        card.risk = riskRank(tier) > riskRank('L') ? tier : 'L';
      }
      if (card.notes === undefined) card.notes = clip(`Lesson from ${ev.card} round ${ev.round}: ${lesson.belief_after}`, 600);
      const spec = parseSpec(root);
      const existing = loadExisting(root, board);
      const p = validateSet([card], { cfg: ctx.cfg, spec, existing });
      if (p.length) { out = { ok: false, problems: p.slice(0, MAX_PROBLEMS) }; return false; }
      saveCard(root, card);
      setCardStatus(board, card.id, 'ready', { round: 0 });
      events.push({ ev: 'card-add', card: card.id, risk: card.risk, status: 'ready', reason: 'lesson' });
      resultLine = `test card ${card.id} added`;
      extra.card = card.id;
    }
    const entry = [
      `## ${at.slice(0, 10)} ${ev.card} round ${ev.round} (${lesson.form})`,
      `- Before: ${lesson.belief_before.trim()}`,
      `- After: ${lesson.belief_after.trim()}`,
      `- Evidence: ${ev.finding.trim()}`,
      `- Result: ${resultLine}`,
      '',
    ].join('\n');
    const lfile = statePath(root, 'LESSONS.md');
    const ltext = fs.existsSync(lfile) ? fs.readFileSync(lfile, 'utf8') : '';
    writeFileAtomic(lfile, (ltext ? (ltext.endsWith('\n') ? ltext : `${ltext}\n`) + '\n' : '# Lessons\n\n') + entry);
    out = { ok: true, form: lesson.form, ...extra, lessons_file: lfile };
    events.push({ ev: 'lesson-add', form: lesson.form, from: ev.card, round: ev.round, ...extra });
    return events;
  });
  if (out && out.ok) consumeInbox(ctx.root, where.path);
  return out;
}

const commands = {
  'plan save': cmdPlanSave,
  'plan check': cmdPlanCheck,
  'plan status': cmdPlanStatus,
  'decision add': cmdDecisionAdd,
  'decision list': cmdDecisionList,
  'decision answer': cmdDecisionAnswer,
  'lesson add': cmdLessonAdd,
};

const help = {
  'plan save': 'plan save <dir>',
  'plan check': 'plan check',
  'plan status': 'plan status',
  'decision add': 'decision add "<text>" [--blocking] [--cards C1,C2]',
  'decision list': 'decision list',
  'decision answer': 'decision answer <n> --owner "<words>"',
  'lesson add': 'lesson add <file>',
};

module.exports = {
  PLAN_CONFIG_KEYS, planCheck, checkPlanJson, cardLimit, loadDecisions, saveDecisions, renderDecisions, addDecision,
  openQuestions, commands, help,
};
