'use strict';
// Test helpers shared by every factory test file. Node built-ins only.
//
// API
//   makeRepo(opts) -> absolute path of a fresh prototype repo under factory/test/.tmp/
//       Copies the kit template (this folder's ../..) without temp/state folders and without
//       factory/test/ (like new-prototype.sh: a bare `node --test` in a prototype, or in its gate
//       and train worktrees, must never run the factory's own suite), makes sure
//       .gitignore holds the factory entries, `git init -b main`, `fac init` (before the first
//       `git add -A`, so the gold answers never enter git: see GOLD_FILE), first commit.
//       opts: {suite: "name" (folder prefix), spec: true | {done, rules, title} (writes SPEC.md),
//              node: true (adds a tiny Node app, see setupNodeApp), config: {patch for
//              factory/config.json}, files: {"rel/path": "text"}, init: false (skip fac init)}
//   fac(dir, ...args [, {env, timeoutS}]) -> {json, exit, stderr, stdout}
//       Runs `node factory/fac.js ...args` with cwd = dir (a repo or one of its worktrees).
//   facAsync(dir, ...args [, opts]) -> Promise of the same (for running several at once).
//   writeSpec(repo, {done, rules, title, commit = true}) -> SPEC.md text
//       done/rules: a count or an array of item texts (defaults 3 and 2). Passes `spec check`.
//   writeFile(repo, rel, text)            writes a file (folders created)
//   commitAll(repo, msg) -> sha           `git add -A` + commit (no commit when nothing changed)
//   addWorktree(repo, name, branch?) -> absolute path of .claude/worktrees/<name>
//       Without branch: detached at main. With a new branch: created from main.
//   git(dir, ...args) -> trimmed stdout (throws on failure), with the test identity env
//   makeCard(id, overrides) -> a valid card definition (risk M, app/ and tests/ paths, covers D1)
//   writeCard(repo, card, rel?) -> absolute path of the card JSON written (default
//       factory/state/inbox/<id>.json)
//   setupNodeApp(repo, {commit = true}) -> sets commands.test_files "node --test {files}" and
//       commands.full "node scripts/test-all.js", writes app/math.js + tests/math.test.js
//   cleanup()                              removes every repo this process made
//   GIT_ENV, TEMPLATE, TMP                  constants
//   GOLD_FILE                               the template's gold set (a test repo holds its copy at
//       factory/state/gold/items.json after fac init; with init:false it stays in factory/calibration/)
//   goldItems(repo?) -> the gold items (from the repo's factory/state/gold/items.json when given
//       and present, else from GOLD_FILE)
// Every git call uses GIT_ENV: a fixed author/committer and no global or system git config,
// so tests never depend on the machine's git setup.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const TEMPLATE = path.resolve(__dirname, '..', '..');
const TMP = path.join(__dirname, '.tmp');
const GOLD_FILE = path.join(TEMPLATE, 'factory', 'calibration', 'gold.json');

function goldItems(repo) {
  const inRepo = repo ? path.join(repo, 'factory', 'state', 'gold', 'items.json') : null;
  const file = inRepo && fs.existsSync(inRepo) ? inRepo : GOLD_FILE;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const GIT_ENV = Object.freeze({
  GIT_AUTHOR_NAME: 'Factory Test',
  GIT_AUTHOR_EMAIL: 'factory-test@localhost',
  GIT_COMMITTER_NAME: 'Factory Test',
  GIT_COMMITTER_EMAIL: 'factory-test@localhost',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

const GITIGNORE_LINES = ['factory/state/', '.factory/', '.claude/worktrees/', 'node_modules/', '.venv/', '__pycache__/',
  '.env', '.env.*', '!.env.example', '.factory-setup', '.factory-check', 'factory/test/.tmp/', '.DS_Store'];

// Paths (relative to the template) never copied into a test repo. factory/test/ stays out, as in
// new-prototype.sh.
const SKIP = [/^factory\/test(\/|$)/, /^factory\/state(\/|$)/, /^\.factory(\/|$)/, /^\.claude\/worktrees(\/|$)/,
  /(^|\/)node_modules(\/|$)/, /^\.git(\/|$)/, /^\.tmp-/, /(^|\/)\.DS_Store$/];

const made = [];
let counter = 0;

// Environment for child processes: the test git identity, and no node:test context leaking
// into nested `node --test` runs.
function childEnv(extra = {}) {
  const env = { ...process.env, ...GIT_ENV, ...extra };
  for (const k of ['NODE_TEST_CONTEXT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'FAC_NOW']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

function git(dir, ...args) {
  const r = spawnSync('git', args, { cwd: dir, env: childEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${dir}: ${r.stderr || r.stdout}`);
  return (r.stdout || '').replace(/\s+$/, '');
}

function writeFile(repo, rel, text) {
  const p = path.join(repo, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

function commitAll(repo, msg = 'test commit') {
  git(repo, 'add', '-A');
  const staged = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: repo, env: childEnv() });
  if (staged.status !== 0) git(repo, 'commit', '-q', '-m', msg);
  return git(repo, 'rev-parse', 'HEAD');
}

function findFac(dir) {
  let d = path.resolve(dir);
  for (;;) {
    const p = path.join(d, 'factory', 'fac.js');
    if (fs.existsSync(p)) return p;
    const up = path.dirname(d);
    if (up === d) throw new Error(`no factory/fac.js at or above ${dir}`);
    d = up;
  }
}

function splitOpts(args) {
  const last = args[args.length - 1];
  if (last && typeof last === 'object' && !Array.isArray(last)) return { args: args.slice(0, -1).map(String), opts: last };
  return { args: args.map(String), opts: {} };
}

function parseOut(stdout) {
  try { return JSON.parse(String(stdout).trim()); } catch { return null; }
}

function fac(dir, ...rest) {
  const { args, opts } = splitOpts(rest);
  const r = spawnSync(process.execPath, [findFac(dir), ...args], {
    cwd: dir, env: childEnv(opts.env), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    timeout: (opts.timeoutS || 120) * 1000,
  });
  return { json: parseOut(r.stdout), exit: r.status, stderr: r.stderr || '', stdout: r.stdout || '' };
}

function facAsync(dir, ...rest) {
  const { args, opts } = splitOpts(rest);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [findFac(dir), ...args], { cwd: dir, env: childEnv(opts.env) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => { stdout += b; });
    child.stderr.on('data', (b) => { stderr += b; });
    child.on('close', (code) => resolve({ json: parseOut(stdout), exit: code, stderr, stdout }));
  });
}

function items(given, def, make) {
  if (Array.isArray(given)) return given;
  const n = Number.isInteger(given) ? given : def;
  return Array.from({ length: n }, (_, i) => make(i + 1));
}

function writeSpec(repo, opts = {}) {
  const { title = 'Test prototype', commit = true } = opts;
  const done = items(opts.done, 3, (i) => `A user can do thing number ${i} and see it work.`);
  const rules = items(opts.rules, 2, (i) => `Rule number ${i} is never broken.`);
  const text = [
    `# SPEC: ${title}`,
    '',
    "## What we're building",
    '',
    'A small test app used by the factory tests.',
    '',
    '## Done means',
    '',
    ...done.map((t, i) => `- D${i + 1}: ${t}`),
    '',
    '## Rules',
    '',
    ...rules.map((t, i) => `- R${i + 1}: ${t}`),
    '',
  ].join('\n');
  writeFile(repo, 'SPEC.md', text);
  if (commit) commitAll(repo, 'spec: write SPEC.md');
  return text;
}

function makeCard(id, overrides = {}) {
  const low = id.toLowerCase();
  return {
    id,
    title: `Card ${id}`,
    goal: `Build part ${id} of the test app.`,
    gives: [`app/${low}.js exports a working function`],
    tests: [`tests/${low}.test.js`],
    may_touch: [`app/${low}.js`, `tests/${low}.test.js`],
    needs: [],
    risk: 'M',
    lenses: [],
    covers: ['D1'],
    rules: [],
    deps: [],
    est_lines: 50,
    reason: 'plan',
    ...overrides,
  };
}

function writeCard(repo, card, rel) {
  return writeFile(repo, rel || path.join('factory', 'state', 'inbox', `${card.id}.json`), JSON.stringify(card, null, 2) + '\n');
}

const TEST_ALL = `'use strict';
// Runs every *.test.js file outside factory/, .claude/ and node_modules/ with node --test.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const skip = new Set(['node_modules', 'factory', '.git', '.claude', '.factory']);
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\\.test\\.js$/.test(e.name)) files.push(p);
  }
})('.');
if (!files.length) { console.log('no test files'); process.exit(0); }
const r = spawnSync(process.execPath, ['--test', ...files.sort()], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`;

function setupNodeApp(repo, { commit = true } = {}) {
  writeFile(repo, 'scripts/test-all.js', TEST_ALL);
  writeFile(repo, 'app/math.js', "'use strict';\nexports.add = (a, b) => a + b;\n");
  writeFile(repo, 'tests/math.test.js', [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { add } = require('../app/math.js');",
    "test('add', () => { assert.equal(add(2, 3), 5); });",
    '',
  ].join('\n'));
  const cfgFile = path.join(repo, 'factory', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.commands = { ...(cfg.commands || {}), test_files: 'node --test {files}', full: 'node scripts/test-all.js' };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n');
  if (commit) commitAll(repo, 'test: node app');
}

function mergeInto(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) mergeInto(target[k], v);
    else target[k] = v;
  }
  return target;
}

// Copies the template tree (fs.cpSync refuses to copy into its own subfolder .tmp/).
function copyTree(src, dest, rel) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (SKIP.some((re) => re.test(r))) continue;
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) copyTree(from, to, r);
    else if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else if (e.isFile()) { fs.copyFileSync(from, to); fs.chmodSync(to, fs.statSync(from).mode & 0o777); }
  }
}

function makeRepo(opts = {}) {
  const suite = String(opts.suite || 'repo').replace(/[^a-z0-9-]/gi, '-');
  fs.mkdirSync(TMP, { recursive: true });
  const dir = path.join(TMP, `${suite}-${process.pid}-${++counter}`);
  fs.rmSync(dir, { recursive: true, force: true });
  made.push(dir);
  copyTree(TEMPLATE, dir, '');
  const real = fs.realpathSync(dir);
  // .gitignore must hold the factory entries even before the docs builder writes the template one.
  const gi = path.join(real, '.gitignore');
  const have = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  const lines = have.split('\n').map((s) => s.trim());
  const missing = GITIGNORE_LINES.filter((l) => !lines.includes(l));
  if (missing.length) fs.writeFileSync(gi, (have && !have.endsWith('\n') ? have + '\n' : have) + missing.join('\n') + '\n');
  if (opts.config) {
    const cfgFile = path.join(real, 'factory', 'config.json');
    const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
    fs.writeFileSync(cfgFile, JSON.stringify(mergeInto(cfg, opts.config), null, 2) + '\n');
  }
  if (opts.spec) writeSpec(real, { ...(opts.spec === true ? {} : opts.spec), commit: false });
  if (opts.node) setupNodeApp(real, { commit: false });
  for (const [rel, text] of Object.entries(opts.files || {})) writeFile(real, rel, text);
  git(real, 'init', '-q', '-b', 'main');
  // fac init runs BEFORE the first `git add -A` (as in new-prototype.sh, D5): it moves the gold
  // answers (factory/calibration/gold.json) to the git-ignored factory/state/gold/items.json.
  if (opts.init !== false) {
    const r = fac(real, 'init');
    if (r.exit !== 0 || !r.json || !r.json.ok) throw new Error(`fac init failed in ${real}: ${r.stdout} ${r.stderr}`);
  }
  git(real, 'add', '-A');
  git(real, 'commit', '-q', '-m', 'factory: start test repo');
  return real;
}

function addWorktree(repo, name, branch) {
  const p = path.join(repo, '.claude', 'worktrees', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (!branch) git(repo, 'worktree', 'add', '-q', '--detach', p, 'main');
  else if (spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, env: childEnv() }).status === 0) {
    git(repo, 'worktree', 'add', '-q', p, branch);
  } else git(repo, 'worktree', 'add', '-q', '-b', branch, p, 'main');
  return fs.realpathSync(p);
}

function cleanup() {
  while (made.length) fs.rmSync(made.pop(), { recursive: true, force: true });
  try { if (!fs.readdirSync(TMP).length) fs.rmdirSync(TMP); } catch { /* not there or not empty */ }
}

module.exports = {
  TEMPLATE, TMP, GIT_ENV, GOLD_FILE, goldItems, childEnv, git, writeFile, commitAll, fac, facAsync, writeSpec, makeCard, writeCard,
  setupNodeApp, makeRepo, addWorktree, cleanup,
};
