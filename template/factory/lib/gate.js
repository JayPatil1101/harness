'use strict';
// The gate (blueprint 4.5), run by script on a clean temporary worktree.
//
// `gate <id> --round <r> --sha <S> [--claims <file>] [--attacks <branch> [--expect <f1,f2>]] [--wait <s>]`
// `gate <id> --sha <S> --stop`
//
// Re-entrant: the first call starts a detached worker (`node fac.js gate-worker ...`, its own
// process group) and records it in .factory/gate/<key>.status.json, key = <id>-<sha8>[-atk].
// Every call waits up to --wait seconds (default limits.gate_wait_s) and prints the evidence,
// or {running:true, ok:null}. A call for the same card, sha and mode attaches to the running
// worker; a finished result prints at once. --stop kills the worker and everything it started,
// removes its temporary worktrees and marks it stopped (both modes of that card and sha).
//
// The worker checks out the sha with `git worktree add --detach .factory/gate/<key>`, runs
// setup and the steps, ALWAYS removes the worktree(s), writes
// factory/state/evidence/<id>/r<round>-<sha8>[.attacks].json, updates the card's round record
// (normal mode) and appends the ledger.
//
// Normal steps: 1 branch, 2 scope, 3 size, 4 trailers, 5 secrets, 6 deps, 7 tests-exist,
// (setup), 8 card-tests, 9 lint / typecheck when configured, 10 full, 11 claims, 12 fails-on-main.
// fails-on-main runs, on main's tree, every card test the card added or changed plus every new
// test-named file under test_globs (new helper files under test_globs are copied too, not run);
// each must fail there. A card test left unchanged from main fails the step. A new test file
// may skip the run only with a `regression-guard:` line comment in its first 10 lines AND a card
// that allows it (reason lesson or recard, or "regression-guard" in its notes); such files are
// listed in the evidence as regression_guard and become review items RG1..n. Once a plan is
// saved, an empty commands.test_files fails card-tests and fails-on-main.
// Attack mode: the test files the attack branch added (and those of every other atk/<id>-r<n>
// branch of the card) are checked out at the card's sha and run one by one:
// attacks:[{file, branch, passes, exit}]; ok when the named branch adds at least one test file,
// every file in --expect was among them, and every attack test passes.
//
// The --claims file must sit inside factory/state/inbox/; it is copied when the worker starts and
// deleted from the inbox once the gate passes (kept when it fails).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const {
  git, gitOut, headSha, mergeBase, branchExists, existsAt, fileAt, diffNames, addedLines, numstat,
  normPath, readJSON, writeJSON, withLock, nowISO, clip, tail, sleep, usage, flagInt, run, runSync,
  runConfigured, splitCommand, isPlainObject, inboxPath, removeInbox,
} = require('./util');
const { loadCard, normalizeCard, ID_RE } = require('./cards');
const { mutate, statePath, appendLedger } = require('./state');
const {
  mainName, isKeyFile, scanSecrets, isTestFile, isSet, scopeProblems, sizeVerdict, trailersOf, ensureSetup, depName,
  planSaved,
} = require('./build');
const { sha8, resolveSha } = require('./verdict');

const FAC = path.resolve(__dirname, '..', 'fac.js');
const MAX_WAIT_S = 540;
const POLL_MS = 200;
const OUTPUT_BUDGET = 3800;

// ---------------------------------------------------------------- paths

function gateDir(root) { return path.join(root, '.factory', 'gate'); }
function gateKey(id, sha, mode) { return `${id}-${sha8(sha)}${mode === 'attack' ? '-atk' : ''}`; }
function statusPath(root, key) { return path.join(gateDir(root), `${key}.status.json`); }
function logPath(root, key) { return path.join(gateDir(root), `${key}.log`); }
function claimsCopyPath(root, key) { return path.join(gateDir(root), `${key}.claims.json`); }
function worktreePath(root, key) { return path.join(gateDir(root), key); }
function baseWorktreePath(root, key) { return path.join(gateDir(root), `${key}-main`); }

/** Path of a gate evidence file (attack mode adds .attacks). */
function evidencePath(root, id, round, sha, mode) {
  return statePath(root, 'evidence', id, `r${round}-${sha8(sha)}${mode === 'attack' ? '.attacks' : ''}.json`);
}

function rel(root, p) { return path.relative(root, p).split(path.sep).join('/'); }

function readStatus(root, key) { return readJSON(statusPath(root, key), null); }
function writeStatus(root, key, st) { writeJSON(statusPath(root, key), st); }

// ---------------------------------------------------------------- processes

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Every descendant pid of pid, from the process table (`ps -A -o pid=,ppid=`). */
function descendants(pid) {
  const r = runSync('ps', ['-A', '-o', 'pid=,ppid=']);
  if (r.exit !== 0) return [];
  const kids = new Map();
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const [c, p] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(c);
  }
  const out = [];
  const todo = [...(kids.get(pid) || [])];
  while (todo.length) {
    const c = todo.shift();
    if (out.includes(c)) continue;
    out.push(c);
    todo.push(...(kids.get(c) || []));
  }
  return out;
}

function signalAll(pids, sig) {
  for (const p of pids) {
    try { process.kill(-p, sig); } catch { /* not a group leader or gone */ }
    try { process.kill(p, sig); } catch { /* gone */ }
  }
}

/**
 * Kills pid and everything it started (test runs live in their own process groups, so the
 * process table is walked too): SIGTERM, then SIGKILL after up to 2 s.
 */
async function killTree(pid) {
  const all = [pid, ...descendants(pid)];
  signalAll(all, 'SIGTERM');
  const until = Date.now() + 2000;
  while (Date.now() < until && all.some(pidAlive)) await sleep(100);
  const left = all.filter(pidAlive);
  if (left.length) signalAll(left, 'SIGKILL');
}

// ---------------------------------------------------------------- worktrees

/** Removes a temporary worktree (registered or a leftover folder) and prunes git's record. */
function removeWorktree(root, dir) {
  if (fs.existsSync(dir)) {
    const r = git(['worktree', 'remove', '--force', '--force', dir], root);
    if (!r.ok || fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
  git(['worktree', 'prune'], root);
}

/** Adds a detached worktree at sha (removing a leftover first). */
function addWorktree(root, dir, sha) {
  removeWorktree(root, dir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const r = git(['worktree', 'add', '--detach', '-q', dir, sha], root);
  if (!r.ok) throw new Error(`git worktree add ${rel(root, dir)} ${sha8(sha)} failed: ${tail(r.stderr, 3, 400)}`);
}

// ---------------------------------------------------------------- dependency manifests

const MANIFEST_RE = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile)$/;

function pyName(spec) {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec);
  return m ? m[1].toLowerCase().replace(/[_.]+/g, '-') : null;
}

/** Dependency names declared in a manifest's text -> Set, or null when it cannot be read. */
function parseDeps(file, text) {
  const base = path.posix.basename(file);
  const names = new Set();
  if (text === null || text === undefined) return names;
  if (base === 'package.json') {
    let j;
    try { j = JSON.parse(text); } catch { return null; }
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      if (isPlainObject(j && j[k])) Object.keys(j[k]).forEach((n) => names.add(n.toLowerCase()));
    }
    return names;
  }
  if (/^requirements.*\.txt$/.test(base)) {
    for (const line of text.split('\n')) {
      const s = line.replace(/#.*/, '').trim();
      if (!s || s.startsWith('-')) continue;
      const n = pyName(s);
      if (n) names.add(n);
    }
    return names;
  }
  if (base === 'go.mod') {
    let inBlock = false;
    for (const line of text.split('\n')) {
      const s = line.replace(/\/\/.*/, '').trim();
      if (/^require\s*\($/.test(s)) { inBlock = true; continue; }
      if (inBlock && s === ')') { inBlock = false; continue; }
      const m = inBlock ? /^(\S+)\s+\S+/.exec(s) : /^require\s+(\S+)\s+\S+/.exec(s);
      if (m) names.add(m[1].toLowerCase());
    }
    return names;
  }
  if (base === 'Gemfile') {
    for (const line of text.split('\n')) {
      const m = /^\s*gem\s+['"]([^'"]+)['"]/.exec(line);
      if (m) names.add(m[1].toLowerCase());
    }
    return names;
  }
  // TOML (pyproject.toml, Cargo.toml): a small line-based reader, enough for dependency lists.
  let section = '';
  let inArray = false;
  const takeStrings = (s) => {
    for (const m of s.matchAll(/["']([^"']+)["']/g)) { const n = pyName(m[1]); if (n) names.add(n); }
  };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    if (inArray) {
      takeStrings(line);
      if (line.includes(']')) inArray = false;
      continue;
    }
    const h = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (h) {
      section = h[1].trim();
      // [dependencies.serde] / [dev-dependencies.foo] name one dependency
      const one = /(^|\.)((?:dev-|build-)?dependencies)\.([^.]+)$/.exec(section);
      if (base === 'Cargo.toml' && one) names.add(one[3].replace(/"/g, '').toLowerCase());
      continue;
    }
    const kv = /^([A-Za-z0-9_.\-"]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].replace(/"/g, '');
    const value = kv[2];
    if (base === 'pyproject.toml') {
      const listKey = (section === 'project' && key === 'dependencies')
        || /(^|\.)optional-dependencies$/.test(section) || section === 'dependency-groups';
      if (listKey && value.startsWith('[')) {
        takeStrings(value);
        if (!value.includes(']')) inArray = true;
      } else if (/(^|\.)dependencies$/.test(section) && section.startsWith('tool.poetry') && key !== 'python') {
        names.add(key.toLowerCase().replace(/[_.]+/g, '-'));
      }
    } else if (/(^|\.)((dev-|build-)?dependencies)$/.test(section)) {
      names.add(key.toLowerCase());
    }
  }
  return names;
}

/** True when a declared card dep (name) covers a manifest dependency name. */
function depCovered(allowed, name) {
  const norm = (s) => s.toLowerCase().replace(/[_.]+/g, '-');
  const n = norm(name);
  const last = n.split('/').pop();
  return allowed.some((a) => { const x = norm(a); return x === n || x === last; });
}

// ---------------------------------------------------------------- claims

/**
 * Normalizes one claim to fac arguments. Allowed: `node factory/fac.js test <id>`,
 * `test --full`, `run <name>`, `check <id>`. -> {args, kind} or {error}
 */
function parseClaim(claim, id, cfg) {
  if (!isPlainObject(claim) || typeof claim.cmd !== 'string') return { error: 'each claim must be {cmd, exit}' };
  if (!Number.isInteger(claim.exit)) return { error: `claim "${clip(claim.cmd, 80)}" has no whole-number exit` };
  if (/[;|&<>`$\n\r'"\\]/.test(claim.cmd)) return { error: `claim not re-runnable (shell or quote characters): ${clip(claim.cmd, 80)}` };
  let words;
  try { words = splitCommand(claim.cmd.trim()); } catch { return { error: `claim not re-runnable: ${clip(claim.cmd, 80)}` }; }
  if (words[0] !== 'node' || !['factory/fac.js', './factory/fac.js'].includes(words[1])) {
    return { error: `claim not re-runnable (must start with node factory/fac.js): ${clip(claim.cmd, 80)}` };
  }
  const a = words.slice(2);
  if (a.length === 2 && a[0] === 'test' && a[1] === '--full') return { args: a, kind: 'test' };
  if (a.length === 2 && a[0] === 'test' && a[1] === id) return { args: a, kind: 'test' };
  if (a.length === 2 && a[0] === 'check' && a[1] === id) return { args: a, kind: 'check' };
  if (a.length === 2 && a[0] === 'run' && isSet((cfg.commands || {})[a[1]])) return { args: a, kind: 'run' };
  return { error: `claim not re-runnable (allowed: test ${id}, test --full, run <configured name>, check ${id}): ${clip(claim.cmd, 80)}` };
}

/** Exit code a claim stands for: test/run -> the command's exit; check -> 0 when ok, else 1. */
function claimExit(kind, r) {
  let j = null;
  try { j = JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch { /* no JSON */ }
  if (!j) return r.exit === 0 ? 1 : r.exit; // fac printed nothing usable: count it as a failure
  if (kind === 'check') return j.ok === true ? 0 : 1;
  if (Number.isInteger(j.exit)) return j.exit;
  return j.ok === true ? 0 : 1;
}

async function claimsStep(job, wt) {
  const { cfg, id } = job;
  if (!job.claimsFile) return { ok: false, detail: job.claimsWhy || 'claims: none given', mismatch: false };
  let data;
  try { data = readJSON(job.claimsFile); } catch (e) {
    const where = String(e.message || '').split(': bad JSON: ')[1];
    return { ok: false, detail: `claims: ${where ? `bad JSON: ${where}` : 'the file cannot be read'}`, mismatch: false };
  }
  const list = Array.isArray(data) ? data : isPlainObject(data) && Array.isArray(data.evidence) ? data.evidence : null;
  if (!list) return { ok: false, detail: 'claims: the file must hold a JSON array of {cmd, exit}', mismatch: false };
  if (!list.length) return { ok: false, detail: 'claims: none given (the list is empty)', mismatch: false };
  if (list.length > 12) return { ok: false, detail: 'claims: at most 12 claims', mismatch: false };
  const parsed = list.map((c) => ({ claim: c, ...parseClaim(c, id, cfg) }));
  const bad = parsed.filter((p) => p.error);
  if (bad.length) return { ok: false, detail: bad.map((b) => b.error).join('; '), mismatch: false };
  const timeoutS = cfg.limits.full_timeout_s + 4 * cfg.limits.command_timeout_s;
  const mismatches = [];
  const ran = [];
  let seconds = 0;
  for (const p of parsed) {
    const r = await run(process.execPath, [FAC, ...p.args], { cwd: wt, timeoutS });
    seconds += r.seconds;
    const actual = claimExit(p.kind, r);
    ran.push(`${p.args.join(' ')}=${actual}`);
    if (actual !== p.claim.exit) mismatches.push(`${p.args.join(' ')}: claimed exit ${p.claim.exit}, re-run gave ${actual}`);
  }
  if (mismatches.length) return { ok: false, detail: `claim mismatch: ${mismatches.join('; ')}`, mismatch: true, seconds };
  return { ok: true, detail: `${parsed.length} claims re-ran with the same exits (${ran.join(', ')})`, mismatch: false, seconds };
}

// ---------------------------------------------------------------- steps

function stepAdder(steps) {
  return (name, ok, detail, exit = null, seconds = 0) => {
    steps.push({ name, ok: !!ok, exit, seconds, detail: clip(detail, 300) });
  };
}

function runDetail(r) {
  const extra = r.exit === 0 ? '' : `: ${tail(`${r.stdout || ''}\n${r.stderr || ''}`, 6, 220)}`;
  return `exit ${r.exit}${r.timedOut ? ' (timed out)' : ''} in ${r.seconds}s${extra}`;
}

/** Changed files present at sha (deletions left out). */
function presentFiles(root, base, sha) {
  const out = gitOut(['diff', '--name-only', '--no-renames', '--diff-filter=ACMRT', '-z', `${base}...${sha}`], root);
  return out.split('\0').filter(Boolean).map(normPath);
}

/** Files added in base...sha. */
function addedFiles(root, base, sha) {
  const out = gitOut(['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${base}...${sha}`], root);
  return out.split('\0').filter(Boolean).map(normPath);
}

function depsStep(root, base, sha, card, files) {
  const manifests = files.filter((f) => MANIFEST_RE.test(f) && !f.split('/').includes('node_modules'));
  if (!manifests.length) return { ok: true, detail: 'no dependency manifest changed' };
  const allowed = (card.deps || []).map(depName);
  const added = [];
  const problems = [];
  for (const m of manifests) {
    const after = fileAt(root, sha, m);
    if (after === null) continue; // deleted
    const before = parseDeps(m, fileAt(root, base, m));
    const now = parseDeps(m, after);
    if (now === null) { problems.push(`${m} does not parse`); continue; }
    for (const n of now) if (!before || !before.has(n)) added.push({ manifest: m, name: n });
  }
  const undeclared = added.filter((d) => !depCovered(allowed, d.name));
  if (undeclared.length) problems.push(`not in card deps: ${undeclared.map((d) => `${d.name} (${d.manifest})`).join(', ')}`);
  if (problems.length) return { ok: false, detail: problems.join('; ') };
  return { ok: true, detail: added.length ? `new: ${added.map((d) => d.name).join(', ')} (all in card deps)` : 'no new dependencies' };
}

/** Lines a regression-guard marker may sit in (from the top of the file). */
const MARKER_LINES = 10;

/** True when one of the first 10 lines is a line comment starting with regression-guard:. */
function hasGuardMarker(text) {
  return String(text || '').split('\n').slice(0, MARKER_LINES).some((l) => /^\s*(\/\/|#|--)\s*regression-guard:/.test(l));
}

/** True when the card may use the regression-guard marker: reason lesson or recard, or notes ask for it. */
function guardAllowed(card) {
  return card.reason === 'lesson' || card.reason === 'recard' || /regression-guard/.test(String(card.notes || ''));
}

/**
 * The test-glob file a failed run could not load ("Cannot find module './x'" or Python's
 * "No module named 'a.b'"), or null. A test that fails on main only because a test helper is
 * missing proves nothing about the change.
 */
function missingTestModule(output, cfg, testFile, dir) {
  const from = path.posix.dirname(testFile);
  let realDir = dir;
  try { realDir = fs.realpathSync(dir); } catch { /* as given */ }
  for (const m of String(output || '').matchAll(/Cannot find module '([^']+)'|No module named '([^']+)'/g)) {
    let cands;
    if (m[1]) {
      const spec = m[1];
      let p;
      if (spec.startsWith('.')) p = path.posix.normalize(path.posix.join(from, spec));
      else if (path.isAbsolute(spec)) {
        const r = [dir, realDir].map((d) => path.relative(d, spec)).find((x) => !x.startsWith('..') && !path.isAbsolute(x));
        if (!r) continue;
        p = normPath(r);
      } else continue;
      cands = [p, `${p}.js`, `${p}.cjs`, `${p}.mjs`, `${p}.ts`, `${p}/index.js`];
    } else {
      const p = m[2].replace(/\./g, '/');
      cands = [`${p}.py`, `${p}/__init__.py`];
    }
    const hit = cands.find((c) => isTestFile(cfg, c));
    if (hit) return hit;
  }
  return null;
}

async function failsOnMainStep(job, base, ctxWarn) {
  const { root, cfg, card, sha, key } = job;
  const out = (ok, detail, seconds = 0, guarded = []) => ({ ok, detail, seconds, guarded });
  if (!isSet(cfg.commands.test_files)) {
    if (job.planSaved) return out(false, 'commands.test_files is empty, so new tests cannot be run on main: the owner must set it');
    ctxWarn('fails-on-main skipped: commands.test_files is empty');
    return out(true, 'skipped: commands.test_files is empty');
  }
  const changed = presentFiles(root, base, sha);
  const changedSet = new Set(changed);
  const added = new Set(addedFiles(root, base, sha));
  const listed = [...new Set((card.tests || []).map(normPath))];
  // Card tests left exactly as on main cannot prove anything new (missing ones fail tests-exist).
  const unchanged = listed.filter((f) => !changedSet.has(f) && existsAt(root, sha, f));
  const namedLikeTest = (f) => /(test|spec)/i.test(path.posix.basename(f));
  const candidates = [...new Set([
    ...listed.filter((f) => changedSet.has(f)),
    ...[...added].filter((f) => isTestFile(cfg, f) && namedLikeTest(f)),
  ])];
  const helpers = [...added].filter((f) => isTestFile(cfg, f) && !candidates.includes(f));
  // Every changed file under test_globs goes onto main's tree (helpers and fixtures too).
  const copy = [...new Set([...candidates, ...changed.filter((f) => isTestFile(cfg, f))])];
  const allow = guardAllowed(card);
  const guarded = [];
  const refusedGuard = [];
  const toRun = [];
  for (const f of candidates) {
    if (added.has(f) && hasGuardMarker(fileAt(root, sha, f))) {
      if (allow) { guarded.push(f); continue; }
      refusedGuard.push(f);
    }
    toRun.push(f);
  }
  if (helpers.length) ctxWarn(`fails-on-main copied these new helper files onto main without running them: ${helpers.join(', ')}`);
  const problems = [];
  if (unchanged.length) problems.push(`card tests unchanged from main: ${unchanged.join(', ')} (each card test must be new or changed by the card, and fail on main first)`);
  const guardNote = guarded.length ? ` (regression-guard: ${guarded.join(', ')})` : '';
  if (!toRun.length) {
    if (problems.length) return out(false, problems.join('; '), 0, guarded);
    return out(true, `no new or changed test files to run on main${guardNote}`, 0, guarded);
  }
  const dir = baseWorktreePath(root, key);
  let seconds = 0;
  const passing = [];
  const helperOnly = [];
  try {
    addWorktree(root, dir, base);
    const co = git(['checkout', sha, '--', ...copy], dir);
    if (!co.ok) return out(false, `cannot copy the new tests onto main: ${tail(co.stderr, 2, 200)}`, seconds, guarded);
    const setup = await ensureSetup(dir, cfg, { force: true });
    if (setup.ran && !setup.ok) ctxWarn(`fails-on-main: setup failed on the base tree (exit ${setup.exit})`);
    for (const f of toRun) {
      const r = await runConfigured(cfg.commands.test_files, { cwd: dir, files: [f], timeoutS: cfg.limits.command_timeout_s, key: 'commands.test_files' });
      seconds += r.seconds;
      if (r.timedOut) ctxWarn(`fails-on-main: ${f} timed out on main (counted as failing)`);
      if (r.exit === 0) { passing.push(f); continue; }
      const miss = missingTestModule(`${r.stdout || ''}\n${r.stderr || ''}`, cfg, f, dir);
      if (miss) helperOnly.push(`${f} (cannot load ${miss})`);
    }
  } finally {
    removeWorktree(root, dir);
  }
  if (passing.length) {
    const refused = passing.filter((f) => refusedGuard.includes(f));
    problems.push(`already passes on main (a new or changed test must fail without the change): ${passing.join(', ')}`
      + (refused.length ? `; the card does not allow regression-guard: ${refused.join(', ')}` : ''));
  }
  if (helperOnly.length) problems.push(`fails on main only because a test helper is missing, not because of the change: ${helperOnly.join(', ')}`);
  if (problems.length) return out(false, problems.join('; '), seconds, guarded);
  return out(true, `${toRun.length} new or changed test file(s) fail on main as they should${guardNote}`, seconds, guarded);
}

/** Summary lines for the evidence (<= 30). */
function summaryLines(ev) {
  const lines = [`gate ${ev.mode} ${ev.card} r${ev.round} ${sha8(ev.sha)}: ${ev.ok ? 'PASS' : 'FAIL'}`];
  for (const s of ev.steps) lines.push(`${s.ok ? 'ok  ' : 'FAIL'} ${s.name}: ${clip(s.detail, 160)}`);
  for (const a of ev.attacks || []) lines.push(`${a.passes ? 'held' : 'BROKE'} ${a.file}${a.branch && a.branch !== ev.branch ? ` (${a.branch})` : ''} (exit ${a.exit})`);
  for (const w of ev.warnings) lines.push(`warn ${clip(w, 160)}`);
  return lines.slice(0, 30);
}

// Keeps the first sandbox denial a configured command ran into (shown as sandbox_hint).
function noteHint(job, r) {
  if (r && r.sandbox_hint && !job.sandboxHint) job.sandboxHint = r.sandbox_hint;
  return r;
}

async function normalRun(job) {
  const { root, cfg, card, id, round, sha, key } = job;
  const main = mainName(cfg);
  const base = mergeBase(root, main, sha) || headSha(root, main);
  const steps = [];
  const warnings = [];
  const add = stepAdder(steps);
  const warn = (w) => warnings.push(clip(w, 300));

  // 1 branch
  const head = headSha(root, `card/${id}`);
  add('branch', head === sha, !head ? `branch card/${id} does not exist`
    : head === sha ? `${sha8(sha)} is the head of card/${id}` : `card/${id} head is ${sha8(head)}, not ${sha8(sha)}`);
  // 2 scope
  const files = diffNames(root, base, sha).map(normPath);
  const sc = scopeProblems(files, card, cfg);
  add('scope', files.length > 0 && !sc.problems.length,
    !files.length ? 'the commit changes nothing compared with main' : sc.problems.length ? sc.problems.join('; ') : `${files.length} files, all inside may_touch`);
  // 3 size
  const ns = numstat(root, base, sha);
  const added = ns.reduce((n, f) => n + (f.added || 0), 0);
  const binary = ns.filter((f) => f.added === null).map((f) => f.file);
  if (binary.length) warn(`binary files not counted in size: ${binary.slice(0, 5).join(', ')}`);
  const sz = sizeVerdict(added, cfg, ns.filter((f) => f.reference_copy).map((f) => f.file));
  if (sz.warn) warn(`size: ${sz.detail}`);
  add('size', sz.ok, sz.detail);
  // 4 trailers
  const t = trailersOf(root, sha);
  const trailerProblems = [];
  if (t.card !== id) trailerProblems.push(t.card ? `Card: ${t.card} (expected ${id})` : 'no Card: trailer');
  if (t.round !== round) trailerProblems.push(t.round !== null ? `Round: ${t.round} (expected ${round})` : 'no Round: trailer');
  add('trailers', !trailerProblems.length, trailerProblems.length ? `head commit: ${trailerProblems.join(', ')}` : `Card: ${id}, Round: ${round}`);
  // 5 secrets
  const present = presentFiles(root, base, sha);
  const keyFiles = present.filter(isKeyFile);
  const secrets = scanSecrets(addedLines(root, base, sha));
  add('secrets', !keyFiles.length && !secrets.length, keyFiles.length || secrets.length
    ? [...keyFiles.map((f) => `${f} is a key or .env file`), ...secrets.map((s) => `${s.file}:${s.line} matches a ${s.kind} pattern`)].slice(0, 6).join('; ')
    : 'no key files or secret patterns in added lines');
  // 6 deps
  const dp = depsStep(root, base, sha, card, present);
  add('deps', dp.ok, dp.detail);
  // 7 tests-exist
  const missing = (card.tests || []).filter((f) => !existsAt(root, sha, normPath(f)));
  add('tests-exist', !missing.length, !(card.tests || []).length ? 'no tests (docs card)'
    : missing.length ? `missing at ${sha8(sha)}: ${missing.join(', ')}` : `${card.tests.length} test files present`);

  const wt = worktreePath(root, key);
  let claims = { ok: false, detail: 'not run', mismatch: false };
  try {
    addWorktree(root, wt, sha);
    const setup = noteHint(job, await ensureSetup(wt, cfg, { force: true }));
    if (setup.ran) add('setup', setup.ok, `exit ${setup.exit} in ${setup.seconds}s${setup.ok ? '' : `: ${tail(setup.tail, 6, 220)}`}`, setup.exit, setup.seconds);
    const timeoutS = cfg.limits.command_timeout_s;
    // 8 card tests
    const tests = (card.tests || []).map(normPath).filter((f) => fs.existsSync(path.join(wt, f)));
    if (!(card.tests || []).length) add('card-tests', true, 'no tests (docs card)');
    else if (!tests.length) add('card-tests', false, 'none of the card test files exist');
    else if (!isSet(cfg.commands.test_files)) {
      if (job.planSaved) add('card-tests', false, 'commands.test_files is empty: the owner must set it (a saved plan needs it)');
      else {
        warn('card-tests skipped: commands.test_files is empty (the full suite runs them)');
        add('card-tests', true, 'skipped: commands.test_files is empty');
      }
    } else {
      const r = noteHint(job, await runConfigured(cfg.commands.test_files, { cwd: wt, files: tests, timeoutS, key: 'commands.test_files' }));
      add('card-tests', r.exit === 0, runDetail(r), r.exit, r.seconds);
    }
    // 9 lint and typecheck
    for (const name of ['lint', 'typecheck']) {
      if (!isSet(cfg.commands[name])) continue;
      const r = noteHint(job, await runConfigured(cfg.commands[name], { cwd: wt, timeoutS, key: `commands.${name}` }));
      add(name, r.exit === 0, runDetail(r), r.exit, r.seconds);
    }
    // 10 full
    if (!isSet(cfg.commands.full)) add('full', false, 'commands.full is not set');
    else {
      const r = noteHint(job, await runConfigured(cfg.commands.full, { cwd: wt, timeoutS: cfg.limits.full_timeout_s, key: 'commands.full' }));
      add('full', r.exit === 0, runDetail(r), r.exit, r.seconds);
    }
    // 11 claims
    claims = await claimsStep(job, wt);
    add('claims', claims.ok, claims.detail, null, claims.seconds || 0);
  } finally {
    removeWorktree(root, wt);
  }
  // 12 fails-on-main
  const fm = await failsOnMainStep(job, base, warn);
  add('fails-on-main', fm.ok, fm.detail, null, fm.seconds);

  const ev = {
    card: id, round, sha, base, mode: 'normal', ok: steps.every((s) => s.ok), steps, warnings,
    regression_guard: fm.guarded || [], lines: [],
    ...(job.sandboxHint ? { sandbox_hint: job.sandboxHint } : {}),
  };
  ev.lines = summaryLines(ev);
  return { evidence: ev, claimMismatch: claims.mismatch ? claims.detail : null };
}

/** Every local atk/<id>-r<n> branch of a card, sorted. */
function attackBranches(root, id) {
  const r = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/atk/'], root);
  if (!r.ok) return [];
  const re = new RegExp(`^atk/${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-r\\d+$`);
  return r.stdout.split('\n').map((x) => x.trim()).filter((b) => re.test(b)).sort();
}

/** Normalized --expect list: sorted unique relative paths. */
function expectList(v) {
  if (typeof v !== 'string') return [];
  return [...new Set(v.split(',').map((x) => normPath(x.trim())).filter(Boolean))].sort();
}

async function attackRun(job) {
  const { root, cfg, id, round, sha, key, attacks: branch } = job;
  const main = mainName(cfg);
  const base = mergeBase(root, main, sha) || headSha(root, main);
  const steps = [];
  const warnings = [];
  const add = stepAdder(steps);
  const attacks = [];
  const exists = branchExists(root, branch);
  const sets = [];
  add('branch', exists, exists ? `attack branch ${branch} exists` : `attack branch ${branch} does not exist`);
  if (exists) {
    if (!/^atk\//.test(branch)) warnings.push(`attack branch ${branch} is not named atk/<id>-r<r>`);
    sets.push({ branch, files: addedFiles(root, sha, branch).filter((f) => isTestFile(cfg, f)) });
    // Earlier attacks on this card run again at every sha, not only the branch named now.
    for (const b of attackBranches(root, id)) {
      if (b === branch) continue;
      const files = addedFiles(root, sha, b).filter((f) => isTestFile(cfg, f));
      if (files.length) sets.push({ branch: b, files });
    }
    const given = sets[0].files;
    const expect = job.expect || [];
    if (expect.length) {
      const notThere = expect.filter((f) => !given.includes(f));
      add('expect', !notThere.length, notThere.length
        ? `reported attack tests that ${branch} does not add as new test files: ${notThere.join(', ')}`
        : `all ${expect.length} reported attack tests are on ${branch}`);
    }
    if (!given.length) {
      add('attacks', false, `${branch} adds no test files: an attack run needs at least one new attack test`);
    } else if (!isSet(cfg.commands.test_files)) {
      add('attacks', false, 'commands.test_files is empty: attack tests cannot run one by one');
    } else {
      const wt = worktreePath(root, key);
      try {
        addWorktree(root, wt, sha);
        const setup = noteHint(job, await ensureSetup(wt, cfg, { force: true }));
        if (setup.ran) add('setup', setup.ok, `exit ${setup.exit} in ${setup.seconds}s`, setup.exit, setup.seconds);
        let seconds = 0;
        for (const set of sets) {
          const co = git(['checkout', set.branch, '--', ...set.files], wt);
          if (!co.ok) throw new Error(`cannot check out the attack tests of ${set.branch}: ${tail(co.stderr, 2, 200)}`);
          for (const f of set.files) {
            const r = noteHint(job, await runConfigured(cfg.commands.test_files, { cwd: wt, files: [f], timeoutS: cfg.limits.command_timeout_s, key: 'commands.test_files' }));
            seconds += r.seconds;
            attacks.push({ file: f, branch: set.branch, passes: r.exit === 0, exit: r.exit });
          }
          // Put the card's tree back before the next branch (two branches may use one file name).
          for (const f of set.files) {
            if (existsAt(root, sha, f)) git(['checkout', sha, '--', f], wt);
            else git(['rm', '-q', '-f', '--', f], wt);
          }
        }
        const broke = attacks.filter((a) => !a.passes);
        add('attacks', !broke.length, broke.length ? `${broke.length} of ${attacks.length} attack tests fail: ${broke.map((a) => `${a.file} (${a.branch})`).join(', ')}`
          : `all ${attacks.length} attack tests pass: the code held up`, null, seconds);
      } finally {
        removeWorktree(root, wt);
      }
    }
  }
  const ev = {
    card: id, round, sha, base, mode: 'attack', branch, branches: sets.map((x) => x.branch), expect: job.expect || [],
    ok: steps.every((s) => s.ok), steps, attacks, warnings, lines: [],
    ...(job.sandboxHint ? { sandbox_hint: job.sandboxHint } : {}),
  };
  ev.lines = summaryLines(ev);
  return { evidence: ev, claimMismatch: null };
}

// ---------------------------------------------------------------- the worker

async function cmdGateWorker(argv, ctx) {
  const { root, cfg, flags } = ctx;
  const id = ctx.positional[0];
  if (!id || typeof flags.sha !== 'string' || typeof flags.run !== 'string') usage('gate-worker is started by gate; do not run it by hand');
  const round = flagInt(flags, 'round', 0);
  const sha = flags.sha;
  const mode = typeof flags.attacks === 'string' ? 'attack' : 'normal';
  const key = gateKey(id, sha, mode);
  const card = normalizeCard(loadCard(root, id) || {});
  const job = {
    root, cfg, card, id, round, sha, key, mode, run: flags.run,
    attacks: typeof flags.attacks === 'string' ? flags.attacks : null,
    expect: expectList(flags.expect),
    planSaved: planSaved(root),
    claimsFile: typeof flags.claims === 'string' ? flags.claims : null,
    claimsWhy: typeof flags['claims-why'] === 'string' ? flags['claims-why'] : null,
  };
  const cleanup = () => {
    removeWorktree(root, worktreePath(root, key));
    removeWorktree(root, baseWorktreePath(root, key));
  };
  // --stop kills the whole tree; when only this process gets SIGTERM, take the children down too.
  const onTerm = () => {
    signalAll(descendants(process.pid), 'SIGKILL');
    try { cleanup(); } catch { /* best effort */ }
    process.exit(143);
  };
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onTerm);
  const started = Date.now();
  let out = null;
  let error = null;
  try {
    out = mode === 'attack' ? await attackRun(job) : await normalRun(job);
  } catch (e) {
    error = e && e.message ? e.message : String(e);
  } finally {
    try { cleanup(); } catch (e) { error = error || `cleanup failed: ${e.message}`; }
  }
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if (out) {
    const ev = out.evidence;
    writeJSON(evidencePath(root, id, round, sha, mode), ev);
    const failed = ev.steps.filter((s) => !s.ok).map((s) => s.name);
    await mutate(root, (b) => {
      const events = [{ ev: 'gate', card: id, round, sha, mode, ok: ev.ok, failed, seconds }];
      const e = b.cards[id];
      if (e && mode === 'normal') {
        if (!Array.isArray(e.rounds)) e.rounds = [];
        let r = e.rounds.filter((x) => x.round === round).pop();
        if (!r) {
          r = { round, sha, gate_ok: ev.ok, outcome: null, blocking: [], asked_again: [], at: nowISO() };
          e.rounds.push(r);
        } else {
          if (r.sha !== sha) { r.outcome = null; r.blocking = []; r.asked_again = []; }
          r.sha = sha;
          r.gate_ok = ev.ok;
          r.at = nowISO();
        }
        e.branch = `card/${id}`;
        e.base = ev.base;
        e.updated = nowISO();
      }
      if (out.claimMismatch) {
        const prev = b.alarms['A-CLAIM'];
        b.alarms['A-CLAIM'] = {
          open: true,
          why: clip(`${id} round ${round} at ${sha8(sha)}: ${out.claimMismatch}`, 600),
          opened: prev && prev.open ? prev.opened : nowISO(),
          closed: null,
          words: null,
        };
        events.push({ ev: 'alarm', id: 'A-CLAIM', card: id, round, why: clip(out.claimMismatch, 300) });
      }
      return events;
    });
  } else {
    appendLedger(root, { ev: 'gate-error', card: id, round, sha, mode, error: clip(error, 300) });
  }
  await withLock(root, () => {
    const st = readStatus(root, key);
    if (!st || st.run !== job.run || st.state !== 'running') return; // stopped or replaced meanwhile
    writeStatus(root, key, {
      ...st, state: out ? 'done' : 'failed', finished: nowISO(), seconds,
      result: out ? out.evidence : null, error: out ? null : error,
    });
  });
  return out ? out.evidence : { ok: false, error };
}

// ---------------------------------------------------------------- the gate command

/** Evidence as printed: under the output budget (lines go first, then long details). */
function printable(root, ev, mode) {
  const out = { ...ev, running: false, evidence: rel(root, evidencePath(root, ev.card, ev.round, ev.sha, mode)) };
  if (JSON.stringify(out).length > OUTPUT_BUDGET) delete out.lines;
  if (JSON.stringify(out).length > OUTPUT_BUDGET) out.steps = out.steps.map((s) => ({ ...s, detail: clip(s.detail, 120) }));
  if (JSON.stringify(out).length > OUTPUT_BUDGET) out.warnings = out.warnings.slice(0, 3).map((w) => clip(w, 100));
  return out;
}

/**
 * Deletes the inbox claims file a passed gate used (only when it still holds what the gate read,
 * so a newer file with the same name is never lost). A failed gate keeps it.
 */
function consumeClaims(root, st) {
  if (!st || !st.claims_src || !st.result || st.result.ok !== true) return;
  try {
    const copy = fs.readFileSync(claimsCopyPath(root, st.key || gateKey(st.card, st.sha, st.mode)));
    const src = fs.readFileSync(st.claims_src);
    if (Buffer.compare(copy, src) === 0) removeInbox(root, st.claims_src);
  } catch { /* already gone */ }
}

function runningView(st, attached) {
  const started = Date.parse(st.started);
  return {
    ok: null, running: true, card: st.card, round: st.round, sha: st.sha, mode: st.mode, attached,
    started: st.started, elapsed_s: Number.isFinite(started) ? Math.round((Date.now() - started) / 1000) : null,
  };
}

/** Starts a worker for job (call while holding the state lock). -> {status, child} */
function startWorker(root, j) {
  const key = gateKey(j.id, j.sha, j.mode);
  removeWorktree(root, worktreePath(root, key));
  removeWorktree(root, baseWorktreePath(root, key));
  fs.mkdirSync(gateDir(root), { recursive: true });
  const runId = crypto.randomBytes(6).toString('hex');
  const args = [FAC, 'gate-worker', j.id, '--round', String(j.round), '--sha', j.sha, '--run', runId];
  if (j.mode === 'attack') args.push('--attacks', j.attacks);
  if (j.mode === 'attack' && j.expect) args.push('--expect', j.expect);
  if (j.claimsCopy) args.push('--claims', j.claimsCopy);
  else args.push('--claims-why', j.claimsWhy);
  const fd = fs.openSync(logPath(root, key), 'a');
  let child;
  try {
    child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ['ignore', fd, fd], env: process.env });
  } finally {
    fs.closeSync(fd);
  }
  child.unref();
  const status = {
    card: j.id, round: j.round, sha: j.sha, mode: j.mode, key, run: runId, pid: child.pid, state: 'running',
    started: nowISO(), attacks: j.attacks || null, expect: j.expect || '', claims_src: j.claimsSrc || null,
    log: rel(root, logPath(root, key)),
  };
  writeStatus(root, key, status);
  return { status, child };
}

async function stopGates(root, id, sha) {
  const stopped = [];
  for (const mode of ['normal', 'attack']) {
    const key = gateKey(id, sha, mode);
    await withLock(root, async () => {
      const st = readStatus(root, key);
      if (st && st.state === 'running') {
        if (pidAlive(st.pid)) await killTree(st.pid);
        writeStatus(root, key, { ...st, state: 'stopped', finished: nowISO() });
        stopped.push(mode);
      }
      removeWorktree(root, worktreePath(root, key));
      removeWorktree(root, baseWorktreePath(root, key));
    });
  }
  if (stopped.length) appendLedger(root, { ev: 'gate-stop', card: id, sha, modes: stopped });
  return { ok: true, card: id, sha, stopped, ...(stopped.length ? {} : { why: 'no gate was running for this card and sha' }) };
}

async function cmdGate(argv, ctx) {
  const { root, cfg, flags } = ctx;
  const id = ctx.positional[0];
  if (!id) usage('usage: gate <id> --round <r> --sha <S> [--claims <file>] [--attacks <branch> [--expect <f1,f2>]] [--wait <s>] | gate <id> --sha <S> --stop');
  if (!ID_RE.test(id)) usage(`bad card id: ${id}`);
  if (typeof flags.sha !== 'string') usage('--sha <S> is required');
  const sha = resolveSha(root, flags.sha);
  if (!sha) return { ok: false, running: false, problems: [`${flags.sha} is not a commit in this repo`] };
  if (flags.stop) return stopGates(root, id, sha);
  if (flags.round === undefined) usage('--round <r> is required');
  const round = flagInt(flags, 'round', 0);
  if (round < 0) usage('--round must be 0 or more');
  if (flags.attacks === true) usage('--attacks needs a branch name');
  if (flags.claims === true) usage('--claims needs a file');
  if (flags.expect === true) usage('--expect needs a comma-separated list of test files');
  if (flags.expect !== undefined && typeof flags.attacks !== 'string') usage('--expect goes with --attacks');
  const waitS = Math.min(MAX_WAIT_S, Math.max(0, flagInt(flags, 'wait', cfg.limits.gate_wait_s)));
  if (!loadCard(root, id)) return { ok: false, running: false, problems: [`no card ${id}`] };
  const mode = typeof flags.attacks === 'string' ? 'attack' : 'normal';
  if (mode === 'attack' && !/^[A-Za-z0-9._/-]+$/.test(flags.attacks)) usage(`bad branch name: ${flags.attacks}`);
  const key = gateKey(id, sha, mode);
  const expect = mode === 'attack' ? expectList(flags.expect).join(',') : '';

  let child = null;
  let childExited = false;
  let attached = false;
  const early = await withLock(root, () => {
    const st = readStatus(root, key);
    const sameBranch = mode !== 'attack' || (st && st.attacks === flags.attacks && (st.expect || '') === expect);
    if (st && st.sha === sha && st.mode === mode && sameBranch) {
      if (st.round !== round && st.state === 'running' && pidAlive(st.pid)) {
        return { ok: false, running: true, problems: [`a gate for ${id} at ${sha8(sha)} is running for round ${st.round}; wait for it or stop it with --stop`] };
      }
      if (st.round === round && st.state === 'done' && st.result) { consumeClaims(root, st); return printable(root, st.result, mode); }
      if (st.round === round && st.state === 'running' && pidAlive(st.pid)) { attached = true; return null; }
    }
    if (st && st.state === 'running' && pidAlive(st.pid)) {
      return { ok: false, running: true, problems: [`an attack gate for ${id} at ${sha8(sha)} is running with ${st.attacks}; wait for it or stop it with --stop`] };
    }
    // Start a fresh worker. The claims file is copied so later edits cannot change this run.
    const j = {
      id, round, sha, mode, attacks: mode === 'attack' ? flags.attacks : null, expect,
      claimsCopy: null, claimsSrc: null, claimsWhy: 'claims: none given',
    };
    if (mode === 'normal' && typeof flags.claims === 'string') {
      // Only a file inside factory/state/inbox/ is read (symlinks followed).
      const ip = inboxPath(root, flags.claims, { kind: 'file', cwd: process.cwd() });
      if (ip.ok) {
        fs.mkdirSync(gateDir(root), { recursive: true });
        j.claimsCopy = claimsCopyPath(root, key);
        fs.copyFileSync(ip.path, j.claimsCopy);
        j.claimsSrc = ip.path;
      } else if (ip.missing) j.claimsWhy = `claims: file not found: ${flags.claims}`;
      else return { ok: false, running: false, problems: [`--claims: ${ip.problem}`] };
    }
    const s = startWorker(root, j);
    child = s.child;
    child.on('exit', () => { childExited = true; });
    return null;
  });
  if (early) return early;

  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    const st = readStatus(root, key);
    if (st && st.state === 'done' && st.result) { consumeClaims(root, st); return printable(root, st.result, mode); }
    if (st && st.state === 'failed') throw new Error(`gate worker failed: ${st.error || 'no detail'} (log: ${st.log})`);
    if (st && st.state === 'stopped') return { ok: false, running: false, stopped: true, card: id, round, sha, mode, problems: ['the gate was stopped before it finished'] };
    const dead = !st || (child ? childExited : !pidAlive(st.pid));
    if (dead) {
      // Give the worker's last status write a moment to land before calling it lost.
      await sleep(300);
      const again = readStatus(root, key);
      if (again && again.state !== 'running') continue;
      const logTail = (() => { try { return tail(fs.readFileSync(logPath(root, key), 'utf8'), 8, 600); } catch { return ''; } })();
      await withLock(root, () => {
        const cur = readStatus(root, key);
        if (cur && cur.state === 'running') writeStatus(root, key, { ...cur, state: 'failed', finished: nowISO(), error: 'the worker exited without a result' });
      });
      throw new Error(`gate worker exited without a result${logTail ? `: ${logTail}` : ''}`);
    }
    if (Date.now() >= deadline) return runningView(st, attached);
    await sleep(Math.min(POLL_MS, Math.max(10, deadline - Date.now())));
  }
}

const commands = {
  gate: cmdGate,
  'gate-worker': cmdGateWorker,
};

const help = {
  gate: 'gate <id> --round <r> --sha <S> [--claims <file>] [--attacks <branch> [--expect <f1,f2>]] [--wait <s>] | gate <id> --sha <S> --stop',
  'gate-worker': 'gate-worker (started by gate)',
};

module.exports = {
  gateKey, evidencePath, statusPath, worktreePath, parseDeps, depCovered, parseClaim, claimExit,
  removeWorktree, killTree, descendants, hasGuardMarker, guardAllowed, missingTestModule, attackBranches, expectList,
  commands, help,
};
