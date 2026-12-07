'use strict';
// Cards: schema validation (one card and a set), risk tiers, storage of card definitions
// (factory/state/cards/<id>.json), card status in board.json, and the `card ...` commands.
//
// A card definition holds only the fields in CARD_FIELDS. Its live status lives in
// board.cards[<id>] = {status, round, branch, base, sha, wave, train, updated, rounds:[...]}.

const fs = require('node:fs');
const path = require('node:path');
const {
  readJSON, writeJSON, nowISO, normPath, matchAny, mayOverlap, globInside, isPlainObject, clone,
  usage, headSha, mergeBase, branchExists, inboxPath, removeInbox, UsageError,
} = require('./util');
const { statePath, loadBoard, mutate } = require('./state');
const { parseSpec, specIndex } = require('./spec');
const { LENSES } = require('./config');

/** Card id: C01, C07-2 (re-card), L01 (lesson), A01 (acceptance), G91 (gold), PT01 (probe). */
const ID_RE = /^[A-Z]{1,3}[0-9]{2,3}(-[0-9]{1,2})?$/;
/** A pinned dependency: name or @scope/name, optional @version. */
const DEP_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[A-Za-z0-9.^~<>=*_-]+)?$/;
const STATUSES = Object.freeze(['ready', 'building', 'queued', 'training', 'merged', 'stuck', 'need', 'parked', 'replaced', 'conflict', 'culprit']);
const RISKS = Object.freeze(['L', 'M', 'H']);
const REASONS = Object.freeze(['plan', 'recard', 'lesson', 'acceptance', 'recheck', 'fix-main']);
const REQUIRED_FIELDS = Object.freeze(['id', 'title', 'goal', 'gives', 'tests', 'may_touch', 'risk', 'est_lines']);
const ARRAY_FIELDS = Object.freeze(['needs', 'lenses', 'covers', 'rules', 'deps']);
/** Every field a card definition may hold. */
const CARD_FIELDS = Object.freeze([...REQUIRED_FIELDS, ...ARRAY_FIELDS, 'reason', 'replaces', 'notes']);
/** Status fields copied from board.json by `card show` and `card list --full`. */
const STATUS_FIELDS = Object.freeze(['status', 'round', 'branch', 'base', 'sha', 'wave', 'train', 'updated']);
const ATTACK_LENSES = Object.freeze(['security', 'money', 'auth', 'data', 'concurrency']);
const SECURITY_LENSES = Object.freeze(['security', 'data', 'money', 'auth', 'external']);

/** True for a live card status (every status except replaced). */
function isLive(status) { return status !== 'replaced'; }

// card set: target status -> statuses it may come from.
const SET_FROM = Object.freeze({
  need: ['building'],
  stuck: ['building'],
  parked: ['ready', 'need', 'stuck', 'conflict', 'culprit'],
  ready: ['building'],
});
// card replace: statuses a card may be replaced from.
const REPLACEABLE = Object.freeze(['ready', 'stuck', 'need', 'parked', 'conflict', 'culprit']);
/** Most re-cards in one line (C01 -> C01-2 -> C01-3); a third is refused and goes to the owner (D8). */
const MAX_RECARDS = 2;

/** Absolute path of a card definition file. */
function cardPath(root, id) { return statePath(root, 'cards', `${id}.json`); }

/** Fills missing optional array fields with [] (returns a new object). */
function normalizeCard(card) {
  const c = clone(card);
  for (const f of ARRAY_FIELDS) if (c[f] === undefined) c[f] = [];
  return c;
}

/** Highest risk the may_touch globs force: H if any overlaps tiers.H_paths, L if all sit inside tiers.L_paths, else M. */
function computeTier(mayTouch, cfg) {
  const tiers = (cfg && cfg.tiers) || {};
  const H = tiers.H_paths || [];
  const L = tiers.L_paths || [];
  const globs = (mayTouch || []).map(normPath);
  if (globs.some((g) => H.some((h) => mayOverlap(g, h)))) return 'H';
  if (globs.length && globs.every((g) => globInside(g, L))) return 'L';
  return 'M';
}

/** Numeric order of a risk letter (L 0, M 1, H 2; unknown -1). */
function riskRank(r) { return RISKS.indexOf(r); }

/** True for an attack card: risk H and a lens in {security, money, auth, data, concurrency}. */
function isAttack(card) { return card.risk === 'H' && (card.lenses || []).some((l) => ATTACK_LENSES.includes(l)); }

/** True for a security card: risk H and a lens in {security, data, money, auth, external}. */
function isSecurity(card) { return card.risk === 'H' && (card.lenses || []).some((l) => SECURITY_LENSES.includes(l)); }

function checkStrings(arr, field, max, problems, p) {
  arr.forEach((s, i) => {
    if (typeof s !== 'string' || !s.trim()) problems.push(`${p}${field}[${i}] must be non-empty text`);
    else if (max && s.length > max) problems.push(`${p}${field}[${i}] is ${s.length} chars (max ${max})`);
  });
}

function checkRelPath(g, field, problems, p) {
  if (typeof g !== 'string' || !g.trim()) { problems.push(`${p}${field}: every entry must be a non-empty path`); return false; }
  if (g.startsWith('/') || /^[A-Za-z]:/.test(g) || g.startsWith('~')) { problems.push(`${p}${field}: "${g}" must be relative to the repo root`); return false; }
  if (normPath(g).split('/').includes('..')) { problems.push(`${p}${field}: "${g}" must not use ..`); return false; }
  return true;
}

/**
 * Validates one card definition. opts: {cfg, spec (parseSpec result, or null to skip covers
 * and rules checks), known (Set of ids `needs` may name; omit to skip that check)}.
 * -> problems[] (each starts with the card id).
 */
function validateCard(card, { cfg, spec = null, known = null } = {}) {
  const problems = [];
  if (!isPlainObject(card)) return ['a card must be a JSON object'];
  const id = typeof card.id === 'string' ? card.id : '(no id)';
  const p = `${id}: `;
  const c = normalizeCard(card);
  for (const f of REQUIRED_FIELDS) if (card[f] === undefined) problems.push(`${p}missing field ${f}`);
  for (const k of Object.keys(card)) if (!CARD_FIELDS.includes(k)) problems.push(`${p}unknown field ${k} (allowed: ${CARD_FIELDS.join(', ')})`);
  if (card.id !== undefined && (typeof card.id !== 'string' || !ID_RE.test(card.id))) {
    problems.push(`${p}bad id: use 1-3 capital letters, 2-3 digits and an optional -n (C01, C07-2)`);
  }
  if (c.title !== undefined && (typeof c.title !== 'string' || !c.title.trim() || c.title.length > 80)) problems.push(`${p}title must be 1-80 chars`);
  if (c.goal !== undefined && (typeof c.goal !== 'string' || !c.goal.trim() || c.goal.length > 400)) problems.push(`${p}goal must be 1-400 chars`);
  if (c.gives !== undefined) {
    if (!Array.isArray(c.gives) || !c.gives.length || c.gives.length > 6) problems.push(`${p}gives must list 1-6 items`);
    else checkStrings(c.gives, 'gives', 160, problems, p);
  }
  const lenses = Array.isArray(c.lenses) ? c.lenses : [];
  if (!Array.isArray(c.lenses)) problems.push(`${p}lenses must be an array`);
  else {
    const allowed = (cfg && cfg.lenses) || LENSES;
    for (const l of lenses) if (!allowed.includes(l)) problems.push(`${p}unknown lens "${l}" (allowed: ${allowed.join(', ')})`);
  }
  const mayTouch = Array.isArray(c.may_touch) ? c.may_touch : [];
  if (c.may_touch !== undefined) {
    if (!Array.isArray(c.may_touch) || !c.may_touch.length) problems.push(`${p}may_touch must list at least one path or glob`);
    else {
      const prot = (cfg && cfg.protected) || [];
      for (const g of c.may_touch) {
        if (!checkRelPath(g, 'may_touch', problems, p)) continue;
        if (globInside(g, prot)) problems.push(`${p}may_touch "${g}" is a protected path (${prot.join(', ')})`);
      }
    }
  }
  if (c.tests !== undefined) {
    if (!Array.isArray(c.tests)) problems.push(`${p}tests must be an array of test files`);
    else {
      if (!c.tests.length && !lenses.includes('docs')) problems.push(`${p}tests is empty: list the test files that prove the gives (only docs cards may have none)`);
      for (const t of c.tests) {
        if (!checkRelPath(t, 'tests', problems, p)) continue;
        if (mayTouch.length && !matchAny(mayTouch, t)) problems.push(`${p}test file "${t}" is outside may_touch, so the builder could not write it`);
        const globs = cfg && Array.isArray(cfg.test_globs) ? cfg.test_globs : [];
        if (globs.length && !matchAny(globs, t)) problems.push(`${p}tests: "${t}" must match test_globs (config test_globs: ${globs.join(', ')})`);
      }
    }
  }
  if (c.risk !== undefined && !RISKS.includes(c.risk)) problems.push(`${p}risk must be L, M or H`);
  else if (c.risk !== undefined && mayTouch.length && cfg) {
    const tier = computeTier(mayTouch, cfg);
    if (riskRank(c.risk) < riskRank(tier)) {
      problems.push(`${p}risk ${c.risk} is below its tier ${tier} (${tier === 'H' ? 'may_touch overlaps tiers.H_paths' : 'may_touch is not all inside tiers.L_paths'}): set risk ${tier}`);
    }
  }
  if (!Array.isArray(c.needs)) problems.push(`${p}needs must be an array of card ids`);
  else {
    for (const n of c.needs) {
      if (typeof n !== 'string' || !ID_RE.test(n)) problems.push(`${p}needs "${n}" is not a card id`);
      else if (n === card.id) problems.push(`${p}needs itself`);
      else if (known && !known.has(n)) problems.push(`${p}needs ${n}, which does not exist`);
    }
    if (new Set(c.needs).size !== c.needs.length) problems.push(`${p}needs lists a card twice`);
  }
  const ids = spec ? specIndex(spec) : null;
  for (const [field, letter, what] of [['covers', 'D', 'done-means'], ['rules', 'R', 'rule']]) {
    if (!Array.isArray(c[field])) { problems.push(`${p}${field} must be an array`); continue; }
    for (const x of c[field]) {
      if (typeof x !== 'string' || !new RegExp(`^${letter}[1-9][0-9]{0,2}$`).test(x)) problems.push(`${p}${field} "${x}" is not a ${what} id (${letter}1, ${letter}2, ...)`);
      else if (ids && !ids.has(x)) problems.push(`${p}${field} names ${x}, which SPEC.md does not define`);
    }
  }
  if (!Array.isArray(c.deps)) problems.push(`${p}deps must be an array`);
  else for (const d of c.deps) if (typeof d !== 'string' || !DEP_RE.test(d)) problems.push(`${p}dep "${d}" is not a package name with an optional pinned version (express@4.21.2)`);
  if (c.est_lines !== undefined) {
    const max = (cfg && cfg.limits && cfg.limits.card_est_lines) || 300;
    if (!Number.isInteger(c.est_lines) || c.est_lines < 1) problems.push(`${p}est_lines must be a whole number >= 1`);
    else if (c.est_lines > max) problems.push(`${p}est_lines ${c.est_lines} is above the limit ${max}: split the card`);
  }
  if (c.reason !== undefined && !REASONS.includes(c.reason)) problems.push(`${p}reason must be one of ${REASONS.join(', ')}`);
  if (c.replaces !== undefined && (typeof c.replaces !== 'string' || !ID_RE.test(c.replaces))) problems.push(`${p}replaces must be a card id`);
  if (c.notes !== undefined && (typeof c.notes !== 'string' || c.notes.length > 600)) problems.push(`${p}notes must be text of at most 600 chars`);
  return problems;
}

/**
 * Finds one cycle in a needs graph. graph: Map or object id -> [needed ids].
 * -> the cycle as a list ending where it starts (["C01","C02","C01"]), or null.
 */
function findCycle(graph) {
  const g = graph instanceof Map ? graph : new Map(Object.entries(graph));
  const color = new Map(); // undefined white, 1 on the stack, 2 done
  const stack = [];
  const visit = (id) => {
    color.set(id, 1);
    stack.push(id);
    for (const n of g.get(id) || []) {
      if (!g.has(n)) continue;
      if (color.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
      if (!color.get(n)) { const c = visit(n); if (c) return c; }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };
  for (const id of [...g.keys()].sort()) {
    if (!color.get(id)) { const c = visit(id); if (c) return c; }
  }
  return null;
}

/**
 * Builds the map of stored cards for validateSet: id -> {card, status}.
 * board: a loaded board (default: loaded now).
 */
function loadExisting(root, board = loadBoard(root)) {
  const out = {};
  for (const id of listCardIds(root)) {
    const card = loadCard(root, id);
    if (card) out[id] = { card, status: (board.cards[id] || {}).status || 'ready' };
  }
  return out;
}

/**
 * Validates a batch of new cards against each other and the stored cards.
 * opts: {cfg, spec, existing (from loadExisting; default {}), replacing (ids the batch may
 * overwrite), removed (ids treated as gone, e.g. the card being replaced)}.
 * Checks each card, duplicate ids, ids already stored, needs naming replaced cards, and
 * cycles across batch + stored cards (the problem names the cycle). -> problems[]
 */
function validateSet(cards, { cfg, spec = null, existing = {}, replacing = [], removed = [] } = {}) {
  const problems = [];
  if (!Array.isArray(cards) || !cards.length) return ['no cards given'];
  const gone = new Set(removed);
  const batchIds = cards.map((c) => (isPlainObject(c) ? c.id : undefined));
  const known = new Set([...Object.keys(existing).filter((id) => !gone.has(id)), ...batchIds.filter((x) => typeof x === 'string')]);
  const seen = new Set();
  for (const card of cards) {
    problems.push(...validateCard(card, { cfg, spec, known }));
    if (!isPlainObject(card) || typeof card.id !== 'string') continue;
    if (seen.has(card.id)) problems.push(`${card.id}: the same id appears twice in this batch`);
    seen.add(card.id);
    if (existing[card.id] && !gone.has(card.id) && !replacing.includes(card.id)) {
      problems.push(`${card.id}: a card with this id already exists (status ${existing[card.id].status}); pick a new id`);
    }
    for (const n of Array.isArray(card.needs) ? card.needs : []) {
      const ex = existing[n];
      if (ex && ex.status === 'replaced' && !batchIds.includes(n)) problems.push(`${card.id}: needs ${n}, which was replaced; name its replacement`);
    }
  }
  const graph = new Map();
  for (const [id, ex] of Object.entries(existing)) if (!gone.has(id)) graph.set(id, (ex.card.needs || []).filter((n) => !gone.has(n)));
  for (const card of cards) if (isPlainObject(card) && typeof card.id === 'string') graph.set(card.id, Array.isArray(card.needs) ? card.needs : []);
  const cycle = findCycle(graph);
  if (cycle) problems.push(`needs cycle: ${cycle.join(' -> ')}`);
  return problems;
}

/** Ids of all stored card definitions, sorted. */
function listCardIds(root) {
  let names = [];
  try { names = fs.readdirSync(statePath(root, 'cards')); } catch { return []; }
  return names.filter((n) => n.endsWith('.json') && ID_RE.test(n.slice(0, -5))).map((n) => n.slice(0, -5)).sort();
}

/** A stored card definition, or null. */
function loadCard(root, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  return readJSON(cardPath(root, id), null);
}

/** A gold card (factory/state/gold/cards/<id>.json) with only card fields plus base/sha, or null. */
function loadGoldCard(root, id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  const raw = readJSON(statePath(root, 'gold', 'cards', `${id}.json`), null);
  if (!raw) return null;
  const card = {};
  for (const f of CARD_FIELDS) if (raw[f] !== undefined) card[f] = raw[f];
  return { card: normalizeCard(card), base: raw.base || null, sha: raw.sha || null };
}

/** All stored card definitions: {id: card}. */
function loadCards(root) {
  const out = {};
  for (const id of listCardIds(root)) { const c = loadCard(root, id); if (c) out[id] = c; }
  return out;
}

/** Writes a card definition atomically (normalized). Call under the lock when racing is possible. */
function saveCard(root, card) {
  writeJSON(cardPath(root, card.id), normalizeCard(card));
}

/** A fresh board entry for a card. */
function newCardEntry(status = 'ready') {
  return { status, round: 0, branch: null, base: null, sha: null, wave: null, train: null, updated: nowISO(), rounds: [] };
}

/**
 * Sets a card's status in a loaded board (creating the entry when missing), merging extra
 * fields and stamping `updated`. Returns the entry. Use inside mutate().
 */
function setCardStatus(board, id, status, extra = {}) {
  if (!STATUSES.includes(status)) throw new Error(`unknown card status: ${status}`);
  const e = board.cards[id] || (board.cards[id] = newCardEntry(status));
  Object.assign(e, extra, { status, updated: nowISO() });
  if (!Array.isArray(e.rounds)) e.rounds = [];
  return e;
}

/**
 * Resolves an agent-written input file (D3): only paths inside <root>/factory/state/inbox/ (real
 * path, symlinks followed). Throws a UsageError for a path outside the inbox; a missing file
 * gives the path it would have under root, so callers keep their own "file not found" message.
 * New code should call util.inboxPath directly.
 */
function resolveInput(ctx, p) {
  const r = inboxPath(ctx.root, p, { cwd: process.cwd() });
  if (r.ok) return r.path;
  if (r.missing) return path.isAbsolute(p) ? p : path.resolve(ctx.root, p);
  throw new UsageError(r.problem);
}

// Reads a JSON file holding one card or an array of cards. -> {cards, problems}
function readCardFile(file) {
  let data;
  try { data = readJSON(file); } catch (e) {
    return { cards: [], problems: [e.code === 'ENOENT' ? `file not found: ${file}` : e.message] };
  }
  const cards = Array.isArray(data) ? data : [data];
  if (!cards.length) return { cards: [], problems: [`${file}: holds no cards`] };
  return { cards, problems: [] };
}

// Validates and stores new cards with the given status inside one mutate. -> result
async function storeNew(ctx, cards, { status = 'ready', event = 'card-add' } = {}) {
  let result = null;
  await mutate(ctx.root, (board) => {
    const spec = parseSpec(ctx.root);
    const existing = loadExisting(ctx.root, board);
    const problems = validateSet(cards, { cfg: ctx.cfg, spec, existing });
    if (problems.length) { result = { ok: false, added: [], problems: problems.slice(0, 40) }; return false; }
    for (const card of cards) {
      saveCard(ctx.root, card);
      setCardStatus(board, card.id, status, { round: 0 });
    }
    result = { ok: true, added: cards.map((c) => c.id), problems: [] };
    return cards.map((c) => ({ ev: event, card: c.id, risk: c.risk, status }));
  });
  return result;
}

/** Card definition plus status fields from the board (flat). */
function cardView(card, entry) {
  const out = { ...normalizeCard(card) };
  for (const f of STATUS_FIELDS) out[f] = entry && entry[f] !== undefined ? entry[f] : (f === 'round' ? 0 : null);
  if (!entry) out.status = 'unknown';
  if (entry && entry.why) out.why = entry.why;
  if (entry && entry.replaced_by) out.replaced_by = entry.replaced_by;
  return out;
}

function roundsView(entry) {
  return ((entry && entry.rounds) || []).map((r) => ({
    round: r.round, sha: r.sha ?? null, gate_ok: r.gate_ok ?? null, outcome: r.outcome ?? null,
    blocking: r.blocking ?? [], asked_again: r.asked_again ?? [], at: r.at ?? null,
  }));
}

// Path relative to root with forward slashes (for messages).
function relRoot(root, p) { return path.relative(root, p).split(path.sep).join('/'); }

async function cmdAdd(argv, ctx) {
  const file = ctx.positional[0];
  if (!file) usage('usage: card add <file>');
  const at = inboxPath(ctx.root, file, { kind: 'file' });
  if (!at.ok) return { ok: false, added: [], problems: [at.problem] };
  const read = readCardFile(at.path);
  if (read.problems.length) return { ok: false, added: [], problems: read.problems.map((p) => p.split(at.path).join(relRoot(ctx.root, at.path))) };
  const res = await storeNew(ctx, read.cards);
  if (res && res.ok) removeInbox(ctx.root, at.path); // consumed (D3); on failure it stays for a fix
  return res;
}

async function cmdAddDir(argv, ctx) {
  const dirArg = ctx.positional[0];
  if (!dirArg) usage('usage: card add-dir <dir>');
  const at = inboxPath(ctx.root, dirArg, { kind: 'dir' });
  if (!at.ok) return { ok: false, added: [], problems: [at.problem] };
  const dir = at.path;
  const shown = relRoot(ctx.root, dir);
  const names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  if (!names.length) return { ok: false, added: [], problems: [`${shown}: no *.json card files`] };
  const cards = [];
  const problems = [];
  for (const n of names) {
    const f = inboxPath(ctx.root, path.join(dir, n), { kind: 'file' }); // a symlink out of the inbox is refused
    if (!f.ok) { problems.push(f.problem); continue; }
    const r = readCardFile(f.path);
    cards.push(...r.cards);
    problems.push(...r.problems.map((p) => p.split(f.path).join(relRoot(ctx.root, f.path))));
  }
  if (problems.length) return { ok: false, added: [], problems };
  const res = await storeNew(ctx, cards);
  if (res && res.ok) removeInbox(ctx.root, dir);
  return res;
}

/**
 * Fields a blind brief prints (D4): the same for normal, canary and gold cards. may_touch is added
 * to the D4 list: it is card definition (identical for a canary and its card), and the attacker and
 * the recheck reviewer need it next to --sha.
 */
const BRIEF_FIELDS = Object.freeze(['id', 'title', 'goal', 'items', 'covers_text', 'rules_file', 'base', 'sha', 'diff_cmd', 'lenses', 'may_touch']);

/** Text of a regression-guard item (D7). */
const RG_TEXT = 'this test claims the behaviour already exists at base: cite the base line that enforces it';

// The canary record whose planted commit is `sha` for card `id`, or null (state/canaries/<cid>.json).
function canaryFor(root, id, sha) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,40}$/.test(sha)) return null;
  let names = [];
  try { names = fs.readdirSync(statePath(root, 'canaries')).filter((n) => n.endsWith('.json')); } catch { return null; }
  for (const n of names) {
    const rec = readJSON(statePath(root, 'canaries', n), null);
    if (rec && rec.card === id && typeof rec.canary_sha === 'string' && (rec.canary_sha === sha || rec.canary_sha.startsWith(sha))) return rec;
  }
  return null;
}

// regression_guard files of the gate evidence for (id, round, sha), or [] (D7).
function regressionGuards(root, id, round, sha) {
  if (round === null || typeof sha !== 'string' || sha.length < 8) return [];
  const ev = readJSON(statePath(root, 'evidence', id, `r${round}-${sha.slice(0, 8)}.json`), null);
  const list = ev && Array.isArray(ev.regression_guard) ? ev.regression_guard : [];
  return list.filter((f) => typeof f === 'string' && f);
}

/**
 * The blind review brief (D4), printed by `card show <id> --brief --sha S [--round R]`: only BRIEF_FIELDS. Never status, round, round records, outcome,
 * gold flags, train info or any sha other than the one under review. A canary commit gets the
 * same brief (and regression-guard items) as the card's own commit.
 */
function briefView(root, id, card, entry, { sha: shaFlag, round, cfg, goldRec }) {
  const main = (cfg && cfg.git && cfg.git.main) || 'main';
  const recs = (entry && Array.isArray(entry.rounds)) ? entry.rounds : [];
  const record = round !== null ? (recs.filter((x) => x.round === round).pop() || null) : null;
  const sha = shaFlag || (record && record.sha) || (entry && entry.sha)
    || (branchExists(root, `card/${id}`) ? headSha(root, `card/${id}`) : null);
  const canary = goldRec ? null : canaryFor(root, id, sha);
  const base = (goldRec && goldRec.base) || (canary && canary.base) || (entry && entry.base)
    || (sha ? mergeBase(root, main, sha) : null) || headSha(root, main);
  const spec = parseSpec(root);
  const index = specIndex(spec);
  const c = normalizeCard(card);
  const guards = regressionGuards(root, id, round, canary ? canary.sha : sha);
  return {
    ok: true,
    id: c.id || id,
    title: c.title,
    goal: c.goal,
    items: [
      ...(c.gives || []).map((t, i) => ({ id: `G${i + 1}`, text: t })),
      ...(c.tests || []).map((t, i) => ({ id: `T${i + 1}`, text: t })),
      ...(c.rules || []).map((r) => ({ id: r, text: index.get(r) || '(not in SPEC.md)' })),
      ...guards.map((f, i) => ({ id: `RG${i + 1}`, text: `${f}: ${RG_TEXT}`, file: f })),
    ],
    covers_text: (c.covers || []).map((d) => ({ id: d, text: index.get(d) || '(not in SPEC.md)' })),
    rules_file: statePath(root, 'RULES.md'),
    base,
    sha,
    diff_cmd: base && sha ? `git diff ${base}...${sha}` : null,
    lenses: c.lenses || [],
    may_touch: c.may_touch || [],
  };
}

async function cmdShow(argv, ctx) {
  const id = ctx.positional[0];
  if (!id) usage('usage: card show <id> [--brief] [--sha S] [--round R] [--rounds]');
  const { root, flags, cfg } = ctx;
  const board = loadBoard(root);
  let card = loadCard(root, id);
  let entry = board.cards[id];
  let gold = null;
  if (!card) {
    gold = loadGoldCard(root, id);
    if (!gold) return { ok: false, id, problems: [`no card ${id}`] };
    card = gold.card;
    // A gold card looks like any card being built: no gold flag, no special status.
    entry = { ...newCardEntry('building'), base: gold.base, sha: gold.sha };
  }
  let round = null;
  if (flags.round !== undefined && flags.round !== true) {
    round = parseInt(flags.round, 10);
    if (!Number.isInteger(round) || !/^\d+$/.test(String(flags.round))) usage('--round must be a whole number');
  }
  if (flags.sha === true) usage('--sha needs a commit');
  const sha = typeof flags.sha === 'string' && flags.sha ? flags.sha : null;
  // Review mode (--brief --sha S): the blind brief only, the same for normal, canary and gold cards.
  if (flags.brief && sha) return briefView(root, id, card, entry, { sha, round, cfg, goldRec: gold });
  const out = { ok: true, ...cardView(card, entry) };
  if (round !== null) {
    const recs = ((entry && entry.rounds) || []).filter((x) => x.round === round);
    const record = recs.length ? recs[recs.length - 1] : null;
    out.round_record = record ? roundsView({ rounds: [record] })[0] : null;
  }
  if (flags.rounds) out.rounds = roundsView(entry);
  // Builder mode (--brief, no --sha): the whole card and its status plus the brief fields.
  if (flags.brief) {
    const b = briefView(root, id, card, entry, { sha: null, round, cfg, goldRec: gold });
    for (const f of ['items', 'covers_text', 'rules_file', 'base', 'sha', 'diff_cmd']) out[f] = b[f];
  }
  return out;
}

async function cmdList(argv, ctx) {
  const { root, flags } = ctx;
  const board = loadBoard(root);
  const want = typeof flags.status === 'string' ? new Set(flags.status.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  if (want) for (const s of want) if (!STATUSES.includes(s)) usage(`unknown status "${s}" (statuses: ${STATUSES.join(', ')})`);
  const cards = [];
  for (const [id, card] of Object.entries(loadCards(root))) {
    const entry = board.cards[id];
    const status = entry ? entry.status : 'unknown';
    if (want && !want.has(status)) continue;
    if (flags.full) cards.push({ ...cardView(card, entry), rounds: roundsView(entry) });
    else cards.push({ id, title: card.title, status, round: entry ? entry.round : 0, risk: card.risk, needs: card.needs || [] });
  }
  return { ok: true, cards };
}

/**
 * Re-cards already in a card's line: the number of `replaces` links followed back from it
 * (C01-3 replaces C01-2 replaces C01 -> 2). Stops at a loop or a missing card.
 */
function recardDepth(root, id) {
  let depth = 0;
  const seen = new Set([id]);
  let cur = loadCard(root, id);
  while (cur && typeof cur.replaces === 'string' && !seen.has(cur.replaces)) {
    depth++;
    seen.add(cur.replaces);
    cur = loadCard(root, cur.replaces);
  }
  return depth;
}

async function cmdReplace(argv, ctx) {
  const [oldId, file] = ctx.positional;
  if (!oldId || !file) usage('usage: card replace <old> <file>   (the file holds one card or a JSON array of cards)');
  const at = inboxPath(ctx.root, file, { kind: 'file' });
  if (!at.ok) return { ok: false, replaced: oldId, added: [], rewired: [], problems: [at.problem] };
  const read = readCardFile(at.path);
  if (read.problems.length) return { ok: false, replaced: oldId, added: [], rewired: [], problems: read.problems.map((p) => p.split(at.path).join(relRoot(ctx.root, at.path))) };
  const cards = read.cards.map((c) => (isPlainObject(c) ? { ...c, replaces: oldId } : c));
  let result = null;
  await mutate(ctx.root, (board) => {
    const fail = (problems) => { result = { ok: false, replaced: oldId, added: [], rewired: [], problems: problems.slice(0, 40) }; return false; };
    const oldCard = loadCard(ctx.root, oldId);
    const entry = board.cards[oldId];
    if (!oldCard || !entry) return fail([`no card ${oldId}`]);
    if (entry.status === 'replaced') {
      const by = Array.isArray(entry.replaced_by) && entry.replaced_by.length ? ` by ${entry.replaced_by.join(', ')}` : '';
      return fail([`${oldId} is already replaced${by}; a split writes all its new cards as one JSON array in one file and runs card replace once`]);
    }
    if (!REPLACEABLE.includes(entry.status)) return fail([`${oldId} is ${entry.status}; only ${REPLACEABLE.join(', ')} cards can be replaced`]);
    if (recardDepth(ctx.root, oldId) >= MAX_RECARDS) return fail(['re-carded twice: park it for the owner']);
    const newIds = cards.filter(isPlainObject).map((c) => c.id);
    if (newIds.includes(oldId)) return fail([`a replacement needs a new id, not ${oldId} (try ${oldId}-2)`]);
    const problems = [];
    for (const c of cards) if (isPlainObject(c) && (c.needs || []).includes(oldId)) problems.push(`${c.id}: needs ${oldId}, the card it replaces`);
    // Rewire every other live card that needs the old card, then validate the whole picture.
    const existing = loadExisting(ctx.root, board);
    const rewired = [];
    for (const [id, ex] of Object.entries(existing)) {
      if (id === oldId || !(ex.card.needs || []).includes(oldId)) continue;
      const needs = [];
      for (const n of ex.card.needs) for (const m of (n === oldId ? newIds : [n])) if (!needs.includes(m)) needs.push(m);
      ex.card = { ...ex.card, needs };
      rewired.push(id);
    }
    problems.push(...validateSet(cards, { cfg: ctx.cfg, spec: parseSpec(ctx.root), existing, removed: [oldId] }));
    if (problems.length) return fail(problems);
    for (const card of cards) { saveCard(ctx.root, card); setCardStatus(board, card.id, 'ready', { round: 0 }); }
    for (const id of rewired) saveCard(ctx.root, existing[id].card);
    setCardStatus(board, oldId, 'replaced', { replaced_by: newIds });
    result = { ok: true, replaced: oldId, added: newIds, rewired, problems: [] };
    removeInbox(ctx.root, at.path); // consumed (D3)
    return [
      { ev: 'card-replace', card: oldId, by: newIds, rewired },
      ...cards.map((c) => ({ ev: 'card-add', card: c.id, risk: c.risk, status: 'ready', replaces: oldId })),
    ];
  });
  return result;
}

async function cmdSet(argv, ctx) {
  const [id, to] = ctx.positional;
  if (!id || !to) usage('usage: card set <id> <need|stuck|parked|ready> --why "<text>"');
  if (!SET_FROM[to]) usage(`card set takes need, stuck, parked or ready, not "${to}"`);
  const why = typeof ctx.flags.why === 'string' ? ctx.flags.why.trim() : '';
  if (!why) usage('card set needs --why "<text>"');
  let result = null;
  await mutate(ctx.root, (board) => {
    const entry = board.cards[id];
    if (!entry || !loadCard(ctx.root, id)) { result = { ok: false, id, problems: [`no card ${id}`] }; return false; }
    const from = entry.status;
    if (!SET_FROM[to].includes(from)) {
      const hint = (from === 'need' || from === 'stuck') && to === 'ready' ? ` (use card unpark or card replace)` : '';
      result = { ok: false, id, status: from, problems: [`cannot move ${id} from ${from} to ${to}; ${to} is reached only from ${SET_FROM[to].join(', ')}${hint}`] };
      return false;
    }
    setCardStatus(board, id, to, { why: why.slice(0, 600) });
    result = { ok: true, id, status: to, from, why: why.slice(0, 600) };
    return { ev: 'card-set', card: id, from, to, why: why.slice(0, 300) };
  });
  return result;
}

async function cmdUnpark(argv, ctx) {
  const [id, ...words] = ctx.positional;
  const text = (words.join(' ').trim() || (typeof ctx.flags.owner === 'string' ? ctx.flags.owner.trim() : ''));
  if (!id || !text) usage('usage: card unpark <id> --owner "<the owner\'s words>"');
  let result = null;
  await mutate(ctx.root, (board) => {
    const card = loadCard(ctx.root, id);
    const entry = board.cards[id];
    if (!card || !entry) { result = { ok: false, id, problems: [`no card ${id}`] }; return false; }
    if (entry.status !== 'parked' && entry.status !== 'need') {
      result = { ok: false, id, status: entry.status, problems: [`${id} is ${entry.status}; only parked or need cards can be unparked`] };
      return false;
    }
    // Notes keep at most 600 chars: the owner's newest words win, older text is cut from the front.
    const add = `Owner: ${text}`.slice(0, 600);
    let notes = card.notes ? `${card.notes}\n${add}` : add;
    if (notes.length > 600) notes = notes.slice(notes.length - 600);
    saveCard(ctx.root, { ...card, notes });
    const from = entry.status;
    setCardStatus(board, id, 'ready', { why: null });
    entry.lost = 0; // the owner's go starts the lost-agent strikes over (D8)
    result = { ok: true, id, status: 'ready', from, round: entry.round, notes };
    return { ev: 'card-unpark', card: id, from, words: text.slice(0, 300) };
  });
  return result;
}

const commands = {
  'card add': cmdAdd,
  'card add-dir': cmdAddDir,
  'card show': cmdShow,
  'card list': cmdList,
  'card replace': cmdReplace,
  'card set': cmdSet,
  'card unpark': cmdUnpark,
};

const help = {
  'card add': 'card add <file>',
  'card add-dir': 'card add-dir <dir>',
  'card show': 'card show <id> [--brief] [--sha S] [--round R] [--rounds]',
  'card list': 'card list [--status S] [--full]',
  'card replace': 'card replace <old> <file>  (one card or a JSON array; a split replaces once)',
  'card set': 'card set <id> <need|stuck|parked|ready> --why "<text>"',
  'card unpark': 'card unpark <id> --owner "<the owner\'s words>"',
};

module.exports = {
  ID_RE, DEP_RE, STATUSES, RISKS, REASONS, CARD_FIELDS, REQUIRED_FIELDS, STATUS_FIELDS, ATTACK_LENSES, SECURITY_LENSES,
  BRIEF_FIELDS, MAX_RECARDS, isLive, cardPath, normalizeCard, computeTier, riskRank, isAttack, isSecurity, recardDepth, briefView,
  validateCard, validateSet, findCycle, loadExisting, listCardIds, loadCard, loadGoldCard, loadCards, saveCard,
  newCardEntry, setCardStatus, cardView, readCardFile, resolveInput, commands, help,
};
