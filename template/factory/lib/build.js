'use strict';
// Build side: the commands a builder or attacker runs inside its own git worktree
// (blueprint 4.4): begin, setup, test, run, deps add, check, commit, sync.
// Also the shared helpers the gate uses (secret scan, test runs, setup stamp, trailers).
//
// Branches: card mode works on card/<id> (made from main's head), attack mode on
// atk/<id>-r<r> (made from the card's current head), probe mode on ptest/<id> (from main).
// Stamps in the worktree (git-ignored): .factory-setup {hash, ok, at} and
// .factory-check {sha, tree, ok, card, at}. `tree` is the tree of the working files when
// check ran, so a check made just before `commit` still matches the committed tree.
//
// Long commands (setup, the setup inside begin, deps add, check, test --full) run as detached
// jobs so that no call takes more than about 150 s (Claude Code moves a longer Bash call of a
// background agent to the background). The first call starts the job (this file run as a script,
// its own process group) and waits up to --wait seconds (default limits.gate_wait_s); when the
// job is still running it prints {ok:null, running:true}. The same command run again attaches
// to the job and prints its result once. Job status: <root>/.factory/jobs/<key>.json.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const {
  git, gitOut, headSha, mergeBase, branchExists, currentBranch, normPath, matchAny, runConfigured,
  tail, clip, nowISO, readJSON, writeJSON, usage, flagInt, withLock, sleep, parseNumstat, referenceBlobs,
} = require('./util');
const { loadCard, normalizeCard, ID_RE } = require('./cards');
const { mutate, loadBoard, statePath } = require('./state');

const SETUP_STAMP = '.factory-setup';
const CHECK_STAMP = '.factory-check';

/** Manifest and lockfile names whose content decides whether setup must run again. */
const MANIFESTS = Object.freeze([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock',
  'requirements.txt', 'requirements-dev.txt', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock',
  'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock',
]);

/** Added-line patterns that look like secrets (blueprint 4.5 step 5). The value is never printed. */
const SECRET_PATTERNS = Object.freeze([
  { name: 'AWS access key', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'private key', re: /-----BEGIN .*PRIVATE KEY-----/ },
  { name: 'sk- API key', re: /sk-[A-Za-z0-9]{20,}/ },
  { name: 'GitHub token', re: /ghp_[A-Za-z0-9]{30,}/ },
  { name: 'Slack token', re: /xox[baprs]-/ },
  { name: 'api/secret key literal', re: /(api|secret)_?key\s*[:=]\s*['"][^'"]{16,}/i },
]);

// ---------------------------------------------------------------- small helpers

/** The configured main branch name. */
function mainName(cfg) { return (cfg && cfg.git && cfg.git.main) || 'main'; }

/** True when the command runs in the main checkout (not a worktree). */
function inMain(ctx) { return path.resolve(ctx.here) === path.resolve(ctx.root); }

/** Refusal used by commands that only make sense inside a worktree. */
function notInMain(cmd) {
  return {
    ok: false,
    problems: [`${cmd} runs only inside a builder or attacker worktree (.claude/worktrees/<w>), not in the main checkout`],
  };
}

/** Command-line round: a whole number from 0 up. */
function roundFlag(flags, required = true) {
  if (flags.round === undefined) {
    if (required) usage('--round <r> is required');
    return null;
  }
  const r = flagInt(flags, 'round', null);
  if (r < 0) usage('--round must be 0 or more');
  return r;
}

/** True for a path that names a key or secret file (.env, *.pem, *.key, id_rsa*, *.p12, .dev.vars, secrets/). */
function isKeyFile(file) {
  const p = normPath(file);
  const base = path.posix.basename(p);
  if (base === '.env.example') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|p12)$/i.test(base)) return true;
  if (/^id_rsa/.test(base)) return true;
  if (base === '.dev.vars') return true;
  return p.split('/').slice(0, -1).includes('secrets');
}

/** Secret findings in added lines [{file, line, text}] -> [{file, line, kind}] (no secret text). */
function scanSecrets(lines) {
  const out = [];
  for (const l of lines) {
    for (const p of SECRET_PATTERNS) {
      if (p.re.test(l.text)) { out.push({ file: l.file, line: l.line, kind: p.name }); break; }
    }
  }
  return out;
}

/** True when the path matches the configured test globs. */
function isTestFile(cfg, file) { return matchAny(cfg.test_globs || [], file); }

/** Shapes a runConfigured result for output: {ok, exit, seconds, timed_out, tail, sandbox_hint?}. */
function runView(r, extra = {}) {
  return {
    ok: r.exit === 0,
    exit: r.exit,
    seconds: r.seconds,
    timed_out: !!r.timedOut,
    tail: tail(`${r.stdout || ''}${r.stderr ? (r.stdout ? '\n' : '') + r.stderr : ''}`, 40),
    ...(r.sandbox_hint ? { sandbox_hint: r.sandbox_hint } : {}),
    ...extra,
  };
}

/** Name of a dependency spec without its version: "@a/b@1.0" -> "@a/b", "x@^2" -> "x". */
function depName(spec) {
  const s = String(spec).trim();
  const at = s.indexOf('@', s.startsWith('@') ? 1 : 0);
  return (at > 0 ? s.slice(0, at) : s).toLowerCase();
}

/** Card definition or null; probe ids (PT..) need no card. */
function cardFor(root, id) {
  const c = loadCard(root, id);
  return c ? normalizeCard(c) : null;
}

/** Card / Round trailers of a commit -> {card, round} (null when absent). */
function trailersOf(cwd, sha) {
  const r = git(['log', '-1', '--format=%B', sha], cwd);
  if (!r.ok) return { card: null, round: null };
  const msg = r.stdout;
  const card = /^Card:\s*(\S+)\s*$/m.exec(msg);
  const round = /^Round:\s*(\d+)\s*$/m.exec(msg);
  return { card: card ? card[1] : null, round: round ? parseInt(round[1], 10) : null };
}

/** NUL-separated git output as a list. */
function zList(cwd, args) {
  const r = git(args, cwd);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${tail(r.stderr, 3, 300)}`);
  return r.stdout.split('\0').filter(Boolean);
}

/** Absolute path of the worktree's private git folder (e.g. .git/worktrees/w1). */
function gitDir(cwd) {
  return path.resolve(cwd, gitOut(['rev-parse', '--git-dir'], cwd));
}

/** Sha of MERGE_HEAD when a merge is in progress, else null. */
function mergeHead(cwd) {
  return headSha(cwd, 'MERGE_HEAD');
}

/**
 * Tree hash of the current working files (tracked and untracked, ignored files left out),
 * built in a temporary index inside the worktree's git folder. null when it cannot be made.
 */
function worktreeTree(cwd) {
  const tmp = path.join(gitDir(cwd), `factory-tree-index-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  const env = { GIT_INDEX_FILE: tmp };
  try {
    if (headSha(cwd) && !git(['read-tree', 'HEAD'], cwd, { env }).ok) return null;
    if (!git(['add', '-A'], cwd, { env }).ok) return null;
    const r = git(['write-tree'], cwd, { env });
    return r.ok ? r.stdout.trim() : null;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* not made */ }
  }
}

/** Tree hash of a commit, or null. */
function treeOf(cwd, sha) {
  const r = git(['rev-parse', '--verify', '--quiet', `${sha}^{tree}`], cwd);
  return r.ok ? r.stdout.trim() : null;
}

// ---------------------------------------------------------------- setup stamp

/** Hash of the setup command and every manifest/lockfile at the top of dir. */
function setupHash(dir, cfg) {
  const h = crypto.createHash('sha256');
  h.update(JSON.stringify((cfg.commands && cfg.commands.setup) || ''));
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* empty */ }
  const files = names.filter((n) => MANIFESTS.includes(n) || /^requirements.*\.txt$/.test(n)).sort();
  for (const f of files) {
    h.update(`\0${f}\0`);
    try { h.update(fs.readFileSync(path.join(dir, f))); } catch { /* unreadable: name only */ }
  }
  return h.digest('hex');
}

/**
 * Runs commands.setup in dir when forced or when the manifest hash differs from the
 * .factory-setup stamp (or the last setup failed). -> {ran, ok, exit?, seconds?, timed_out?, tail?, why?}
 */
async function ensureSetup(dir, cfg, { force = false, timeoutS } = {}) {
  const plan = setupPlan(dir, cfg, { force });
  if (plan.skip) return plan.skip;
  const r = await runConfigured(plan.cmd, { cwd: dir, timeoutS: timeoutS || cfg.limits.full_timeout_s, key: 'commands.setup' });
  try { writeJSON(path.join(dir, SETUP_STAMP), { hash: plan.hash, ok: r.exit === 0, at: nowISO() }); } catch { /* read-only tree: run again next time */ }
  return { ran: true, ...runView(r) };
}

/**
 * Whether setup must run in dir. -> {skip: <ensureSetup result>} when it need not run,
 * else {cmd, hash}.
 */
function setupPlan(dir, cfg, { force = false } = {}) {
  const cmd = cfg.commands && cfg.commands.setup;
  const empty = !cmd || (Array.isArray(cmd) ? cmd.every((c) => !String(c).trim()) : !String(cmd).trim());
  if (empty) return { skip: { ran: false, ok: true, why: 'commands.setup is not set' } };
  const hash = setupHash(dir, cfg);
  const stamp = readJSON(path.join(dir, SETUP_STAMP), null);
  if (!force && stamp && stamp.hash === hash && stamp.ok) return { skip: { ran: false, ok: true, why: 'manifests unchanged since the last setup' } };
  return { cmd, hash };
}

// ---------------------------------------------------------------- detached jobs (calls under 150 s)

const JOB_MAX_WAIT_S = 540;
const JOB_POLL_MS = 150;

function jobsDir(root) { return path.join(root, '.factory', 'jobs'); }

function realOr(p) { try { return fs.realpathSync(p); } catch { return path.resolve(p); } }

/** Job key: the worktree, the job name and its arguments. */
function jobKey(here, name, positional) {
  return crypto.createHash('sha256').update(`${realOr(here)}\0${name}\0${JSON.stringify(positional || [])}`).digest('hex').slice(0, 16);
}

function jobPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** What a finished job prints (once). */
function jobOutcome(st) {
  if (st.state === 'done' && st.result && typeof st.result === 'object') return st.result;
  return { ok: false, problems: [`${st.label || st.name} stopped without a result: ${st.error || 'no detail'} (log: ${st.log || 'none'})`] };
}

function jobRunningView(st, attached) {
  const started = Date.parse(st.started);
  return {
    ok: null, running: true, job: st.label || st.name, attached,
    started: st.started, elapsed_s: Number.isFinite(started) ? Math.round((Date.now() - started) / 1000) : null,
    note: 'still running: run the exact same command again to wait for the result',
  };
}

/**
 * Runs JOBS[name] in a detached worker, or attaches to the one already running for the same
 * worktree, name and arguments. Waits up to --wait seconds (default limits.gate_wait_s).
 * opts: {positional, label, fingerprint (true: a result counts only for the same working files)}.
 * -> the job's result, or {ok:null, running:true, ...}
 */
async function viaJob(ctx, name, opts = {}) {
  const { root, here, cfg, flags = {} } = ctx;
  const positional = opts.positional || [];
  const label = opts.label || name;
  const key = jobKey(here, name, positional);
  const file = path.join(jobsDir(root), `${key}.json`);
  const logFile = path.join(jobsDir(root), `${key}.log`);
  const deflt = (cfg.limits && Number.isInteger(cfg.limits.gate_wait_s)) ? cfg.limits.gate_wait_s : 150;
  const waitS = Math.min(JOB_MAX_WAIT_S, Math.max(0, flagInt(flags, 'wait', deflt)));
  const fp = opts.fingerprint ? worktreeTree(here) : null;
  let child = null;
  let childExited = false;
  let attached = false;
  let myRun = null;
  const early = await withLock(root, () => {
    const st = readJSON(file, null);
    // A result counts only for the working files it ran on (as they were at its start or end:
    // a test run may leave files behind). A running job is always attached to.
    const sameFiles = !opts.fingerprint || (st && (st.fingerprint === fp || st.fingerprint_end === fp));
    if (st && st.state === 'running' && jobPidAlive(st.pid)) {
      attached = true; myRun = st.run; return null;
    }
    if (st && st.state !== 'running' && !st.delivered && sameFiles) {
      writeJSON(file, { ...st, delivered: true });
      return { result: jobOutcome(st) };
    }
    fs.mkdirSync(jobsDir(root), { recursive: true });
    myRun = crypto.randomBytes(6).toString('hex');
    const status = {
      name, label, key, run: myRun, root, here, positional, flags: opts.flags || {}, fingerprint: fp,
      state: 'running', pid: null, started: nowISO(), delivered: false, log: path.relative(root, logFile).split(path.sep).join('/'),
    };
    writeJSON(file, status);
    const fd = fs.openSync(logFile, 'a');
    try {
      child = spawn(process.execPath, [__filename, '--factory-job', file, myRun], { cwd: here, detached: true, stdio: ['ignore', fd, fd], env: process.env });
    } finally {
      fs.closeSync(fd);
    }
    child.on('exit', () => { childExited = true; });
    child.unref();
    writeJSON(file, { ...status, pid: child.pid });
    return null;
  });
  if (early) return early.result;

  const deadline = Date.now() + waitS * 1000;
  for (;;) {
    const st = readJSON(file, null);
    if (!st || st.run !== myRun) return { ok: null, running: true, job: label, note: 'another call replaced this job: run the exact same command again' };
    if (st.state !== 'running') {
      const out = await withLock(root, () => {
        const cur = readJSON(file, null);
        if (!cur || cur.run !== myRun) return null;
        writeJSON(file, { ...cur, delivered: true });
        return jobOutcome(cur);
      });
      if (out) return out;
      continue;
    }
    const dead = child ? childExited : !jobPidAlive(st.pid);
    if (dead) {
      await sleep(300);
      const again = readJSON(file, null);
      if (again && again.run === myRun && again.state !== 'running') continue;
      const logTail = (() => { try { return tail(fs.readFileSync(logFile, 'utf8'), 6, 400); } catch { return ''; } })();
      await withLock(root, () => {
        const cur = readJSON(file, null);
        if (cur && cur.run === myRun && cur.state === 'running') writeJSON(file, { ...cur, state: 'failed', delivered: true, finished: nowISO(), error: 'the job exited without a result' });
      });
      return { ok: false, problems: [`${label}: the job exited without a result${logTail ? `: ${logTail}` : ''}`] };
    }
    if (Date.now() >= deadline) return jobRunningView(st, attached);
    await sleep(Math.min(JOB_POLL_MS, Math.max(10, deadline - Date.now())));
  }
}

/** The job worker: this file run as `node build.js --factory-job <status file> <run>`. */
async function jobWorker(file, run) {
  const st = readJSON(file);
  if (st.run !== run) return;
  const { loadConfig } = require('./config');
  const cfg = loadConfig(st.root);
  const ctx = { root: st.root, here: st.here, cfg, flags: st.flags || {}, positional: st.positional || [] };
  let result = null;
  let error = null;
  try {
    const fn = JOBS[st.name];
    if (!fn) throw new Error(`unknown job ${st.name}`);
    result = await fn(ctx);
  } catch (e) {
    error = clip(e && e.message ? e.message : String(e), 600);
  }
  let fingerprintEnd = null;
  if (st.fingerprint) { try { fingerprintEnd = worktreeTree(st.here); } catch { /* none */ } }
  await withLock(st.root, () => {
    const cur = readJSON(file, null);
    if (!cur || cur.run !== run || cur.state !== 'running') return;
    writeJSON(file, { ...cur, state: result ? 'done' : 'failed', finished: nowISO(), result, error, fingerprint_end: fingerprintEnd });
  });
}

// ---------------------------------------------------------------- test runs

/** True when a configured command is set (non-empty string or list). */
function isSet(cmd) {
  if (Array.isArray(cmd)) return cmd.some((c) => String(c).trim());
  return typeof cmd === 'string' && cmd.trim() !== '';
}

/** The card's test files that exist under dir. */
function existingTests(dir, card) {
  return (card.tests || []).map(normPath).filter((t) => fs.existsSync(path.join(dir, t)));
}

/**
 * Runs the card's existing test files with commands.test_files (or the full suite when
 * test_files is not set). -> run view plus {files, problems?}
 */
async function runCardTests(dir, cfg, card, timeoutS) {
  const files = existingTests(dir, card);
  if (!files.length) {
    const missing = (card.tests || []).join(', ') || '(the card lists no tests)';
    return { ok: false, exit: null, seconds: 0, timed_out: false, tail: '', files, problems: [`none of the card's test files exist yet: ${missing}`] };
  }
  if (!isSet(cfg.commands.test_files)) {
    if (!isSet(cfg.commands.full)) return { ok: false, exit: null, seconds: 0, timed_out: false, tail: '', files, problems: ['commands.test_files and commands.full are not set'] };
    const r = await runConfigured(cfg.commands.full, { cwd: dir, timeoutS, key: 'commands.full' });
    return runView(r, { files, note: 'commands.test_files is not set: ran the full suite' });
  }
  const r = await runConfigured(cfg.commands.test_files, { cwd: dir, timeoutS, files, key: 'commands.test_files' });
  return runView(r, { files });
}

// ---------------------------------------------------------------- changes in a worktree

/**
 * Files changed in the working tree compared with `base` (tracked changes, staged or not,
 * plus untracked files that are not ignored). -> sorted unique list
 */
function changedSince(cwd, base) {
  const tracked = zList(cwd, ['diff', '--name-only', '--no-renames', '-z', base]);
  const untracked = zList(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set([...tracked, ...untracked].map(normPath))].sort();
}

/** Parses `git diff -U0` text into added lines [{file, line, text}]. */
function parseAdded(diffText) {
  const res = [];
  let file = null;
  let line = 0;
  for (const l of diffText.split('\n')) {
    if (l.startsWith('+++ ')) {
      const p = l.slice(4).replace(/\t$/, '');
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      continue;
    }
    if (l.startsWith('--- ') || l.startsWith('diff --git')) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { line = parseInt(h[1], 10); continue; }
    if (file && l.startsWith('+')) { res.push({ file, line, text: l.slice(1) }); line++; }
  }
  return res;
}

/** Reads a small text file's lines (skips files over 2 MB or with NUL bytes). */
function fileLines(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return null;
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  } catch { return null; }
}

/** Added lines of the working tree vs base, untracked files included. */
function workingAddedLines(cwd, base) {
  const r = git(['-c', 'core.quotepath=off', 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', base], cwd);
  const out = r.ok ? parseAdded(r.stdout) : [];
  for (const f of zList(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])) {
    const lines = fileLines(path.join(cwd, f));
    if (lines) lines.forEach((text, i) => out.push({ file: normPath(f), line: i + 1, text }));
  }
  return out;
}

/**
 * Added line count of the working tree vs base (renames and copies detected, untracked counted).
 * A word-for-word copy of a library/ or codebase/ file counts 0 lines, as in the gate. -> {added, copies}
 */
function workingAddedCount(cwd, base) {
  const grown = []; // [{file, added}]: the files that add lines
  const r = git(['diff', '--numstat', '-M', '-C', '-z', base], cwd);
  if (r.ok) for (const f of parseNumstat(r.stdout)) if (f.added) grown.push({ file: f.file, added: f.added });
  for (const f of zList(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])) {
    const lines = fileLines(path.join(cwd, f));
    if (lines && lines.length) grown.push({ file: f, added: lines.length });
  }
  const copies = new Set(referenceCopies(cwd, base, grown.map((g) => g.file)));
  const added = grown.reduce((n, g) => n + (copies.has(g.file) ? 0 : g.added), 0);
  return { added, copies: [...copies].map(normPath) };
}

/** The files of the list whose working copy is word for word a library/ or codebase/ file at base. */
function referenceCopies(cwd, base, files) {
  const list = files.filter((f) => !/[\r\n]/.test(f)); // hash-object reads one path per line
  if (!list.length) return [];
  const refs = referenceBlobs(cwd, base);
  if (!refs.size) return [];
  const r = git(['hash-object', '--stdin-paths'], cwd, { input: `${list.join('\n')}\n` });
  if (!r.ok) return [];
  const ids = r.stdout.split('\n');
  return list.filter((f, i) => refs.has(ids[i]));
}

/** Scope problems for a list of changed files: outside may_touch or protected. */
function scopeProblems(files, card, cfg) {
  const outside = files.filter((f) => !matchAny(card.may_touch || [], f));
  const prot = files.filter((f) => matchAny(cfg.protected || [], f));
  const problems = [];
  if (outside.length) problems.push(`outside may_touch: ${outside.slice(0, 12).join(', ')}${outside.length > 12 ? ` (+${outside.length - 12} more)` : ''}`);
  if (prot.length) problems.push(`protected: ${prot.slice(0, 12).join(', ')}`);
  return { outside, prot, problems };
}

/**
 * Size verdict for an added-line count. copies: the files left out of the count because they are
 * word-for-word copies of library/ or codebase/ files. -> {ok, warn, detail}
 */
function sizeVerdict(added, cfg, copies = []) {
  const warnAt = cfg.limits.card_added_warn;
  const failAt = cfg.limits.card_added_fail;
  const shown = copies.slice(0, 3).join(', ') + (copies.length > 3 ? ` (+${copies.length - 3} more)` : '');
  const note = copies.length ? `; not counted: ${copies.length} unchanged ${copies.length === 1 ? 'copy' : 'copies'} of library/ or codebase/ files (${shown})` : '';
  if (added > failAt) return { ok: false, warn: false, detail: `${added} added lines (limit ${failAt}): split the card${note}` };
  if (added > warnAt) return { ok: true, warn: true, detail: `${added} added lines (above ${warnAt}: large)${note}` };
  return { ok: true, warn: false, detail: `${added} added lines${note}` };
}

// ---------------------------------------------------------------- branches

/** Worktrees that have refs/heads/<branch> checked out: [{path, clean}] (excluding cwd). */
function otherCheckouts(cwd, branch) {
  const r = git(['worktree', 'list', '--porcelain'], cwd);
  if (!r.ok) return [];
  const here = fs.realpathSync(cwd);
  const out = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) cur = { path: line.slice(9) };
    else if (line.startsWith('branch ') && cur && line.slice(7) === `refs/heads/${branch}`) {
      let real = cur.path;
      try { real = fs.realpathSync(cur.path); } catch { /* gone */ }
      if (real !== here) out.push({ path: cur.path, exists: fs.existsSync(cur.path) });
    }
  }
  return out;
}

/**
 * Switches cwd to an existing branch. A branch still checked out in an old, clean worktree
 * (an earlier builder's) is released there first by detaching that worktree's HEAD.
 * -> null on success, else a problem string.
 */
function switchTo(cwd, branch) {
  if (currentBranch(cwd) === branch) return null;
  for (const o of otherCheckouts(cwd, branch)) {
    if (!o.exists) { git(['worktree', 'prune'], cwd); continue; }
    const st = git(['status', '--porcelain', '--untracked-files=normal'], o.path);
    if (!st.ok || st.stdout.trim()) return `${branch} is checked out with uncommitted changes in ${o.path}; finish or discard that work first`;
    const d = git(['checkout', '-q', '--detach'], o.path);
    if (!d.ok) return `cannot release ${branch} from ${o.path}: ${tail(d.stderr, 2, 200)}`;
  }
  const r = git(['checkout', '-q', branch], cwd);
  return r.ok ? null : `cannot switch to ${branch}: ${tail(r.stderr, 3, 300)}`;
}

/** Creates branch at start and switches to it. -> null or a problem string. */
function createAndSwitch(cwd, branch, start) {
  const r = git(['checkout', '-q', '-b', branch, start], cwd);
  return r.ok ? null : `cannot create ${branch}: ${tail(r.stderr, 3, 300)}`;
}

/** True when the worktree has uncommitted, non-ignored changes. */
function isDirty(cwd) {
  const r = git(['status', '--porcelain', '--untracked-files=normal'], cwd);
  return !r.ok || r.stdout.trim() !== '';
}

/** check_ok for a head: the .factory-check stamp passed for that commit or its exact tree. */
function checkOkFor(dir, head) {
  const stamp = readJSON(path.join(dir, CHECK_STAMP), null);
  if (!stamp || stamp.ok !== true) return false;
  if (stamp.sha === head) return true;
  return !!stamp.tree && stamp.tree === treeOf(dir, head);
}

/**
 * check_ok from the factory state (every builder call gets a fresh worktree, so the stamp is
 * often missing): the gate passed for this head at this round, by its evidence file or the
 * board's round record.
 */
function gatePassedFor(root, id, round, head) {
  if (!head || !Number.isInteger(round)) return false;
  const ev = readJSON(statePath(root, 'evidence', id, `r${round}-${String(head).slice(0, 8)}.json`), null);
  if (ev && ev.sha === head && ev.ok === true) return true;
  let board = null;
  try { board = loadBoard(root); } catch { return false; }
  const e = board && board.cards && board.cards[id];
  return !!(e && Array.isArray(e.rounds) && e.rounds.some((r) => r && r.round === round && r.sha === head && r.gate_ok === true));
}

/** True once a plan is saved (then empty test commands fail instead of warning). */
function planSaved(root) {
  try { return Boolean(loadBoard(root).plan.saved); } catch { return false; }
}

// ---------------------------------------------------------------- commands

function modeOf(flags) {
  if (flags.attack && flags.probe) usage('use --attack or --probe, not both');
  return flags.attack ? 'attack' : flags.probe ? 'probe' : 'card';
}

function branchFor(mode, id, round) {
  if (mode === 'attack') return `atk/${id}-r${round}`;
  if (mode === 'probe') return `ptest/${id}`;
  return `card/${id}`;
}

async function cmdBegin(argv, ctx) {
  const { root, here, cfg, flags } = ctx;
  const id = ctx.positional[0];
  if (!id) usage('usage: begin <id> --round <r> [--attack] [--probe]');
  if (!ID_RE.test(id)) usage(`bad card id: ${id}`);
  const round = roundFlag(flags);
  const mode = modeOf(flags);
  if (inMain(ctx)) return notInMain('begin');
  const card = cardFor(root, id);
  if (!card && mode !== 'probe') return { ok: false, problems: [`no card ${id}`] };
  const main = mainName(cfg);
  const branch = branchFor(mode, id, round);
  const existed = branchExists(here, branch);
  if (isDirty(here) && currentBranch(here) !== branch) {
    return { ok: false, branch, problems: ['this worktree has uncommitted changes on another branch: commit or discard them before begin'] };
  }
  let problem = null;
  if (existed) problem = switchTo(here, branch);
  else if (mode === 'attack') {
    const cardHead = headSha(here, `card/${id}`);
    if (!cardHead) return { ok: false, branch, problems: [`card/${id} does not exist: the card has no commit to attack yet`] };
    problem = createAndSwitch(here, branch, cardHead);
  } else {
    const start = headSha(here, main);
    if (!start) return { ok: false, branch, problems: [`branch ${main} does not exist`] };
    problem = createAndSwitch(here, branch, start);
  }
  if (problem) return { ok: false, branch, problems: [problem] };

  const head = headSha(here);
  const base = mode === 'attack' ? (headSha(here, `card/${id}`) || head) : (mergeBase(here, main, head) || headSha(here, main));
  let existing = null;
  if (existed) {
    const t = trailersOf(here, head);
    const r = t.card === id ? t.round : null;
    // In card mode the gate result counts too: a restarted builder works in a fresh worktree.
    existing = { round: r, check_ok: checkOkFor(here, head) || (mode === 'card' && gatePassedFor(root, id, r, head)) };
  }
  if (mode === 'card' && card) {
    await mutate(root, (board) => {
      const e = board.cards[id];
      if (!e) return false;
      e.branch = branch;
      e.base = base;
      e.updated = nowISO();
      return { ev: 'begin', card: id, round, branch, head };
    });
  }
  // Setup can take minutes (a first install): it runs as a job whenever it must run.
  const plan = setupPlan(here, cfg);
  const setup = plan.skip ? plan.skip : await viaJob(ctx, 'setup-auto', { label: 'setup (begin)' });
  if (setup.running) {
    return { ok: null, running: true, branch, head, base, round, existing, mode, setup, note: 'setup is still running: run the exact same begin command again' };
  }
  const out = { ok: setup.ok === true, branch, head, base, round, existing, mode, setup };
  if (!out.ok) out.problems = [`setup failed (exit ${setup.exit}): fix it or tell the lead; output: ${clip(setup.tail || (setup.problems || []).join('; '), 600)}`];
  return out;
}

async function cmdSetup(argv, ctx) {
  const plan = setupPlan(ctx.here, ctx.cfg, { force: true });
  if (plan.skip) return { ok: true, exit: 0, seconds: 0, timed_out: false, tail: '', skipped: true, why: plan.skip.why };
  return viaJob(ctx, 'setup', { label: 'setup' });
}

async function cmdTest(argv, ctx) {
  const { root, here, cfg, flags } = ctx;
  const timeoutS = cfg.limits.command_timeout_s;
  if (flags.full) {
    if (!isSet(cfg.commands.full)) return { ok: false, exit: null, seconds: 0, timed_out: false, tail: '', problems: ['commands.full is not set'] };
    return viaJob(ctx, 'test-full', { label: 'test --full', fingerprint: true });
  }
  if (flags.files !== undefined) {
    if (flags.files === true) usage('usage: test --files <file> [<file> ...]');
    const files = [String(flags.files), ...ctx.positional].map(normPath);
    const problems = [];
    for (const f of files) {
      if (path.isAbsolute(f) || f.split('/').includes('..')) problems.push(`${f}: give paths relative to the worktree, without ..`);
      else if (!fs.existsSync(path.join(here, f))) problems.push(`${f}: no such file`);
    }
    if (problems.length) return { ok: false, exit: null, seconds: 0, timed_out: false, tail: '', problems };
    if (!isSet(cfg.commands.test_files)) return { ok: false, exit: null, seconds: 0, timed_out: false, tail: '', problems: ['commands.test_files is not set'] };
    return runView(await runConfigured(cfg.commands.test_files, { cwd: here, timeoutS, files, key: 'commands.test_files' }), { files });
  }
  const id = ctx.positional[0];
  if (!id) usage('usage: test <id> | test --full | test --files <f...>');
  const card = cardFor(root, id);
  if (!card) return { ok: false, exit: null, seconds: 0, timed_out: false, tail: '', problems: [`no card ${id}`] };
  return runCardTests(here, cfg, card, timeoutS);
}

async function cmdRun(argv, ctx) {
  const name = ctx.positional[0];
  if (!name) usage('usage: run <name>   (a command from config commands.*)');
  const cmds = ctx.cfg.commands || {};
  if (!Object.prototype.hasOwnProperty.call(cmds, name) || !isSet(cmds[name])) {
    const names = Object.keys(cmds).filter((k) => isSet(cmds[k]));
    return { ok: false, exit: null, seconds: 0, timed_out: false, tail: '', problems: [`no configured command "${name}" (set: ${names.join(', ') || 'none'})`] };
  }
  return runView(await runConfigured(cmds[name], { cwd: ctx.here, timeoutS: ctx.cfg.limits.command_timeout_s, key: `commands.${name}` }));
}

/** The card id from the current branch (card/<id> or atk/<id>-r<r>), or null. */
function cardFromBranch(cwd) {
  const b = currentBranch(cwd) || '';
  let m = /^card\/(.+)$/.exec(b);
  if (m) return m[1];
  m = /^atk\/(.+)-r\d+$/.exec(b);
  return m ? m[1] : null;
}

async function cmdDepsAdd(argv, ctx) {
  const pkg = ctx.positional[0];
  if (!pkg) usage('usage: deps add <pkg>');
  if (inMain(ctx)) return notInMain('deps add');
  const id = cardFromBranch(ctx.here);
  if (!id) return { ok: false, problems: ['not on a card branch: run begin first'] };
  const card = cardFor(ctx.root, id);
  if (!card) return { ok: false, problems: [`no card ${id}`] };
  const want = depName(pkg);
  const hit = (card.deps || []).find((d) => depName(d) === want);
  if (!hit) return { ok: false, card: id, problems: [`${want} is not in card ${id}'s deps (${(card.deps || []).join(', ') || 'none'}); a new package needs a re-card (report NEED)`] };
  const cmd = ctx.cfg.commands.add_dep;
  if (!isSet(cmd)) return { ok: false, card: id, problems: ['commands.add_dep is not set'] };
  // Use the card's pinned spec when the caller gave only the name.
  const spec = pkg.includes('@', pkg.startsWith('@') ? 1 : 0) ? pkg : hit;
  if (/\s/.test(spec)) return { ok: false, card: id, problems: ['a package name has no spaces'] };
  return viaJob(ctx, 'deps add', { positional: [id, spec], label: `deps add ${spec}` });
}

async function depsAddNow(ctx) {
  const [id, spec] = ctx.positional;
  const r = await runConfigured(ctx.cfg.commands.add_dep, { cwd: ctx.here, timeoutS: ctx.cfg.limits.command_timeout_s, pkg: spec, key: 'commands.add_dep' });
  return runView(r, { card: id, pkg: spec });
}

async function cmdCheck(argv, ctx) {
  const id = ctx.positional[0];
  if (!id) usage('usage: check <id>');
  if (inMain(ctx)) return notInMain('check');
  if (!cardFor(ctx.root, id)) return { ok: false, steps: [], problems: [`no card ${id}`] };
  return viaJob(ctx, 'check', { positional: [id], label: `check ${id}`, fingerprint: true });
}

/** The check itself (run by the job worker). */
async function checkNow(ctx) {
  const { root, here, cfg } = ctx;
  const id = ctx.positional[0];
  const card = cardFor(root, id);
  if (!card) return { ok: false, steps: [], problems: [`no card ${id}`] };
  const main = mainName(cfg);
  const head = headSha(here);
  const merging = mergeHead(here);
  // While a sync merge is open, main's incoming files are not the card's changes.
  const base = merging || mergeBase(here, main, 'HEAD') || headSha(here, main);
  const steps = [];
  const add = (name, ok, detail) => steps.push({ name, ok, detail: clip(detail, 300) });

  const files = changedSince(here, base);
  const sc = scopeProblems(files, card, cfg);
  add('scope', !sc.problems.length && files.length > 0,
    sc.problems.length ? sc.problems.join('; ') : files.length ? `${files.length} files, all inside may_touch` : 'no changes yet');

  const wa = workingAddedCount(here, base);
  const sz = sizeVerdict(wa.added, cfg, wa.copies);
  add('size', sz.ok, sz.detail);

  const keyFiles = files.filter((f) => isKeyFile(f) && fs.existsSync(path.join(here, f)));
  const secrets = scanSecrets(workingAddedLines(here, base));
  add('secrets', !keyFiles.length && !secrets.length,
    keyFiles.length || secrets.length
      ? [...keyFiles.map((f) => `${f} is a key or .env file`), ...secrets.map((s) => `${s.file}:${s.line} looks like a ${s.kind}`)].slice(0, 6).join('; ')
      : 'no key files or secret patterns');

  const missing = (card.tests || []).filter((t) => !fs.existsSync(path.join(here, normPath(t))));
  const docsOnly = !(card.tests || []).length;
  add('tests-exist', !missing.length, docsOnly ? 'no tests (docs card)' : missing.length ? `missing: ${missing.join(', ')}` : `${card.tests.length} test files present`);

  const timeoutS = cfg.limits.command_timeout_s;
  let hint = null; // the first sandbox denial a configured command ran into
  const note = (r) => { if (!hint && r && r.sandbox_hint) hint = r.sandbox_hint; return r; };
  if (docsOnly) add('card-tests', true, 'no tests (docs card)');
  else if (!isSet(cfg.commands.test_files)) {
    // Once a plan is saved the gate fails on an empty commands.test_files, so check says so too.
    if (planSaved(root)) add('card-tests', false, 'commands.test_files is empty: the gate fails until the owner sets it');
    else add('card-tests', true, 'commands.test_files is not set: the full suite covers them');
  } else {
    const t = note(await runCardTests(here, cfg, card, timeoutS));
    add('card-tests', t.ok, t.problems ? t.problems.join('; ') : `exit ${t.exit}${t.timed_out ? ' (timed out)' : ''} in ${t.seconds}s${t.ok ? '' : `: ${tail(t.tail, 6, 240)}`}`);
  }
  if (!isSet(cfg.commands.full)) add('full', false, 'commands.full is not set');
  else {
    const f = note(runView(await runConfigured(cfg.commands.full, { cwd: here, timeoutS, key: 'commands.full' })));
    add('full', f.ok, `exit ${f.exit}${f.timed_out ? ' (timed out)' : ''} in ${f.seconds}s${f.ok ? '' : `: ${tail(f.tail, 6, 240)}`}`);
  }
  for (const name of ['lint', 'typecheck']) {
    if (!isSet(cfg.commands[name])) continue;
    const r = note(runView(await runConfigured(cfg.commands[name], { cwd: here, timeoutS, key: `commands.${name}` })));
    add(name, r.ok, `exit ${r.exit}${r.timed_out ? ' (timed out)' : ''}${r.ok ? '' : `: ${tail(r.tail, 6, 240)}`}`);
  }
  const ok = steps.every((s) => s.ok);
  const tree = worktreeTree(here);
  writeJSON(path.join(here, CHECK_STAMP), { card: id, sha: head, tree, ok, at: nowISO() });
  return { ok, steps, sha: head, files: files.slice(0, 40), ...(hint ? { sandbox_hint: hint } : {}) };
}

/** The jobs a detached worker can run (see viaJob). */
const JOBS = {
  setup: async (ctx) => {
    const { ran, ...rest } = await ensureSetup(ctx.here, ctx.cfg, { force: true });
    return ran ? rest : { ok: true, exit: 0, seconds: 0, timed_out: false, tail: '', skipped: true, why: rest.why };
  },
  'setup-auto': (ctx) => ensureSetup(ctx.here, ctx.cfg),
  'deps add': depsAddNow,
  check: checkNow,
  'test-full': async (ctx) => runView(await runConfigured(ctx.cfg.commands.full, { cwd: ctx.here, timeoutS: ctx.cfg.limits.command_timeout_s, key: 'commands.full' })),
};

// Reads -m "<message>" (or --message / --m) from the raw argv.
function messageArg(argv, flags) {
  const i = argv.indexOf('-m');
  if (i !== -1) return argv[i + 1] === undefined ? '' : String(argv[i + 1]);
  if (typeof flags.message === 'string') return flags.message;
  if (typeof flags.m === 'string') return flags.m;
  return null;
}

// Positional words without the -m value.
function positionalNoMessage(argv, positional) {
  const i = argv.indexOf('-m');
  if (i === -1) return positional;
  const msg = argv[i + 1];
  const out = [...positional];
  const a = out.indexOf('-m');
  if (a !== -1) out.splice(a, msg === undefined ? 1 : 2);
  return out;
}

/** True when the file's working content equals its content at ref (both missing counts as equal). */
function sameAsRef(cwd, ref, file) {
  const atRef = git(['rev-parse', '--verify', '--quiet', `${ref}:${file}`], cwd);
  const exists = fs.existsSync(path.join(cwd, file));
  if (!atRef.ok) return !exists;
  if (!exists) return false;
  const h = git(['hash-object', '--', file], cwd);
  return h.ok && h.stdout.trim() === atRef.stdout.trim();
}

/** Commit message with the Card and Round trailers as its last paragraph. */
function commitMessage(msg, id, round) {
  const first = String(msg).replace(/\s+/g, ' ').trim()
    .replace(/\b(Card|Round):\s*\S+/g, '').trim().slice(0, 200) || `card ${id} round ${round}`;
  return `${first}\n\nCard: ${id}\nRound: ${round}\n`;
}

/** Extra git config when no committer identity is set (so commits work on a fresh machine). */
function identityArgs(cwd) {
  const r = git(['var', 'GIT_COMMITTER_IDENT'], cwd);
  return r.ok ? [] : ['-c', 'user.name=Factory', '-c', 'user.email=factory@localhost'];
}

async function cmdCommit(argv, ctx) {
  const { root, here, cfg, flags } = ctx;
  const pos = positionalNoMessage(argv, ctx.positional);
  const id = pos[0];
  if (!id) usage('usage: commit <id> --round <r> -m "<message>" [--attack] [--probe]');
  const round = roundFlag(flags);
  const msg = messageArg(argv, flags);
  if (msg === null || !msg.trim()) usage('commit needs -m "<message>"');
  const mode = modeOf(flags);
  if (inMain(ctx)) return notInMain('commit');
  const card = cardFor(root, id);
  if (!card && mode !== 'probe') return { ok: false, problems: [`no card ${id}`] };
  const branch = branchFor(mode, id, round);
  const cur = currentBranch(here);
  if (cur !== branch) return { ok: false, branch: cur, problems: [`you are on ${cur || 'a detached HEAD'}, not ${branch}: run begin ${id} --round ${round}${mode === 'card' ? '' : ` --${mode}`} first`] };

  const merging = mode === 'card' ? mergeHead(here) : null;
  const changed = changedSince(here, 'HEAD');
  const untracked = new Set(zList(here, ['ls-files', '--others', '--exclude-standard', '-z']).map(normPath));
  if (merging) {
    const unmerged = zList(here, ['diff', '--name-only', '--diff-filter=U', '-z']);
    const marked = unmerged.filter((f) => {
      const lines = fileLines(path.join(here, f));
      return lines && lines.some((l) => /^(<{7}|>{7})( |$)/.test(l));
    });
    if (marked.length) return { ok: false, conflicts: marked, problems: [`resolve the conflict markers first: ${marked.join(', ')}`] };
  }
  const outside = [];
  for (const f of changed) {
    let allowed;
    if (mode === 'probe') allowed = f === 'ptest.txt';
    else if (mode === 'attack') allowed = untracked.has(f) && isTestFile(cfg, f) && !matchAny(cfg.protected, f);
    else allowed = (matchAny(card.may_touch, f) && !matchAny(cfg.protected, f)) || (merging && sameAsRef(here, merging, f));
    if (!allowed) outside.push(f);
  }
  if (outside.length) {
    const what = mode === 'probe' ? 'probe mode commits only ptest.txt'
      : mode === 'attack' ? 'attack mode commits only new test files'
        : `only files inside may_touch (${card.may_touch.join(', ')}) can be committed`;
    return { ok: false, outside, files: [], problems: [`${what}; outside: ${outside.slice(0, 20).join(', ')}. Undo those changes, or report NEED if the card must change them.`] };
  }
  const head = headSha(here);
  if (mode === 'attack' && !changed.length) {
    // An attack commit must add at least one new test file. Nothing new is fine only when this
    // branch already holds an attack commit with new test files (a repeated commit).
    const cardHead = headSha(here, `card/${id}`);
    const t = head ? trailersOf(here, head) : { card: null, round: null };
    const range = cardHead ? git(['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${cardHead}...HEAD`], here) : { ok: false };
    const committed = range.ok ? range.stdout.split('\0').filter(Boolean).map(normPath).filter((f) => isTestFile(cfg, f)) : [];
    if (head !== cardHead && committed.length && t.card === id && t.round === round) return { ok: true, sha: head, files: [], branch, already: true, tests: committed };
    return { ok: false, files: [], problems: ['attack mode needs at least one new test file (matching test_globs): write the attack tests, then commit'] };
  }
  if (!changed.length && !merging) {
    const t = head ? trailersOf(here, head) : { card: null, round: null };
    if (t.card === id && t.round === round) return { ok: true, sha: head, files: [], branch, already: true };
  }
  if (changed.length) {
    const add = git(['add', '-A', '--', ...changed], here);
    if (!add.ok) return { ok: false, problems: [`git add failed: ${tail(add.stderr, 3, 300)}`] };
  }
  const args = [...identityArgs(here), 'commit', '-q', '--allow-empty', '-F', '-'];
  const r = git(args, here, { input: commitMessage(msg, id, round) });
  if (!r.ok) return { ok: false, problems: [`git commit failed: ${tail(r.stderr || r.stdout, 4, 400)}`] };
  const sha = headSha(here);
  await mutate(root, (board) => {
    if (mode === 'card' && board.cards[id]) { board.cards[id].branch = branch; board.cards[id].updated = nowISO(); }
    return { ev: 'commit', card: id, round, mode, sha, files: changed.length };
  });
  return { ok: true, sha, files: changed, branch };
}

async function cmdSync(argv, ctx) {
  const { here, cfg } = ctx;
  const id = ctx.positional[0];
  if (!id) usage('usage: sync <id>');
  if (inMain(ctx)) return notInMain('sync');
  const branch = `card/${id}`;
  if (currentBranch(here) !== branch) return { ok: false, conflicts: [], problems: [`you are not on ${branch}: run begin ${id} --round <r> first`] };
  if (mergeHead(here)) return { ok: false, conflicts: zList(here, ['diff', '--name-only', '--diff-filter=U', '-z']), problems: ['a merge is already in progress: resolve the files, then commit'] };
  if (isDirty(here)) return { ok: false, conflicts: [], problems: ['commit your changes first (commit <id> --round <r> -m ...), then sync'] };
  const main = mainName(cfg);
  const before = headSha(here);
  const r = git([...identityArgs(here), 'merge', '--no-edit', main], here);
  if (r.ok) {
    const head = headSha(here);
    return {
      ok: true, conflicts: [], merged: head !== before, head,
      ...(head !== before ? { note: `merged ${main}; commit with node factory/fac.js commit ${id} --round <r> -m "..." so the head carries the Card and Round trailers` } : {}),
    };
  }
  const conflicts = zList(here, ['diff', '--name-only', '--diff-filter=U', '-z']);
  if (!conflicts.length) {
    git(['merge', '--abort'], here);
    return { ok: false, conflicts: [], problems: [`git merge ${main} failed: ${tail(r.stderr || r.stdout, 4, 400)}`] };
  }
  return {
    ok: false, conflicts,
    problems: [`merging ${main} conflicts in ${conflicts.length} file(s): edit them to keep both sides' intent, remove the markers, run check, then commit ${id} --round <r> -m "merge main"`],
  };
}

const commands = {
  begin: cmdBegin,
  setup: cmdSetup,
  test: cmdTest,
  run: cmdRun,
  'deps add': cmdDepsAdd,
  check: cmdCheck,
  commit: cmdCommit,
  sync: cmdSync,
};

const help = {
  begin: 'begin <id> --round <r> [--attack] [--probe]',
  setup: 'setup',
  test: 'test <id> | test --full | test --files <f...>',
  run: 'run <name>',
  'deps add': 'deps add <pkg>',
  check: 'check <id>',
  commit: 'commit <id> --round <r> -m "<message>" [--attack] [--probe]',
  sync: 'sync <id>',
};

module.exports = {
  SETUP_STAMP, CHECK_STAMP, MANIFESTS, SECRET_PATTERNS,
  mainName, inMain, roundFlag, isKeyFile, scanSecrets, isTestFile, isSet, runView, depName, trailersOf,
  setupHash, ensureSetup, existingTests, runCardTests, scopeProblems, sizeVerdict, parseAdded, fileLines,
  worktreeTree, treeOf, checkOkFor, gatePassedFor, planSaved, cardFromBranch, setupPlan, viaJob, jobKey, jobsDir,
  commands, help,
};

// A detached job worker: `node factory/lib/build.js --factory-job <status file> <run>` (see viaJob).
if (require.main === module) {
  const i = process.argv.indexOf('--factory-job');
  if (i === -1) {
    process.stderr.write('build.js runs jobs started by fac.js; run node factory/fac.js help\n');
    process.exit(1);
  }
  jobWorker(process.argv[i + 1], process.argv[i + 2]).then(
    () => process.exit(0),
    (e) => { process.stderr.write(`job failed: ${e && e.stack ? e.stack : e}\n`); process.exit(1); },
  );
}
