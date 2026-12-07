'use strict';
// Trains, the main check and worktree cleanup (blueprint 4.6). The train runner is the only code
// that changes main.
//
// train run: cut train/T<nn> from main in .factory/train/T<nn>; squash each queued card onto it
// (one commit per card, trailers Card:/Round:); a card that does not merge cleanly leaves as
// `conflict`; run setup and the full suite. Green: fast-forward main to the train, check that
// main's tree equals the train head's tree, cards `merged`, push when configured. Red: re-run the
// suite once (green = a flake, merge); still red: map the failing test files to the cards whose
// train commit touched them; exactly one suspect -> `culprit`, the rest re-test as a new train;
// otherwise bisect into halves as new trains; a red train of one card -> `culprit`. Innocent cards
// always re-test in a new train before they merge. Train worktrees are always removed.
// The re-test groups wait on the board (board.train_pending, taken before any fresh train), so a
// call that runs out of time leaves them for the next call. board.train_red counts red runs per
// card set: a set that was red before (a train cut short by the time budget after its first red
// run) skips the re-run and goes straight to attribution or bisection.
// Preflight: the main checkout must be clean, except owner edits to SPEC.md and spec/**, which
// train run commits first ("spec: owner edits"). next runs the same check before it says train.
//
// board.trains[T] = {id, base, head, tree, cards, result, merged, culprits, conflicts, flake,
//                    suite_s, seconds, started, ended, reverted}
// result: running | green | red | empty (every card conflicted) | aborted (budget) | stopped

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const U = require('./util');
const { statePath, loadBoard, mutate } = require('./state');
const { loadCard, setCardStatus } = require('./cards');

/** Stop alarms that also stop the train: an untrusted reviewer, a broken main or tree, a leak, a halt. */
const TRAIN_BLOCKING_ALARMS = Object.freeze(['A-REVIEW', 'A-CALIB', 'A-MAINRED', 'A-TREE', 'A-SECRET', 'A-HALT']);
const DEFAULT_SUITE_S = 60; // estimate of one setup + full run before any train has measured it
const LOG_LINES = 400;

// ---------------------------------------------------------------- small shared helpers

/** The main branch name from config. */
function mainBranch(cfg) { return (cfg && cfg.git && cfg.git.main) || 'main'; }

/** Train id from a number: 3 -> T03, 120 -> T120. */
function trainId(n) { return `T${String(n).padStart(2, '0')}`; }

/** Number of a train id (T03 -> 3). */
function trainNum(id) { return parseInt(String(id).slice(1), 10) || 0; }

/** Path relative to root with forward slashes. */
function relPath(root, p) { return path.relative(root, p).split(path.sep).join('/'); }

/** Real path when it exists (macOS /tmp vs /private/tmp), else the resolved path. */
function real(p) { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }

/**
 * Extra env for git commits: the factory identity when git has none configured
 * (`git var` fails), else nothing (the repo's own identity is used).
 */
function identityEnv(cwd) {
  if (U.git(['var', 'GIT_AUTHOR_IDENT'], cwd).ok && U.git(['var', 'GIT_COMMITTER_IDENT'], cwd).ok) return {};
  return {
    GIT_AUTHOR_NAME: 'Factory', GIT_AUTHOR_EMAIL: 'factory@localhost',
    GIT_COMMITTER_NAME: 'Factory', GIT_COMMITTER_EMAIL: 'factory@localhost',
  };
}

/**
 * Opens (or re-raises) an alarm in a loaded board. -> ledger event.
 * Alarm text must never hold hidden data (canary or gold sites): agents can read board.json.
 */
function raiseAlarm(board, id, why) {
  const text = U.clip(String(why), 600);
  const a = board.alarms[id];
  if (a && a.open) {
    a.why = text;
    return { ev: 'alarm-raise', id, why: U.clip(text, 300), again: true };
  }
  board.alarms[id] = { open: true, why: text, opened: U.nowISO(), closed: null, words: null };
  return { ev: 'alarm-raise', id, why: U.clip(text, 300) };
}

/**
 * Deletes recorded workflow runs of one kind ("platform", "finish", "recheck") from a loaded
 * board. A run is {name, kind, script, ...} (lib/wave.js); without a kind its name decides.
 * -> names removed
 */
function clearRunsOfKind(board, kind) {
  const { endRun } = require('./wave');
  const gone = [];
  for (const [name, r] of Object.entries(board.runs || {})) {
    const k = r && typeof r.kind === 'string' ? r.kind : String(name).split(/[-_]/)[0].toLowerCase();
    if (k === kind) { endRun(board, name, 'result'); gone.push(name); }
  }
  return gone;
}

/** Files with uncommitted or untracked changes in a checkout (paths relative to its top). */
function dirtyFiles(dir) {
  const r = U.git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], dir);
  if (!r.ok) return [];
  const parts = r.stdout.split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e || e.length < 4) continue;
    out.push(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C') { i++; if (parts[i]) out.push(parts[i]); }
  }
  return [...new Set(out)];
}

/** True for the owner's spec files (SPEC.md and spec/**), which fac commits on main itself. */
function isSpecFile(f) { return f === 'SPEC.md' || f.startsWith('spec/'); }

/**
 * Commits exactly `files` on main (nothing else that is staged). -> {commit} | {commit:null, warning?}
 */
function commitPaths(root, cfg, files, message) {
  if (!files.length) return { commit: null };
  const main = mainBranch(cfg);
  if (U.currentBranch(root) !== main) {
    return { commit: null, warning: `${files.slice(0, 5).join(', ')} changed but the main checkout is not on ${main}, so nothing was committed` };
  }
  const env = identityEnv(root);
  const add = U.git(['add', '-A', '--', ...files], root, { env });
  if (!add.ok) return { commit: null, warning: `could not stage ${files.slice(0, 5).join(', ')}: ${U.clip((add.stderr || add.stdout).trim(), 300)}` };
  const c = U.git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '--only', '-m', message, '--', ...files], root, { env });
  if (!c.ok) return { commit: null, warning: `could not commit ${files.slice(0, 5).join(', ')}: ${U.clip((c.stderr || c.stdout).trim(), 300)}` };
  return { commit: U.headSha(root) };
}

/**
 * Names of the workflow runs in flight, judged exactly as `next` and `run status` judge them
 * (lib/wave.js: a run whose result is recorded is over; an open wave without a run counts).
 */
function runsInFlight(board, root) {
  return require('./wave').runsInFlight(board, root).map((r) => r.name);
}

/**
 * Stops every gate worker still marked running in .factory/gate/ (the worker and the tests it
 * started), so its folders can be deleted safely. -> keys stopped
 */
async function stopRunningGates(root) {
  const gate = require('./gate');
  const dir = path.join(root, '.factory', 'gate');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.status.json')); } catch { return []; }
  const stopped = [];
  for (const n of names) {
    const file = path.join(dir, n);
    const st = U.readJSON(file, null);
    if (!st || st.state !== 'running' || !Number.isInteger(st.pid)) continue;
    if (pidAlive(st.pid)) await gate.killTree(st.pid);
    try { U.writeJSON(file, { ...st, state: 'stopped', finished: U.nowISO() }); } catch { /* removed below */ }
    stopped.push(n.replace(/\.status\.json$/, ''));
  }
  return stopped;
}

// ---------------------------------------------------------------- worktrees

/** Adds a worktree at dir: detached at ref, or on a new branch from ref. Replaces a stale one. */
function addWorktree(root, dir, ref, branch = null) {
  removeWorktree(root, dir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const args = branch ? ['worktree', 'add', '-q', '-b', branch, dir, ref] : ['worktree', 'add', '-q', '--detach', dir, ref];
  U.gitOut(args, root);
}

/** Removes a worktree (registered or not) and prunes git's record of it. Never throws. */
function removeWorktree(root, dir) {
  // Claude Code locks the worktrees it makes for subagents: unlock first, so remove and prune work.
  U.git(['worktree', 'unlock', dir], root);
  if (fs.existsSync(dir)) U.git(['worktree', 'remove', '--force', '--force', dir], root);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  U.git(['worktree', 'prune'], root);
}

/** Registered worktrees: [{path, branch, head}] (the main checkout first). */
function listWorktrees(root) {
  const r = U.git(['worktree', 'list', '--porcelain'], root);
  if (!r.ok) return [];
  const out = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null, head: null }; out.push(cur); }
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return out;
}

/** Removes every worktree that has `branch` checked out (never the main checkout). -> paths removed */
function removeWorktreesOfBranch(root, branch) {
  const gone = [];
  for (const w of listWorktrees(root).slice(1)) {
    if (w.branch === branch) { removeWorktree(root, w.path); gone.push(w.path); }
  }
  return gone;
}

// ---------------------------------------------------------------- the suite

function runText(r) { return `${r.stdout || ''}\n${r.stderr || ''}`; }

/** Runs commands.setup in dir. -> {ok, step, exit, seconds, timed_out, text} (ok when not configured). */
async function runSetup(cfg, dir) {
  const r = await U.runConfigured(cfg.commands.setup, { cwd: dir, timeoutS: cfg.limits.command_timeout_s, key: 'commands.setup' });
  return { ok: r.ok, step: 'setup', exit: r.exit, seconds: r.seconds, timed_out: r.timedOut, text: r.skipped ? '' : runText(r) };
}

/** Runs commands.full in dir. -> {ok, step, exit, seconds, timed_out, text} */
async function runFull(cfg, dir) {
  const r = await U.runConfigured(cfg.commands.full, { cwd: dir, timeoutS: cfg.limits.full_timeout_s, key: 'commands.full' });
  return { ok: r.ok, step: 'full', exit: r.exit, seconds: r.seconds, timed_out: r.timedOut, text: runText(r) };
}

/** Setup (when needed) then the full suite. setupDone skips setup. -> the failing step or the full run. */
async function runSuite(cfg, dir, setupDone = false) {
  let setupS = 0;
  if (!setupDone) {
    const s = await runSetup(cfg, dir);
    if (!s.ok) return { ...s, setup_ok: false };
    setupS = s.seconds;
  }
  const f = await runFull(cfg, dir);
  return { ...f, setup_ok: true, seconds: Math.round((f.seconds + setupS) * 10) / 10 };
}

/** Problems with the configured setup/full commands for running the suite (empty when fine). */
function suiteProblems(cfg) {
  const problems = [];
  const full = cfg.commands.full;
  if (!full || (Array.isArray(full) && !full.length) || (typeof full === 'string' && !full.trim())) {
    problems.push('commands.full is not set: the plan must set the command that runs the whole test suite');
  } else {
    const s = U.checkCommandSafe(full, { key: 'commands.full' });
    if (!s.ok) problems.push(`commands.full is refused: ${s.why}`);
  }
  const st = U.checkCommandSafe(cfg.commands.setup || '', { key: 'commands.setup' });
  if (!st.ok) problems.push(`commands.setup is refused: ${st.why}`);
  return problems;
}

// A line shows a failure when, with file paths removed, it holds one of these words.
const FAIL_WORDS = /not ok|location:|✖|✗|\bFAIL|\bfail(?:ed|ing|ure|s)?\b|Error|\bpanic/i;

/**
 * Test files a suite's output names as failing: a known test file path that appears with a
 * line number (file:12, a stack frame or location) or on a line holding a failure word.
 * Paths are matched as whole path names (relative, or the end of an absolute path).
 */
function failingFiles(text, testFiles) {
  const hits = new Set();
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    if (!line.includes('/') && !testFiles.some((f) => line.includes(f))) continue;
    for (const f of testFiles) {
      if (hits.has(f)) continue;
      let idx = line.indexOf(f);
      while (idx !== -1) {
        const before = idx === 0 ? '' : line[idx - 1];
        const after = line.slice(idx + f.length);
        const boundary = (before === '' || /[\s/'"(\[:=,]/.test(before)) && !/^[A-Za-z0-9_\-/]/.test(after) && !/^\.[A-Za-z0-9]/.test(after);
        if (boundary) {
          const withLine = /^:\d+/.test(after);
          const rest = (line.slice(0, idx) + ' ' + after).replace(/\S*\/\S*/g, ' ');
          if (withLine || FAIL_WORDS.test(rest)) { hits.add(f); break; }
        }
        idx = line.indexOf(f, idx + 1);
      }
    }
  }
  return [...hits].sort();
}

// ---------------------------------------------------------------- queue

/** When a card was queued: its last passing round record, else its last update. */
function queuedAt(entry) {
  const recs = (entry.rounds || []).filter((r) => r && r.outcome === 'pass' && r.at);
  return (recs.length && recs[recs.length - 1].at) || entry.updated || '';
}

/** Queued card ids in queue order (oldest first, then id). */
function queueOrder(board) {
  return Object.entries(board.cards)
    .filter(([, e]) => e && e.status === 'queued')
    .map(([id, e]) => ({ id, at: String(queuedAt(e)) }))
    .sort((a, b) => a.at.localeCompare(b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((x) => x.id);
}

function needsMerged(card, board) {
  return (card.needs || []).every((n) => board.cards[n] && board.cards[n].status === 'merged');
}

/**
 * The cards of the next fresh train: queued cards in queue order whose needs are merged, up to
 * trains.max_cards, or max_cards_if_H when any picked card is H.
 */
function pickTrain(root, cfg, board) {
  const max = cfg.trains.max_cards;
  const maxH = Math.min(cfg.trains.max_cards_if_H, max);
  const picked = [];
  let hasH = false;
  for (const id of queueOrder(board)) {
    const card = loadCard(root, id);
    if (!card || !needsMerged(card, board)) continue;
    const isH = card.risk === 'H';
    const cap = hasH || isH ? maxH : max;
    if (picked.length + 1 > cap) {
      if (isH) continue; // an H card would shrink the train: it leads the next one
      break;
    }
    picked.push(id);
    hasH = hasH || isH;
  }
  return picked;
}

/** Estimated seconds of one setup + full run: the newest measured train run x 1.25 + 5 s. */
function estimateSuiteS(board) {
  const timed = Object.values(board.trains || {}).filter((t) => t && typeof t.suite_s === 'number' && t.suite_s >= 0);
  if (!timed.length) return DEFAULT_SUITE_S;
  timed.sort((a, b) => trainNum(a.id) - trainNum(b.id));
  return Math.ceil(timed[timed.length - 1].suite_s * 1.25 + 5);
}

// ---------------------------------------------------------------- train lock

function trainLockPath(root) { return path.join(root, '.factory', 'train.lock'); }

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** The live train run holding the lock: {pid, at} or null. */
function trainLockHolder(root) {
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(trainLockPath(root), 'utf8')); } catch { return null; }
  return rec && pidAlive(rec.pid) && rec.pid !== process.pid ? rec : null;
}

/** Takes the train lock (one train run at a time). -> token or null when a live run holds it. */
function takeTrainLock(root) {
  const file = trainLockPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = crypto.randomBytes(6).toString('hex');
  const body = JSON.stringify({ pid: process.pid, token, at: U.nowISO() });
  for (let i = 0; i < 3; i++) {
    try {
      fs.writeFileSync(file, body, { flag: 'wx' });
      return token;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (trainLockHolder(root)) return null;
      try { fs.unlinkSync(file); } catch { /* raced */ }
    }
  }
  return null;
}

function releaseTrainLock(root, token) {
  try {
    const rec = JSON.parse(fs.readFileSync(trainLockPath(root), 'utf8'));
    if (rec.token === token) fs.unlinkSync(trainLockPath(root));
  } catch { /* gone */ }
}

// ---------------------------------------------------------------- one train

function finding(scenario, { file = null, evidence = '', fix }) {
  return {
    source: 'train', severity: 'P1', file, line: null,
    scenario: U.clip(scenario, 400), evidence: U.tail(evidence, 30, 400), fix: U.clip(fix, 300),
  };
}

/** Marks a card culprit/conflict with a round record holding the finding (inside mutate). */
function sendBack(board, id, status, f, trainIdStr) {
  const e = board.cards[id];
  const round = e && Number.isInteger(e.round) ? e.round : 0;
  const entry = setCardStatus(board, id, status, { train: null, why: U.clip(`${trainIdStr}: ${f.scenario}`, 600) });
  entry.rounds.push({ round, sha: entry.sha || null, gate_ok: true, outcome: status, blocking: [f], asked_again: [], at: U.nowISO() });
}

/** Files a commit changed (against its first parent). */
function commitFiles(dir, sha) {
  const r = U.git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--no-renames', '-z', '--root', sha], dir);
  return r.ok ? r.stdout.split('\0').filter(Boolean) : [];
}

/** Test files in a checkout: tracked files matching test_globs or naming a card's tests. */
function testFilesIn(dir, cfg, extra) {
  const r = U.git(['ls-files', '-z'], dir);
  if (!r.ok) return [];
  const known = new Set(extra || []);
  return r.stdout.split('\0').filter(Boolean).filter((f) => known.has(f) || U.matchAny(cfg.test_globs, f));
}

function writeTrainFiles(root, rec, logParts) {
  try {
    U.writeJSON(statePath(root, 'trains', `${rec.id}.json`), rec);
    const text = logParts.join('\n') + '\n';
    U.writeFileAtomic(statePath(root, 'trains', `${rec.id}.log`), U.tail(text, LOG_LINES * 4, 200000) + '\n');
  } catch { /* the board holds the record; the files are for people */ }
}

/** Pushes main when config.git.push. -> null (not configured) or {ok, detail?} */
function pushMain(root, cfg) {
  if (!cfg.git || cfg.git.push !== true) return null;
  const main = mainBranch(cfg);
  const r = U.git(['push', '-q', cfg.git.remote || 'origin', `refs/heads/${main}:refs/heads/${main}`], root, { timeoutS: 120 });
  return r.ok ? { ok: true } : { ok: false, detail: U.tail(r.stderr || r.stdout, 3, 300) };
}

/** The key of a card set (order does not matter). */
function setKey(ids) { return [...ids].sort().join(','); }

/** Counts one red run of a card set on the board (the newest 50 sets are kept). */
function countRed(board, ids) {
  if (!U.isPlainObject(board.train_red)) board.train_red = {};
  const k = setKey(ids);
  board.train_red[k] = (board.train_red[k] || 0) + 1;
  const keys = Object.keys(board.train_red);
  for (const old of keys.slice(0, Math.max(0, keys.length - 50))) delete board.train_red[old];
}

/** Puts groups at the front of board.train_pending (they run before any fresh train). */
function pushPending(board, groups) {
  const cur = Array.isArray(board.train_pending) ? board.train_pending : [];
  const add = groups.filter((g) => Array.isArray(g) && g.length);
  const keys = new Set(add.map(setKey));
  board.train_pending = [...add, ...cur.filter((g) => Array.isArray(g) && !keys.has(setKey(g)))];
}

/**
 * Runs one train over `group` (queued ids, in order). opts: {deadline (ms), priorRed (red runs
 * this exact set had before)}. -> {summary, retrain:[[ids]], ranTests, aborted, stop}
 */
async function runOneTrain(ctx, group, opts) {
  const { root, cfg } = ctx;
  const main = mainBranch(cfg);
  const base = U.headSha(root, main);
  if (!base) throw new Error(`branch ${main} does not resolve`);
  let id = null;
  const started = Date.now();
  await mutate(root, (board) => {
    board.counters.train = (board.counters.train || 0) + 1;
    id = trainId(board.counters.train);
    for (const c of group) setCardStatus(board, c, 'training', { train: id });
    board.trains[id] = {
      id, base, head: null, tree: null, cards: group.slice(), result: 'running', merged: [], culprits: [], conflicts: [],
      flake: false, suite_s: null, seconds: null, started: U.nowISO(), ended: null, reverted: null,
    };
    return { ev: 'train-start', train: id, cards: group, base };
  });
  const dir = path.join(root, '.factory', 'train', id);
  const branch = `train/${id}`;
  const summary = { id, cards: group.slice(), result: null, merged: [], culprits: [], conflicts: [] };
  const logParts = [`train ${id} base ${base} cards ${group.join(' ')}`];
  const out = { summary, retrain: [], ranTests: false, aborted: false, stop: null };
  const rec = {};
  const backToQueue = async (ids, why, { pending = false, red = false } = {}) => {
    await mutate(root, (board) => {
      for (const c of ids) if (board.cards[c] && board.cards[c].status === 'training') setCardStatus(board, c, 'queued', { train: null });
      if (pending) pushPending(board, [ids]);
      if (red) countRed(board, ids);
      return { ev: 'train-requeue', train: id, cards: ids, why };
    });
  };

  try {
    if (U.branchExists(root, branch)) U.git(['branch', '-D', branch], root);
    addWorktree(root, dir, base, branch);
    const env = identityEnv(dir);
    const board0 = loadBoard(root);

    // 1. Squash each card onto the train, one commit per card.
    const commits = {};
    const inTrain = [];
    const conflicts = [];
    const broken = [];
    for (const cid of group) {
      const e = board0.cards[cid] || {};
      const card = loadCard(root, cid) || { title: cid };
      const round = Number.isInteger(e.round) ? e.round : 0;
      if (!e.sha || !U.headSha(dir, e.sha)) { broken.push({ id: cid, sha: e.sha || null }); continue; }
      const m = U.git(['merge', '--squash', e.sha], dir, { env });
      if (!m.ok) {
        const files = U.git(['diff', '--name-only', '--diff-filter=U'], dir).stdout.split('\n').filter(Boolean);
        U.git(['reset', '--hard', '-q', 'HEAD'], dir);
        U.git(['clean', '-fdq'], dir);
        conflicts.push({ id: cid, files, detail: U.tail(m.stdout + '\n' + m.stderr, 6, 400) });
        logParts.push(`conflict ${cid}: ${files.join(' ') || U.tail(m.stderr, 2, 200)}`);
        continue;
      }
      const msg = `Card ${cid} (round ${round}): ${String(card.title || cid).replace(/\s+/g, ' ')}\n\nCard: ${cid}\nRound: ${round}\n`;
      const c = U.git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '--no-verify', '-F', '-'], dir, { input: msg, env });
      if (!c.ok) throw new Error(`git commit failed on the train for ${cid}: ${U.tail(c.stderr || c.stdout, 4, 400)}`);
      commits[cid] = U.headSha(dir);
      inTrain.push(cid);
    }
    if (conflicts.length || broken.length) {
      await mutate(root, (board) => {
        const evs = [];
        for (const k of conflicts) {
          sendBack(board, k.id, 'conflict', finding(
            `card/${k.id} does not merge cleanly onto main plus the cards ahead of it in train ${id}${k.files.length ? `; conflicting files: ${k.files.join(', ')}` : ''}`,
            { file: k.files[0] || null, evidence: k.detail, fix: `merge main into card/${k.id} (node factory/fac.js sync ${k.id}), resolve the conflicts, then check and commit again` },
          ), id);
          evs.push({ ev: 'card-conflict', card: k.id, train: id, files: k.files.slice(0, 10) });
        }
        for (const b of broken) {
          sendBack(board, b.id, 'culprit', finding(`the queued commit ${b.sha || '(none)'} is not in the repository`, {
            fix: 'build the card again and let the gate queue a commit that exists',
          }), id);
          evs.push({ ev: 'card-culprit', card: b.id, train: id, why: 'queued sha missing' });
        }
        return evs;
      });
      summary.conflicts = conflicts.map((k) => k.id);
      summary.culprits.push(...broken.map((b) => b.id));
    }
    if (!inTrain.length) {
      summary.result = 'empty';
      return out;
    }
    const head = U.headSha(dir);
    rec.head = head;
    rec.tree = U.gitOut(['rev-parse', `${head}^{tree}`], dir);

    // 2. Setup and the full suite; one re-run when red (a flake when it then passes).
    out.ranTests = true;
    const run1 = await runSuite(cfg, dir, false);
    rec.suite_s = run1.seconds;
    logParts.push(`run 1 (${run1.step}) exit ${run1.exit} in ${run1.seconds}s`, U.tail(run1.text, LOG_LINES, 60000));
    let green = run1.ok;
    let last = run1;
    const priorRed = Number(opts.priorRed) || 0;
    if (green && priorRed) rec.flake = true; // red in an earlier call, green now
    if (!green && priorRed) logParts.push(`this card set was red ${priorRed} time(s) before: no re-run`);
    if (!green && !priorRed) {
      const leftS = (opts.deadline - Date.now()) / 1000;
      if (leftS < Math.ceil(run1.seconds * 1.25 + 5)) {
        // The red run counts: the next call takes this same set first and skips the re-run.
        await backToQueue(inTrain, 'budget ended before the re-run', { pending: true, red: true });
        summary.result = 'aborted';
        out.aborted = true;
        return out;
      }
      const run2 = await runSuite(cfg, dir, run1.setup_ok);
      logParts.push(`run 2 (${run2.step}) exit ${run2.exit} in ${run2.seconds}s`, U.tail(run2.text, LOG_LINES, 60000));
      last = run2;
      if (run2.ok) { green = true; rec.flake = true; }
    }

    if (green) {
      // 3. Merge: main must still be where the train was cut, and the checkout clean.
      const dirty = dirtyFiles(root).filter((f) => !isSpecFile(f));
      const why = U.headSha(root, main) !== base ? `main moved while train ${id} ran; nothing merged`
        : U.currentBranch(root) !== main ? `the main checkout is no longer on ${main}; nothing merged`
          : dirty.length ? `the main checkout has uncommitted changes (${dirty.slice(0, 5).join(', ')}); nothing merged` : null;
      if (why) {
        await backToQueue(inTrain, why);
        summary.result = 'stopped';
        out.stop = why;
        return out;
      }
      const ff = U.git(['merge', '--ff-only', '-q', branch], root);
      if (!ff.ok) {
        const msg = `git merge --ff-only ${branch} failed: ${U.tail(ff.stderr || ff.stdout, 3, 300)}`;
        await backToQueue(inTrain, msg);
        summary.result = 'stopped';
        out.stop = msg;
        return out;
      }
      const mainTree = U.gitOut(['rev-parse', `${main}^{tree}`], root);
      const treeOk = mainTree === rec.tree;
      const push = treeOk ? pushMain(root, cfg) : null;
      await mutate(root, (board) => {
        const evs = [];
        for (const c of inTrain) {
          setCardStatus(board, c, 'merged', { train: id, merged_at: U.nowISO(), why: null });
          evs.push({ ev: 'card-merged', card: c, train: id });
        }
        const n = inTrain.length;
        board.counters.merged = (board.counters.merged || 0) + n;
        board.counters.merged_since_canary = (board.counters.merged_since_canary || 0) + n;
        board.counters.merged_since_recheck = (board.counters.merged_since_recheck || 0) + n;
        if (rec.flake) evs.push({ ev: 'flake', train: id, cards: inTrain });
        if (!treeOk) {
          evs.push(raiseAlarm(board, 'A-TREE', `after merging train ${id}, main's tree ${mainTree.slice(0, 8)} differs from the train head's tree ${rec.tree.slice(0, 8)}. Nothing else merges until a person checks main and closes the alarm.`));
        }
        if (push && !push.ok) evs.push({ ev: 'push-failed', train: id, detail: push.detail });
        if (U.isPlainObject(board.train_red)) delete board.train_red[setKey(inTrain)];
        evs.push({ ev: 'train-green', train: id, merged: inTrain, flake: !!rec.flake, head: rec.head });
        return evs;
      });
      summary.result = 'green';
      summary.merged = inTrain.slice();
      if (rec.flake) summary.flake = true;
      if (push) summary.push = push;
      if (!treeOk) { summary.tree_ok = false; out.stop = `A-TREE: main's tree differs from train ${id}'s head tree`; }
      return out;
    }

    // 4. Red twice: attribution by failing test file, else bisection.
    const cardTests = [];
    for (const c of inTrain) cardTests.push(...((loadCard(root, c) || {}).tests || []));
    const failing = failingFiles(last.text, testFilesIn(dir, cfg, cardTests));
    const suspects = inTrain.filter((c) => commitFiles(dir, commits[c]).some((f) => failing.includes(f)));
    let culprits = [];
    if (inTrain.length === 1) culprits = inTrain.slice();
    else if (suspects.length === 1) {
      culprits = suspects;
      out.retrain.push(inTrain.filter((c) => c !== suspects[0]));
    } else {
      const half = Math.ceil(inTrain.length / 2);
      out.retrain.push(inTrain.slice(0, half), inTrain.slice(half));
    }
    const where = last.step === 'setup' ? 'setup failed' : priorRed && last === run1 ? 'the full test suite failed again (it was red before)' : 'the full test suite failed twice';
    await mutate(root, (board) => {
      const evs = [];
      for (const c of culprits) {
        const mine = failing.filter((f) => commitFiles(dir, commits[c]).includes(f));
        sendBack(board, c, 'culprit', finding(
          `In train ${id} ${where} with this card on top of main${failing.length ? `; failing test files: ${failing.join(', ')}` : ''}.`,
          { file: mine[0] || failing[0] || null, evidence: last.text, fix: 'make the full suite pass with this card on top of current main (node factory/fac.js test --full), then check and commit' },
        ), id);
        evs.push({ ev: 'card-culprit', card: c, train: id, failing: failing.slice(0, 10) });
      }
      for (const c of inTrain) {
        if (!culprits.includes(c) && board.cards[c] && board.cards[c].status === 'training') setCardStatus(board, c, 'queued', { train: null });
      }
      countRed(board, inTrain);
      pushPending(board, out.retrain);
      evs.push({
        ev: 'train-red', train: id, cards: inTrain, failing: failing.slice(0, 10), suspects,
        culprits, retrain: out.retrain, step: last.step,
      });
      return evs;
    });
    summary.result = 'red';
    summary.culprits.push(...culprits);
    summary.failing = failing;
    if (out.retrain.length) summary.retrain = out.retrain;
    return out;
  } catch (e) {
    // A tool failure: no card may stay in training.
    await backToQueue(group, `train ${id} failed: ${U.clip(e.message, 200)}`, { pending: opts.fromPending === true }).catch(() => {});
    summary.result = 'stopped';
    out.stop = `train ${id} failed: ${U.clip(e.message, 600)}`;
    return out;
  } finally {
    removeWorktree(root, dir);
    if (U.branchExists(root, branch)) U.git(['branch', '-D', '-q', branch], root);
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    let finalRec = null;
    await mutate(root, (board) => {
      const t = board.trains[id];
      if (!t) return false;
      Object.assign(t, {
        head: rec.head || null, tree: rec.tree || null, result: summary.result || 'stopped', merged: summary.merged,
        culprits: summary.culprits, conflicts: summary.conflicts, flake: !!rec.flake,
        suite_s: typeof rec.suite_s === 'number' ? rec.suite_s : null, seconds, ended: U.nowISO(),
        ...(summary.failing ? { failing: summary.failing } : {}), ...(out.retrain.length ? { retrain: out.retrain } : {}),
      });
      finalRec = { ...t };
      return true;
    }).catch(() => {});
    if (finalRec) writeTrainFiles(root, finalRec, logParts);
  }
}

// ---------------------------------------------------------------- train run

/**
 * Checks before a train run (also run by next before it says train).
 * -> {problems, spec_files (owner edits to SPEC.md / spec/** that train run commits first), dirty}
 */
function trainPreflight(root, cfg, board) {
  const main = mainBranch(cfg);
  const problems = [];
  if (U.currentBranch(root) !== main) problems.push(`the main checkout must be on ${main} (it is on ${U.currentBranch(root) || 'a detached HEAD'})`);
  const all = dirtyFiles(root);
  const dirty = all.filter((f) => !isSpecFile(f));
  if (dirty.length) {
    problems.push(`main has uncommitted changes: ${dirty.slice(0, 10).join(', ')}${dirty.length > 10 ? ` and ${dirty.length - 10} more` : ''}: commit or remove them first (git status)`);
  }
  problems.push(...suiteProblems(cfg));
  const open = TRAIN_BLOCKING_ALARMS.filter((a) => board.alarms[a] && board.alarms[a].open);
  if (open.length) problems.push(`stop alarm open (${open.join(', ')}): nothing merges until it is closed`);
  return { problems, spec_files: problems.length ? [] : all.filter(isSpecFile), dirty };
}

/** Puts cards left in `training` by a crashed run back in the queue and removes old train worktrees. */
async function recoverStale(root) {
  const dirRoot = path.join(root, '.factory', 'train');
  let names = [];
  try { names = fs.readdirSync(dirRoot); } catch { /* none */ }
  for (const n of names) if (/^T\d+$/.test(n)) removeWorktree(root, path.join(dirRoot, n));
  let back = [];
  await mutate(root, (board) => {
    back = Object.entries(board.cards).filter(([, e]) => e && e.status === 'training').map(([id]) => id);
    const running = Object.values(board.trains).filter((t) => t && t.result === 'running');
    if (!back.length && !running.length) return false;
    for (const id of back) setCardStatus(board, id, 'queued', { train: null });
    for (const t of running) { t.result = 'stopped'; t.ended = U.nowISO(); }
    return { ev: 'train-recover', cards: back, trains: running.map((t) => t.id) };
  });
  return back;
}

async function cmdTrainRun(argv, ctx) {
  const { root, cfg } = ctx;
  const budgetS = U.flagInt(ctx.flags, 'budget', 500);
  if (budgetS < 1) U.usage('--budget must be at least 1 (seconds)');
  const deadline = Date.now() + budgetS * 1000;
  const main = mainBranch(cfg);
  const pre = trainPreflight(root, cfg, loadBoard(root));
  if (pre.problems.length) return { ok: false, more: false, trains: [], main: U.headSha(root, main), problems: pre.problems };
  const token = takeTrainLock(root);
  if (!token) {
    const h = trainLockHolder(root);
    return { ok: false, more: false, trains: [], main: U.headSha(root, main), problems: [`another train run is going (pid ${h ? h.pid : '?'}, since ${h ? h.at : '?'})`] };
  }
  const trains = [];
  const problems = [];
  let more = false;
  let specCommit = null;
  try {
    // The owner's edits to SPEC.md and spec/** are committed first, so main is clean.
    if (pre.spec_files.length) {
      const c = commitPaths(root, cfg, pre.spec_files, 'spec: owner edits');
      if (!c.commit) return { ok: false, more: false, trains: [], main: U.headSha(root, main), problems: [c.warning || 'could not commit the spec edits'] };
      specCommit = { commit: c.commit, files: pre.spec_files.slice(0, 20) };
      await mutate(root, () => ({ ev: 'spec-commit', commit: c.commit, files: pre.spec_files.slice(0, 20) }));
    }
    const recovered = await recoverStale(root);
    if (recovered.length) problems.push(`put back in the queue after an interrupted train: ${recovered.join(', ')}`);
    let ranTests = false;
    for (;;) {
      const board = loadBoard(root);
      const pend = (Array.isArray(board.train_pending) ? board.train_pending : []).filter((g) => Array.isArray(g));
      const fromPending = pend.length > 0;
      let group = fromPending ? pend[0] : pickTrain(root, cfg, board);
      group = group.filter((c) => board.cards[c] && board.cards[c].status === 'queued');
      if (fromPending && !group.length) {
        await mutate(root, (b) => { b.train_pending = (b.train_pending || []).slice(1); return true; });
        continue;
      }
      if (!group.length) break;
      // Never start a test run that cannot finish inside the budget (the first one always runs,
      // so every call makes progress). Waiting re-test groups stay on the board.
      const leftS = (deadline - Date.now()) / 1000;
      if (ranTests && leftS < estimateSuiteS(board)) { more = true; break; }
      if (fromPending) await mutate(root, (b) => { b.train_pending = (b.train_pending || []).slice(1); return true; });
      const priorRed = (U.isPlainObject(board.train_red) && board.train_red[setKey(group)]) || 0;
      const r = await runOneTrain(ctx, group, { deadline, priorRed, fromPending });
      trains.push(r.summary);
      if (r.ranTests) ranTests = true;
      if (r.stop) { problems.push(r.stop); break; }
      if (r.aborted) { more = true; break; }
    }
    const stopped = trains.some((t) => t.result === 'stopped' || t.tree_ok === false);
    if (stopped) more = false;
    else if (more) {
      const board = loadBoard(root);
      more = queueOrder(board).some((id) => { const c = loadCard(root, id); return c && needsMerged(c, board); });
    }
    return {
      ok: !stopped, more, trains: trains.map(compactTrain), main: U.headSha(root, main),
      ...(specCommit ? { spec_commit: specCommit } : {}),
      ...(problems.length ? { problems } : {}),
    };
  } finally {
    releaseTrainLock(root, token);
  }
}

function compactTrain(s) {
  const t = { id: s.id, cards: s.cards, result: s.result, merged: s.merged, culprits: s.culprits, conflicts: s.conflicts };
  if (s.flake) t.flake = true;
  if (s.failing && s.failing.length) t.failing = s.failing.slice(0, 10);
  if (s.retrain) t.retrain = s.retrain;
  if (s.push) t.push = s.push;
  if (s.tree_ok === false) t.tree_ok = false;
  return t;
}

// ---------------------------------------------------------------- main check

/** The newest merged train not yet reverted, or null. */
function newestMergedTrain(board) {
  const list = Object.values(board.trains || {})
    .filter((t) => t && t.result === 'green' && Array.isArray(t.merged) && t.merged.length && !t.reverted && t.head && t.base)
    .sort((a, b) => trainNum(b.id) - trainNum(a.id));
  return list[0] || null;
}

/**
 * Reverts the newest merged train with one commit whose tree equals that train's base tree;
 * its cards go back to culprit; raises A-MAINRED. -> {train, sha, cards} or null (not reverted).
 */
async function revertNewestTrain(ctx, redSha, text) {
  const { root, cfg } = ctx;
  const main = mainBranch(cfg);
  const board = loadBoard(root);
  const t = newestMergedTrain(board);
  let why = null;
  let reverted = null;
  if (!t) why = 'no merged train to revert';
  else if (t.head !== redSha) why = `main (${redSha.slice(0, 8)}) is not the head of the newest train ${t.id}; not reverted`;
  else if (U.currentBranch(root) !== main || !U.isClean(root)) why = `the main checkout is not clean on ${main}; train ${t.id} not reverted`;
  if (!why) {
    const baseTree = U.gitOut(['rev-parse', `${t.base}^{tree}`], root);
    const msg = `Revert train ${t.id} (${t.merged.join(', ')}): main was red twice\n\nTrain: ${t.id}\nCards: ${t.merged.join(', ')}\n`;
    const sha = U.gitOut(['commit-tree', baseTree, '-p', redSha], root, { input: msg, env: identityEnv(root) });
    const ff = U.git(['merge', '--ff-only', '-q', sha], root);
    if (!ff.ok) why = `could not move main to the revert commit: ${U.tail(ff.stderr, 2, 200)}`;
    else if (U.gitOut(['rev-parse', `${main}^{tree}`], root) !== baseTree) why = `the revert of ${t.id} does not match its base tree`;
    else reverted = { train: t.id, sha, cards: t.merged.slice() };
  }
  const push = reverted ? pushMain(root, cfg) : null;
  await mutate(root, (b) => {
    const evs = [];
    if (reverted) {
      const f = finding(`main was red twice after train ${reverted.train} merged; the train was reverted`, {
        evidence: text, fix: 'make the full suite pass with this card on top of current main, then check and commit',
      });
      for (const c of reverted.cards) {
        if (b.cards[c] && b.cards[c].status === 'merged') sendBack(b, c, 'culprit', f, reverted.train);
      }
      b.counters.merged = Math.max(0, (b.counters.merged || 0) - reverted.cards.length);
      if (b.trains[reverted.train]) b.trains[reverted.train].reverted = reverted.sha;
      evs.push({ ev: 'train-revert', train: reverted.train, sha: reverted.sha, cards: reverted.cards });
    }
    evs.push(raiseAlarm(b, 'A-MAINRED', reverted
      ? `the full suite was red twice on main ${redSha.slice(0, 8)}; reverted train ${reverted.train} (${reverted.cards.join(', ')}), its cards go back to build`
      : `the full suite was red twice on main ${redSha.slice(0, 8)}: ${why}`));
    if (push && !push.ok) evs.push({ ev: 'push-failed', detail: push.detail });
    return evs;
  });
  return reverted ? { ...reverted, ...(push ? { push } : {}) } : { train: null, why };
}

/**
 * The full suite twice at main's head in a temp worktree. Red twice: revert the newest train
 * (when opts.revert) and raise A-MAINRED. -> {ok, green, runs, main, flaky, reverted?, alarm?, problems?}
 */
async function mainCheck(ctx, { revert = true } = {}) {
  const { root, cfg } = ctx;
  const main = mainBranch(cfg);
  const sha = U.headSha(root, main);
  if (!sha) return { ok: false, green: false, runs: [], main: null, problems: [`branch ${main} does not resolve`] };
  const probs = suiteProblems(cfg);
  if (probs.length) return { ok: false, green: false, runs: [], main: sha, problems: probs };
  const dir = path.join(root, '.factory', 'train', `main-check-${sha.slice(0, 8)}-${process.pid}`);
  const runs = [];
  let lastText = '';
  try {
    addWorktree(root, dir, sha, null);
    let setupOk = false;
    for (let i = 0; i < 2; i++) {
      const r = await runSuite(cfg, dir, setupOk);
      if (r.setup_ok) setupOk = true;
      runs.push({ ok: r.ok, step: r.step, exit: r.exit, seconds: r.seconds, timed_out: r.timed_out });
      if (!r.ok) lastText = r.text;
    }
  } finally {
    removeWorktree(root, dir);
  }
  const green = runs.every((r) => r.ok);
  const redTwice = runs.every((r) => !r.ok);
  const result = { ok: green, green, runs, main: sha, flaky: !green && !redTwice };
  if (!green) result.tail = U.tail(lastText, 20, 1200);
  if (redTwice && revert) {
    result.alarm = 'A-MAINRED';
    result.reverted = await revertNewestTrain(ctx, sha, lastText);
    result.main_after = U.headSha(root, main);
  } else {
    await mutate(root, () => ({ ev: 'main-check', main: sha, green, flaky: result.flaky }));
  }
  return result;
}

// ---------------------------------------------------------------- worktrees clean

async function cmdWorktreesClean(argv, ctx) {
  const { root } = ctx;
  const force = ctx.flags.force === true;
  const owner = typeof ctx.flags.owner === 'string' ? ctx.flags.owner.trim() : '';
  if (force && !owner) {
    return { ok: false, removed: [], problems: ['--force needs --owner "<the human\'s own words>": only the owner may remove worktrees that may be in use'] };
  }
  const board = loadBoard(root);
  const flight = runsInFlight(board, root);
  const holder = trainLockHolder(root);
  if (!force && (flight.length || holder)) {
    const why = flight.length ? `a workflow run is in flight (${flight.join(', ')})` : `a train run is going (pid ${holder.pid})`;
    return { ok: false, removed: [], problems: [`${why}: its worktrees are in use. Wait for it to end (the owner may force it: --force --owner "<their words>")`] };
  }
  // A gate worker still running (only with --force, or one left behind by a lost run) is
  // stopped before its folders go, so no test process keeps writing into a deleted folder.
  const gatesStopped = await stopRunningGates(root);
  const zones = ['.factory/gate', '.factory/train', '.claude/worktrees'].map((z) => real(path.join(root, z)) + path.sep);
  const removed = [];
  for (const w of listWorktrees(root).slice(1)) {
    const p = real(w.path) + path.sep;
    if (zones.some((z) => p.startsWith(z))) {
      removeWorktree(root, w.path);
      removed.push(relPath(root, real(w.path)) || w.path);
    }
  }
  // Leftover folders in the factory's own temp areas (not .claude/worktrees: only registered ones go).
  for (const z of ['.factory/gate', '.factory/train']) {
    const d = path.join(root, z);
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      const p = path.join(d, n);
      try { fs.rmSync(p, { recursive: true, force: true }); } catch { continue; }
      const r = relPath(root, p);
      if (!removed.includes(r)) removed.push(r);
    }
  }
  U.git(['worktree', 'prune'], root);
  if (removed.length || gatesStopped.length || force) {
    await mutate(root, () => ({ ev: 'worktrees-clean', removed: removed.length, gates_stopped: gatesStopped, force, ...(force ? { owner: U.clip(owner, 300) } : {}) }));
  }
  return { ok: true, removed, pruned: true, ...(gatesStopped.length ? { gates_stopped: gatesStopped } : {}) };
}

const commands = {
  'train run': cmdTrainRun,
  'main check': async (argv, ctx) => mainCheck(ctx, { revert: true }),
  'worktrees clean': cmdWorktreesClean,
};

const help = {
  'train run': 'train run [--budget 500]',
  'main check': 'main check',
  'worktrees clean': 'worktrees clean [--force --owner "<the human\'s words>"]',
};

module.exports = {
  TRAIN_BLOCKING_ALARMS, mainBranch, trainId, identityEnv, raiseAlarm, clearRunsOfKind, runsInFlight, dirtyFiles, isSpecFile,
  commitPaths, trainPreflight, trainLockHolder, setKey,
  addWorktree, removeWorktree, listWorktrees, removeWorktreesOfBranch, runSetup, runFull, runSuite, suiteProblems,
  failingFiles, queueOrder, pickTrain, estimateSuiteS, mainCheck, revertNewestTrain, newestMergedTrain,
  commands, help,
};
