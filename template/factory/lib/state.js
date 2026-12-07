'use strict';
// factory/state/: paths, the board (board.json), the append-only ledger and the `init` command.
// Only fac.js writes state. Every board change goes through mutate(), which holds the state
// lock, loads board.json, lets the caller change it, saves it atomically and appends events.

const fs = require('node:fs');
const path = require('node:path');
const { readJSON, writeJSON, writeFileAtomic, withLock, deepMerge, nowISO, isPlainObject, branchExists, currentBranch, git } = require('./util');

/** Where the template ships the gold set, relative to root (moved out of git by init, D5). */
const GOLD_SOURCE = 'factory/calibration/gold.json';

/** Folders init creates under factory/state/. */
const STATE_DIRS = Object.freeze(['cards', 'evidence', 'verdicts', 'refutes', 'waves', 'trains', 'canaries', 'gold', 'gold/cards', 'inbox']);
/** Empty files init creates under factory/state/ (board.json is created with the default board). */
const STATE_FILES = Object.freeze(['ledger.jsonl', 'RULES.md', 'LESSONS.md', 'DECISIONS.md', 'guard.log']);

/** Absolute path under <root>/factory/state. statePath(root) is the folder itself. */
function statePath(root, ...parts) { return path.join(root, 'factory', 'state', ...parts); }

/** A fresh board.json (blueprint section 3). */
function defaultBoard() {
  return {
    version: 1,
    cards: {},
    waves: {},
    trains: {},
    runs: {},
    alarms: {},
    usage: { readings: [], skips: [], start: null },
    platform: { ok: false, at: null, checks: [], gold: null },
    plan: { round: 0, saved: null, cards: [] },
    finish: { done: false, round: 0, gaps: [] },
    counters: { wave: 0, train: 0, merged: 0, merged_since_canary: 0, merged_since_recheck: 0, canaries: 0 },
    lead: null,
  };
}

/**
 * Creates every missing state folder and file (idempotent, safe to race).
 * -> created paths relative to root, e.g. ["factory/state/board.json"].
 */
function ensureStateTree(root) {
  const created = [];
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const base = statePath(root);
  if (!fs.existsSync(base)) { fs.mkdirSync(base, { recursive: true }); created.push(rel(base) + '/'); }
  for (const d of STATE_DIRS) {
    const p = statePath(root, d);
    if (!fs.existsSync(p)) { fs.mkdirSync(p, { recursive: true }); created.push(rel(p) + '/'); }
  }
  const make = (p, text) => {
    try {
      fs.writeFileSync(p, text, { flag: 'wx' });
      created.push(rel(p));
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
  };
  make(statePath(root, 'board.json'), JSON.stringify(defaultBoard(), null, 2) + '\n');
  for (const f of STATE_FILES) make(statePath(root, f), '');
  return created;
}

/** Loads board.json (missing: the default board); keys missing from an older file are filled in. */
function loadBoard(root) {
  const raw = readJSON(statePath(root, 'board.json'), null);
  if (raw === null) return defaultBoard();
  if (!isPlainObject(raw)) throw new Error(`${statePath(root, 'board.json')}: must hold a JSON object`);
  return deepMerge(defaultBoard(), raw);
}

/** Saves board.json atomically. Call it only while holding the lock (mutate does). */
function saveBoard(root, board) {
  writeJSON(statePath(root, 'board.json'), board);
}

function normalizeEvents(out) {
  if (!out || out === true) return [];
  const list = Array.isArray(out) ? out : [out];
  return list.filter((e) => isPlainObject(e) && typeof e.ev === 'string' && e.ev);
}

/**
 * Appends events to ledger.jsonl, one `{"t": ISO, "ev": ..., ...}` per line, in one write.
 * events: one event object with `ev`, or an array of them. Returns the lines written.
 */
function appendLedger(root, events) {
  const list = normalizeEvents(events);
  if (!list.length) return [];
  const t = nowISO();
  const lines = list.map((e) => {
    const { t: _ignored, ev, ...rest } = e;
    return JSON.stringify({ t, ev, ...rest });
  });
  fs.mkdirSync(statePath(root), { recursive: true });
  fs.appendFileSync(statePath(root, 'ledger.jsonl'), lines.join('\n') + '\n');
  return lines;
}

/** Last n ledger events (parsed; unreadable lines skipped), oldest first. */
function readLedger(root, n = 20) {
  let text = '';
  try { text = fs.readFileSync(statePath(root, 'ledger.jsonl'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip a torn line */ }
  }
  return n > 0 ? out.slice(-n) : out;
}

/**
 * Changes board.json safely: holds the state lock, loads the board, awaits fn(board), saves
 * the board atomically and appends the ledger events fn returns (an event, an array of events,
 * or nothing). If fn returns false nothing is saved. If fn throws nothing is saved and the
 * error propagates. -> Promise<board>
 */
async function mutate(root, fn) {
  return withLock(root, async () => {
    const board = loadBoard(root);
    const out = await fn(board);
    if (out === false) return board;
    saveBoard(root, board);
    appendLedger(root, out);
    return board;
  });
}

/** Absolute path of the gold set once init moved it (git-ignored, hidden from agents). */
function goldItemsPath(root) { return statePath(root, 'gold', 'items.json'); }

/**
 * Moves the gold set (the calibration answers) out of git (D5): copies
 * factory/calibration/gold.json to factory/state/gold/items.json, then deletes factory/calibration/
 * when git does not track it yet. A tracked copy is kept and reported (remove it with git rm).
 * Idempotent. -> {moved: bool, removed: bool, warnings: []}
 */
function moveGoldSet(root) {
  const out = { moved: false, removed: false, warnings: [] };
  const src = path.join(root, ...GOLD_SOURCE.split('/'));
  if (!fs.existsSync(src)) return out;
  const text = fs.readFileSync(src, 'utf8');
  const dest = goldItemsPath(root);
  let have = null;
  try { have = fs.readFileSync(dest, 'utf8'); } catch { /* not there yet */ }
  if (have !== text) { writeFileAtomic(dest, text); out.moved = true; }
  const dir = path.dirname(src);
  const tracked = git(['ls-files', '--', 'factory/calibration'], root);
  if (tracked.ok && tracked.stdout.trim() === '') {
    fs.rmSync(dir, { recursive: true, force: true });
    out.removed = true;
  } else {
    out.warnings.push('factory/calibration/ is tracked by git, so the gold answers are in git: run git rm -r factory/calibration and commit (the factory reads factory/state/gold/items.json)');
  }
  return out;
}

/**
 * `init`: creates the state tree, moves the gold set out of git, checks the repo. Run it right
 * after `git init` and BEFORE the first `git add -A` (new-prototype.sh does), so the gold answers
 * never enter git. -> {ok, created, problems, warnings}
 */
async function initCommand(argv, ctx) {
  const { root, cfg } = ctx;
  const created = await withLock(root, () => ensureStateTree(root));
  const gold = await withLock(root, () => moveGoldSet(root));
  const problems = [];
  const warnings = [...gold.warnings];
  const main = (cfg && cfg.git && cfg.git.main) || 'main';
  if (!branchExists(root, main)) {
    const unborn = !git(['rev-parse', '--verify', '--quiet', 'HEAD'], root).ok;
    if (unborn && currentBranch(root) === main) warnings.push(`no commit yet: make the first commit on ${main} (git add -A, then git commit)`);
    else problems.push(`branch ${main} does not exist yet: make the first commit on ${main}`);
  }
  const ignored = git(['check-ignore', '-q', 'factory/state/board.json'], root);
  if (!ignored.ok) problems.push('factory/state/ is not git-ignored: add "factory/state/" to .gitignore');
  if (created.length || gold.moved || gold.removed) appendLedger(root, { ev: 'init', created: created.length, gold_moved: gold.moved, calibration_removed: gold.removed });
  return { ok: problems.length === 0, created, problems, ...(gold.moved || gold.removed ? { gold: { moved: gold.moved, removed: gold.removed } } : {}), ...(warnings.length ? { warnings } : {}) };
}

const commands = { init: initCommand };
const help = { init: 'init' };

module.exports = {
  STATE_DIRS, STATE_FILES, GOLD_SOURCE, statePath, defaultBoard, ensureStateTree, loadBoard, saveBoard,
  appendLedger, readLedger, mutate, goldItemsPath, moveGoldSet, commands, help,
};
