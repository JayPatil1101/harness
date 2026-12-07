#!/usr/bin/env node
'use strict';
// Factory guard: a Claude Code PreToolUse hook for Bash, Read, Write, Edit,
// NotebookEdit, Grep and Glob (MultiEdit is still judged as a write).
//
// It FAILS CLOSED. Input it cannot read or understand blocks the tool call.
// A block prints one line "guard: blocked: <why>" on stderr and exits 2, which
// Claude Code shows to the agent. An allowed call exits 0 and prints nothing.
// Every block is appended (best effort) as one JSON line
// {t, kind, tool, ctx, role, why, target} to <root>/factory/state/guard.log;
// `fac status` raises A-SECRET on new lines whose kind is "secret". role is the
// hook input's agent_type (the calling subagent's role file name), or "none".
//
// Context comes from the hook input's cwd:
//   - cwd inside <root>/.claude/worktrees/<w>  -> worktree context (a builder
//     or attacker); writes stay inside that worktree and off its protected paths.
//   - anything else -> root context (the lead, reviewers, runners); writes go
//     only to <root>/factory/state/inbox/. One exception, so the main session
//     can help the owner write the spec before the build: SPEC.md and spec/**
//     may be written while no plan is saved and no workflow run is in flight
//     (read from factory/state/board.json; a missing or broken board blocks).
//
// Bash is default deny. Allowed, one plain command per call:
//   - node factory/fac.js <command> ...  (which commands depends on the context
//     and on the caller's role; the lists mirror factory/lib/callers.js)
//   - git with a read-only subcommand (status, diff, log, show, rev-parse,
//     ls-files, cat-file, merge-base, branch listing)
//   - ls, pwd, date, wc, head, tail, cat, and grep without -r, on explicit paths
//     that pass the read rules.
//
// Reads (Read, Grep, Glob and the path words of ls, cat, head, tail, wc, grep):
//   - everyone, the lead included: no secrets (keys, .env, shell histories,
//     ~/.claude.json, the Claude config folder except this project's session
//     folder and its skill, agent, command and plugin-code folders, keychains,
//     cookies, mail, messages, browser profiles, ...), no canary, gold or
//     calibration records;
//   - subagents (agent_type set) and worktree callers: only inside the project
//     (a worktree caller: its own worktree and the main checkout), the temp
//     folders and <config dir>/projects/<project key>*/ (saved tool outputs);
//     other reads are logged as kind read-outside (not counted as secret);
//   - Grep and Glob never search factory/state (except the inbox),
//     factory/calibration or a .git folder.
// Node built-ins only, no dependencies, no child processes: it must be fast.

const fs = require('fs');
const os = require('os');
const path = require('path');

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const MARK = '/.claude/worktrees/';

// First path segment (lower case) a worktree write may never touch. library/ and codebase/
// are read-only references (agents copy from them); config.js BASE_PROTECTED lists the same.
const WT_PROTECTED_DIRS = new Set(['spec', 'factory', '.claude', '.git', '.github', 'library', 'codebase']);

// ---------------------------------------------------------------- caller rules (D1)
// These lists mirror factory/lib/callers.js; guard.test.js checks they are equal.

// The only fac commands that run from a worktree (and for builders and attackers).
const BUILD_SET = Object.freeze(['ping', 'help', 'card show', 'spec check', 'config show', 'config get', 'queue', 'log',
  'begin', 'setup', 'test', 'run', 'deps add', 'check', 'commit', 'sync']);
// Only the lead, only with --owner "<the human's words>". "config set" counts only
// for protected keys (D2); the two flag entries count only with that flag.
const OWNER_SET = Object.freeze(['config set', 'alarm close', 'decision answer', 'card unpark', 'usage reading',
  'usage skip', 'lead start --take', 'worktrees clean --force']);
// Any agent_type this guard does not know.
const READ_ONLY_SET = Object.freeze(['ping', 'help', 'card show', 'card list', 'spec check', 'config show', 'config get',
  'queue', 'log']);
// Root-context rules by agent_type. '*' = every fac command; OWNER_SET calls are
// refused to every role.
const ROLE_SETS = Object.freeze({
  runner: Object.freeze(['*']),
  planner: Object.freeze(['plan save', 'plan check', 'plan status', 'card add', 'card add-dir', 'card replace',
    'card show', 'card list', 'spec check', 'config show', 'config get', 'queue', 'ping', 'help', 'log', 'codebase save']),
  'plan-critic': Object.freeze(['plan check', 'plan status', 'card show', 'card list', 'spec check', 'config show',
    'config get', 'queue', 'ping', 'help']),
  reviewer: Object.freeze(['card show', 'verdict add', 'spec check', 'ping', 'help']),
  'security-reviewer': Object.freeze(['card show', 'verdict add', 'spec check', 'ping', 'help']),
  refuter: Object.freeze(['card show', 'refute add', 'ping', 'help']),
  compounder: Object.freeze(['lesson add', 'card show', 'card list', 'ping', 'help']),
  builder: BUILD_SET,
  attacker: BUILD_SET,
});
// Every fac command name (fac matches the longest one). guard.test.js checks this
// covers every command factory/lib registers. Internal *-worker commands are left
// out on purpose: only fac itself starts them.
const KNOWN_COMMANDS = Object.freeze([
  'ping', 'help', 'init', 'config show', 'config get', 'config set', 'spec check',
  'card add', 'card add-dir', 'card show', 'card list', 'card replace', 'card set', 'card unpark',
  'plan save', 'plan check', 'plan status', 'codebase save', 'decision add', 'decision list', 'decision answer', 'lesson add',
  'queue', 'wave make', 'wave show', 'wave close', 'run started', 'run status', 'run done',
  'usage reading', 'usage skip', 'usage status', 'usage calibrate', 'alarm raise', 'alarm close', 'alarm list',
  'lead start', 'lead beat', 'lead stop', 'status', 'next', 'report', 'log',
  'begin', 'setup', 'test', 'run', 'deps add', 'check', 'commit', 'sync',
  'gate', 'verdict add', 'refute add', 'decide', 'train run', 'main check', 'worktrees clean',
  'canary make', 'canary check', 'gold setup', 'gold check', 'gold clean',
  'finish plan', 'finish decide', 'recheck plan', 'recheck decide', 'platform start', 'platform verify',
]);
const KNOWN = new Set(KNOWN_COMMANDS);
// Roles that review a sha blind: card show only with --brief and --sha (never --rounds).
const BLIND_ROLES = new Set(['reviewer', 'security-reviewer', 'refuter']);
// Flags that may come before the command words.
const LEADING_FLAGS = new Set(['--pretty', '--full']);
// Config keys whose change needs the owner's words (D2).
const PROTECTED_KEY = /^(commands|tiers|verify|rounds|limits|models|git|budget)(\.|$)|^(test_globs|protected)(\.|$)/;

// "lead start --take" -> {cmd: "lead start", flag: "take"}
function parseEntry(entry) {
  const ws = String(entry).trim().split(/\s+/);
  const f = ws.findIndex((w) => w.startsWith('--'));
  return f < 0 ? { cmd: ws.join(' '), flag: null } : { cmd: ws.slice(0, f).join(' '), flag: ws[f].slice(2) };
}
const OWNER_ENTRIES = OWNER_SET.map(parseEntry);

/**
 * True when this call is an OWNER_SET call (it needs the human's words): flags is a
 * Set of flag names, key the config key of "config set" (only protected keys count).
 */
function isOwnerCommand(cmd, flags, key) {
  if (cmd === 'config set') return typeof key === 'string' && PROTECTED_KEY.test(key);
  return OWNER_ENTRIES.some((e) => e.cmd === cmd && (!e.flag || (flags && flags.has(e.flag))));
}

/** May a caller with this agent_type run cmd in root context? Owner calls never. */
function roleAllows(role, cmd, flags, key) {
  if (!role) return true;
  if (isOwnerCommand(cmd, flags, key)) return false;
  const set = Object.prototype.hasOwnProperty.call(ROLE_SETS, role) ? ROLE_SETS[role] : READ_ONLY_SET;
  return set.includes('*') || set.includes(cmd);
}

// ---------------------------------------------------------------- git rules

// Git subcommands that only read. Anything else is blocked.
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'cat-file', 'merge-base', 'branch']);
// Named so the reason is clear.
const GIT_WRITE = new Set([
  'push', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'commit', 'add', 'worktree', 'update-ref', 'config',
  'restore', 'stash', 'clean', 'tag', 'fetch', 'pull', 'cherry-pick', 'revert', 'am', 'apply', 'rm', 'mv', 'gc',
  'prune', 'replace', 'notes', 'symbolic-ref', 'filter-branch', 'init', 'clone', 'submodule',
]);
// Options that list or reach refs and objects beyond the reviewed sha (hidden
// canary and gold refs), read files outside git, write files or run programs.
const GIT_BAD_OPT = /^--(all|branches|glob|remotes|source|decorate|exclude|reflog|walk-reflogs|output|ext-diff|open-files-in-pager|no-index|stdin|batch|ignored|symbolic|disambiguate|alternate-refs|bisect|untracked|force|contains|no-contains|points-at|merged|no-merged|textconv|filters|simplify-by-decoration)(=|-|$)/;
const GIT_BRANCH_OK = new Set(['--list', '-l', '-a', '-r', '-v', '-vv', '--verbose', '--show-current', '--no-color',
  '--color', '--no-column', '--column', '--remotes']);
const GIT_GLOBAL_OK = new Set(['--no-pager', '-P', '--no-optional-locks', '--literal-pathspecs']);

const READERS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep']);
const WRAPPERS = new Set(['env', 'command', 'builtin', 'nohup', 'nice', 'time', 'timeout', 'gtimeout', 'xargs', 'sudo',
  'doas', 'exec', 'eval', 'source', '.', 'stdbuf', 'unbuffer', 'script', 'watch', 'caffeinate', 'chroot', 'su']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);
const ALLOWED_HINT = 'node factory/fac.js, read-only git, ls, pwd, date, wc, head, tail, cat, grep';

// Secret-looking values are redacted before a command reaches guard.log.
const SECRET_VALUE_RES = [
  /AKIA[0-9A-Z]{16}/g, /-----BEGIN [^-]*PRIVATE KEY-----/g, /sk-[A-Za-z0-9_-]{20,}/g,
  /ghp_[A-Za-z0-9]{30,}/g, /xox[baprs]-[A-Za-z0-9-]+/g,
];

class Block extends Error {
  constructor(why, kind) { super(why); this.why = why; this.kind = kind; }
}
function block(why, kind) { throw new Block(why, kind || 'bash'); }

// ---------------------------------------------------------------- paths

// Resolve symlinks through the nearest existing ancestor, so /tmp vs
// /private/tmp and symlinked folders cannot dodge the prefix checks.
function canon(p) {
  const abs = path.resolve(p);
  let cur = abs;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function inside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/');
}

// A leading ~ means the home folder (Claude Code's file tools and the shell
// both expand it). ~user forms are refused.
function expandHome(p) {
  const s = String(p);
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  if (/^~[^/]/.test(s)) block('~user paths are not allowed', 'input');
  return s;
}

// .env, .env.local, .envrc, .env-local, prod.env, env.local ... (lower case), never .env.example.
function envName(l) {
  if (l === '.env.example') return false;
  return l.startsWith('.env') || l.endsWith('.env') || l === 'env.local';
}

// Why a path names a secret, or null. dirHint: the last segment is a folder.
// tools/import.js (in the kit) uses this same function: the codebase copy leaves these files out
// and a spec bundle may not name them, so an agent reading codebase/ or spec/ never trips it.
function secretReason(p, dirHint) {
  const segs = String(p).split('/').filter((s) => s && s !== '.');
  if (!segs.length) return null;
  const dirs = dirHint ? segs : segs.slice(0, -1);
  for (let i = 0; i < dirs.length; i++) {
    const l = dirs[i].toLowerCase();
    if (l === 'secrets' || l === '.ssh' || l === '.aws' || l === '.gnupg' || l === '.docker' || l === '.kube') return 'a secrets folder (' + dirs[i] + '/)';
    if (l === '.config' && dirs[i + 1] && ['gh', 'gcloud', 'hub'].includes(dirs[i + 1].toLowerCase())) return 'a credentials folder (.config/' + dirs[i + 1] + '/)';
    if (envName(l)) return 'a .env folder';
    if (l === '.zsh_sessions') return 'a shell history folder (.zsh_sessions/)';
  }
  if (dirHint) return null;
  const b = segs[segs.length - 1].toLowerCase();
  if (envName(b)) return 'a .env file';
  // Private keys and key stores (.p8: Apple keys, .ppk: PuTTY keys, .jks and .keystore: Java and Android).
  if (/\.(pem|key|p12|pfx|p8|ppk|jks|keystore)$/.test(b)) return 'a key file';
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(b)) return 'an SSH key';
  if (['.dev.vars', '.netrc', '.pgpass', '.npmrc', '.git-credentials', '.pypirc', '.htpasswd'].includes(b)) return 'a secrets file';
  // Cloud keys downloaded as JSON (Google service accounts and OAuth clients, Firebase, ...).
  if (/^(credentials|service[-_]?account|client[-_]?secret).*\.json$/.test(b)) return 'a cloud credentials file';
  // Terraform variables and state files often hold passwords and keys.
  if (/\.(tfvars|tfvars\.json|tfstate|tfstate\.backup)$/.test(b)) return 'a Terraform variables or state file';
  // Shell and REPL histories often hold tokens typed on the command line.
  if (/^\.[a-z0-9_]*_history$/.test(b) || b === '.lesshst') return 'a shell or REPL history file';
  return null;
}

// ---------------------------------------------------------------- outside the project (V1-5)

// Files and folders under the home folder that hold secrets. Blocked for everyone, the lead
// included. Compared in lower case (macOS paths are not case sensitive).
const HOME_SECRET_FILES = ['.claude.json', '.netrc', '.git-credentials', '.docker/config.json'];
const HOME_SECRET_DIRS = ['.zsh_sessions', 'Library/Keychains', 'Library/Cookies', 'Library/Messages', 'Library/Mail',
  'Library/Safari', 'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware', 'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Arc'];
const SYSTEM_SECRET_FILES = ['/etc/master.passwd', '/private/etc/master.passwd'];
// Folders a subagent may read outside the project (besides Claude Code's session folders).
const TEMP_DIRS = ['/tmp', '/private/tmp', '/private/var/folders'];

// Every spelling of a folder: as given and with its symlinks followed, lower case.
function spellings(dirs) {
  const out = new Set();
  for (const d of dirs) {
    if (!d) continue;
    out.add(path.resolve(d).toLowerCase());
    out.add(canon(d).toLowerCase());
  }
  return [...out];
}

// The folder name Claude Code gives a project under <config dir>/projects/: the path with every
// character that is not an ASCII letter or digit replaced by "-".
function projectKey(p) { return String(p).replace(/[^A-Za-z0-9]/g, '-'); }

// The rest of p (lower case) below one of the folders, as a list of segments, or null.
function below(p, dirs) {
  for (const d of dirs) {
    if (p === d) return [];
    if (p.startsWith(d.endsWith('/') ? d : d + '/')) return p.slice(d.length).split('/').filter(Boolean);
  }
  return null;
}

// True when p is inside Claude Code's own folder for this project (or one of its worktrees):
// <config dir>/projects/<key>*/..., where large tool outputs are saved.
function sessionPath(p, ctx) {
  const rest = below(p, ctx.configDirs);
  return Boolean(rest && rest.length >= 2 && rest[0] === 'projects' && ctx.sessionKeys.some((k) => rest[1].startsWith(k)));
}

// Folders of the Claude config folder that hold only skills, agents, commands and plugin code,
// no tokens or sessions. A file there is an ordinary outside file: the lead may read a skill's
// reference file without raising A-SECRET, and subagents still read only inside the project.
// plugins/data (plugins' own saved data) and any .git folder (a clone's config can hold a
// token) stay closed.
const CONFIG_OPEN_DIRS = [['skills'], ['agents'], ['commands'], ['plugins', 'marketplaces'], ['plugins', 'cache']];
function openConfigPath(p, ctx) {
  const rest = below(p, ctx.configDirs);
  return Boolean(rest && !rest.includes('.git') &&
    CONFIG_OPEN_DIRS.some((d) => rest.length >= d.length && d.every((s, i) => rest[i] === s)));
}

// Why an absolute path outside the project names a secret, or null.
function outsideSecret(abs, ctx) {
  for (const p of [abs.toLowerCase(), canon(abs).toLowerCase()]) {
    if (SYSTEM_SECRET_FILES.includes(p)) return 'the system password file';
    const h = below(p, ctx.homes);
    if (h && h.length) {
      const r = h.join('/');
      if (h.length === 1 && h[0].startsWith('.claude.json')) return 'the Claude settings file (~/.claude.json)';
      if (HOME_SECRET_FILES.includes(r)) return 'a secrets file (~/' + r + ')';
      const d = HOME_SECRET_DIRS.find((x) => r === x.toLowerCase() || r.startsWith(x.toLowerCase() + '/'));
      if (d) return 'a private folder (~/' + d + '/)';
    }
    if (below(p, ctx.configDirs) && !sessionPath(p, ctx) && !openConfigPath(p, ctx)) return 'the Claude config folder (only this project\'s session folder and the skill, agent, command and plugin-code folders are open)';
  }
  return null;
}

// Subagents and worktree callers read only inside the project, the temp folders and Claude Code's
// session folder for this project. In a worktree: its own worktree and the main checkout, not
// other worktrees. The lead may read elsewhere (the owner may point it at notes).
function readScoped(ctx) { return Boolean(ctx.role) || ctx.kind === 'worktree'; }

function checkInside(abs, ctx) {
  if (!readScoped(ctx)) return;
  const c = canon(abs);
  const lc = c.toLowerCase();
  const root = canon(ctx.root);
  if (inside(c, root)) {
    if (ctx.kind !== 'worktree') return;
    const wt = canon(ctx.wt);
    if (inside(c, wt)) return;
    const wts = path.join(root, '.claude', 'worktrees');
    if (!inside(c, wts) || c === wts) return;
    block('reads stay inside your own worktree and the main checkout, not other worktrees', 'read-outside');
  }
  if (below(lc, ctx.temps)) return;
  if (sessionPath(lc, ctx)) return;
  block('reads stay inside the project (and the temp folders); ask the lead for a file from elsewhere', 'read-outside');
}

// Secret folders under the home folder that secretReason knows by name (blocked when read).
const HOME_NAMED_SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.config/gh', '.config/gcloud', '.config/hub'];

// Every protected folder: {p: the path in lower case, name: how to show it}. The private
// folders and named secret folders under each spelling of the home folder, and the Claude
// config folders.
function protectedDirs(ctx) {
  const out = ctx.configDirs.map((p) => ({ p, name: 'the Claude config folder' }));
  for (const h of ctx.homes) {
    for (const d of [...HOME_SECRET_DIRS, ...HOME_NAMED_SECRET_DIRS]) out.push({ p: h + '/' + d.toLowerCase(), name: '~/' + d + '/' });
  }
  return out;
}

// A folder search from the home folder or above, or from any folder that holds a protected
// folder (~/Library/Application Support/Google, ~/.config when the Claude config folder is
// ~/.config/claude), would reach private files. Grep searches hidden files too.
function wideSearch(abs, ctx) {
  const prot = protectedDirs(ctx);
  for (const p of [abs.toLowerCase(), canon(abs).toLowerCase()]) {
    for (const h of ctx.homes) {
      if (p === '/' || inside(h, p)) block('searching the home folder or above could reach private files; search a smaller folder', 'read-outside');
    }
    const d = prot.find((x) => x.p !== p && inside(x.p, p));
    if (d) block('this folder holds a private folder (' + d.name + '); search a smaller folder', 'read-outside');
  }
}

// The fixed folders at the start of a pattern joined to the search folder (a Glob pattern, or
// a Grep file filter): those folders are searched too (../, an absolute path, Chrome/**).
function fixedPart(joined) {
  const segs = path.resolve(joined).split('/');
  const g = segs.findIndex(hasGlob);
  return g < 0 ? path.resolve(joined) : segs.slice(0, g).join('/') || '/';
}

// Secret file names a glob pattern must not be able to match.
const SECRET_SAMPLES = ['.env', '.env.local', '.env.production', 'server.pem', 'tls.key', 'id_rsa', 'id_ed25519',
  '.dev.vars', '.netrc', '.npmrc', 'store.p12', 'secrets/a.txt', '.envrc', 'prod.env', 'release.jks', 'app.keystore',
  'main.tfvars', 'terraform.tfstate', '.htpasswd'];

function globToRegExp(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') { const j = g.indexOf(']', i + 1); if (j < 0) re += '\\['; else { re += '[' + g.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; } }
    else if (c === '{') { const j = g.indexOf('}', i + 1); if (j < 0) re += '\\{'; else { re += '(' + g.slice(i + 1, j).split(',').map((x) => x.replace(/[.+^$()|\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')'; i = j; } }
    else re += c.replace(/[.+^$()|\\\]}]/g, '\\$&');
  }
  try { return new RegExp('^(.*/)?' + re + '$', 'i'); } catch (e) { return /.^/; }
}

/** True when a glob pattern could match a secret file name. */
function globMatchesSecret(pattern) {
  if (!/[*?[{]/.test(pattern)) return false;
  const re = globToRegExp(String(pattern).replace(/^\.\//, ''));
  return SECRET_SAMPLES.some((s) => re.test(s));
}

// True when a path is inside (or names) a hidden folder: factory/state/canaries,
// factory/state/gold (planted canary and gold sites) or factory/calibration
// (the gold set with its answers).
function hiddenPath(p) {
  const segs = String(p).toLowerCase().split('/').filter((s) => s && s !== '.');
  for (let i = 0; i + 1 < segs.length; i++) {
    if (segs[i] !== 'factory') continue;
    if (segs[i + 1] === 'calibration') return true;
    if (segs[i + 1] === 'state' && (segs[i + 2] === 'canaries' || segs[i + 2] === 'gold')) return true;
  }
  return false;
}

// ---------------------------------------------------------------- context

function context(input, env) {
  const cwdRaw = typeof input.cwd === 'string' && input.cwd ? input.cwd : env.CLAUDE_PROJECT_DIR;
  if (!cwdRaw) block('no cwd in the hook input', 'input');
  const cwd = canon(cwdRaw);
  const role = typeof input.agent_type === 'string' && input.agent_type.trim() ? input.agent_type.trim() : null;
  const i = cwd.indexOf(MARK);
  if (i >= 0) {
    const root = cwd.slice(0, i) || '/';
    const name = cwd.slice(i + MARK.length).split('/')[0];
    if (name) return withRoots({ kind: 'worktree', root, wt: root.replace(/\/$/, '') + MARK + name, cwd, role }, env);
    return withRoots({ kind: 'root', root, cwd, role }, env);
  }
  const root = env.CLAUDE_PROJECT_DIR ? canon(env.CLAUDE_PROJECT_DIR) : cwd;
  return withRoots({ kind: 'root', root, cwd, role }, env);
}

// Every spelling of the project root, so paths can be judged relative to it:
// a folder above the project that happens to be named "secrets" must not
// block the whole project.
function withRoots(ctx, env) {
  const roots = [ctx.root];
  if (env.CLAUDE_PROJECT_DIR) roots.push(path.resolve(env.CLAUDE_PROJECT_DIR), canon(env.CLAUDE_PROJECT_DIR));
  ctx.roots = [...new Set(roots)].sort((a, b) => b.length - a.length);
  ctx.homes = spellings([os.homedir()]);
  const cfg = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR.trim() : null;
  const cfgDir = cfg && (cfg === '~' || cfg.startsWith('~/')) ? path.join(os.homedir(), cfg.slice(1)) : cfg;
  ctx.configDirs = spellings([path.join(os.homedir(), '.claude'), cfgDir]);
  ctx.temps = spellings([...TEMP_DIRS, os.tmpdir()]);
  ctx.sessionKeys = [...new Set(ctx.roots.map((r) => projectKey(r).toLowerCase()))];
  return ctx;
}

// The path relative to the project root when inside it, else the path itself.
function relToRoot(abs, ctx) {
  for (const r of ctx.roots) if (inside(abs, r)) return path.relative(r, abs) || '.';
  return abs;
}

// ---------------------------------------------------------------- Read / Write

function needPath(v, field) {
  if (typeof v !== 'string' || !v.trim()) block('missing ' + field, 'input');
  if (v.includes('\0')) block('bad ' + field, 'input');
  return v;
}

// Blind review (safety-9): a reviewer, security reviewer or refuter must not be able to tell a
// canary or gold review from a real one, so it reads no factory records beyond its own inbox files,
// RULES.md and (refuter) the security verdict it was given; no .git internals, gate or job folders,
// and no builder worktrees. Code at the sha is read with git show <sha>:<path> and git diff.
const BLIND_VERDICT = /^r\d+-security-[0-9a-f]{8}\.json$/;
function blindRead(f, ctx) {
  const segs = String(f).toLowerCase().split('/').filter((x) => x && x !== '.');
  const no = () => block('the ' + ctx.role + ' role reads only the brief, git show <sha>:<path>, git diff, RULES.md, SPEC.md and its own inbox files', 'hidden');
  if (segs.includes('.git')) no();
  if (segs[0] === '.factory') no();
  if (segs[0] === '.claude' && segs[1] === 'worktrees') no();
  if (segs[0] === 'factory' && segs[1] === 'state') {
    if (segs[2] === 'inbox') return;
    if (segs.length === 3 && segs[2] === 'rules.md') return;
    if (ctx.role === 'refuter' && segs.length === 5 && segs[2] === 'verdicts' && BLIND_VERDICT.test(segs[4])) return;
    no();
  }
}

// Judge a path as given, resolved, and where its symlinks lead. dir: it may be a folder.
function judgeRead(raw, ctx, dir) {
  const given = expandHome(raw);
  const abs = path.resolve(ctx.cwd, given);
  const forms = [path.isAbsolute(given) ? relToRoot(abs, ctx) : given, relToRoot(abs, ctx), relToRoot(canon(abs), ctx)];
  for (const f of forms) {
    const why = secretReason(f, false) || (dir ? secretReason(f, true) : null);
    if (why) block('reading ' + why + ' is not allowed', 'secret');
    if (hiddenPath(f)) block('canary, gold and calibration records are hidden from agents', 'hidden');
    if (BLIND_ROLES.has(ctx.role)) blindRead(f, ctx);
  }
  if (/^\/proc(\/|$)/.test(abs) || /^\/proc(\/|$)/.test(canon(abs))) block('process files (/proc) are not allowed', 'secret');
  const outside = outsideSecret(abs, ctx);
  if (outside) block('reading ' + outside + ' is not allowed', 'secret');
  return abs;
}

function checkRead(raw, ctx) { checkInside(judgeRead(raw, ctx, false), ctx); }

// Why the spec is closed to the main session, or null while it is open: the
// build has not started (no plan saved) and no workflow run is in flight.
// Fails closed: a missing, unreadable or unparsable board keeps it closed.
function specClosed(root) {
  let board;
  try {
    board = JSON.parse(fs.readFileSync(path.join(root, 'factory', 'state', 'board.json'), 'utf8'));
  } catch (e) {
    return 'factory/state/board.json is missing or unreadable';
  }
  if (!board || typeof board !== 'object' || Array.isArray(board)) return 'factory/state/board.json is not a JSON object';
  if (board.plan && board.plan.saved) return 'a plan is saved, so the spec is frozen';
  const runs = board.runs;
  if (runs !== undefined && runs !== null && (typeof runs !== 'object' || Array.isArray(runs))) return 'board.runs is broken';
  if (runs && Object.keys(runs).length) return 'a workflow run is in flight';
  // The platform check runs before any plan; until platform verify records its
  // result it counts as a run in flight, even before the lead records the run.
  const p = board.platform;
  if (p && p.started && !(Date.parse(p.at || '') >= Date.parse(p.started))) return 'the platform check is running';
  return null;
}

// True when t (canonical) is the root's SPEC.md or inside its spec/ folder.
function specTarget(t, root) {
  const r = canon(root);
  if (t === path.join(r, 'SPEC.md')) return true;
  const dir = path.join(r, 'spec');
  return t !== dir && inside(t, dir);
}

function checkWrite(raw, ctx) {
  const t = canon(path.resolve(ctx.cwd, expandHome(raw)));
  const why = secretReason(relToRoot(t, ctx), false);
  if (why) block('writing ' + why + ' is not allowed', 'write');
  if (hiddenPath(relToRoot(t, ctx))) block('canary, gold and calibration records are hidden from agents', 'hidden');
  if (ctx.kind === 'worktree') {
    const wt = canon(ctx.wt);
    if (t === wt || !inside(t, wt)) block('a builder writes only inside its own worktree (' + ctx.wt + ')', 'write');
    const segs = path.relative(wt, t).split('/');
    const first = segs[0].toLowerCase();
    if (segs.length === 1 && first === 'spec.md') block('SPEC.md belongs to the owner', 'write');
    if (WT_PROTECTED_DIRS.has(first)) block(segs[0] + '/ is protected', 'write');
    if (first.startsWith('.factory')) block(segs[0] + ' is written only by factory scripts', 'write');
    if (segs.some((s) => s.toLowerCase().startsWith('.env'))) block('.env files are not allowed', 'write');
    return;
  }
  if (specTarget(t, ctx.root)) {
    const closed = specClosed(canon(ctx.root));
    if (closed) block('SPEC.md and spec/ can be written only before the build starts (' + closed + ')', 'write');
    return;
  }
  const inbox = path.join(canon(ctx.root), 'factory', 'state', 'inbox');
  if (t === inbox || !inside(t, inbox)) block('from the main checkout, agents write only under factory/state/inbox/', 'write');
}

// Folders a Grep or Glob may not search (V1-3): factory/state (except the inbox),
// factory/calibration and any .git folder. ripgrep searches an ignored folder when it is named,
// so naming one would print gold answers, canary sites or hidden refs. A search of the whole
// project stays open: ripgrep skips git-ignored and hidden folders there.
function searchHiddenPath(segs) {
  if (segs.includes('.git')) return true;
  return segs[0] === 'factory' && (segs[1] === 'calibration' || (segs[1] === 'state' && segs[2] !== 'inbox'));
}

const hasGlob = (s) => /[*?[{]/.test(s);
// A pattern segment that could stand for the literal folder name (a bare * or ** does not count,
// except for "factory", where the next literal name gives the pattern away).
function mayBe(seg, lit, wild) {
  if (seg === lit) return true;
  if (!hasGlob(seg) || seg === '**' || (!wild && /^[*?]+$/.test(seg))) return false;
  return globToRegExp(seg).test(lit);
}

// True when a search pattern (segments, lower case, relative to the root or the worktree)
// names one of the folders above.
function searchHiddenPattern(segs) {
  if (segs.some((g) => g === '.git' || (g.startsWith('.') && mayBe(g, '.git', false)))) return true;
  let k = 0;
  while (segs[k] === '**') k++;
  const records = (g) => g !== undefined && (mayBe(g, 'gold', false) || mayBe(g, 'canaries', false));
  // state or calibration at i, or a wildcard at i followed by gold or canaries (factory/*/gold).
  const stateAt = (i) => segs[i] !== undefined && (mayBe(segs[i], 'calibration', false)
    || (mayBe(segs[i], 'state', false) && segs[i + 1] !== 'inbox')
    || (/^[*?]+$/.test(segs[i]) && records(segs[i + 1])));
  if (segs[k] !== undefined && mayBe(segs[k], 'factory', true) && stateAt(k + 1)) return true;
  // After a leading **: state/..., calibration/..., gold/... or canaries/... (factory/ was eaten by **).
  return k > 0 && (stateAt(k) || records(segs[k]));
}

// The forms of an absolute path to judge: relative to the root and to the caller's worktree
// (lower case segments), as given and with symlinks followed.
function searchForms(abs, ctx) {
  const out = [];
  for (const a of [abs, canon(abs)]) {
    out.push(relToRoot(a, ctx));
    if (ctx.kind === 'worktree') {
      const wt = canon(ctx.wt);
      if (inside(a, wt)) out.push(path.relative(wt, a) || '.');
    }
  }
  return out.map((f) => f.toLowerCase().split('/').filter((x) => x && x !== '.'));
}

const SEARCH_HIDDEN_WHY = 'searching factory/state, factory/calibration or .git is not allowed (factory/state/inbox is fine); read a named file instead';

// Grep and Glob: their path is a read; a Grep file filter or a Glob pattern
// must not name or match secret or hidden files.
function checkSearch(tool, ti, ctx) {
  // A file search from the root would list factory records (real shas in their names).
  if (BLIND_ROLES.has(ctx.role)) block('the ' + ctx.role + ' role does not search files (' + tool + '); read the diff and git show <sha>:<path>', 'hidden');
  for (const f of ['path', 'file_path']) {
    if (ti[f] !== undefined && ti[f] !== null && ti[f] !== '') judgeRead(needPath(ti[f], f), ctx, true);
  }
  const base = typeof ti.path === 'string' && ti.path ? path.resolve(ctx.cwd, expandHome(ti.path)) : ctx.cwd;
  const searched = [base];
  if (typeof ti.file_path === 'string' && ti.file_path) searched.push(path.resolve(ctx.cwd, expandHome(ti.file_path)));
  for (const b of searched) {
    if (searchForms(b, ctx).some(searchHiddenPath)) block(SEARCH_HIDDEN_WHY, 'hidden');
    const why = outsideSecret(b, ctx);
    if (why) block('searching ' + why + ' is not allowed', 'secret');
    wideSearch(b, ctx);
    checkInside(b, ctx);
  }
  const pats = tool === 'Glob' ? [ti.pattern] : [ti.glob];
  if (tool === 'Glob') needPath(ti.pattern, 'pattern');
  for (const p of pats) {
    if (p === undefined || p === null) continue;
    if (typeof p !== 'string' || p.includes('\0')) block('bad search pattern', 'input');
    const joined = path.isAbsolute(expandHome(p)) ? expandHome(p) : path.join(base, p);
    for (const f of [p, relToRoot(joined, ctx)]) {
      if (hiddenPath(f)) block('canary, gold and calibration records are hidden from agents', 'hidden');
      const why = secretReason(f, false) || secretReason(f, true);
      if (why) block('searching ' + why + ' is not allowed', 'secret');
    }
    if (searchForms(path.resolve(joined), ctx).some(searchHiddenPattern)) block(SEARCH_HIDDEN_WHY, 'hidden');
    if (tool === 'Grep' && globMatchesSecret(p)) block('this file filter could match secret files (.env, keys); name the files to search', 'secret');
    // The fixed folders at the start of the pattern are searched too. A Grep file filter is
    // judged the same way (Grep {path: .../Google, glob: 'Chrome/**'} reaches the Chrome profile).
    const fixed = fixedPart(joined);
    const why = outsideSecret(fixed, ctx);
    if (why) block('searching ' + why + ' is not allowed', 'secret');
    if (tool === 'Glob') {
      wideSearch(fixed, ctx);
      checkInside(fixed, ctx);
    }
  }
}

// ---------------------------------------------------------------- Bash

// A small shell-like tokenizer. Returns {ok, tokens:[{text, quoted, op, glob,
// emptyQuote}], hash, dollar, backslash}. text is the de-quoted word, as the
// shell passes it on. ok is false when a quote is left open.
function tokenize(cmd) {
  const tokens = [];
  const out = { ok: true, tokens, hash: false, dollar: false, backslash: false };
  let cur = null;
  const start = () => { if (!cur) cur = { text: '', quoted: false, op: false, glob: false, emptyQuote: false, empties: 0 }; };
  const push = () => {
    if (cur) { cur.emptyQuote = cur.empties > 0 && cur.text.length > 0; tokens.push(cur); }
    cur = null;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) { out.ok = false; return out; }
      start();
      cur.quoted = true;
      if (j === i + 1) cur.empties++;
      const inner = cmd.slice(i + 1, j);
      if (inner.includes('\\')) out.backslash = true;
      cur.text += inner;
      i = j;
    } else if (c === '"') {
      start();
      cur.quoted = true;
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === '$') out.dollar = true;
        if (cmd[j] === '\\') { out.backslash = true; if (j + 1 < cmd.length) j++; }
        cur.text += cmd[j];
      }
      if (j >= cmd.length) { out.ok = false; return out; }
      if (j === i + 1) cur.empties++;
      i = j;
    } else if (c === '\\') {
      out.backslash = true;
      if (i + 1 < cmd.length) { start(); cur.quoted = true; cur.text += cmd[i + 1]; i++; }
    } else if (/\s/.test(c) && c !== '\n' && c !== '\r') {
      push();
    } else if (';&|<>()\n\r'.includes(c)) {
      push();
      tokens.push({ text: c, quoted: false, op: true });
    } else {
      if (c === '#') out.hash = true;
      if (c === '$') out.dollar = true;
      start();
      if ('*?[]{}'.includes(c)) cur.glob = true;
      cur.text += c;
    }
  }
  push();
  return out;
}

// Every piece of a word that could be a path: split on spaces, : = and ,
// (HEAD:.env, --file=x, a,b).
function pieces(text) {
  return String(text).split(/[\s:=,]+/).filter(Boolean);
}

// Secrets, hidden records and /proc, by any piece of any word, judged as given,
// resolved from the cwd and with symlinks followed.
function scanWords(tokens, ctx) {
  for (const t of tokens) {
    for (const p of pieces(t.text)) judgeRead(p, ctx, true);
  }
}

// The fac path of a `node <fac.js>` command, or null.
function isFacCommand(tokens, ctx) {
  const [a, b] = tokens;
  if (!a || !b || a.quoted || a.text !== 'node') return false;
  const target = path.resolve(ctx.cwd, b.text);
  const ok = [path.join(ctx.root, 'factory', 'fac.js')];
  if (ctx.wt) ok.push(path.join(ctx.wt, 'factory', 'fac.js'));
  return ok.some((p) => target === p || canon(target) === canon(p));
}

/**
 * Which fac command the words name, the way fac.js matches it (the longest
 * known name over the leading words). The command words must come first (after
 * --pretty or --full), before any other flag, so a flag value can never change
 * which command fac runs.
 * -> {cmd, words, flags: Set, owner: string|null, key}
 */
function facCommand(args) {
  let i = 0;
  while (i < args.length && LEADING_FLAGS.has(args[i])) i++;
  let end = i;
  while (end < args.length && !args[end].startsWith('--')) end++;
  const W = args.slice(i, end);
  let k = 0;
  for (let n = Math.min(4, W.length); n >= 1; n--) {
    if (KNOWN.has(W.slice(0, n).join(' '))) { k = n; break; }
  }
  if (!k) {
    const what = W.slice(0, 2).join(' ') || args.slice(i, i + 1).join(' ');
    if (/-worker$/.test(W[0] || '')) block('fac ' + W[0] + ' is started only by fac itself');
    block('unknown fac command: ' + (what || '(none)') + ' (put the command words first)');
  }
  const cmd = W.slice(0, k).join(' ');
  if (k === W.length && end < args.length && KNOWN_COMMANDS.some((n) => n.startsWith(cmd + ' '))) {
    block('put all the fac command words before any flag');
  }
  const flags = new Set();
  const values = new Map(); // flag name -> every value given for it
  let owner = null;
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === '--') break;
    if (!a.startsWith('--') || a.length < 3) continue;
    const eq = a.indexOf('=');
    const name = eq > 2 ? a.slice(2, eq) : a.slice(2);
    flags.add(name);
    const v = eq > 2 ? a.slice(eq + 1) : (args[j + 1] !== undefined && !args[j + 1].startsWith('--') ? args[j + 1] : '');
    values.set(name, [...(values.get(name) || []), v]);
    if (name === 'owner') owner = v;
  }
  // "config set" with its key hidden behind a flag counts as a protected key (fail closed).
  let key = W[k];
  if (key === undefined && end < args.length) key = 'commands';
  return { cmd, words: k, flags, values, owner, key };
}

// Blind review (D4): a reviewer sees only the brief for the sha it reviews. Without
// --sha, card show prints status, round records and the real sha (a canary tell).
function blindBrief(role, cmd, flags) {
  if (BLIND_ROLES.has(role) && cmd === 'card show' && (!flags.has('brief') || !flags.has('sha') || flags.has('rounds'))) {
    block('the ' + role + ' role runs card show only as card show <id> --brief --sha <sha> --round <r>');
  }
}

// The verdict roles each reviewing agent_type may store (V1-2): a reviewer never stores the
// security verdict, and the security reviewer stores only that one.
const VERDICT_ROLES = Object.freeze({
  reviewer: Object.freeze(['reviewer', 'recheck', 'acceptance']),
  'security-reviewer': Object.freeze(['security']),
});

function verdictRole(role, cmd, values) {
  if (cmd !== 'verdict add' || !Object.prototype.hasOwnProperty.call(VERDICT_ROLES, role)) return;
  const given = values.get('role') || [];
  if (given.length !== 1) block('the ' + role + ' role runs verdict add with exactly one --role');
  if (!VERDICT_ROLES[role].includes(given[0])) {
    block('the ' + role + ' role stores only --role ' + VERDICT_ROLES[role].join(' or ') + ' verdicts (not ' + String(given[0]).slice(0, 20) + ')');
  }
}

function checkFac(tokens, ctx) {
  const scope = ctx.kind === 'worktree' ? canon(ctx.wt) : canon(ctx.root);
  if (!inside(canon(ctx.cwd), scope)) block('run node factory/fac.js from the project folder or your own worktree');
  const args = tokens.slice(2).map((t) => t.text);
  const fc = facCommand(args);
  const { cmd, flags, key } = fc;
  if (flags.has('force') && cmd !== 'worktrees clean') block('--force is used only by worktrees clean, with the owner\'s words');
  const role = ctx.role;
  if (ctx.kind === 'worktree') {
    if (!BUILD_SET.includes(cmd)) block('not allowed from a worktree: ' + cmd);
    if (role && !roleAllows(role, cmd, flags, key)) block('the ' + role + ' role may not run fac ' + cmd);
    blindBrief(role, cmd, flags);
    return;
  }
  if (role) {
    if (!roleAllows(role, cmd, flags, key)) {
      block(isOwnerCommand(cmd, flags, key)
        ? 'fac ' + cmd + ' is for the lead only, with the human\'s own words'
        : 'the ' + role + ' role may not run fac ' + cmd);
    }
    blindBrief(role, cmd, flags);
    verdictRole(role, cmd, fc.values);
    return;
  }
  // The lead: owner commands need the human's own words.
  if (isOwnerCommand(cmd, flags, key)) {
    if (!(fc.owner && fc.owner.trim())) block('fac ' + cmd + ' needs --owner "<the human\'s own words>"; ask the human first');
  }
}

function checkGit(tokens, ctx) {
  const args = tokens.slice(1).map((t) => t.text);
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-C') {
      const dir = args[i + 1];
      if (dir === undefined) block('git -C needs a folder');
      const scope = ctx.kind === 'worktree' ? canon(ctx.wt) : canon(ctx.root);
      if (!inside(canon(path.resolve(ctx.cwd, expandHome(dir))), scope)) block('git -C may point only inside ' + (ctx.kind === 'worktree' ? 'your worktree' : 'the project folder'));
      i += 2;
      continue;
    }
    if (a === '--version' && args.length === 1) return;
    if (GIT_GLOBAL_OK.has(a)) { i++; continue; }
    if (a === '-c' || a.startsWith('--config-env')) block('git -c and --config-env change git config');
    block('git option ' + a + ' is not allowed');
  }
  const sub = args[i];
  if (sub === undefined) block('git needs a read-only subcommand');
  if (GIT_WRITE.has(sub)) block('git ' + sub + ' is not allowed; only factory scripts change git');
  if (!GIT_READ.has(sub)) block('git ' + sub + ' is not allowed; read-only git only (status, diff, log, show, rev-parse, ls-files, cat-file, merge-base, branch listing)');
  const rest = args.slice(i + 1);
  const blind = BLIND_ROLES.has(ctx.role);
  if (blind && sub === 'branch') block('the ' + ctx.role + ' role does not list branches; use the shas in the brief', 'hidden');
  let paths = false;
  for (const w of rest) {
    if (w === '--') paths = true;
    // :/text and <rev>^{/text} search commit messages reachable from every ref, hidden ones too.
    if (!paths && (w.startsWith(':/') || w.includes('^{/'))) block('searching commit messages (:/text, ^{/text}) is not allowed', 'hidden');
    if (blind && !paths && !w.startsWith('-')) {
      const rev = w.split(':')[0];
      for (const part of rev.split(/\.\.\.?/)) {
        const name = part.replace(/^\^+/, '').replace(/[~^@].*$/, '');
        if (/^(refs\/+)?(heads\/+|remotes\/+[^/]+\/+)?(card|atk|ptest|train)\/+/i.test(name)) {
          block('the ' + ctx.role + ' role may not name card, attack, probe or train branches; use the shas in the brief', 'hidden');
        }
      }
    }
    if (GIT_BAD_OPT.test(w)) block('git ' + w.split('=')[0] + ' is not allowed', /^--(all|branches|glob|remotes|source|decorate|reflog|symbolic|disambiguate|alternate-refs|contains|points-at|merged)/.test(w) ? 'hidden' : 'bash');
    if (w.includes('@{')) block('reflog revisions (@{...}) are not allowed', 'hidden');
    for (const p of pieces(w)) {
      if (/^(refs\/+)?factory\/+[a-z]\/+/i.test(p)) block('hidden factory refs are not allowed', 'hidden');
    }
    if ((sub === 'log' || sub === 'show') && /^-[A-Za-z]*g[A-Za-z]*$/.test(w)) block('git ' + sub + ' -g walks the reflog', 'hidden');
    if (sub === 'diff' && /^-O/.test(w)) block('git diff -O reads an order file');
    // %d, %D and %S print ref names (hidden canary and gold refs among them).
    if (/^--(format|pretty)=/.test(w) && /%[dDS]|%\(describe/.test(w)) block('ref names in --format (%d, %D, %S, %(describe)) are not allowed', 'hidden');
    if (sub === 'ls-files' && (w === '--others' || /^-[a-zA-Z]*o/.test(w))) block('git ls-files --others lists ignored factory records', 'hidden');
  }
  if (sub === 'branch') {
    const listing = rest.includes('--list') || rest.includes('-l');
    for (const w of rest) {
      if (w.startsWith('-') ? !GIT_BRANCH_OK.has(w) : !listing) block('git branch may only list branches');
    }
  }
}

// ls, cat, head, tail, wc, grep: read-only, on explicit paths.
// A subagent's path words go through the outside-the-project rule (V1-5).
function checkReader(word, tokens, ctx) {
  const args = tokens.slice(1).map((t) => t.text);
  const nonOpt = args.filter((a) => !a.startsWith('-'));
  const scoped = (list) => { for (const a of list) checkInside(path.resolve(ctx.cwd, expandHome(a)), ctx); };
  // Option values that name a file (wc --files0-from=F, grep --file=F).
  const optFiles = args.filter((a) => /^--[a-z0-9-]+=/.test(a)).map((a) => a.slice(a.indexOf('=') + 1)).filter((v) => /^[/~.]/.test(v));
  if (word === 'ls') {
    if (args.some((a) => a === '--recursive' || /^-[a-zA-Z]*R/.test(a))) block('ls -R is not allowed; list one folder at a time');
    scoped(nonOpt.length ? nonOpt : ['.']);
    return;
  }
  if (word === 'tail' && args.some((a) => /^--follow/.test(a) || /^-[a-zA-Z0-9]*[fF]/.test(a))) block('tail -f never ends; read the file instead');
  if (word !== 'grep') {
    if (!nonOpt.length) block(word + ' needs an explicit file path');
    scoped([...nonOpt, ...optFiles]);
    return;
  }
  // grep: never recursive; first plain word is the pattern unless -e or -f gave one.
  let pattern = false;
  const paths = [];
  const files = []; // -f / --file pattern files are read too
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a.startsWith('--')) {
      if (/^--(recursive|dereference-recursive|directories|devices|include|exclude)/.test(a)) block('grep may not search folders (no -r, -R, -d, --include); name the files');
      if (/^--(regexp|file)(=|$)/.test(a)) {
        pattern = true;
        if (a.startsWith('--file')) files.push(a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[j + 1]);
        if (!a.includes('=')) j++;
      }
      else if (/^--(max-count|after-context|before-context|context|label|color|colour|binary-files)$/.test(a)) j++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      const letters = a.slice(1);
      const cut = letters.search(/[efmABC]/);
      if (/[rRdD]/.test(cut < 0 ? letters : letters.slice(0, cut + 1))) block('grep may not search folders (no -r, -R, -d, --include); name the files');
      const m = /([efmABC])([^]*)$/.exec(letters);
      if (m) {
        if (m[1] === 'e' || m[1] === 'f') pattern = true;
        if (m[1] === 'f') files.push(m[2] || args[j + 1]);
        if (!m[2]) j++;
      }
      continue;
    }
    if (!pattern) { pattern = true; continue; }
    paths.push(a);
  }
  if (!paths.length) block('grep needs explicit file paths (it never searches folders)');
  scoped([...paths, ...files.filter((f) => typeof f === 'string' && f)]);
}

function checkBash(cmd, ctx) {
  if (typeof cmd !== 'string' || !cmd.trim()) block('missing command', 'input');
  if (cmd.includes('\0')) block('bad command', 'input');
  if (/[\r\n]/.test(cmd)) block('a newline is not allowed; run one plain command per Bash call');
  if (/\$\(|`|<\(|>\(/.test(cmd)) block('command or process substitution is not allowed; run one plain command');

  const tk = tokenize(cmd);
  if (!tk.ok) block('a quote is left open');
  // One plain command per Bash call: no chaining, pipes, subshells or
  // redirection outside quotes.
  const op = tk.tokens.find((t) => t.op);
  if (op) block((op.text === '>' || op.text === '<' ? 'redirection (' + op.text + ')' : op.text) + ' is not allowed; run one plain command per Bash call');
  if (tk.hash) block('# is not allowed outside quotes (the shell reads the rest as a comment)');
  if (tk.dollar) block('$ is not allowed outside single quotes (no variables)');
  if (tk.backslash) block('backslashes are not allowed in commands');
  const tokens = tk.tokens;
  if (!tokens.length) block('missing command', 'input');
  for (const t of tokens) {
    if (t.emptyQuote) block('empty quotes inside a word are not allowed');
    // t.glob is set only by glob characters outside quotes (the shell expands those).
    if (t.glob) block('glob characters (* ? [ ] { }) are not allowed outside quotes; name each path');
  }

  const first = tokens[0];
  if (first.quoted) block('the command name must be a plain word, not quoted');
  const word = first.text;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) block('variable assignments before a command are not allowed');

  scanWords(tokens, ctx);
  if (tokens.some((t) => /refs\/+factory/i.test(t.text))) block('hidden factory refs are not allowed', 'hidden');

  if (isFacCommand(tokens, ctx)) return checkFac(tokens, ctx);
  if (tokens.some((t) => /^--force/.test(t.text))) block('--force is not allowed');

  // State is written and read only by fac.js: no other command may name it.
  const stateDir = path.join(canon(ctx.root), 'factory', 'state');
  if (inside(canon(ctx.cwd), stateDir)) block('factory/state/ is used only through node factory/fac.js');
  for (const t of tokens.slice(1)) {
    for (const p of pieces(t.text)) {
      if (/(^|\/)factory\/+(\.\/+)*state(\/|$)/i.test(p)) block('factory/state/ is used only through node factory/fac.js');
      if (inside(canon(path.resolve(ctx.cwd, expandHome(p))), stateDir)) block('factory/state/ is used only through node factory/fac.js');
    }
  }

  if (word === 'git') return checkGit(tokens, ctx);
  if (READERS.has(word)) return checkReader(word, tokens, ctx);
  if (word === 'pwd') {
    if (tokens.slice(1).some((t) => t.text !== '-L' && t.text !== '-P')) block('pwd takes no arguments');
    return;
  }
  if (word === 'date') {
    for (const t of tokens.slice(1)) {
      if (!/^\+[^/]*$/.test(t.text) && !/^(-u|-R|--utc|-I[a-z]*|--iso-8601(=[a-z]+)?|--rfc-3339=[a-z]+)$/.test(t.text)) block('date may only print the time (date +FORMAT)');
    }
    return;
  }
  if (word === 'node') block('node runs only factory/fac.js (node factory/fac.js <command>)');
  if (WRAPPERS.has(word)) block('wrappers (' + word + ') are not allowed; run only allowed commands: ' + ALLOWED_HINT);
  if (SHELLS.has(word)) block('running a shell (' + word + ') is not allowed; run only allowed commands: ' + ALLOWED_HINT);
  if (word === 'printenv' || word === 'export' || word === 'set' || word === 'declare' || word === 'typeset' || word === 'compgen') block('printing the environment is not allowed', 'secret');
  block('run only allowed commands: ' + ALLOWED_HINT + ' (not ' + word.slice(0, 40) + ')');
}

// ---------------------------------------------------------------- main

function evaluate(input, env, out) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) block('hook input is not a JSON object', 'input');
  const tool = input.tool_name;
  if (typeof tool !== 'string' || !tool) block('hook input has no tool_name', 'input');
  const ti = input.tool_input;
  const ctx = context(input, env);
  if (out) out.ctx = ctx;
  // Blind reviewers work from the main checkout; a builder worktree would show the real card code.
  if (ctx.kind === 'worktree' && BLIND_ROLES.has(ctx.role)) block('the ' + ctx.role + ' role works only from the main checkout, never in a worktree', 'hidden');
  const known = tool === 'Bash' || tool === 'Read' || tool === 'Grep' || tool === 'Glob' || WRITE_TOOLS.has(tool);
  if (known && (!ti || typeof ti !== 'object' || Array.isArray(ti))) block('hook input has no tool_input', 'input');
  if (tool === 'Bash') checkBash(ti.command, ctx);
  else if (tool === 'Read') checkRead(needPath(ti.file_path, 'file_path'), ctx);
  else if (tool === 'Grep' || tool === 'Glob') checkSearch(tool, ti, ctx);
  else if (tool === 'NotebookEdit') checkWrite(needPath(ti.notebook_path, 'notebook_path'), ctx);
  else if (WRITE_TOOLS.has(tool)) checkWrite(needPath(ti.file_path, 'file_path'), ctx);
  else if (ti && typeof ti === 'object') {
    // A tool this guard has no rules for: still keep secrets and hidden records out.
    for (const f of ['file_path', 'path', 'notebook_path']) {
      if (typeof ti[f] === 'string' && ti[f]) judgeRead(ti[f], ctx, true);
    }
  }
  return ctx;
}

function redact(s) {
  let out = String(s);
  for (const re of SECRET_VALUE_RES) out = out.replace(re, '[redacted]');
  out = out.replace(/[\r\n]+/g, ' ');
  // Keep the end of a long text: a deep path keeps its file name (platform verify matches it).
  return out.length > 200 ? out.slice(-200) : out;
}

function logBlock(root, entry) {
  try {
    if (!root) return;
    const dir = path.join(root, 'factory', 'state');
    if (!fs.statSync(dir).isDirectory()) return;
    fs.appendFileSync(path.join(dir, 'guard.log'), JSON.stringify(entry) + '\n');
  } catch (e) { /* best effort */ }
}

function finish(raw, env) {
  let input = null;
  const out = {};
  try {
    try { input = JSON.parse(raw); } catch (e) { block('hook input is not valid JSON', 'input'); }
    evaluate(input, env, out);
    process.exit(0);
  } catch (e) {
    const b = e instanceof Block ? e : new Block('guard error: ' + (e && e.message), 'input');
    const why = String(b.why).replace(/[\r\n]+/g, ' ');
    try { fs.writeSync(2, 'guard: blocked: ' + why + '\n'); } catch (_) { /* stderr closed */ }
    const ctx = out.ctx || null;
    let root = ctx && ctx.root;
    if (!root && env.CLAUDE_PROJECT_DIR) root = env.CLAUDE_PROJECT_DIR;
    const ti = input && input.tool_input;
    const target = ti && typeof ti === 'object' ? (ti.file_path || ti.notebook_path || ti.command || ti.path || ti.pattern || '') : '';
    const agentType = input && typeof input.agent_type === 'string' && input.agent_type.trim() ? input.agent_type.trim() : null;
    logBlock(root, {
      t: new Date().toISOString(), kind: b.kind,
      tool: input && typeof input.tool_name === 'string' ? input.tool_name : null,
      ctx: ctx ? ctx.kind : null, role: redact(agentType || 'none').slice(0, 60), why, target: redact(target),
    });
    process.exit(2);
  }
}

if (require.main === module) {
  const chunks = [];
  // Fail closed if stdin never ends.
  const timer = setTimeout(() => finish('', process.env), 5000);
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('error', () => { clearTimeout(timer); finish('', process.env); });
  process.stdin.on('end', () => { clearTimeout(timer); finish(Buffer.concat(chunks).toString('utf8'), process.env); });
} else {
  module.exports = {
    evaluate, tokenize, secretReason, hiddenPath, specClosed, canon, globMatchesSecret, roleAllows, isOwnerCommand,
    parseEntry, projectKey, BUILD_SET, OWNER_SET, READ_ONLY_SET, ROLE_SETS, KNOWN_COMMANDS, VERDICT_ROLES, WT_PROTECTED_DIRS,
  };
}
