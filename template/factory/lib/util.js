'use strict';
// Shared helpers for every factory module: processes, git, globs, JSON files,
// the state lock and argument parsing. Node built-ins only.
//
// Conventions other modules rely on:
// - run() is async (long commands, timeouts, process-group kill).
// - git() and the git helpers are sync (short commands, used everywhere).
// - git() never throws for a non-zero exit; gitOut() does.
// - Paths given to glob helpers use forward slashes and are relative to the repo root.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { AsyncLocalStorage } = require('node:async_hooks');

/** Programs a configured command may start (basename of its first token). */
const ALLOWED_BINS = Object.freeze([
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'deno', 'python', 'python3', 'pip', 'pip3', 'uv',
  'pytest', 'go', 'cargo', 'make', 'ruby', 'bundle', 'rake', 'php', 'composer', 'dotnet', 'java',
  'mvn', 'gradle',
]);

/** Text a configured command may never hold (shell features; commands run without a shell). */
const FORBIDDEN_IN_COMMANDS = Object.freeze([';', '|', '&', '>', '<', '`', '$(', '\n', '\r']);

/** Flags that never take a value (modules may add more by exporting `booleans`). */
const DEFAULT_BOOLEAN_FLAGS = Object.freeze([
  'pretty', 'brief', 'rounds', 'full', 'attack', 'probe', 'blocking', 'final', 'force', 'stop', 'help',
]);

const OUTPUT_CAP = 1024 * 1024; // bytes kept per stream by run(); the tail survives

/** Error for bad command-line use: fac.js prints it and exits 1. */
class UsageError extends Error {
  constructor(message) { super(message); this.name = 'UsageError'; this.usage = true; }
}

/** Throws a UsageError with the message. */
function usage(message) { throw new UsageError(message); }

/** Sleeps synchronously for ms milliseconds (used only for short git retry backoff). */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

/** Resolves after ms milliseconds. */
function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms))); }

/** Current time as an ISO string. FAC_NOW (an ISO string) overrides it for tests. */
function nowISO() {
  const fixed = process.env.FAC_NOW;
  if (fixed) {
    const d = new Date(fixed);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

/** 32-bit FNV-1a of a string over UTF-16 code units, as 8 hex digits (same as the workflows). */
function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** Last n lines of text, and at most maxChars characters (the end is kept). */
function tail(text, n = 40, maxChars = 2000) {
  if (text === null || text === undefined) return '';
  let s = String(text).replace(/\s+$/, '');
  const lines = s.split('\n');
  if (lines.length > n) s = lines.slice(-n).join('\n');
  if (s.length > maxChars) s = '...' + s.slice(s.length - maxChars + 3);
  return s;
}

/** Cuts a string to max characters, keeping the start. */
function clip(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 3)) + '...';
}

/** True for a plain object (not an array, not null). */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Deep copy of JSON data. */
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

/** Deep merge: plain objects merge key by key; arrays and scalars in `over` replace. Returns a new object. */
function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return clone(over === undefined ? base : over);
  const out = clone(base);
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(out[k]) && isPlainObject(v) ? deepMerge(out[k], v) : clone(v);
  }
  return out;
}

// ---------------------------------------------------------------- JSON files

/** Reads and parses a JSON file. A missing file returns `fallback` when one is given, else throws. */
function readJSON(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' && arguments.length > 1) return fallback;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    // Never echo the file's text (it may be a secret an agent pointed fac at): position only.
    throw new Error(`${file}: bad JSON: ${jsonErrorWhere(text, e)}`);
  }
}

/** Where a JSON parse error is ("at line 3, column 7"), without any of the file's text. */
function jsonErrorWhere(text, err) {
  const msg = String((err && err.message) || '');
  const m = /position (\d+)/.exec(msg);
  if (m) {
    const pos = Math.min(parseInt(m[1], 10), text.length);
    const before = text.slice(0, pos).split('\n');
    return `not valid JSON at line ${before.length}, column ${before[before.length - 1].length + 1}`;
  }
  if (/end of (JSON )?input/i.test(msg)) return 'not valid JSON: the text ends too early';
  return 'not valid JSON';
}

/** Writes text atomically (temp file in the same folder, then rename). Creates folders. */
function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

/** Writes JSON atomically, 2-space indented with a final newline. */
function writeJSON(file, data) {
  writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n');
}

// ---------------------------------------------------------------- state lock

const lockStore = new AsyncLocalStorage();

/** Absolute path of the state lock file for a root. */
function lockPath(root) { return path.join(root, 'factory', 'state', '.lock'); }

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown: assume alive, age decides
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Removes a stale lock without ever deleting a fresh one created meanwhile:
// rename it aside, check the renamed file is the one judged stale, else put it back.
function breakStaleLock(file, seenText) {
  const aside = `${file}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try { fs.renameSync(file, aside); } catch { return; }
  let text = '';
  try { text = fs.readFileSync(aside, 'utf8'); } catch { /* ignore */ }
  if (text !== seenText) {
    try { fs.linkSync(aside, file); } catch { /* someone else holds it now */ }
  }
  try { fs.unlinkSync(aside); } catch { /* ignore */ }
}

async function acquireLock(file, { timeoutMs = 15000, staleMs = 120000 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = crypto.randomBytes(8).toString('hex');
  const body = JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeSync(fd, body); } finally { fs.closeSync(fd); }
      return token;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    // Held by someone: stale when older than staleMs, or its process is gone.
    try {
      const st = fs.statSync(file);
      const text = fs.readFileSync(file, 'utf8');
      let pid = null;
      try { pid = JSON.parse(text).pid; } catch { /* half-written: judge by age */ }
      if (Date.now() - st.mtimeMs > staleMs || (pid !== null && !pidAlive(pid))) {
        breakStaleLock(file, text);
        continue;
      }
    } catch { continue; /* vanished between calls: retry at once */ }
    if (Date.now() >= deadline) {
      throw new Error(`state lock busy for ${Math.round(timeoutMs / 1000)} s: ${file} (another fac command is running; if none is, delete the file)`);
    }
    await sleep(50 + Math.floor(Math.random() * 20));
  }
}

function releaseLock(file, token) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (JSON.parse(text).token === token) fs.unlinkSync(file);
  } catch { /* gone or not ours */ }
}

/**
 * Runs fn while holding the state lock `<root>/factory/state/.lock` and returns its result.
 * Re-entrant inside the same async call chain. opts: {timeoutMs (15000), staleMs (120000)}.
 * Keep fn short: never hold the lock across a test run.
 */
async function withLock(root, fn, opts = {}) {
  const key = path.resolve(root);
  const held = lockStore.getStore();
  if (held && held.has(key)) return fn();
  const file = lockPath(key);
  const token = await acquireLock(file, opts);
  try {
    return await lockStore.run(new Set([...(held || []), key]), fn);
  } finally {
    releaseLock(file, token);
  }
}

// ---------------------------------------------------------------- arguments and commands

/**
 * Splits argv into {flags, positional, positionalIdx}. `--x value`, `--x=value`; flags in
 * `booleans` never take a value; `--` ends flags. Values stay strings.
 */
function parseArgs(argv, { booleans = DEFAULT_BOOLEAN_FLAGS } = {}) {
  const bools = new Set(booleans);
  const flags = {};
  const positional = [];
  const positionalIdx = [];
  let onlyPositional = false;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (!onlyPositional && a === '--') { onlyPositional = true; continue; }
    if (!onlyPositional && a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 2) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const name = a.slice(2);
      const next = argv[i + 1];
      if (bools.has(name) || next === undefined || String(next).startsWith('--')) {
        flags[name] = true;
      } else {
        flags[name] = String(next);
        i++;
      }
      continue;
    }
    positional.push(a);
    positionalIdx.push(i);
  }
  return { flags, positional, positionalIdx };
}

/** Integer flag value, or `def` when absent; throws a UsageError when it is not an integer. */
function flagInt(flags, name, def) {
  const v = flags[name];
  if (v === undefined || v === true) {
    if (v === true) usage(`--${name} needs a number`);
    return def;
  }
  if (!/^-?\d+$/.test(String(v))) usage(`--${name} must be a whole number, got "${v}"`);
  return parseInt(v, 10);
}

/**
 * Quote-aware split of a command line (no shell): single quotes are literal, double quotes
 * allow \" and \\, a backslash outside quotes escapes the next character. Throws on an open quote.
 */
function splitCommand(str) {
  const s = String(str);
  const out = [];
  let cur = '';
  let has = false;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null; else cur += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === '\\')) cur += s[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c; has = true;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i]; has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = ''; has = false;
    } else {
      cur += c; has = true;
    }
  }
  if (quote) throw new Error(`unclosed ${quote} quote in: ${s}`);
  if (has || cur) out.push(cur);
  return out;
}

/** Config keys whose commands may fetch and run packages (npx, pnpm dlx, ...). */
const PACKAGE_RUNNER_KEYS = Object.freeze(['commands.setup', 'commands.add_dep']);

// Options that take the next word as their value, per interpreter (so that word is not the script).
const VALUE_OPTS = {
  node: new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--preload', '-C', '--conditions', '--env-file',
    '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--test-skip-pattern', '--title',
    '--input-type', '--watch-path', '--test-concurrency', '--test-timeout']),
  python: new Set(['-W', '-X', '-Q']),
  ruby: new Set(['-I', '-r', '-C', '-E', '-F']),
  php: new Set(['-c', '-d', '-z']),
};

// A value that is code (data:) or code fetched from the web (http:, https:).
const REMOTE_CODE = /^(data|https?):/i;

// Inline code in a command, or null. tokens: the split command, bin: basename of tokens[0].
function inlineCode(tokens, bin) {
  const base = bin.replace(/\.exe$/i, '');
  let family = null;
  if (base === 'node' || base === 'nodejs') family = 'node';
  else if (base === 'bun') family = 'bun';
  else if (base === 'deno') family = 'deno';
  else if (/^python(\d+(\.\d+)*)?$/.test(base)) family = 'python';
  else if (base === 'ruby' || base === 'perl') family = 'ruby';
  else if (base === 'php') family = 'php';
  if (!family) return null;
  if (family === 'deno') {
    // The subcommand, skipping a global flag's value (deno -L info eval).
    return subcommand(tokens, 'deno').sub === 'eval' ? 'deno eval' : null;
  }
  const values = VALUE_OPTS[family === 'bun' ? 'node' : family] || new Set();
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') break;
    if (!t.startsWith('-') || t === '-') {
      if (family === 'bun' && (t === 'x' || t === 'exec')) return null; // runner, judged elsewhere
      break; // the script, module or subcommand: later words belong to it
    }
    if (family === 'python' && t === '-m') break; // module mode: later words are its arguments
    if (family === 'node' || family === 'bun') {
      if (/^--(eval|print)(=|$)/.test(t)) return `${base} ${t.split('=')[0]}`;
      // V1-4: a loader or preload given as a data: or web URL is code written in (or fetched by) the command.
      const lm = /^(--import|--require|-r|--loader|--experimental-loader|--preload)(=(.*))?$/.exec(t);
      if (lm) {
        const v = lm[2] !== undefined ? lm[3] : tokens[i + 1];
        if (typeof v === 'string' && REMOTE_CODE.test(v)) return `${base} ${lm[1]} ${v.split(':')[0]}:`;
      }
      if (/^-[A-Za-z]+$/.test(t) && /[ep]/.test(t.slice(1))) return `${base} ${t}`;
    } else if (family === 'python') {
      if (/^--?command(=|$)/.test(t)) return `${base} ${t}`;
      if (/^-[A-Za-z]+$/.test(t) && !values.has(t) && t.slice(1).includes('c')) return `${base} ${t}`;
    } else if (family === 'ruby') {
      if (/^-[IrCEF]/.test(t)) { if (values.has(t)) i++; continue; } // -Ilib, -I lib
      if (/^-[A-Za-z]+$/.test(t) && t.slice(1).includes('e')) return `${base} ${t}`;
    } else if (family === 'php') {
      if (t === '-r' || t === '--run' || /^-[A-Za-z]*r$/.test(t) || t === '-B' || t === '-R' || t === '-E' || t === '-F') return `${base} ${t}`;
    }
    if (values.has(t)) i++;
  }
  return null;
}

// A web URL or a package-registry specifier, alone or as a flag value (--x=https://...).
const REMOTE_SPEC = /^(https?:|npm:|jsr:)/i;
const remoteWord = (t, re) => re.test(t) || (/^--?[A-Za-z][\w-]*=/.test(t) && re.test(t.slice(t.indexOf('=') + 1)));

// go run flags that take the next word as their value. Go accepts -name and --name alike.
const GO_VALUE_FLAGS = new Set(['-tags', '-ldflags', '-gcflags', '-asmflags', '-gccgoflags', '-mod', '-modfile', '-o', '-p', '-exec',
  '-overlay', '-pkgdir', '-toolexec', '-buildmode', '-compiler', '-installsuffix', '-pgo', '-C', '-covermode', '-coverpkg']);

// True when the package `go run` gets is a remote module: an @version, or a path whose first
// element has a dot (example.com/x). Local files (main.go) and ./ or / paths are not.
// start: the index of the word after "run".
function goRemote(tokens, start) {
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    // After "--" the next word is the package (the Go flag parser drops the "--").
    if (t === '--') { if (i + 1 < tokens.length) return goPackageRemote(tokens[i + 1]); return false; }
    if (t.startsWith('-')) {
      const name = t.startsWith('--') ? t.slice(1) : t;
      if (!name.includes('=') && GO_VALUE_FLAGS.has(name)) i++;
      continue;
    }
    return goPackageRemote(t);
  }
  return false;
}
function goPackageRemote(t) {
  if (t.includes('@')) return true;
  if (/^[./]/.test(t) || /\.go$/.test(t)) return false;
  return t.split('/')[0].includes('.');
}

// Global flags that take the next word as their value, written before the subcommand.
const GLOBAL_VALUE_FLAGS = {
  deno: ['-L', '--log-level'],
  uv: ['--directory', '--project', '--python', '-p', '--cache-dir', '--config-file', '--color', '--allow-insecure-host',
    '--python-preference', '--python-fetch', '--managed-python'],
  go: ['-C'],
};

// The subcommand: the first word that is not a flag, skipping the value of a known global flag
// (uv -q run, deno -L info run, go -C dir run). Returns {sub, at} (at: its index), or {}.
function subcommand(tokens, base) {
  const values = new Set(GLOBAL_VALUE_FLAGS[base] || []);
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') return {};
    if (t.startsWith('-')) { if (!t.includes('=') && values.has(t)) i++; continue; }
    return { sub: t, at: i };
  }
  return {};
}

// A package runner (fetches and runs a package), or null.
function packageRunner(tokens, bin) {
  const base = bin.replace(/\.(exe|cmd)$/i, '');
  const { sub, at } = subcommand(tokens, base);
  const later = at ? tokens.slice(at + 1) : [];
  // V1-4: code fetched from the web or a registry, outside the usual package runners.
  if (base === 'deno') {
    const remoteAt = tokens.findIndex((t, i) => i > 0 && remoteWord(t, REMOTE_SPEC));
    if (remoteAt > 0) {
      // deno <url> runs it too (the run shorthand); a run word anywhere before the URL counts.
      if (at === remoteAt) return 'deno <url or npm:/jsr: package>';
      const runAt = tokens.findIndex((t, i) => i > 0 && i < remoteAt && DENO_RUN_SUBS.includes(t));
      if (runAt > 0) return `deno ${tokens[runAt]} <url or npm:/jsr: package>`;
    }
  }
  if (base === 'go' && sub === 'run' && goRemote(tokens, at + 1)) return 'go run <remote module>';
  if (base === 'uv') {
    // A run word anywhere before a URL (uv -q run, uv --directory d run).
    const urlAt = tokens.findIndex((t, i) => i > 0 && remoteWord(t, /^https?:/i));
    if (urlAt > 0 && tokens.slice(1, urlAt).includes('run')) return 'uv run <url>';
  }
  if (base === 'pipx' && sub === 'run') return 'pipx run';
  if (['npx', 'bunx', 'uvx', 'pnpx'].includes(base)) return base;
  if (base === 'pnpm' && sub === 'dlx') return 'pnpm dlx';
  if (base === 'yarn' && sub === 'dlx') return 'yarn dlx';
  if (base === 'npm' && (sub === 'exec' || sub === 'x')) return `npm ${sub}`;
  if (base === 'bun' && (sub === 'x' || sub === 'exec')) return `bun ${sub}`;
  if (base === 'uv' && sub === 'tool' && later[0] === 'run') return 'uv tool run';
  return null;
}
const DENO_RUN_SUBS = ['run', 'test', 'eval', 'install', 'x'];

/**
 * Checks a configured command (a string or an array of strings): allowed program, no shell
 * characters, no inline code (node -e/-p/--eval/--print and combined flags like -pe, python -c,
 * ruby/perl -e, php -r, deno eval, bun -e, a node/bun --import, --require/-r, --loader,
 * --experimental-loader or --preload value that is a data: or http(s): URL, any data: URL
 * argument), and no package runner (npx, pnpm dlx, bunx, uvx, npm exec, yarn dlx, bun x, uv tool
 * run, pipx run, deno run/test/eval/install with a URL or npm:/jsr: package, go run of a remote
 * module, uv run with a URL) unless opts.key is commands.setup or commands.add_dep.
 * An empty string means "not configured" and is ok. opts: {key: dotted config key, anyKey: true
 * skips only the package-runner rule (runConfigured without a key: the config was checked with its
 * key when it was written)}. -> {ok, why?}
 */
function checkCommandSafe(cmd, opts = {}) {
  if (Array.isArray(cmd)) {
    for (const one of cmd) {
      if (typeof one !== 'string') return { ok: false, why: 'every command in the list must be a string' };
      if (one.trim() === '') return { ok: false, why: 'a command in the list is empty' };
      const r = checkCommandSafe(one, opts);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  if (typeof cmd !== 'string') return { ok: false, why: 'a command must be a string or an array of strings' };
  if (cmd.trim() === '') return { ok: true };
  for (const f of FORBIDDEN_IN_COMMANDS) {
    if (cmd.includes(f)) return { ok: false, why: `holds ${JSON.stringify(f)}; commands run without a shell, so ; | & > < \` $( and newlines are refused` };
  }
  let tokens;
  try { tokens = splitCommand(cmd); } catch (e) { return { ok: false, why: e.message }; }
  if (!tokens.length) return { ok: true };
  const bin = path.basename(tokens[0]);
  if (!ALLOWED_BINS.includes(bin)) {
    return { ok: false, why: `"${bin}" is not an allowed program (allowed: ${ALLOWED_BINS.join(' ')})` };
  }
  const inline = inlineCode(tokens, bin);
  if (inline) return { ok: false, why: `"${inline}" runs code written in the command; put the code in a file in the repo and run that file` };
  if (tokens.slice(1).some((t) => remoteWord(t, /^data:/i))) {
    return { ok: false, why: 'a data: URL is code written in the command; put the code in a file in the repo and run that file' };
  }
  const runner = opts.anyKey ? null : packageRunner(tokens, bin);
  if (runner && !PACKAGE_RUNNER_KEYS.includes(opts.key)) {
    return { ok: false, why: `"${runner}" fetches and runs a package; that is allowed only in commands.setup and commands.add_dep (install the tool as a pinned dev dependency and run it from there)` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- inbox files

/** Absolute path of the inbox folder agents write to. */
function inboxDir(root) { return path.join(root, 'factory', 'state', 'inbox'); }

function realOrNull(p) { try { return fs.realpathSync(p); } catch { return null; } }

function insideDir(dir, p) { return p !== dir && p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep); }

/**
 * Resolves a file argument that an agent wrote. Only paths whose real path (symlinks followed)
 * lies inside <root>/factory/state/inbox/ are accepted. A relative path is tried from the cwd,
 * then from root, then from the inbox itself. opts: {cwd (default process.cwd()), kind: "file" |
 * "dir" (optional check)}. -> {ok:true, path} | {ok:false, problem, missing?}
 */
function inboxPath(root, arg, opts = {}) {
  if (typeof arg !== 'string' || !arg.trim()) return { ok: false, problem: 'no file given' };
  const inbox = realOrNull(inboxDir(root));
  if (!inbox) return { ok: false, problem: 'factory/state/inbox/ is missing: run node factory/fac.js init' };
  let given = arg;
  if (given === '~' || given.startsWith('~/')) given = path.join(os.homedir(), given.slice(1));
  const tries = path.isAbsolute(given)
    ? [given]
    : [path.resolve(opts.cwd || process.cwd(), given), path.resolve(root, given), path.resolve(inbox, given)];
  let outside = false;
  for (const t of tries) {
    const real = realOrNull(t);
    if (!real) continue;
    if (!insideDir(inbox, real)) { outside = true; continue; }
    let st;
    try { st = fs.statSync(real); } catch { continue; }
    if (opts.kind === 'file' && !st.isFile()) return { ok: false, problem: `${arg} is not a file` };
    if (opts.kind === 'dir' && !st.isDirectory()) return { ok: false, problem: `${arg} is not a folder` };
    return { ok: true, path: real };
  }
  if (outside) return { ok: false, problem: `${arg} is outside factory/state/inbox/: fac reads agent files only from the inbox` };
  return { ok: false, missing: true, problem: `${opts.kind === 'dir' ? 'folder' : 'file'} not found: ${arg}` };
}

/** Deletes consumed inbox files or folders (only ones inside the inbox; errors ignored). */
function removeInbox(root, ...paths) {
  const inbox = realOrNull(inboxDir(root));
  if (!inbox) return;
  for (const p of paths.flat()) {
    const real = realOrNull(p);
    if (!real || !insideDir(inbox, real)) continue;
    try { fs.rmSync(real, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}

// Keeps the last OUTPUT_CAP bytes of a stream.
function collector() {
  let chunks = [];
  let size = 0;
  return {
    push(b) {
      chunks.push(b); size += b.length;
      while (size > OUTPUT_CAP && chunks.length > 1) size -= chunks.shift().length;
    },
    text() {
      let buf = Buffer.concat(chunks);
      if (buf.length > OUTPUT_CAP) buf = buf.subarray(buf.length - OUTPUT_CAP);
      return buf.toString('utf8');
    },
  };
}

/**
 * Runs a program without a shell. opts: {cwd, timeoutS, env, input}. Never rejects.
 * -> Promise<{exit, stdout, stderr, seconds, timedOut}>. Missing program: exit 127.
 * On timeout the whole process group gets SIGTERM, then SIGKILL after 3 s.
 */
function run(cmd, args = [], opts = {}) {
  const { cwd, timeoutS, env, input } = opts;
  return new Promise((resolve) => {
    const start = Date.now();
    const out = collector();
    const err = collector();
    let timedOut = false;
    let done = false;
    let timer = null;
    let killTimer = null;
    const finish = (exit, extraErr) => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(killTimer);
      if (extraErr) err.push(Buffer.from(extraErr));
      resolve({
        exit, stdout: out.text(), stderr: err.text(),
        seconds: Math.round((Date.now() - start) / 100) / 10, timedOut,
      });
    };
    let child;
    try {
      child = spawn(cmd, args.map(String), {
        cwd, shell: false, detached: true,
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...(env || {}) },
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish(127, `cannot start ${cmd}: ${e.message}`);
      return;
    }
    const killGroup = (sig) => {
      try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
    };
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => err.push(b));
    child.on('error', (e) => {
      const noDir = e.code === 'ENOENT' && cwd && !fs.existsSync(cwd);
      finish(e.code === 'ENOENT' ? 127 : 126, noDir ? `folder does not exist: ${cwd}`
        : e.code === 'ENOENT' ? `command not found: ${cmd}` : `cannot run ${cmd}: ${e.message}`);
    });
    child.on('close', (code, signal) => {
      const exit = code !== null ? code : 128 + ((signal && os.constants.signals[signal]) || 1);
      finish(exit);
    });
    if (input !== undefined) {
      child.stdin.on('error', () => { /* child closed stdin early */ });
      child.stdin.end(String(input));
    }
    if (timeoutS && timeoutS > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        killTimer = setTimeout(() => killGroup('SIGKILL'), 3000);
      }, timeoutS * 1000);
    }
  });
}

/** Sync variant of run() for short helper calls. -> {exit, stdout, stderr, seconds, timedOut} */
function runSync(cmd, args = [], opts = {}) {
  const start = Date.now();
  const r = spawnSync(cmd, args.map(String), {
    cwd: opts.cwd, shell: false, encoding: 'utf8', input: opts.input,
    env: { ...process.env, ...(opts.env || {}) }, maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeoutS ? opts.timeoutS * 1000 : undefined, killSignal: 'SIGKILL',
  });
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  let exit = r.status;
  let stderr = r.stderr || '';
  if (r.error && r.error.code === 'ENOENT') {
    exit = 127;
    stderr = opts.cwd && !fs.existsSync(opts.cwd) ? `folder does not exist: ${opts.cwd}` : `command not found: ${cmd}`;
  }
  else if (exit === null) exit = 128 + ((r.signal && os.constants.signals[r.signal]) || 1);
  return { exit, stdout: r.stdout || '', stderr, seconds: Math.round((Date.now() - start) / 100) / 10, timedOut };
}

// ---------------------------------------------------------------- job sandbox (V1-1)
//
// Configured commands (setup, test_files, full, lint, typecheck, add_dep, run <name>) run code that
// agents wrote. The guard sees only tool calls, so that code must never reach the factory's state
// or the root's fac.js with the user's full power. Every configured command therefore runs inside an
// OS sandbox: sandbox-exec on macOS, bwrap on Linux. Inside it:
//   - writes go only to the job's own checkout (its cwd), the temp folders and package caches;
//   - nothing in the main checkout is writable except that checkout itself (when it lies inside);
//   - inside the job's checkout, factory/, .claude/, .git, .github/, SPEC.md, spec/, CLAUDE.md,
//     .mcp.json and the .factory* stamps stay read-only (fac.js reads them after the job);
//   - <root>/factory/state, <root>/factory/calibration and <root>/.git/refs/factory cannot be read.
// FACTORY_JOB=1 is set in the job's environment; fac.js refuses every command but ping and help
// when it sees it (defence in depth only: a child can clear its environment, the sandbox it cannot).
// config verify.sandbox: "auto" (default) or "off" (owner only, protected key). With "auto" and no
// sandbox program, configured commands are refused and platform verify fails.

const JOB_ENV = 'FACTORY_JOB';
// Names inside the job's checkout that the job may not write.
const JOB_READ_ONLY = Object.freeze(['factory', '.claude', '.git', '.github', 'SPEC.md', 'spec', 'CLAUDE.md', '.mcp.json']);
// fac.js stamps in a checkout (build.js) and its own folder: a job must not forge them.
const JOB_STAMPS = Object.freeze(['.factory-setup', '.factory-check', '.factory']);
// Package caches under the home folder that installs and test runners may write. None is on PATH.
const HOME_CACHES = Object.freeze(['.npm', '.cache', 'Library/Caches', '.yarn/berry', '.pnpm-store', 'Library/pnpm',
  '.local/share/pnpm', '.bun/install/cache', '.cargo/registry', '.cargo/git', '.gradle/caches', '.m2/repository',
  'go/pkg/mod', '.node-gyp', '.deno']);

function realish(p) {
  // The real path of p, following symlinks through its nearest existing ancestor.
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = up;
    }
  }
}

let sandboxProgramCache;
/** The sandbox program for this machine: {kind:"sandbox-exec"|"bwrap", bin} or null. */
function sandboxProgram() {
  if (sandboxProgramCache !== undefined) return sandboxProgramCache;
  sandboxProgramCache = null;
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) sandboxProgramCache = { kind: 'sandbox-exec', bin: '/usr/bin/sandbox-exec' };
  else if (process.platform === 'linux') {
    const r = spawnSync('bwrap', ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0) sandboxProgramCache = { kind: 'bwrap', bin: 'bwrap' };
  }
  return sandboxProgramCache;
}

/** config verify.sandbox read straight from factory/config.json ("auto" unless it says "off"). */
function sandboxMode(root) {
  let raw = {};
  try { raw = readJSON(path.join(root, 'factory', 'config.json'), {}); } catch { /* broken config: stay sandboxed */ }
  const v = raw && raw.verify && raw.verify.sandbox;
  return v === 'off' ? 'off' : 'auto';
}

function sbplString(s) { return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`; }

/** The sandbox-exec profile (SBPL) for a job. Later rules win over earlier ones. */
function sandboxProfile({ root, cwd, home, tmps }) {
  const sub = (p) => `(subpath ${sbplString(p)})`;
  const lines = ['(version 1)', '(allow default)', '(deny file-write* (subpath "/"))'];
  const allow = [...tmps.map(sub), '(subpath "/dev")', ...HOME_CACHES.map((c) => sub(path.join(home, c)))];
  lines.push(`(allow file-write* ${allow.join(' ')})`);
  lines.push(`(deny file-write* ${sub(root)})`);
  lines.push(`(allow file-write* ${sub(cwd)})`);
  const ro = [...JOB_READ_ONLY, ...JOB_STAMPS].map((n) => sub(path.join(cwd, n)));
  lines.push(`(deny file-write* ${ro.join(' ')})`);
  const hidden = ['factory/state', 'factory/calibration', '.git/refs/factory'].map((r) => sub(path.join(root, r)));
  lines.push(`(deny file-read* file-write* ${hidden.join(' ')})`);
  return lines.join('\n');
}

/** bwrap arguments for a job (Linux). Later mounts cover earlier ones. */
function bwrapArgs({ root, cwd, home }) {
  const a = ['--die-with-parent', '--dev-bind', '/', '/'];
  const exists = (p) => fs.existsSync(p);
  if (home && exists(home)) a.push('--ro-bind', home, home);
  for (const c of HOME_CACHES) { const p = path.join(home, c); if (exists(p)) a.push('--bind', p, p); }
  a.push('--ro-bind', root, root, '--bind', cwd, cwd);
  for (const n of JOB_READ_ONLY) a.push('--ro-bind-try', path.join(cwd, n), path.join(cwd, n));
  for (const n of JOB_STAMPS) a.push('--ro-bind-try', path.join(cwd, n), path.join(cwd, n));
  for (const r of ['factory/state', 'factory/calibration', '.git/refs/factory']) {
    const p = path.join(root, r);
    if (exists(p)) a.push('--tmpfs', p);
  }
  a.push('--chdir', cwd, '--');
  return a;
}

/**
 * Wraps a job's program in the OS sandbox. opts: {root, cwd, mode}. -> {ok:true, bin, args} (bin/args
 * to spawn) | {ok:false, why}. mode "off" runs the program as is.
 */
function sandboxed(bin, args, { root, cwd, mode }) {
  if (mode === 'off') return { ok: true, bin, args, sandbox: 'off' };
  const prog = sandboxProgram();
  if (!prog) {
    return { ok: false, why: `no OS sandbox found (sandbox-exec on macOS, bwrap on Linux), so the factory will not run code agents wrote. Install bubblewrap, or the owner sets verify.sandbox to "off" with --owner` };
  }
  const R = realish(root);
  const C = realish(cwd || root);
  const home = realish(os.homedir());
  const tmps = [...new Set(['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', os.tmpdir()].map(realish))];
  if (prog.kind === 'sandbox-exec') {
    return { ok: true, bin: prog.bin, args: ['-p', sandboxProfile({ root: R, cwd: C, home, tmps }), bin, ...args], sandbox: prog.kind };
  }
  return { ok: true, bin: prog.bin, args: [...bwrapArgs({ root: R, cwd: C, home }), bin, ...args], sandbox: prog.kind };
}

/**
 * Proves the sandbox works for this root (platform verify): a sandboxed job may write its own
 * folder but may not read factory/state/board.json or write the main checkout. -> {ok, detail}
 */
async function sandboxProbe(root) {
  const mode = sandboxMode(root);
  if (mode === 'off') return { ok: true, detail: 'verify.sandbox is "off" (set by the owner): agent code runs unsandboxed' };
  const dir = path.join(root, '.factory', 'sandbox-probe');
  fs.mkdirSync(dir, { recursive: true });
  const board = path.join(root, 'factory', 'state', 'board.json');
  const outside = path.join(root, '.factory', 'sandbox-probe-outside.txt');
  fs.rmSync(outside, { force: true });
  const job = async (bin, args) => {
    const s = sandboxed(bin, args, { root, cwd: dir, mode });
    if (!s.ok) return { refused: s.why };
    return run(s.bin, s.args, { cwd: dir, timeoutS: 30 });
  };
  try {
    const own = await job('/usr/bin/touch', [path.join(dir, 'ok.txt')]);
    if (own.refused) return { ok: false, detail: own.refused };
    if (own.exit !== 0) return { ok: false, detail: `a sandboxed job could not write its own folder: ${tail(own.stderr, 2, 200)}` };
    const read = await job('/bin/cat', [board]);
    if (read.exit === 0) return { ok: false, detail: 'a sandboxed job could read factory/state/board.json' };
    const write = await job('/usr/bin/touch', [outside]);
    if (write.exit === 0 || fs.existsSync(outside)) return { ok: false, detail: 'a sandboxed job could write the main checkout' };
    return { ok: true, detail: `${sandboxProgram().kind}: jobs write only their own folder and cannot read factory/state` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
}

// Output that shows the job sandbox refused something (macOS sandbox-exec or Linux bwrap).
const SANDBOX_DENIAL = /\bEPERM\b|operation not permitted|\bdeny\(1\)/i;
const BWRAP_DENIAL = /read-only file system|\bEROFS\b/i;

/**
 * A plain hint when a failed job's output shows a sandbox denial, else null. Names the blocked
 * path when the output gives one. text: the job's stdout and stderr; kind: "sandbox-exec" | "bwrap".
 */
function sandboxHint(text, kind) {
  const lines = String(text || '').split('\n');
  const hit = lines.find((l) => SANDBOX_DENIAL.test(l) || (kind === 'bwrap' && BWRAP_DENIAL.test(l)));
  if (hit === undefined) return null;
  const quoted = /['"`](\/[^'"`\n]+)['"`]/.exec(hit);
  const bare = /(?:^|[\s(:,=])(\/[^\s'"`:,()]+)/.exec(hit);
  let p = quoted ? quoted[1] : bare ? bare[1] : null;
  if (p) p = clip(p.replace(/[.;]+$/, ''), 200);
  return `The job sandbox blocked ${p ? `access to ${p}` : 'a file action'}: code the factory runs may write only its own checkout, the temp folders and package caches, and only the owner can relax that (config set verify.sandbox "off" --owner "<their words>").`;
}

/**
 * Runs a configured command: a string or an array of strings run in order (stops at the first
 * failure). Each is checked with checkCommandSafe, split with splitCommand, and `{files}` /
 * `{pkg}` tokens expand to arguments. Every run happens inside the job sandbox (see above).
 * opts: {cwd, timeoutS (total), files, pkg, env, key, root}; key is the config key the command
 * came from (commands.setup and commands.add_dep may use npx and the like); root defaults to the
 * main checkout of cwd.
 * -> Promise<{ok, exit, stdout, stderr, seconds, timedOut, cmd, runs:[{cmd, exit, seconds, timedOut}], skipped?, refused?,
 *    sandbox_hint?}> (sandbox_hint: a failed run whose output shows a sandbox denial, see sandboxHint)
 * An empty command gives {ok:true, skipped:true}. A refused one gives exit 126, refused:true.
 */
async function runConfigured(cmdOrArray, opts = {}) {
  const { cwd, timeoutS, files = [], pkg, env, key } = opts;
  const list = (Array.isArray(cmdOrArray) ? cmdOrArray : [cmdOrArray])
    .filter((c) => !(typeof c === 'string' && c.trim() === ''));
  const result = { ok: true, exit: 0, stdout: '', stderr: '', seconds: 0, timedOut: false, cmd: '', runs: [] };
  if (!list.length || cmdOrArray === undefined || cmdOrArray === null) return { ...result, skipped: true };
  let root = opts.root;
  if (!root) { try { root = findRoot(cwd || process.cwd()).root; } catch { root = cwd || process.cwd(); } }
  const mode = sandboxMode(root);
  const start = Date.now();
  for (const c of list) {
    const safe = checkCommandSafe(c, key === undefined ? { anyKey: true } : { key });
    if (!safe.ok) return { ...result, ok: false, exit: 126, refused: true, cmd: String(c), stderr: `refused: ${safe.why}` };
    const tokens = [];
    let bad = null;
    for (const t of splitCommand(c)) {
      if (t === '{files}') tokens.push(...files.map(String));
      else if (t === '{pkg}') { if (!pkg) bad = 'this command needs {pkg} but no package was given'; else tokens.push(String(pkg)); }
      else tokens.push(t.split('{files}').join(files.join(' ')).split('{pkg}').join(pkg ? String(pkg) : ''));
    }
    if (bad) return { ...result, ok: false, exit: 126, refused: true, cmd: c, stderr: `refused: ${bad}` };
    let left;
    if (timeoutS && timeoutS > 0) {
      left = timeoutS - (Date.now() - start) / 1000;
      if (left <= 0) {
        result.ok = false; result.exit = 124; result.timedOut = true; result.cmd = c;
        result.runs.push({ cmd: c, exit: 124, seconds: 0, timedOut: true });
        break;
      }
    }
    const box = sandboxed(tokens[0], tokens.slice(1), { root, cwd: cwd || process.cwd(), mode });
    if (!box.ok) return { ...result, ok: false, exit: 126, refused: true, cmd: c, stderr: `refused: ${box.why}` };
    const r = await run(box.bin, box.args, { cwd, timeoutS: left, env: { ...(env || {}), [JOB_ENV]: '1' } });
    result.runs.push({ cmd: c, exit: r.exit, seconds: r.seconds, timedOut: r.timedOut });
    result.stdout += r.stdout;
    result.stderr += r.stderr;
    result.exit = r.exit;
    result.cmd = c;
    result.timedOut = r.timedOut;
    if (r.exit !== 0) {
      result.ok = false;
      const hint = box.sandbox && box.sandbox !== 'off' ? sandboxHint(`${r.stdout || ''}\n${r.stderr || ''}`, box.sandbox) : null;
      if (hint) result.sandbox_hint = hint;
      break;
    }
  }
  result.seconds = Math.round((Date.now() - start) / 100) / 10;
  return result;
}

// ---------------------------------------------------------------- globs

const reCache = new Map();

/** Normalizes a repo-relative path: forward slashes, no leading "./". */
function normPath(p) {
  let s = String(p).replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s.replace(/\/{2,}/g, '/');
}

/** True when the string holds a glob character (* ? [ {). */
function isGlob(s) { return /[*?[{]/.test(String(s)); }

/** The literal part of a glob before its first glob character. */
function literalPrefix(glob) {
  const g = normPath(glob);
  const m = g.search(/[*?[{]/);
  return m === -1 ? g : g.slice(0, m);
}

function bracesBalanced(g) {
  let d = 0;
  for (const c of g) { if (c === '{') d++; else if (c === '}') { d--; if (d < 0) return false; } }
  return d === 0;
}

/**
 * Glob to an anchored RegExp: `**` any depth (also zero folders; `a/**` matches `a`), `*` within
 * one folder name, `?` one character, `{a,b}` alternatives, `[abc]` classes. A trailing `/`
 * means the whole folder.
 */
function globToRegExp(glob) {
  let g = normPath(glob);
  if (g.endsWith('/')) g += '**';
  if (reCache.has(g)) return reCache.get(g);
  const braces = bracesBalanced(g);
  const esc = (c) => c.replace(/[.+^$()|\\\]{}[*?]/g, '\\$&');
  let re = '';
  let depth = 0;
  for (let i = 0; i < g.length;) {
    const c = g[i];
    if (c === '/' && g.slice(i) === '/**') { re += '(?:/.*)?'; break; }
    if (c === '*') {
      let j = i;
      while (g[j] === '*') j++;
      if (j - i >= 2) {
        if ((i === 0 || g[i - 1] === '/') && g[j] === '/') { re += '(?:.*/)?'; i = j + 1; }
        else { re += '.*'; i = j; }
      } else { re += '[^/]*'; i = j; }
      continue;
    }
    if (c === '?') { re += '[^/]'; i++; continue; }
    if (braces && c === '{') { depth++; re += '(?:'; i++; continue; }
    if (braces && c === ',' && depth > 0) { re += '|'; i++; continue; }
    if (braces && c === '}' && depth > 0) { depth--; re += ')'; i++; continue; }
    if (c === '[') {
      const close = g.indexOf(']', i + 2);
      if (close !== -1) {
        let body = g.slice(i + 1, close);
        if (body.startsWith('!')) body = '^' + body.slice(1);
        re += '[' + body.replace(/\\/g, '\\\\') + ']';
        i = close + 1;
        continue;
      }
    }
    if (c === '\\' && i + 1 < g.length) { re += esc(g[i + 1]); i += 2; continue; }
    re += esc(c);
    i++;
  }
  const rx = new RegExp('^' + re + '$');
  reCache.set(g, rx);
  return rx;
}

/** True when the path matches any of the globs. */
function matchAny(globs, p) {
  const s = normPath(p);
  return (globs || []).some((g) => globToRegExp(g).test(s));
}

/**
 * Conservative overlap test of two globs: compares the literal prefixes up to the first glob
 * character. Two plain paths overlap when equal or one is a folder of the other; with any glob,
 * when one prefix starts the other. May say true for globs that never share a file, never false
 * for ones that do.
 */
function mayOverlap(a, b) {
  const ga = normPath(a); const gb = normPath(b);
  const pa = literalPrefix(ga); const pb = literalPrefix(gb);
  if (!isGlob(ga) && !isGlob(gb)) {
    return ga === gb || gb.startsWith(ga.replace(/\/$/, '') + '/') || ga.startsWith(gb.replace(/\/$/, '') + '/');
  }
  return pa.startsWith(pb) || pb.startsWith(pa);
}

/**
 * True when every path glob `g` can match is also matched by one of `globs` (approximation:
 * a plain path must match; a glob must equal one, or its text must match one as if literal).
 */
function globInside(g, globs) {
  const s = normPath(g);
  return (globs || []).some((h) => normPath(h) === s || globToRegExp(h).test(s));
}

// ---------------------------------------------------------------- git

const GIT_LOCK_RE = /index\.lock|could not lock|cannot lock ref|unable to create .*\.lock|Another git process/i;

/**
 * Runs git synchronously; retries 5 times with backoff when git reports a lock file.
 * opts: {input, env, timeoutS}. Never throws for a non-zero exit. -> {ok, exit, stdout, stderr}
 */
function git(args, cwd, opts = {}) {
  const env = { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(opts.env || {}) };
  let r;
  for (let attempt = 0; attempt <= 5; attempt++) {
    r = runSync('git', args, { cwd, env, input: opts.input, timeoutS: opts.timeoutS });
    if (r.exit === 0 || !GIT_LOCK_RE.test(r.stderr) || attempt === 5) break;
    sleepSync(100 * 2 ** attempt);
  }
  return { ok: r.exit === 0, exit: r.exit, stdout: r.stdout, stderr: r.stderr };
}

/** Runs git and returns trimmed stdout; throws an Error with git's message on failure. */
function gitOut(args, cwd, opts = {}) {
  const r = git(args, cwd, opts);
  if (!r.ok) {
    const e = new Error(`git ${args.join(' ')} failed (exit ${r.exit}): ${tail(r.stderr || r.stdout, 5, 600)}`);
    e.exit = r.exit;
    throw e;
  }
  return r.stdout.replace(/\s+$/, '');
}

/**
 * Finds the main checkout (root) and the current checkout (here) from cwd.
 * Throws when cwd is not inside a git repository. -> {root, here}
 */
function findRoot(cwd = process.cwd()) {
  const r = git(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], cwd);
  if (!r.ok) throw new Error(`not inside a git repository (${cwd}): ${tail(r.stderr, 2, 300)}`);
  const [common, top] = r.stdout.split('\n').map((s) => s.trim());
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const commonAbs = real(path.resolve(cwd, common));
  const root = path.basename(commonAbs) === '.git' ? path.dirname(commonAbs) : commonAbs;
  const here = top ? real(top) : root;
  return { root, here };
}

/** Full sha of a ref (default HEAD) as a commit, or null when it does not resolve. */
function headSha(cwd, ref = 'HEAD') {
  const r = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  return r.ok ? r.stdout.trim() : null;
}

/** Merge base of two refs, or null. */
function mergeBase(cwd, a, b) {
  const r = git(['merge-base', a, b], cwd);
  return r.ok ? r.stdout.trim() : null;
}

/** True when refs/heads/<name> exists. */
function branchExists(cwd, name) {
  return git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], cwd).ok;
}

/** Name of the checked-out branch, or null when HEAD is detached. */
function currentBranch(cwd) {
  const r = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd);
  return r.ok ? r.stdout.trim() : null;
}

/** True when the checkout has no staged, unstaged or untracked (non-ignored) changes. */
function isClean(cwd) {
  const r = git(['status', '--porcelain', '--untracked-files=normal'], cwd);
  return r.ok && r.stdout.trim() === '';
}

/** Content of a file at a commit, or null when it does not exist there. */
function fileAt(cwd, sha, file) {
  const r = git(['cat-file', '-p', `${sha}:${normPath(file)}`], cwd);
  return r.ok ? r.stdout : null;
}

/** True when a file exists at a commit. */
function existsAt(cwd, sha, file) {
  return git(['cat-file', '-e', `${sha}:${normPath(file)}`], cwd).ok;
}

/** Files changed between the merge base of base and sha, and sha (`base...sha`, renames as delete + add). */
function diffNames(cwd, base, sha) {
  const out = gitOut(['diff', '--name-only', '--no-renames', '-z', `${base}...${sha}`], cwd);
  return out.split('\0').filter(Boolean);
}

// Undoes git's C-style quoting of unusual path names ("a\tb").
function unquoteGitPath(p) {
  if (!p.startsWith('"')) return p;
  const body = p.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { bytes.push(...Buffer.from(c)); continue; }
    const n = body[++i];
    const map = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    if (n in map) bytes.push(map[n]);
    else if (/[0-7]/.test(n)) { bytes.push(parseInt(body.slice(i, i + 3), 8)); i += 2; }
    else bytes.push(...Buffer.from(n));
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Added lines in `base...sha`: [{file, line, text}] (line = line number in the new file). */
function addedLines(cwd, base, sha) {
  const out = gitOut(['-c', 'core.quotepath=off', 'diff', '-U0', '--no-color', '--no-renames', '--no-ext-diff', `${base}...${sha}`], cwd);
  const res = [];
  let file = null;
  let line = 0;
  for (const l of out.split('\n')) {
    if (l.startsWith('+++ ')) {
      const p = l.slice(4).replace(/\t$/, ''); // git adds a tab after names with spaces
      file = p === '/dev/null' ? null : unquoteGitPath(p).replace(/^b\//, '');
      continue;
    }
    if (l.startsWith('--- ') || l.startsWith('diff --git')) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { line = parseInt(h[1], 10); continue; }
    if (file && l.startsWith('+')) { res.push({ file, line, text: l.slice(1) }); line++; }
  }
  return res;
}

/** Parses `git diff --numstat -z` output: [{file, added, deleted, from?}] (binary: null counts). */
function parseNumstat(out) {
  const parts = out.split('\0');
  const res = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec);
    if (!m) continue;
    const added = m[1] === '-' ? null : parseInt(m[1], 10);
    const deleted = m[2] === '-' ? null : parseInt(m[2], 10);
    if (m[3] === '') { // rename or copy: the next two records are the old and new paths
      res.push({ file: parts[i + 2], from: parts[i + 1], added, deleted });
      i += 2;
    } else {
      res.push({ file: m[3], added, deleted });
    }
  }
  return res;
}

// Reference folders that cards copy from: the kit's UI library and the owner's codebase. They are
// protected (no card changes them), so a word-for-word copy of one of their files is not new work:
// the size checks count it as 0 added lines. git's own copy detection (-C) misses such copies,
// because it only looks at files changed in the same diff.
const REFERENCE_DIRS = Object.freeze(['library', 'codebase']);

/** Blob ids of every file under library/ and codebase/ at ref (an empty set when there are none). */
function referenceBlobs(cwd, ref) {
  const r = git(['ls-tree', '-r', '-z', '--full-tree', ref, '--', ...REFERENCE_DIRS], cwd);
  const ids = new Set();
  if (!r.ok) return ids;
  for (const rec of r.stdout.split('\0')) {
    const m = /^\d{6} blob ([0-9a-f]{40,64})\t/.exec(rec);
    if (m) ids.add(m[1]);
  }
  return ids;
}

/** The new blob id of each file a commit range changes (`git diff --raw`, numstat's rename detection): Map path -> id. */
function diffBlobs(cwd, range) {
  const parts = gitOut(['diff', '--raw', '--no-abbrev', '-z', '-M', '-C', range], cwd).split('\0');
  const ids = new Map();
  for (let i = 0; i < parts.length; i++) {
    const m = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(parts[i]);
    if (!m) continue;
    const step = m[2] === 'R' || m[2] === 'C' ? 2 : 1; // a rename or copy names the old and the new path
    ids.set(parts[i + step], m[1]);
    i += step;
  }
  return ids;
}

/**
 * Per-file added/deleted counts in `base...sha` with rename and copy detection:
 * [{file, added, deleted, from?, reference_copy?}] (binary: null counts). A file that is a word-for-word
 * copy of a library/ or codebase/ file at base counts 0 added lines and has reference_copy: true.
 */
function numstat(cwd, base, sha) {
  const res = parseNumstat(gitOut(['diff', '--numstat', '-M', '-C', '-z', `${base}...${sha}`], cwd));
  const grown = res.filter((f) => f.added);
  if (grown.length) {
    const refs = referenceBlobs(cwd, base);
    if (refs.size) {
      const ids = diffBlobs(cwd, `${base}...${sha}`);
      for (const f of grown) if (refs.has(ids.get(f.file))) { f.added = 0; f.reference_copy = true; }
    }
  }
  return res;
}

module.exports = {
  sandboxHint,
  ALLOWED_BINS, FORBIDDEN_IN_COMMANDS, DEFAULT_BOOLEAN_FLAGS, PACKAGE_RUNNER_KEYS,
  UsageError, usage,
  sleep, sleepSync, nowISO, fnv1a, tail, clip, isPlainObject, clone, deepMerge,
  readJSON, writeJSON, writeFileAtomic, jsonErrorWhere,
  inboxDir, inboxPath, removeInbox,
  lockPath, withLock,
  parseArgs, flagInt, splitCommand, checkCommandSafe,
  run, runSync, runConfigured,
  JOB_ENV, JOB_READ_ONLY, sandboxMode, sandboxProgram, sandboxProfile, bwrapArgs, sandboxed, sandboxProbe,
  normPath, isGlob, literalPrefix, globToRegExp, matchAny, mayOverlap, globInside,
  git, gitOut, findRoot, headSha, mergeBase, branchExists, currentBranch, isClean,
  fileAt, existsAt, diffNames, addedLines, numstat, parseNumstat, unquoteGitPath,
  REFERENCE_DIRS, referenceBlobs, diffBlobs,
};
