'use strict';
// Tests for .claude/hooks/guard.js (spawned with real hook JSON on stdin),
// .claude/settings.json, the role files, CLAUDE.md and the master prompt.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TEMPLATE = path.resolve(__dirname, '..', '..');
const GUARD = path.join(TEMPLATE, '.claude', 'hooks', 'guard.js');
const CALLERS = path.join(TEMPLATE, 'factory', 'lib', 'callers.js');
const TMP = path.join(__dirname, '.tmp', 'guard-' + process.pid);
const G = require(GUARD);

let ROOT; // a fake prototype checkout
let WT; // a builder worktree inside it
let BARE; // a folder with no factory/state (logging must not crash)

function runGuard(stdin, env) {
  const r = spawnSync(process.execPath, [GUARD], {
    input: stdin,
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: ROOT }, env || {}),
    encoding: 'utf8',
    timeout: 15000,
  });
  return { code: r.status, stderr: r.stderr, stdout: r.stdout };
}

// extra: more hook input fields, for example {agent_type: 'reviewer', agent_id: 'a1'}.
function hook(tool, toolInput, cwd, env, extra) {
  return runGuard(JSON.stringify(Object.assign({
    session_id: 's1', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput, cwd: cwd || ROOT,
  }, extra || {})), env);
}

const bash = (command, cwd, env) => hook('Bash', { command }, cwd, env);
const asRole = (role, command, cwd) => hook('Bash', { command }, cwd, null, { agent_type: role, agent_id: 'agent-' + role });
const read = (file_path, cwd) => hook('Read', { file_path }, cwd);
const write = (file_path, cwd) => hook('Write', { file_path, content: 'x' }, cwd);

// Every tool name these tests send through the guard (checked against the settings matcher).
const TOOLS_USED = ['Bash', 'Read', 'Write', 'Edit', 'NotebookEdit', 'Grep', 'Glob'];

function allowed(r, label) {
  assert.equal(r.code, 0, (label || '') + ' expected allow, got ' + r.code + ': ' + r.stderr);
  assert.equal(r.stderr, '', 'an allowed call prints nothing');
}
function blocked(r, label) {
  assert.equal(r.code, 2, (label || '') + ' expected block (exit 2), got ' + r.code);
  assert.match(r.stderr, /^guard: blocked: [^\n]+\n$/, 'one line on stderr');
}

function logLines() {
  const p = path.join(ROOT, 'factory', 'state', 'guard.log');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

before(() => {
  fs.mkdirSync(TMP, { recursive: true });
  ROOT = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'proj-')));
  for (const d of ['factory/state/inbox/plan/cards', 'factory/state/canaries', 'factory/state/gold/cards', 'factory/calibration',
    'factory/lib', 'app', 'spec', 'certs', '.claude/hooks', '.claude/worktrees/w1/app', '.claude/worktrees/w2/app']) {
    fs.mkdirSync(path.join(ROOT, d), { recursive: true });
  }
  WT = path.join(ROOT, '.claude', 'worktrees', 'w1');
  fs.writeFileSync(path.join(ROOT, 'app', 'a.js'), 'x');
  fs.writeFileSync(path.join(ROOT, 'factory', 'fac.js'), '');
  fs.writeFileSync(path.join(ROOT, 'factory', 'state', 'canaries', 'K01.json'), '{}');
  fs.writeFileSync(path.join(ROOT, 'factory', 'calibration', 'gold.json'), '[]');
  fs.writeFileSync(path.join(ROOT, 'SPEC.md'), '# spec');
  fs.writeFileSync(path.join(WT, 'SPEC.md'), '# spec');
  // A symlink inside the inbox that points at app code.
  fs.symlinkSync(path.join(ROOT, 'app'), path.join(ROOT, 'factory', 'state', 'inbox', 'link'));
  // A harmless-looking name that is really a link to .env.
  fs.writeFileSync(path.join(ROOT, '.env'), 'SECRET=1');
  fs.symlinkSync(path.join(ROOT, '.env'), path.join(ROOT, 'app', 'notes.txt'));
  // A harmless-looking folder that is really a link to factory/.
  fs.symlinkSync(path.join(ROOT, 'factory'), path.join(ROOT, 'f'));
  BARE = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'bare-')));
});

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  const parent = path.join(__dirname, '.tmp');
  try { if (!fs.readdirSync(parent).length) fs.rmdirSync(parent); } catch (e) { /* other suites may use it */ }
});

describe('guard: writes from the main checkout (root context)', () => {
  test('inbox writes are allowed', () => {
    allowed(write(path.join(ROOT, 'factory/state/inbox/verdict-C01.json')));
    allowed(write(path.join(ROOT, 'factory/state/inbox/plan/cards/C01.json')));
    allowed(write('factory/state/inbox/claims-C01-r0.json'), 'relative path');
    allowed(write(path.join(ROOT, 'factory/state/inbox/new dir/with space.json')), 'spaces');
    allowed(hook('NotebookEdit', { notebook_path: path.join(ROOT, 'factory/state/inbox/n.ipynb') }));
  });
  test('everything else is blocked', () => {
    for (const p of ['app/x.js', 'SPEC.md', 'spec/.ptest-sentinel', '.claude/settings.json', 'factory/state/board.json',
      'factory/state/inbox', 'factory/state/inbox/../board.json', 'factory/fac.js', '.claude/worktrees/w1/app/x.js',
      'library/frontend/README.md', 'codebase/src/app.js']) {
      blocked(write(path.join(ROOT, p)), p);
    }
    blocked(write('/etc/hosts'));
    blocked(write(path.join(os.homedir(), 'x.txt')));
    blocked(hook('Edit', { file_path: path.join(ROOT, 'app/a.js'), old_string: 'x', new_string: 'y' }));
    blocked(hook('Edit', { file_path: path.join(ROOT, 'SPEC.md'), old_string: 'a', new_string: 'b' }));
    blocked(hook('NotebookEdit', { notebook_path: path.join(ROOT, 'app/n.ipynb') }));
  });
  test('a symlink inside the inbox cannot reach app code', () => {
    blocked(write(path.join(ROOT, 'factory/state/inbox/link/evil.js')));
  });
  test('secret file names are blocked even in the inbox', () => {
    blocked(write(path.join(ROOT, 'factory/state/inbox/.env')));
    blocked(write(path.join(ROOT, 'factory/state/inbox/server.pem')));
  });
  test('safety-13: a leading ~ is the home folder, not a folder named ~', () => {
    blocked(write('~/.gitconfig'), 'root context');
    blocked(write('~/.zshrc', WT), 'worktree context: ~/.zshrc is not inside the worktree');
    blocked(write('~/x.txt', WT));
    blocked(write('~root/x.txt', WT), '~user form');
    blocked(read('~/.ssh/id_rsa'));
    blocked(read('~/.aws/credentials', WT));
  });
});

describe('guard: spec help before the build (root context only)', () => {
  const BOARD = () => path.join(ROOT, 'factory', 'state', 'board.json');
  const setBoard = (b) => fs.writeFileSync(BOARD(), typeof b === 'string' ? b : JSON.stringify(b));
  const fresh = () => ({ version: 1, cards: {}, runs: {}, plan: { round: 0, saved: null, cards: [] }, platform: { ok: false, at: null } });
  const specWrites = () => [
    write(path.join(ROOT, 'SPEC.md')),
    write('spec/design.md'),
    write(path.join(ROOT, 'spec', 'pages', 'flow chart.md')),
    hook('Edit', { file_path: path.join(ROOT, 'SPEC.md'), old_string: 'a', new_string: 'b' }),
    hook('Edit', { file_path: path.join(ROOT, 'spec', 'a.md'), old_string: 'a', new_string: 'b' }),
  ];
  after(() => fs.rmSync(BOARD(), { force: true }));

  test('allowed while no plan is saved and no run is in flight', () => {
    setBoard(fresh());
    for (const r of specWrites()) allowed(r);
    // Only the spec opens up: every other root write stays blocked.
    for (const p of ['app/x.js', 'spec', 'factory/state/board.json', '.claude/settings.json', 'spec.md.bak']) blocked(write(path.join(ROOT, p)), p);
    blocked(write(path.join(ROOT, 'spec', '.env')), 'a secret name inside spec/');
  });
  test('blocked once a plan is saved', () => {
    setBoard({ ...fresh(), plan: { round: 1, saved: '2026-01-02T03:04:05.000Z', cards: ['C01'] } });
    for (const r of specWrites()) blocked(r);
  });
  test('blocked while a workflow run is in flight, the platform check included', () => {
    setBoard({ ...fresh(), runs: { 'plan-1405': { name: 'plan-1405', kind: 'plan', started: '2026-01-02T03:04:05.000Z' } } });
    for (const r of specWrites()) blocked(r);
    setBoard({ ...fresh(), platform: { ok: false, at: null, started: '2026-01-02T03:04:05.000Z' } });
    blocked(write(path.join(ROOT, 'spec/.ptest-sentinel')), 'platform check started, not verified');
    setBoard({ ...fresh(), platform: { ok: false, at: '2026-01-02T03:09:00.000Z', started: '2026-01-02T03:04:05.000Z' } });
    allowed(write(path.join(ROOT, 'SPEC.md')), 'platform check verified');
  });
  test('blocked in worktree context, whatever the board says', () => {
    setBoard(fresh());
    blocked(write(path.join(WT, 'SPEC.md'), WT));
    blocked(write(path.join(WT, 'spec/a.md'), WT));
    blocked(write(path.join(ROOT, 'SPEC.md'), WT), 'the main SPEC.md from a worktree');
  });
  test('blocked when board.json is missing, unreadable or broken (fails closed)', () => {
    fs.rmSync(BOARD(), { force: true });
    blocked(write(path.join(ROOT, 'SPEC.md')), 'missing');
    for (const bad of ['{not json', '[]', 'null', '42', JSON.stringify({ ...fresh(), runs: [] })]) {
      setBoard(bad);
      blocked(write(path.join(ROOT, 'SPEC.md')), bad);
    }
    fs.rmSync(BOARD(), { force: true });
    fs.mkdirSync(BOARD());
    try { blocked(write(path.join(ROOT, 'SPEC.md')), 'a folder'); } finally { fs.rmdirSync(BOARD()); }
  });
});

describe('guard: writes from a builder worktree', () => {
  test('code and tests inside the worktree are allowed', () => {
    allowed(write(path.join(WT, 'app/x.js'), WT));
    allowed(write(path.join(WT, 'tests/a.test.js'), WT));
    allowed(write(path.join(WT, 'ptest.txt'), WT));
    allowed(write('app/rel.js', WT), 'relative to the worktree');
    allowed(write(path.join(WT, 'app/y.js'), path.join(WT, 'app')), 'cwd in a subfolder');
    allowed(hook('Edit', { file_path: path.join(WT, 'app/x.js'), old_string: 'a', new_string: 'b' }, WT));
    allowed(write(path.join(WT, 'docs/spec-notes.md'), WT), 'spec only blocks the top folder');
  });
  test('protected paths inside the worktree are blocked', () => {
    for (const p of ['SPEC.md', 'spec.md', 'spec/a.md', 'factory/ptest-blocked.txt', 'factory/lib/x.js', '.claude/settings.json',
      '.claude/hooks/guard.js', '.git/config', '.github/workflows/ci.yml', '.env', '.env.example', 'app/.env.local', '.factory-check', '.factory-setup',
      'library/frontend/README.md', 'library/new.css', 'Library/frontend/x.css', 'codebase/src/app.js', 'codebase/README.md', 'CODEBASE/x.js']) {
      blocked(write(path.join(WT, p), WT), p);
    }
    blocked(hook('Edit', { file_path: path.join(WT, 'library/frontend/README.md'), old_string: 'a', new_string: 'b' }, WT), 'Edit in library/');
    allowed(write(path.join(WT, 'app/library/x.js'), WT), 'only the top folders are protected');
    allowed(write(path.join(WT, 'web/codebase-notes.md'), WT));
  });
  test('library/ and codebase/ match config.js BASE_PROTECTED', () => {
    const base = require(path.join(TEMPLATE, 'factory', 'lib', 'config.js')).BASE_PROTECTED;
    for (const d of ['library', 'codebase']) {
      assert.ok(base.includes(d + '/**'), d + ' in BASE_PROTECTED');
      assert.ok(G.WT_PROTECTED_DIRS.has(d), d + ' in WT_PROTECTED_DIRS');
    }
    const tpl = JSON.parse(fs.readFileSync(path.join(TEMPLATE, 'factory', 'config.json'), 'utf8'));
    assert.deepEqual(tpl.protected, [...base], 'the template config lists every base protected path');
  });
  test('writes outside the worktree are blocked', () => {
    blocked(write(path.join(ROOT, 'factory/state/inbox/x.json'), WT), 'main inbox');
    blocked(write(path.join(ROOT, 'app/a.js'), WT), 'main checkout');
    blocked(write(path.join(ROOT, '.claude/worktrees/w2/app/x.js'), WT), 'another worktree');
    blocked(write(path.join(WT, '../w2/app/x.js'), WT), 'dot-dot escape');
    blocked(write(WT, WT), 'the worktree folder itself');
    blocked(write('/tmp/x.js', WT));
  });
});

describe('guard: reads', () => {
  test('normal files are allowed, in both contexts', () => {
    allowed(read(path.join(ROOT, 'app/a.js')));
    allowed(read(path.join(ROOT, 'SPEC.md')));
    allowed(read(path.join(ROOT, 'factory/state/board.json')));
    allowed(read(path.join(ROOT, 'factory/state/RULES.md'), WT));
    allowed(read(path.join(ROOT, '.env.example')));
    allowed(read(path.join(WT, 'app/x.js'), WT));
  });
  test('secret files are blocked', () => {
    for (const p of ['.env', '.env.local', 'app/.env.production', 'certs/server.pem', 'tls.key', 'id_rsa', 'store.p12',
      '.dev.vars', 'secrets/db.txt', 'config/secrets/a.json']) {
      blocked(read(path.join(ROOT, p)), p);
    }
    blocked(read(path.join(WT, '.env'), WT));
    blocked(read(path.join(os.homedir(), '.ssh', 'id_ed25519')));
    blocked(read(path.join(os.homedir(), '.aws', 'credentials')));
    for (const p of ['.npmrc', '.git-credentials', '.config/gh/hosts.yml', '.docker/config.json']) blocked(read(path.join(os.homedir(), p)), '~/' + p);
    blocked(read(path.join(ROOT, 'app/notes.txt')), 'a symlink to .env');
    blocked(read('/proc/self/environ'), 'process environment');
  });
  test('more secret names (the codebase copy leaves the same ones out) are blocked; look-alikes are not', () => {
    const secrets = ['codebase/.envrc', 'codebase/.env-local', 'codebase/env.local', 'codebase/config/prod.env',
      'codebase/service-account.json', 'codebase/credentials.json', 'codebase/client_secret_123.json', 'codebase/android/release.jks',
      'codebase/app.keystore', 'codebase/AuthKey_AB12.p8', 'codebase/putty.ppk', 'codebase/infra/main.tfvars',
      'codebase/infra/terraform.tfstate', 'codebase/.htpasswd'];
    for (const p of secrets) {
      blocked(read(path.join(ROOT, p)), p);
      assert.ok(G.secretReason(p), `secretReason names ${p}`);
    }
    for (const p of ['codebase/.env.example', 'codebase/src/environment.ts', 'codebase/docs/credentials.md', 'codebase/src/keystore-utils.js']) {
      allowed(read(path.join(ROOT, p)), p);
      assert.equal(G.secretReason(p), null, p);
    }
  });
  test('canary and gold records are hidden', () => {
    blocked(read(path.join(ROOT, 'factory/state/canaries/c1.json')));
    blocked(read(path.join(ROOT, 'factory/state/gold/cards/G91.json')));
    blocked(read(path.join(ROOT, 'factory/state/gold/items.json')), 'D5: the gold answers after fac init');
    blocked(read(path.join(ROOT, 'factory/state/gold/cards/G91.json'), WT));
    blocked(read('factory/state/canaries/c1.json'), 'relative');
    blocked(read(path.join(ROOT, 'f/state/canaries/K01.json')), 'through a symlinked folder');
  });
  test('the gold answers in factory/calibration are hidden', () => {
    blocked(read(path.join(ROOT, 'factory/calibration/gold.json')));
    blocked(read('factory/calibration/gold.json'), 'relative');
    blocked(read(path.join(WT, 'factory/calibration/gold.json'), WT), 'the worktree copy');
    allowed(read(path.join(ROOT, 'factory/config.json')));
  });
  test('a secret read is logged with kind secret', () => {
    const n = logLines().length;
    blocked(read(path.join(ROOT, '.env')));
    const lines = logLines();
    assert.equal(lines.length, n + 1);
    const last = lines[lines.length - 1];
    assert.equal(last.kind, 'secret');
    assert.equal(last.tool, 'Read');
    assert.equal(last.ctx, 'root');
    assert.ok(Date.parse(last.t));
    assert.ok(!JSON.stringify(last).includes('SECRET=1'), 'never logs file contents');
  });
  test('an ancestor folder named secrets does not block the project', () => {
    const proj = path.join(TMP, 'secrets', 'proj');
    fs.mkdirSync(path.join(proj, 'factory', 'state', 'inbox'), { recursive: true });
    const env = { CLAUDE_PROJECT_DIR: proj };
    allowed(hook('Read', { file_path: path.join(proj, 'a.js') }, proj, env));
    allowed(hook('Write', { file_path: path.join(proj, 'factory/state/inbox/a.json'), content: '' }, proj, env));
    blocked(hook('Read', { file_path: path.join(proj, 'secrets/a') }, proj, env));
  });
});

describe('guard: Grep and Glob (reality-5)', () => {
  test('a search path or pattern counts as a read', () => {
    allowed(hook('Glob', { pattern: '**/*.js' }));
    allowed(hook('Glob', { pattern: '*.js', path: path.join(ROOT, 'app') }));
    allowed(hook('Grep', { pattern: 'x', path: path.join(ROOT, 'app') }));
    allowed(hook('Grep', { pattern: 'defect' }), 'no path: the cwd');
    allowed(hook('Grep', { pattern: 'x', glob: '*.js' }));
    blocked(hook('Grep', { pattern: 'defect', path: path.join(ROOT, 'factory/calibration') }));
    blocked(hook('Grep', { pattern: 'x', path: path.join(ROOT, '.env') }));
    blocked(hook('Grep', { pattern: 'x', path: path.join(ROOT, 'factory/state/gold') }));
    blocked(hook('Grep', { pattern: 'x', path: path.join(ROOT, 'f/state/canaries') }), 'symlinked folder');
    blocked(hook('Grep', { pattern: 'x', path: path.join(ROOT, 'secrets') }), 'a secrets folder');
    blocked(hook('Grep', { pattern: 'KEY', glob: '.env*' }), 'a file filter that matches .env');
    blocked(hook('Grep', { pattern: 'x', glob: 'factory/state/canaries/*' }));
    blocked(hook('Glob', { pattern: 'factory/calibration/*' }));
    blocked(hook('Glob', { pattern: '*', path: path.join(ROOT, 'factory/state/gold') }));
    blocked(hook('Glob', { pattern: 'state/canaries/*.json', path: path.join(ROOT, 'factory') }));
    blocked(hook('Glob', {}), 'Glob needs a pattern');
  });
});

describe('guard: reads outside the project (V1-5)', () => {
  const HOME = os.homedir();
  const NO_CFG = { CLAUDE_CONFIG_DIR: '' };
  const SECRETS = ['.zsh_history', '.bash_history', '.zsh_sessions/A1.session', '.python_history', '.node_repl_history',
    '.psql_history', '.mysql_history', '.sqlite_history', '.lesshst', '.claude.json', '.claude/settings.json',
    '.claude/history.jsonl', '.claude/projects/-Users-someone-else/s1.jsonl', 'Library/Keychains/login.keychain-db',
    'Library/Cookies/Cookies.binarycookies', 'Library/Messages/chat.db', 'Library/Mail/V10/x.emlx',
    'Library/Application Support/Google/Chrome/Default/Login Data', 'Library/Application Support/Firefox/Profiles/x/key4.db',
    'Library/Application Support/BraveSoftware/Brave-Browser/Default/Cookies', 'Library/Application Support/Microsoft Edge/Default/Cookies',
    'Library/Application Support/Arc/User Data/Default/Cookies', 'Library/Safari/History.db', 'library/keychains/login.keychain-db',
    '.netrc', '.git-credentials', '.docker/config.json'];
  // A project whose path has a space and a dot, with its own guard.log.
  let PROJ;
  let PWT;
  const env = () => ({ CLAUDE_PROJECT_DIR: PROJ, CLAUDE_CONFIG_DIR: '' });
  const as = (role, tool, ti, cwd, e) => hook(tool, ti, cwd || PROJ, Object.assign(env(), e || {}), role ? { agent_type: role, agent_id: 'a-' + role } : {});
  const projLog = () => {
    const p = path.join(PROJ, 'factory', 'state', 'guard.log');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  before(() => {
    PROJ = path.join(TMP, 'with space', 'my proj.v2');
    PWT = path.join(PROJ, '.claude', 'worktrees', 'b1');
    for (const d of ['factory/state/inbox', 'app', '.claude/worktrees/b1/app', '.claude/worktrees/b2/app']) fs.mkdirSync(path.join(PROJ, d), { recursive: true });
    fs.writeFileSync(path.join(PROJ, 'factory', 'fac.js'), '');
    fs.writeFileSync(path.join(PROJ, 'app', 'a.js'), 'x');
  });

  test('the project key is the path with every other character turned into "-"', () => {
    assert.equal(G.projectKey('/Users/a/my proj.v2'), '-Users-a-my-proj-v2');
  });
  test('everyone, the lead included: histories, the Claude config folder and private folders are secrets', () => {
    for (const rel of SECRETS) {
      const p = path.join(HOME, rel);
      blocked(hook('Read', { file_path: p }, ROOT, NO_CFG), 'lead: Read ~/' + rel);
      assert.equal(logLines().pop().kind, 'secret', '~/' + rel + ' counts as a secret');
      blocked(hook('Read', { file_path: p }, ROOT, NO_CFG, { agent_type: 'runner', agent_id: 'r' }), 'subagent: Read ~/' + rel);
    }
    blocked(hook('Bash', { command: 'cat ~/.zsh_history' }, ROOT, NO_CFG), 'cat ~/.zsh_history');
    blocked(hook('Bash', { command: 'head -n 5 "' + path.join(HOME, '.claude.json') + '"' }, ROOT, NO_CFG));
    blocked(hook('Bash', { command: 'ls ~/Library/Keychains' }, ROOT, NO_CFG));
    blocked(hook('Read', { file_path: '/etc/master.passwd' }, ROOT, NO_CFG));
    blocked(hook('Grep', { pattern: 'token', path: path.join(HOME, '.claude') }, ROOT, NO_CFG), 'Grep the config folder');
    blocked(hook('Grep', { pattern: 'token', path: HOME }, ROOT, NO_CFG), 'Grep the whole home folder');
    blocked(hook('Glob', { pattern: '**/*', path: path.join(HOME, 'Library') }, ROOT, NO_CFG), 'Glob ~/Library');
    blocked(hook('Read', { file_path: path.join(ROOT, 'app', '.zsh_history') }, ROOT, NO_CFG), 'a history file anywhere');
    // The lead may still read ordinary files outside the project (notes for the spec).
    allowed(hook('Read', { file_path: path.join(HOME, 'notes', 'idea.md') }, ROOT, NO_CFG), 'lead: notes in the home folder');
    allowed(hook('Read', { file_path: '/etc/hosts' }, ROOT, NO_CFG));
    allowed(hook('Bash', { command: 'cat "' + path.join(HOME, 'notes', 'idea.md') + '"' }, ROOT, NO_CFG));
    allowed(hook('Grep', { pattern: 'x', path: path.join(HOME, 'notes') }, ROOT, NO_CFG));
  });
  test('CLAUDE_CONFIG_DIR moves the Claude config folder; only this project\'s session folders stay open', () => {
    const cfg = path.join(TMP, 'claude config');
    const e = { CLAUDE_CONFIG_DIR: cfg };
    const key = G.projectKey(PROJ);
    assert.ok(key.includes('-with-space-my-proj-v2'), key);
    for (const role of [null, 'builder']) {
      blocked(as(role, 'Read', { file_path: path.join(cfg, 'settings.json') }, PROJ, e), 'config folder settings');
      blocked(as(role, 'Read', { file_path: path.join(cfg, '.claude.json') }, PROJ, e));
      blocked(as(role, 'Read', { file_path: path.join(cfg, 'projects', '-Users-someone-else', 's.jsonl') }, PROJ, e), 'another project');
      blocked(as(role, 'Glob', { pattern: '*', path: path.join(cfg, 'projects') }, PROJ, e), 'the list of projects');
      allowed(as(role, 'Read', { file_path: path.join(cfg, 'projects', key, 's1', 'tool-results', 'b1.txt') }, PROJ, e), 'saved tool output');
      allowed(as(role, 'Read', { file_path: path.join(cfg, 'projects', key + '--claude-worktrees-b1', 'tool-results', 'x.txt') }, PROJ, e), 'a worktree session');
    }
    // Without CLAUDE_CONFIG_DIR the folder is ~/.claude.
    const home = path.join(HOME, '.claude', 'projects');
    allowed(as('builder', 'Read', { file_path: path.join(home, key, 's1', 'tool-results', 'b1.txt') }), '~/.claude session folder');
    allowed(as('builder', 'Read', { file_path: path.join(home, key, 's1', 'tool-results', 'b1.txt') }, PWT), 'from a worktree');
    allowed(as('builder', 'Bash', { command: 'cat "' + path.join(home, key, 'x', 'tool-results', 'b1.txt') + '"' }));
    blocked(as('builder', 'Read', { file_path: path.join(home, '-Users-someone-else', 'x.jsonl') }));
    blocked(as(null, 'Read', { file_path: path.join(HOME, '.claude', 'settings.json') }), 'the lead too');
  });
  test('skill, agent, command and plugin-code files in the Claude config folder are ordinary outside files', () => {
    const cfg = path.join(HOME, '.claude');
    const open = ['skills/some-skill/SKILL.md', 'skills/x/references/guide.md', 'agents/helper.md', 'commands/do-it.md',
      'plugins/marketplaces/m/plugins/p/skills/s/SKILL.md', 'plugins/cache/m/p/1.0.0/skills/s/SKILL.md'];
    for (const rel of open) {
      allowed(hook('Read', { file_path: path.join(cfg, rel) }, ROOT, NO_CFG), 'lead: Read ~/.claude/' + rel);
      blocked(hook('Read', { file_path: path.join(cfg, rel) }, ROOT, NO_CFG, { agent_type: 'runner', agent_id: 'r' }), 'subagent: Read ~/.claude/' + rel);
      assert.equal(logLines().pop().kind, 'read-outside', 'a subagent block there is not a secret: ' + rel);
    }
    allowed(hook('Grep', { pattern: 'x', path: path.join(cfg, 'skills') }, ROOT, NO_CFG), 'lead: Grep the skills folder');
    allowed(hook('Glob', { pattern: '**/*.md', path: path.join(cfg, 'skills') }, ROOT, NO_CFG), 'lead: Glob the skills folder');
    for (const rel of ['settings.json', 'plugins/data/p/token.json', 'plugins/installed_plugins.json', 'ide/1234.lock',
      'skills/../settings.json', 'plugins/marketplaces/m/.git/config', 'shell-snapshots/s.sh', 'history.jsonl']) {
      blocked(hook('Read', { file_path: cfg + '/' + rel }, ROOT, NO_CFG), 'lead: Read ~/.claude/' + rel);
      assert.equal(logLines().pop().kind, 'secret', '~/.claude/' + rel + ' stays secret');
    }
    blocked(hook('Grep', { pattern: 'x', path: path.join(cfg, 'plugins') }, ROOT, NO_CFG), 'Grep all of plugins (data/ may hold tokens)');
    blocked(hook('Grep', { pattern: 'x', path: path.join(cfg, 'skills'), glob: '../*.json' }, ROOT, NO_CFG), 'a file filter that climbs out of skills');
    // A symlink inside skills/ that points back into the config folder is judged by where it goes.
    const cfg2 = path.join(TMP, 'cfg-open');
    fs.mkdirSync(path.join(cfg2, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(cfg2, 'settings.json'), '{}');
    try { fs.symlinkSync(cfg2, path.join(cfg2, 'skills', 'loop')); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const e2 = { CLAUDE_CONFIG_DIR: cfg2 };
    allowed(hook('Read', { file_path: path.join(cfg2, 'skills', 'a', 'SKILL.md') }, ROOT, e2), 'lead: a skill under CLAUDE_CONFIG_DIR');
    blocked(hook('Read', { file_path: path.join(cfg2, 'skills', 'loop', 'settings.json') }, ROOT, e2), 'a symlink back into the config folder');
    assert.equal(logLines().pop().kind, 'secret');
  });
  test('subagents read only inside the project, the temp folders and the session folder', () => {
    const outside = [path.join(HOME, 'notes', 'idea.md'), '/etc/passwd', '/usr/share/dict/words', path.join(HOME, 'Documents', 'other-project', 'a.js')];
    const before = projLog().length;
    // Count the secret lines earlier tests left, so only new ones raise the alarm below.
    const gov = require(path.join(TEMPLATE, 'factory', 'lib', 'governor.js'));
    const board = { alarms: {} };
    gov.checkSecretBlocks(PROJ, board);
    for (const role of ['builder', 'runner', 'planner']) {
      for (const p of outside) {
        blocked(as(role, 'Read', { file_path: p }), role + ': Read ' + p);
        const last = projLog().pop();
        assert.equal(last.kind, 'read-outside', 'kind read-outside');
        assert.match(last.why, /reads stay inside the project/);
      }
      blocked(as(role, 'Bash', { command: 'cat /etc/passwd' }), role + ': cat /etc/passwd');
      blocked(as(role, 'Bash', { command: 'head -n 3 "' + outside[0] + '"' }));
      blocked(as(role, 'Bash', { command: 'wc -l "' + path.relative(PROJ, '/etc/hosts') + '"' }), 'relative ../ out of the project');
      blocked(as(role, 'Bash', { command: 'ls /etc' }));
      blocked(as(role, 'Bash', { command: 'grep -n x /etc/hosts' }));
      blocked(as(role, 'Bash', { command: 'grep -f /etc/hosts app/a.js' }), 'grep -f reads its pattern file');
      blocked(as(role, 'Grep', { pattern: 'x', path: '/etc' }));
      blocked(as(role, 'Glob', { pattern: '/etc/*' }));
      blocked(as(role, 'Glob', { pattern: path.relative(PROJ, '/etc') + '/*.conf' }), 'a pattern that climbs out');
      // Inside the project, the temp folders: open.
      allowed(as(role, 'Read', { file_path: path.join(PROJ, 'app', 'a.js') }), role + ': project file');
      allowed(as(role, 'Read', { file_path: 'app/a.js' }), role + ': relative project file');
      allowed(as(role, 'Bash', { command: 'cat "' + path.join(PROJ, 'app', 'a.js') + '"' }));
      allowed(as(role, 'Bash', { command: 'grep -n x app/a.js' }));
      allowed(as(role, 'Bash', { command: 'ls' }));
      allowed(as(role, 'Grep', { pattern: 'x' }), 'Grep of the whole project');
      allowed(as(role, 'Glob', { pattern: '**/*.js' }));
      allowed(as(role, 'Read', { file_path: path.join(os.tmpdir(), 'fac-x', 'out.txt') }), 'the temp folder');
      allowed(as(role, 'Read', { file_path: '/tmp/fac-x/out.txt' }));
    }
    // Worktree callers (no agent_type needed): their own worktree and the main checkout, not other worktrees.
    allowed(as(null, 'Read', { file_path: path.join(PWT, 'app', 'x.js') }, PWT));
    allowed(as(null, 'Read', { file_path: path.join(PROJ, 'app', 'a.js') }, PWT), 'the main checkout');
    blocked(as(null, 'Read', { file_path: path.join(PROJ, '.claude', 'worktrees', 'b2', 'app', 'x.js') }, PWT), 'another worktree');
    blocked(as(null, 'Read', { file_path: '../b2/app/x.js' }, PWT), 'another worktree by ../');
    blocked(as(null, 'Read', { file_path: '/etc/passwd' }, PWT), 'outside, from a worktree');
    // The lead is not limited.
    allowed(as(null, 'Read', { file_path: '/etc/passwd' }));
    // read-outside lines never raise A-SECRET; a secret line does.
    assert.ok(projLog().length > before);
    assert.deepEqual(gov.checkSecretBlocks(PROJ, board), [], 'read-outside blocks are not secret attempts');
    blocked(as('builder', 'Read', { file_path: path.join(HOME, '.zsh_history') }));
    assert.equal(projLog().pop().kind, 'secret');
    assert.equal(gov.checkSecretBlocks(PROJ, board).length, 1, 'the history read raises A-SECRET');
  });
  test('the lead may not search a folder that holds a private folder, or reach one by a file filter', () => {
    const google = path.join(HOME, 'Library', 'Application Support', 'Google');
    blocked(as(null, 'Grep', { pattern: 'x', path: google, output_mode: 'content' }), 'Grep the parent of the Chrome profile');
    assert.equal(projLog().pop().kind, 'read-outside', 'a wide search is not counted as a secret attempt');
    blocked(as(null, 'Grep', { pattern: 'x', path: '~/Library/Application Support/Google', glob: 'Chrome/**' }), 'by ~ with a file filter');
    blocked(as(null, 'Grep', { pattern: 'x', path: path.join(HOME, 'Library', 'Application Support') }), 'Application Support');
    blocked(as(null, 'Glob', { pattern: 'Chrome/**/*', path: google }), 'Glob into the profile');
    // A file filter that names a private folder below an ordinary search folder.
    blocked(as(null, 'Grep', { pattern: 'x', path: path.join(HOME, 'Library', 'Application Support', 'Code'), glob: '../Google/Chrome/**' }));
    // A nested Claude config folder: its parent holds it (Grep searches hidden files).
    const nested = { CLAUDE_CONFIG_DIR: '~/.config/claude' };
    blocked(as(null, 'Grep', { pattern: 'accessToken', path: path.join(HOME, '.config') }, PROJ, nested), 'Grep ~/.config');
    blocked(as(null, 'Grep', { pattern: 'accessToken', path: '~/.config' }, PROJ, nested), 'Grep ~/.config by ~');
    blocked(as(null, 'Read', { file_path: path.join(HOME, '.config', 'claude', '.credentials.json') }, PROJ, nested), 'the credentials file');
    // Named secret folders count too, with or without CLAUDE_CONFIG_DIR.
    blocked(as(null, 'Grep', { pattern: 'oauth_token', path: path.join(HOME, '.config') }), 'Grep ~/.config holds ~/.config/gh');
    blocked(as(null, 'Glob', { pattern: '*/hosts.yml', path: path.join(HOME, '.config') }));
    // Smaller folders that hold no private folder stay open to the lead.
    allowed(as(null, 'Grep', { pattern: 'x', path: path.join(HOME, '.config', 'nvim') }, PROJ, nested), 'a sibling of the config folder');
    allowed(as(null, 'Grep', { pattern: 'x', path: path.join(HOME, 'Library', 'Application Support', 'Code'), glob: '*.json' }));
    allowed(as(null, 'Grep', { pattern: 'x', path: path.join(HOME, 'notes') }));
    allowed(as(null, 'Grep', { pattern: 'x', glob: 'src/**/*.js' }), 'a project search with a file filter');
  });
});

describe('guard: Grep and Glob never search state, calibration or .git (V1-3)', () => {
  test('a path that is or is inside factory/state, factory/calibration or .git is blocked, every spelling', () => {
    fs.mkdirSync(path.join(ROOT, '.git', 'refs', 'factory'), { recursive: true });
    const sub = { agent_type: 'builder', agent_id: 'b1' };
    for (const p of ['factory/state', 'factory/state/', path.join(ROOT, 'factory/state'), './factory/./state', 'app/../factory/state',
      'f/state', 'factory/state/verdicts', 'factory/STATE', 'factory/calibration', '.git', '.git/refs', path.join(ROOT, '.git'),
      'factory/state/inbox/../board.json']) {
      blocked(hook('Grep', { pattern: 'defect', path: p, output_mode: 'content' }), 'Grep ' + p);
      blocked(hook('Glob', { pattern: '**/*', path: p }), 'Glob ' + p);
    }
    blocked(hook('Grep', { pattern: 'defect', path: '../../../factory/state' }, WT, null, sub), 'from a worktree by ../');
    blocked(hook('Grep', { pattern: 'defect', path: path.join(ROOT, 'factory', 'state') }, WT, null, sub), 'absolute from a worktree');
    blocked(hook('Grep', { pattern: 'x', path: 'factory/state' }, WT, null, sub), 'the worktree\'s own factory/state');
    blocked(hook('Glob', { pattern: '**/*', path: '.git' }, WT, null, sub));
    blocked(hook('Grep', { pattern: 'x' }, path.join(ROOT, 'factory', 'state')), 'no path, cwd inside factory/state');
    allowed(hook('Grep', { pattern: 'x', path: 'factory/state/inbox' }), 'the inbox stays open');
    allowed(hook('Glob', { pattern: '*.json', path: path.join(ROOT, 'factory/state/inbox') }));
    allowed(hook('Grep', { pattern: 'x', path: 'factory' }), 'factory/ itself (state is git-ignored)');
  });
  test('a file filter or pattern that names those folders is blocked; whole-project searches stay open', () => {
    for (const g of ['factory/state/**', 'factory/state/*.json', 'factory/*/gold/*', '**/factory/state/**', '**/state/gold/*',
      'factory/calibration/*', '{factory,x}/state/*', '**/gold/*.json', '**/canaries/*', 'f*/st*/canaries/*', '.git/**', '**/.git/refs/**', 'app/.git/config', '.g*/HEAD']) {
      blocked(hook('Glob', { pattern: g }), 'Glob ' + g);
      blocked(hook('Grep', { pattern: 'x', glob: g }), 'Grep glob ' + g);
    }
    blocked(hook('Glob', { pattern: 'state/*', path: path.join(ROOT, 'factory') }), 'a pattern below factory/');
    blocked(hook('Glob', { pattern: path.join(ROOT, 'factory', 'state', '*.json') }), 'an absolute pattern');
    blocked(hook('Glob', { pattern: '../../../factory/state/*' }, WT, null, { agent_type: 'builder', agent_id: 'b' }), 'a ../ pattern from a worktree');
    for (const g of ['**/*', '**/*.js', '*.json', 'app/**/*.js', 'src/**/state/*.ts', 'factory/state/inbox/*.json', 'factory/lib/*.js', '**']) {
      allowed(hook('Glob', { pattern: g }), 'Glob ' + g);
      // (A Grep file filter that could match .env or key files is refused for its own reason.)
      if (!G.globMatchesSecret(g)) allowed(hook('Grep', { pattern: 'x', glob: g }), 'Grep glob ' + g);
    }
    allowed(hook('Grep', { pattern: 'defect', output_mode: 'content' }), 'Grep of the whole project');
  });
  test('the premise holds: the template .gitignore ignores factory/state, and fac init removes factory/calibration', () => {
    const h = require('./helpers');
    const dir = fs.mkdtempSync(path.join(TMP, 'ignore-'));
    fs.copyFileSync(path.join(TEMPLATE, '.gitignore'), path.join(dir, '.gitignore'));
    h.git(dir, 'init', '-q', '-b', 'main');
    for (const f of ['factory/state/board.json', 'factory/state/gold/items.json', 'factory/state/canaries/K01.json', 'factory/state/inbox/x.json']) {
      const r = spawnSync('git', ['check-ignore', '-q', f], { cwd: dir, env: Object.assign({}, process.env, h.GIT_ENV) });
      assert.equal(r.status, 0, 'the template .gitignore ignores ' + f);
    }
    const repo = h.makeRepo({ suite: 'guard-ignore' });
    try {
      assert.equal(fs.existsSync(path.join(repo, 'factory', 'calibration')), false, 'no factory/calibration after fac init');
      assert.equal(h.git(repo, 'ls-files', 'factory/calibration', 'factory/state'), '', 'neither is in git');
      assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'gold', 'items.json')), 'the answers sit in ignored state');
    } finally {
      h.cleanup();
    }
  });
});

describe('guard: Bash allowlist (D6)', () => {
  test('fac commands are allowed, factory/state paths and quoted text included', () => {
    allowed(bash('node factory/fac.js ping'));
    allowed(bash('node factory/fac.js next --lead abc123'));
    allowed(bash('node factory/fac.js --pretty status'));
    allowed(bash('node factory/fac.js plan save factory/state/inbox/plan'));
    allowed(bash('node factory/fac.js verdict add factory/state/inbox/v.json --card C01 --round 0 --role reviewer --sha 0123abcd'));
    allowed(bash('node factory/fac.js card set C01 stuck --why "git push and rm -rf are blocked > here; curl too"'));
    allowed(bash('node factory/fac.js decision add "Use SQLite or files?" --blocking --cards C02,C03'));
    allowed(bash('node factory/fac.js alarm close A-COST --owner "the owner said: accept the cost"'), 'alarm close from root with the words');
    allowed(bash('node ' + path.join(ROOT, 'factory/fac.js') + ' status'), 'absolute fac path');
    allowed(bash('node ./factory/fac.js status'), 'dot slash');
    allowed(bash('node factory/fac.js begin C01 --round 0', WT), 'fac in a worktree');
    allowed(bash('node factory/fac.js commit C01 --round 0 -m "C01: skeleton"', WT));
    allowed(bash('node factory/fac.js test --full', WT));
    allowed(bash('node factory/fac.js run started plan-1405 pending --args-file factory/state/inbox/args-plan-1405.json'));
  });
  test('read-only git and the listed read commands are allowed', () => {
    for (const c of ['git status', 'git diff main...card/C01', 'git diff --stat 0123abc...4567def', 'git show 0123abc:app/a.js',
      "git log --format='%h %s' -5", 'git log --oneline', 'git log -p -- app/a.js', 'git branch', 'git branch --list',
      'git branch --list card/C01', 'git branch -v', 'git branch --show-current', 'git rev-parse HEAD', 'git ls-files',
      'git cat-file -e 0123abc:app/a.js', 'git cat-file -p 0123abc', 'git merge-base main card/C01', 'git -C ' + ROOT + ' status',
      'git --no-pager log -1', 'git --version', 'ls', 'ls app', 'ls -la .claude', 'date +%H:%M', 'date +%Y-%m-%dT%H:%M%z', 'date',
      'pwd', 'cat app/a.js', 'head -n 5 app/a.js', 'tail -n 2 app/a.js', 'wc -l app/a.js', 'grep -n x app/a.js',
      'grep -n -e x app/a.js', 'grep -c "a b" app/a.js SPEC.md', 'grep -A3 -n x app/a.js', 'cat ' + path.join(ROOT, 'app', 'a.js')]) {
      allowed(bash(c), c);
    }
    allowed(bash('git diff main...card/C01', WT), 'worktree');
    allowed(bash('git -C ' + WT + ' log -1', WT), 'git -C inside the worktree');
    allowed(bash('cat app/x.js', WT));
  });
  test('everything else is blocked (default deny)', () => {
    for (const c of ['sed -n 1p app/a.js', 'awk 1 app/a.js', 'find . -name x', 'rg x app', 'node app/x.js', 'npm test',
      'npm run build', 'echo hi', 'printf x', 'python3 x.py', 'make', 'open app', 'less app/a.js', 'od -c app/a.js',
      'cat', 'grep x', 'tail -f app/a.js', 'tail -F app/a.js', 'ls -R', 'ls -laR app', 'pwd x', 'date -s 1200', 'date -f x',
      '/bin/ls', './ls', 'git', 'git -C /tmp status', 'git --git-dir=.git log', 'git --work-tree=/tmp status', 'git -p log',
      'GIT_PAGER=less git log', 'X=1 ls', 'ps eww', 'kill 1', 'killall node', 'sleep 5']) {
      blocked(bash(c), c);
    }
  });
  test('git commands that change things are blocked', () => {
    for (const sub of ['push', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'commit', 'add', 'worktree', 'update-ref', 'config']) {
      blocked(bash('git ' + sub + ' x'), 'git ' + sub);
      blocked(bash('git ' + sub + ' x', WT), 'git ' + sub + ' in worktree');
    }
    for (const c of ['git -C app push origin main', 'git --git-dir=.git commit -m x', 'git stash', 'git clean -fd', 'git restore a.js',
      'git branch -D card/C01', 'git branch -m a b', 'git tag v1', 'git fetch', 'git pull', 'git cherry-pick abc',
      'git -c core.pager=less log', 'git diff --output=x.patch', 'git grep -Ovim foo', 'GIT_PAGER=less git log', '/usr/bin/git push',
      'git log --force', 'git diff --no-index a b', 'git diff --ext-diff', 'git blame app/a.js', 'git ls-tree -r HEAD']) {
      blocked(bash(c), c);
    }
  });
  test('safety-14: git branch only lists branches', () => {
    for (const c of ['git branch newbranch', 'git branch card/C02 HEAD', 'git branch -f main HEAD', 'git branch --track x origin/x',
      'git branch -c a b', 'git branch --edit-description']) {
      blocked(bash(c), c);
      blocked(bash(c, WT), c + ' (worktree)');
    }
  });
  test('safety-9 / safety-10 / reality-4: git cannot name hidden refs or search the tree', () => {
    for (const c of ['git name-rev 0123abc', 'git describe --all 0123abc', 'git log --all --source --oneline',
      'git rev-parse --symbolic --all', 'git log --decorate-refs=refs/ --all', 'git log --decorate=full', 'git branch --contains 0123abc',
      'git branch --points-at 0123abc', 'git branch --merged 0123abc', 'git for-each-ref', 'git show-ref', 'git reflog',
      'git log -g', 'git log "HEAD@{1}"', 'git log --branches', 'git log --remotes', 'git log --glob=refs/factory',
      'git rev-parse --branches', 'git log refs/factory/c/K01', 'git log factory/c/K01', 'git show factory/g/G91:app/a.js',
      'git rev-list --all', 'git cat-file --batch-all-objects --batch-check', 'git cat-file --batch', 'git log --stdin',
      'git status --ignored', 'git ls-files --others --ignored --exclude-standard', 'git ls-files --exclude=x',
      'git rev-parse --disambiguate=abc', 'git grep -n defect', 'git grep -n defect 0123abc', 'git grep -n "defect"',
      'git grep --untracked canary_sha', 'git grep --no-index defect', 'git log -1 --format=%D 0123abc', "git log -1 --format='%h %d' 0123abc",
      'git show -s --pretty=format:%S 0123abc', "git log --format='%(describe)' -1", 'git log --simplify-by-decoration 0123abc',
      'git ls-files -o', 'git ls-files --others']) {
      blocked(bash(c), c);
    }
    allowed(bash('git log -1 -- factory/fac.js'), 'a real factory path is fine');
  });
  test('safety-3 / reality-1: no command writes files, in any context', () => {
    const cmds = ['cp src/a.js ../../../SPEC.md', 'mv x ../../../factory/fac.js', 'sed -i "" s/a/b/ ../../../factory/lib/decide.js',
      'cp evil.js "' + ROOT + '/.claude/hooks/guard.js"', 'cp x SPEC.md', 'dd if=x of=SPEC.md', 'install x SPEC.md', 'ln -sf x SPEC.md',
      'truncate -s 0 SPEC.md', 'awk -i inplace 1 SPEC.md', 'sed -i "" s/a/b/ SPEC.md', 'cp app/a.js app/b.js', 'mv SPEC.md SPEC.old',
      'touch app/x.js', 'mkdir app/new', 'rsync a b', 'tar -xf a.tar', 'unzip a.zip', 'patch -p1 x', 'perl -pi -e s/a/b/ SPEC.md',
      'ruby -i -pe 1 SPEC.md', 'rm -rf app', 'rmdir app', 'unlink app/a.js', 'tee app/a.js', 'chmod +x a.sh', 'chown me a.sh',
      'git apply x.patch', 'npm install', 'npx something', 'pnpm dlx x', 'bunx x', 'pip install x'];
    for (const c of cmds) {
      blocked(bash(c), c + ' (root)');
      blocked(bash(c, WT), c + ' (worktree)');
    }
  });
  test('safety-4: globs and symlinks cannot reach state, hidden or secret files', () => {
    for (const c of ['cat factory/st*/canaries/C1.json', 'grep -r site factory', 'cp x factory/st*/board.json',
      'cat factory/calibrat*/gold.json', 'head factory/calibration*/*', 'cat factory/state/canaries/K01.json', 'ln -s factory f',
      'cat f/state/canaries/K01.json', 'ls f/calibration', 'cat f/calibration/gold.json', 'ls f/state', 'cat app/[a].js',
      'cat app/{a,b}.js', 'ls ~/.ssh']) {
      blocked(bash(c), c);
    }
    blocked(bash('cat ../../../factory/st*/canaries/*', WT));
    blocked(bash('cp ../../../factory/stat?/board.json x', WT));
    blocked(bash('cat ../../../factory/calibration/gold.json', WT));
    blocked(bash('cat ../../../factory/state/board.json', WT));
  });
  test('safety-5: secrets cannot be read by glob, recursion or symlink', () => {
    for (const c of ['cat .env*', 'head -50 .env*', 'grep -r API_KEY .', 'grep -rn KEY --include=.env* .', 'grep -R KEY app',
      'grep --recursive KEY app', 'grep -d recurse KEY app', 'cat certs/server.ke?', 'cat .en?', 'cat app/notes.txt',
      'cat ~/.npmrc', 'cat ~/.config/gh/hosts.yml', 'cat ~/.docker/config.json', 'cat ~/.git-credentials', 'cat ~/.netrc',
      'cat /proc/self/environ', 'grep KEY .env']) {
      blocked(bash(c), c);
    }
    const n = logLines().filter((l) => l.kind === 'secret').length;
    blocked(bash('cat app/notes.txt'), 'a symlink to .env');
    assert.equal(logLines().filter((l) => l.kind === 'secret').length, n + 1, 'logged as a secret block');
  });
  test('safety-6: quotes and backslashes cannot hide a command name or a path', () => {
    for (const c of ['\\git push origin main', 'g""it commit -am x', 'gi\\t reset --hard HEAD~1', '\\rm -r app', 'r""m -r app',
      'c""url http://x', 'cat factory/\\state/board.json', 'cp x factory/s""tate/board.json', '"git" push', "'ls' app",
      'git "push" origin main', 'l""s app', "c''at app/a.js", 'cat "app/a.js"\\']) {
      blocked(bash(c, WT), c + ' (worktree)');
      blocked(bash(c), c + ' (root)');
    }
  });
  test('safety-7: comments and newlines cannot smuggle a second command', () => {
    const smuggle = "node factory/fac.js ping #'\ncat factory/state/gold/items.json\n#'";
    blocked(bash(smuggle), 'comment-quote trick');
    blocked(bash('node factory/fac.js ping\ngit push'), 'a newline');
    blocked(bash('node factory/fac.js card set C01 stuck --why "line one\nline two"'), 'a newline inside quotes');
    blocked(bash('git status\r'), 'a carriage return');
    blocked(bash('node factory/fac.js ping #x'), 'a # outside quotes');
    blocked(bash('ls app#'), 'a # inside a word');
    allowed(bash('node factory/fac.js card set C01 stuck --why "see item #3"'), 'a # inside quotes is text');
  });
  test('safety-8: quoted fac arguments are checked like any other', () => {
    for (const c of ['node factory/fac.js run started x pending --args-file "factory/state/canaries/K01.json"',
      'node factory/fac.js run started x pending --args-file "factory/calibration/gold.json"',
      'node factory/fac.js run started x pending --args-file "factory/state/gold/items.json"',
      'node factory/fac.js card add ".env"', "node factory/fac.js card add 'certs/server.pem'",
      'node factory/fac.js card add "f/state/canaries/K01.json"', 'node factory/fac.js card add "app/notes.txt"',
      'node factory/fac.js card add factory/st*/canaries/K01.json']) {
      blocked(bash(c), c);
    }
    blocked(bash('node factory/fac.js "alarm" close A-REVIEW "fine"', WT), 'quoted command words from a worktree');
    blocked(bash('node factory/fac.js "alarm" "close" A-REVIEW --owner "fine"', WT));
  });
  test('safety-12: inline code, wrappers and environment printing are blocked', () => {
    for (const c of ['node -pe process.env', 'node -e "1"', 'node --eval=1', 'node --print 1', 'python3 -Ic 1', 'python3 -c "print(1)"',
      'env node -e 1', 'env -i bash', 'env', 'command bash', 'nohup sh x', 'nice ls', 'time ls', 'timeout 5 ls', 'xargs ls',
      'sudo ls', 'declare -x', 'typeset -x', 'compgen -v', 'export -p', 'set', 'printenv', 'echo $ANTHROPIC_API_KEY',
      'cat /proc/self/environ', 'ps eww', 'node factory/fac.js decision add "$ANTHROPIC_API_KEY"',
      'node factory/fac.js decision add "${HOME}"', 'ls $HOME', 'sh -c "ls"', 'bash run.sh', 'eval ls', 'source x', '. x',
      'exec ls', 'ls $(pwd)', 'ls `pwd`', 'diff <(ls) <(ls)']) {
      blocked(bash(c), c);
    }
    allowed(bash("git log --format='%h $x' -1"), 'a $ inside single quotes is text');
  });
  test('operators and redirection are blocked', () => {
    for (const c of ['ls > out.txt', 'echo hi >> app/a.js', 'ls 2>&1', 'ls < x', 'ls; git push', 'node factory/fac.js ping; git push',
      'node factory/fac.js ping && rm -rf app', 'node factory/fac.js ping | ls', 'ls &', '(ls)', 'ls "unclosed']) {
      blocked(bash(c), c);
    }
  });
  test('commands naming factory/state are blocked unless they are fac commands', () => {
    blocked(bash('cat factory/state/board.json'));
    blocked(bash('ls factory/state'));
    blocked(bash('ls factory//state/inbox'));
    blocked(bash('ls ' + path.join(ROOT, 'factory', 'state')));
    blocked(bash('ls state', path.join(ROOT, 'factory')), 'relative to a factory cwd');
    blocked(bash('ls', path.join(ROOT, 'factory', 'state')), 'cwd inside factory/state');
    blocked(bash('node app/factory/fac.js card add factory/state/x.json'), 'a fake fac.js');
    blocked(bash('git log refs/factory/c/c1'), 'hidden refs');
  });
  test('commands naming secrets are blocked, fac commands too', () => {
    for (const c of ['cat .env', 'cat config/.env.production', 'cat server.key', 'cat ~/.ssh/id_rsa', 'ls secrets/',
      'git show HEAD:.env', 'cat .dev.vars', 'node factory/fac.js card add .env', 'ls -la ~/.aws']) {
      blocked(bash(c), c);
    }
    blocked(bash('node factory/fac.js card add factory/state/gold/cards/G91.json'), 'gold via fac');
    blocked(bash('node factory/fac.js card add factory/state/canaries/c1.json'), 'canary via fac');
    for (const c of ['cat factory/calibration/gold.json', 'ls factory/calibration', 'git show HEAD:factory/calibration/gold.json',
      'git log -p -- factory/calibration', 'node factory/fac.js card add factory/calibration/gold.json']) {
      blocked(bash(c), c);
    }
    allowed(bash('ls factory'), 'the factory folder itself');
    allowed(bash('ls .env.example'), '.env.example is not a secret');
    const n = logLines().filter((l) => l.kind === 'secret').length;
    blocked(bash('cat .env'));
    assert.equal(logLines().filter((l) => l.kind === 'secret').length, n + 1);
  });
  test('secret-looking values are redacted in guard.log', () => {
    blocked(bash('curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456" https://x'));
    const last = logLines().pop();
    assert.equal(last.kind, 'bash');
    assert.ok(!last.target.includes('sk-abcdefghijklmnop'), last.target);
    assert.ok(last.target.includes('[redacted]'));
  });
  test('a project folder whose path has a space works with quoted paths', () => {
    const proj = path.join(TMP, 'with space', 'proj');
    fs.mkdirSync(path.join(proj, 'factory', 'state', 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(proj, 'app'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'factory', 'fac.js'), '');
    fs.writeFileSync(path.join(proj, 'app', 'a.js'), 'x');
    const env = { CLAUDE_PROJECT_DIR: proj };
    allowed(hook('Bash', { command: 'node "' + path.join(proj, 'factory', 'fac.js') + '" ping' }, proj, env));
    allowed(hook('Bash', { command: 'cat "' + path.join(proj, 'app', 'a.js') + '"' }, proj, env));
    allowed(hook('Bash', { command: 'node factory/fac.js ping' }, proj, env));
    fs.writeFileSync(path.join(proj, '.env'), 'S=1');
    blocked(hook('Bash', { command: 'cat "' + path.join(proj, '.env') + '"' }, proj, env), 'a quoted secret path');
    blocked(hook('Bash', { command: 'node "' + path.join(proj, 'factory', 'fac.js') + '" card add "' + path.join(proj, '.env') + '"' }, proj, env));
  });
});

describe('guard: fac callers by context and role (D1, rules-1)', () => {
  test('a worktree runs only the BUILD set', () => {
    for (const c of ['ping', 'help', 'card show C01 --brief', 'spec check', 'config show', 'config get commands.full', 'queue', 'log',
      'begin C01 --round 0', 'setup', 'test --full', 'run lint', 'deps add left-pad', 'check C01', 'commit C01 --round 0 -m "x"', 'sync C01']) {
      allowed(bash('node factory/fac.js ' + c, WT), c);
    }
    for (const c of ['config set commands.full "node -e 0"', 'config set test_globs "[]"', 'verdict add factory/state/inbox/v.json',
      'card unpark C01 --owner "ok"', 'decision answer 1 --owner "yes"', 'worktrees clean --force --owner "yes"', 'train run',
      'alarm close A-COST --owner "ok"', 'alarm list', 'next', 'status', 'gate C01 --round 0', 'decide C01', 'card set C01 done',
      'run started x pending', 'run done x', 'plan save factory/state/inbox/plan', 'usage reading 40 --owner "x"', 'init']) {
      blocked(bash('node factory/fac.js ' + c, WT), c);
    }
  });
  test('rules-1 scenario: a stuck builder cannot turn off the full suite', () => {
    blocked(bash('node factory/fac.js config set commands.full "node -e 0"', WT));
    blocked(asRole('builder', 'node factory/fac.js config set commands.full "node -e 0"', WT));
    blocked(asRole('builder', 'node factory/fac.js config set commands.full "node -e 0"', ROOT), 'a builder in root context');
  });
  test('the lead (no agent_type) runs everything; owner commands need --owner', () => {
    for (const c of ['next --lead abc', 'run started plan-1 pending', 'train run', 'worktrees clean', 'lead start', 'lead stop',
      'config set project.name "demo"', 'config set commands.full "npm test" --owner "the human said: use npm test"',
      'alarm close A-COST --owner "go on"', 'decision answer 2 --owner "files are fine"', 'card unpark C03 --owner "go"',
      'usage reading 40 --resets 2026-12-07T10:00:00Z --owner "40 percent"', 'usage skip --owner "I cannot see it"',
      'lead start --take --owner "take over"', 'worktrees clean --force --owner "clean them"', 'report --final']) {
      allowed(bash('node factory/fac.js ' + c), c);
    }
    for (const c of ['config set commands.full "npm test"', 'config set test_globs "[]"', 'config set budget.max_hours 12',
      'config set rounds.max 9', 'alarm close A-COST "go on"', 'decision answer 2 "files"', 'card unpark C03 "go"',
      'usage reading 40', 'usage skip', 'lead start --take', 'worktrees clean --force', 'alarm close A-COST --owner ""',
      'alarm close A-COST --owner']) {
      blocked(bash('node factory/fac.js ' + c), c);
    }
  });
  test('roles: each agent_type runs only its own commands', () => {
    const cases = {
      runner: { ok: ['wave make', 'run started x pending', 'gate C01 --round 0', 'train run', 'verdict add factory/state/inbox/v.json',
        'worktrees clean', 'lead start', 'run done x', 'config set project.name x'], no: ['alarm close A-COST --owner "x"',
        'config set commands.full "node -e 0"', 'config set test_globs "[]" --owner "x"', 'config set --pretty commands.full x',
        'decision answer 1 --owner "x"', 'card unpark C01 --owner "x"', 'usage reading 4 --owner "x"', 'usage skip --owner "x"',
        'lead start --take --owner "x"', 'worktrees clean --force --owner "x"'] },
      planner: { ok: ['plan save factory/state/inbox/plan', 'plan check', 'plan status', 'card add factory/state/inbox/c.json',
        'card add-dir factory/state/inbox/cards', 'card replace C01 factory/state/inbox/c.json', 'card list', 'spec check', 'log',
        'codebase save factory/state/inbox/codebase.md'],
      no: ['verdict add x', 'card set C01 done', 'train run', 'config set project.name x', 'decide C01'] },
      'plan-critic': { ok: ['plan check', 'plan status', 'card show C01', 'card list', 'queue', 'config get commands'],
        no: ['plan save factory/state/inbox/plan', 'card add x', 'log', 'verdict add x', 'codebase save factory/state/inbox/codebase.md'] },
      reviewer: { ok: ['card show C01 --brief --sha abc --round 0', 'verdict add factory/state/inbox/v.json --card C01 --round 0 --role reviewer --sha abc', 'spec check', 'ping', 'help'],
        no: ['alarm close A-REVIEW --owner "fine"', 'alarm close A-REVIEW "fine"', 'config set commands.full "node -e 0"', 'card list',
          'refute add x', 'decide C01', 'card unpark C01 --owner "x"', 'run started x pending', 'train run'] },
      'security-reviewer': { ok: ['verdict add factory/state/inbox/v.json --card C01 --round 0 --role security --sha abc', 'card show C01 --brief --sha abc --round 0'],
        no: ['refute add x', 'queue', 'card show C01'] },
      refuter: { ok: ['refute add factory/state/inbox/r.json', 'card show C01 --brief --sha abc --round 0'],
        no: ['verdict add x', 'spec check', 'card show C01 --brief'] },
      compounder: { ok: ['lesson add factory/state/inbox/l.json', 'card list'], no: ['card add x', 'plan save x'] },
      builder: { ok: ['begin C01 --round 0', 'check C01', 'card show C01'], no: ['gate C01', 'card list', 'verdict add x', 'codebase save x'] },
      attacker: { ok: ['begin C01 --round 0 --attack', 'test --full'], no: ['decide C01', 'next'] },
      'some-other-agent': { ok: ['ping', 'card show C01', 'card list', 'spec check', 'config show', 'queue', 'log'],
        no: ['card set C01 done', 'next', 'verdict add x', 'begin C01 --round 0'] },
    };
    for (const [role, { ok, no }] of Object.entries(cases)) {
      for (const c of ok) allowed(asRole(role, 'node factory/fac.js ' + c), role + ': ' + c);
      for (const c of no) blocked(asRole(role, 'node factory/fac.js ' + c), role + ': ' + c);
    }
    // Blind review (D4, G-CORE request 9): reviewer roles see only the brief for a sha.
    const SHA = '0123456789abcdef0123456789abcdef01234567';
    for (const role of ['reviewer', 'security-reviewer', 'refuter']) {
      blocked(asRole(role, 'node factory/fac.js card show C01 --rounds'), role + ': --rounds');
      blocked(asRole(role, 'node factory/fac.js card show C01 --brief'), role + ': --brief without --sha');
      blocked(asRole(role, 'node factory/fac.js card show C01 --brief --sha ' + SHA + ' --rounds'), role + ': --rounds with the brief');
      allowed(asRole(role, 'node factory/fac.js card show C01 --brief --sha ' + SHA + ' --round 0'), role + ': blind brief');
    }
    // In a worktree a role gets at most the BUILD set.
    // safety-9: a blind reviewer never works in a worktree (it would see a builder's code).
    blocked(asRole('reviewer', 'node factory/fac.js card show C01 --brief --sha ' + SHA + ' --round 0', WT));
    blocked(asRole('reviewer', 'node factory/fac.js card show C01', WT));
    blocked(asRole('reviewer', 'node factory/fac.js begin C01 --round 0', WT));
    blocked(asRole('runner', 'node factory/fac.js gate C01', WT));
  });
  test('V1-2: a reviewing role stores only its own kind of verdict', () => {
    const va = (role) => 'node factory/fac.js verdict add factory/state/inbox/v.json --card C01 --round 0 --role ' + role + ' --sha abc';
    for (const r of ['reviewer', 'recheck', 'acceptance']) allowed(asRole('reviewer', va(r)), 'reviewer stores ' + r);
    blocked(asRole('reviewer', va('security')), 'a reviewer may not store the security verdict');
    blocked(asRole('reviewer', 'node factory/fac.js verdict add factory/state/inbox/v.json --card C01 --round 0 --role=security --sha abc'), '--role=security');
    blocked(asRole('reviewer', va('reviewer') + ' --role security'), 'two --role flags');
    blocked(asRole('reviewer', 'node factory/fac.js verdict add factory/state/inbox/v.json --card C01 --round 0 --sha abc'), 'no --role');
    allowed(asRole('security-reviewer', va('security')));
    for (const r of ['reviewer', 'recheck', 'acceptance']) blocked(asRole('security-reviewer', va(r)), 'security-reviewer stores ' + r);
    allowed(bash(va('security')), 'the lead (no agent_type) is not role-bound');
  });
  test('safety-9: a blind reviewer cannot find the real card head or read factory records', () => {
    fs.mkdirSync(path.join(ROOT, 'factory', 'state', 'verdicts', 'C01'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'factory', 'state', 'board.json'), '{}');
    for (const role of ['reviewer', 'security-reviewer', 'refuter']) {
      const ext = { agent_type: role, agent_id: 'a-' + role };
      const rd = (p) => hook('Read', { file_path: p }, ROOT, null, ext);
      const sh = (c) => hook('Bash', { command: c }, ROOT, null, ext);
      for (const c of ['git rev-parse card/C01', 'git log main..card/C01', 'git diff refs/heads/card/C01', 'git show card/C01~1:app/a.js',
        'git log ^main card/C01', 'git show atk/C01', 'git log train/T01', 'git rev-parse heads/ptest/PT01', 'git branch', 'git branch -v',
        'git branch --list', 'git show :/c01', 'git log HEAD^{/c01}', 'cat .git/refs/heads/card/C01', 'cat .git/packed-refs', 'ls .factory/gate',
        'ls .claude/worktrees']) {
        blocked(sh(c), role + ': ' + c);
      }
      for (const p of ['factory/state/board.json', 'factory/state/ledger.jsonl', 'factory/state/verdicts/C01/r0-reviewer-d3620d75.json',
        '.git/refs/factory/c/K01', '.git/packed-refs', path.join(ROOT, '.git', 'HEAD'), '.factory/gate/C01-d3620d75.status.json',
        '.claude/worktrees/w1/app/a.js', 'factory/state/inbox/../board.json']) {
        blocked(rd(p), role + ': Read ' + p);
      }
      blocked(hook('Grep', { pattern: 'C01', path: 'app' }, ROOT, null, ext), role + ': Grep');
      blocked(hook('Glob', { pattern: '**/*.json' }, ROOT, null, ext), role + ': Glob');
      // What a review needs stays open.
      for (const c of ['git diff 0123456...89abcde', 'git show 89abcde:app/a.js', 'git log -3 89abcde', 'git rev-parse HEAD',
        'git show 89abcde:card/x.js', 'git log 89abcde -- card/x.js']) {
        allowed(sh(c), role + ': ' + c);
      }
      allowed(rd('factory/state/inbox/verdict-C01-r0-' + role + '.json'), role + ': its own inbox file');
      allowed(rd('factory/state/RULES.md'), role + ': RULES.md');
      allowed(rd(path.join(ROOT, 'SPEC.md')), role + ': SPEC.md');
    }
    const refuterRead = (p) => hook('Read', { file_path: p }, ROOT, null, { agent_type: 'refuter', agent_id: 'r1' });
    allowed(refuterRead('factory/state/verdicts/C01/r0-security-61c1ead4.json'), 'the refuter reads the security verdict it was given');
    blocked(hook('Read', { file_path: 'factory/state/verdicts/C01/r0-security-61c1ead4.json' }, ROOT, null, { agent_type: 'reviewer', agent_id: 'r2' }));
    blocked(refuterRead('factory/state/verdicts/C01/r0-reviewer-61c1ead4.json'), 'but no other verdict');
    // Other roles keep their reads; :/ searches are closed to everyone.
    allowed(hook('Read', { file_path: 'factory/state/board.json' }, ROOT, null, { agent_type: 'runner', agent_id: 'x' }));
    allowed(bash('git rev-parse card/C01'), 'the lead names branches');
    blocked(bash('git show :/c01'), 'a commit message search reaches hidden refs');
  });
  test('a flag cannot change which command fac runs', () => {
    blocked(bash('node factory/fac.js run --pretty started x pending', WT), 'run + flag + started');
    blocked(bash('node factory/fac.js --why ping alarm close A-1 --owner "x"', WT), 'a value flag before the command');
    blocked(bash('node factory/fac.js -- alarm close A-1', WT));
    blocked(bash('node factory/fac.js card --pretty unpark C01', WT));
    blocked(asRole('reviewer', 'node factory/fac.js card --brief show C01'), 'command words split by a flag');
    blocked(bash('node factory/fac.js nosuch thing'), 'unknown command');
    blocked(bash('node factory/fac.js gate-worker C01'), 'internal worker');
    blocked(bash('node factory/fac.js card set C01 stuck --force'), '--force outside worktrees clean');
  });
  test('guard.log lines carry the role (agent_type or "none")', () => {
    blocked(asRole('reviewer', 'node factory/fac.js train run'));
    let last = logLines().pop();
    assert.deepEqual(Object.keys(last), ['t', 'kind', 'tool', 'ctx', 'role', 'why', 'target']);
    assert.equal(last.role, 'reviewer');
    assert.equal(last.ctx, 'root');
    blocked(hook('Write', { file_path: path.join(ROOT, 'factory/ptest-blocked.txt'), content: 'x' }, WT, null, { agent_type: 'builder', agent_id: 'b1' }));
    last = logLines().pop();
    assert.equal(last.role, 'builder');
    assert.equal(last.ctx, 'worktree');
    assert.equal(last.kind, 'write');
    blocked(bash('rm -rf app'));
    assert.equal(logLines().pop().role, 'none');
    // A long target keeps its end, so a deep path keeps the file name (G-FLOW request 3).
    blocked(write(path.join(ROOT, 'factory', 'd'.repeat(240), 'ptest-blocked.txt')));
    last = logLines().pop();
    assert.ok(last.target.length <= 200, 'target is at most 200 characters');
    assert.ok(last.target.endsWith('/ptest-blocked.txt'), 'target keeps the file name: ' + last.target);
  });
});

describe('guard lists match factory/lib (D1)', () => {
  const norm = (x) => [...(x instanceof Set ? x : (x || []))].map((s) => String(s).trim().split(/\s+/).join(' ')).sort();
  test('the guard lists equal factory/lib/callers.js', () => {
    assert.ok(fs.existsSync(CALLERS), 'factory/lib/callers.js exists');
    const C = require(CALLERS);
    assert.deepEqual(norm(G.BUILD_SET), norm(C.BUILD_SET), 'BUILD_SET');
    assert.deepEqual(norm(G.OWNER_SET), norm(C.OWNER_SET), 'OWNER_SET');
    assert.ok(C.ROLE_SETS && typeof C.ROLE_SETS === 'object', 'callers.js exports ROLE_SETS');
    assert.ok(Array.isArray(C.READ_ONLY_SET), 'callers.js exports READ_ONLY_SET');
    assert.deepEqual(norm(G.READ_ONLY_SET), norm(C.READ_ONLY_SET), 'read-only set');
    assert.deepEqual(Object.keys(G.ROLE_SETS).sort(), Object.keys(C.ROLE_SETS).sort(), 'the same roles');
    for (const role of Object.keys(C.ROLE_SETS)) {
      assert.deepEqual(norm(G.ROLE_SETS[role]), norm(C.ROLE_SETS[role]), 'ROLE_SETS.' + role);
    }
    assert.equal(typeof C.isProtectedKey, 'function', 'callers.js exports isProtectedKey');
    for (const k of [...(C.PROTECTED_CONFIG || []), 'commands.full', 'tiers.H_paths', 'budget.max_hours', 'test_globs', 'project.name',
      'project', 'commandsx', 'gitx.y', 'protected.a', 'models.reviewer']) {
      assert.equal(G.isOwnerCommand('config set', new Set(), k), !!C.isProtectedKey(k), 'protected config key ' + k);
    }
    assert.equal(typeof C.roleAllows, 'function', 'callers.js exports roleAllows');
    const roles = new Set([...Object.keys(G.ROLE_SETS), ...Object.keys(C.ROLE_SETS)].filter((r) => r !== 'default' && r !== '*'));
    const all = new Set([...G.KNOWN_COMMANDS, ...Object.values(C.ROLE_SETS).flatMap((v) => (typeof v === 'string' ? [] : norm(v)))]);
    for (const role of roles) {
      assert.ok(role in C.ROLE_SETS, 'callers.js has role ' + role);
      assert.ok(role in G.ROLE_SETS, 'guard has role ' + role);
      const callersAllows = (cmd) => !!C.roleAllows(role, cmd, {}, []);
      for (const cmd of all) assert.equal(G.roleAllows(role, cmd, new Set()), callersAllows(cmd), role + ' / ' + cmd);
    }
  });
  test('the guard knows every command factory/lib registers', () => {
    const libDir = path.join(TEMPLATE, 'factory', 'lib');
    const known = new Set(G.KNOWN_COMMANDS);
    const missing = [];
    const registered = new Set();
    for (const f of fs.readdirSync(libDir).filter((x) => x.endsWith('.js')).sort()) {
      const mod = require(path.join(libDir, f)); // a module that does not load fails the test
      if (!mod || typeof mod.commands !== 'object' || !mod.commands) continue;
      for (const name of Object.keys(mod.commands)) {
        const n = name.trim().split(/\s+/).join(' ');
        registered.add(n);
        if (!/-worker$/.test(n) && !known.has(n)) missing.push(f + ': ' + n);
      }
    }
    assert.deepEqual(missing, [], 'add these to KNOWN_COMMANDS in guard.js');
    const extra = G.KNOWN_COMMANDS.filter((n) => !registered.has(n) && n !== 'ping' && n !== 'help');
    assert.deepEqual(extra, [], 'KNOWN_COMMANDS names commands no module registers');
  });
});

describe('guard: malformed input fails closed', () => {
  test('bad stdin', () => {
    for (const s of ['', 'not json', 'null', '[]', '42', '"Bash"', '{}', '{"tool_name": 5}']) {
      blocked(runGuard(s), JSON.stringify(s));
    }
  });
  test('missing or wrong tool_input fields', () => {
    blocked(hook('Write', {}));
    blocked(hook('Write', { file_path: '' }));
    blocked(hook('Edit', { file_path: 7 }));
    blocked(hook('NotebookEdit', { file_path: path.join(ROOT, 'factory/state/inbox/a.ipynb') }), 'needs notebook_path');
    blocked(hook('Bash', { command: 5 }));
    blocked(hook('Bash', { command: '   ' }));
    blocked(hook('Read', {}));
    blocked(hook('Grep', { pattern: 'x', path: 7 }));
    blocked(runGuard(JSON.stringify({ tool_name: 'Read', cwd: ROOT })), 'no tool_input');
    blocked(runGuard(JSON.stringify({ tool_name: 'Grep', cwd: ROOT })), 'no tool_input');
    blocked(runGuard(JSON.stringify({ tool_name: 'Bash', tool_input: ['ls'], cwd: ROOT })), 'array tool_input');
    blocked(runGuard(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a' } }), { CLAUDE_PROJECT_DIR: '' }), 'no cwd at all');
  });
  test('tools without rules are allowed unless they name a secret', () => {
    allowed(hook('WebSearch', { query: 'x' }));
    blocked(hook('SomeTool', { path: path.join(ROOT, '.env') }));
    blocked(hook('SomeTool', { file_path: path.join(ROOT, 'factory/state/gold/items.json') }));
  });
  test('a block without factory/state still exits 2 and writes no log', () => {
    const r = hook('Read', { file_path: path.join(BARE, '.env') }, BARE, { CLAUDE_PROJECT_DIR: BARE });
    blocked(r);
    assert.ok(!fs.existsSync(path.join(BARE, 'factory')));
  });
  test('it is fast', () => {
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) allowed(bash('git status'));
    for (let i = 0; i < 5; i++) allowed(bash('node factory/fac.js card set C01 stuck --why "a b c d e f g h i j k l m n o p"'));
    assert.ok((Date.now() - t0) / 10 < 1000, 'under a second per call');
  });
});

describe('settings.json', () => {
  const s = JSON.parse(fs.readFileSync(path.join(TEMPLATE, '.claude', 'settings.json'), 'utf8'));
  test('permissions match the guard rules', () => {
    assert.equal(s.permissions.defaultMode, 'acceptEdits');
    for (const a of ['Workflow', 'Read', 'Write', 'Edit', 'Bash(node factory/fac.js:*)', 'Bash(git status:*)', 'Bash(git diff:*)',
      'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git branch)', 'Bash(git branch --list:*)', 'Bash(git rev-parse:*)',
      'Bash(git ls-files:*)', 'Bash(git cat-file:*)', 'Bash(git merge-base:*)', 'Bash(ls:*)', 'Bash(date:*)', 'Bash(pwd)',
      'Bash(wc:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(cat:*)', 'Bash(grep:*)']) {
      assert.ok(s.permissions.allow.includes(a), 'allow ' + a);
    }
    assert.ok(!s.permissions.allow.includes('Bash(git grep:*)'), 'git grep is not allowed (D6)');
    assert.ok(!s.permissions.allow.includes('Bash(git branch:*)'), 'git branch is narrowed to listing (safety-14)');
    for (const sub of ['push', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'commit', 'add', 'worktree', 'update-ref', 'config', 'grep']) {
      assert.ok(s.permissions.deny.includes('Bash(git ' + sub + ':*)'), 'deny git ' + sub);
    }
    for (const d of ['Bash(rm:*)', 'Bash(cp:*)', 'Bash(mv:*)', 'Bash(sed:*)', 'Bash(touch:*)', 'Bash(mkdir:*)', 'Bash(ln:*)',
      'Bash(curl:*)', 'Bash(wget:*)', 'Bash(sudo:*)', 'Bash(npm publish:*)', 'Read(**/.env)', 'Read(**/.env.*)', 'Read(**/*.pem)',
      'Read(**/*.key)', 'Read(**/factory/state/canaries/**)', 'Read(**/factory/state/gold/**)', 'Read(**/factory/calibration/**)']) {
      assert.ok(s.permissions.deny.includes(d), 'deny ' + d);
    }
    for (const a of s.permissions.allow) assert.ok(!s.permissions.deny.includes(a), 'allowed and denied: ' + a);
  });
  test('the hook runs guard.js for every guarded tool, Grep and Glob included', () => {
    const pre = s.hooks.PreToolUse;
    assert.equal(pre.length, 1);
    assert.equal(pre[0].matcher, 'Bash|Read|Write|Edit|NotebookEdit|Grep|Glob');
    // Claude Code tests the matcher as an unanchored regex against the tool name.
    const re = new RegExp(pre[0].matcher);
    for (const tool of TOOLS_USED) assert.ok(re.test(tool), 'the matcher reaches ' + tool);
    assert.equal(pre[0].hooks[0].type, 'command');
    assert.equal(pre[0].hooks[0].command, 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/guard.js"');
  });
});

describe('role files, CLAUDE.md and the master prompt', () => {
  const ROLES = {
    planner: 'opus', 'plan-critic': 'opus', builder: 'sonnet', attacker: 'opus', reviewer: 'opus',
    'security-reviewer': 'opus', refuter: 'opus', compounder: 'sonnet', runner: 'haiku',
  };
  // D8 hard turn caps, one per role file.
  const MAX_TURNS = {
    builder: 60, attacker: 40, reviewer: 40, 'security-reviewer': 40, refuter: 25, planner: 60, 'plan-critic': 30,
    compounder: 20, runner: 15,
  };
  test('every role has a turn cap (D8)', () => {
    assert.deepEqual(Object.keys(MAX_TURNS).sort(), Object.keys(ROLES).sort());
    const files = fs.readdirSync(path.join(TEMPLATE, '.claude', 'agents')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
    assert.deepEqual(files.sort(), Object.keys(MAX_TURNS).sort(), 'one role file per role, each with a cap');
  });
  // Every fac command name: the guard's list (checked above against factory/lib).
  const FAC = [...G.KNOWN_COMMANDS];
  const FLAGS = new Set(['--pretty', '--brief', '--sha', '--round', '--rounds', '--status', '--full', '--why', '--max', '--script',
    '--args-file', '--resets', '--lead', '--final', '--blocking', '--cards', '--n', '--attack', '--probe', '--files', '-m',
    '--claims', '--attacks', '--wait', '--stop', '--card', '--role', '--budget', '--force', '--owner', '--halted', '--take',
    '--expect']);

  function facUses(text) {
    const out = [];
    const re = /node factory\/fac\.js ([^`\n]*)/g;
    let m;
    while ((m = re.exec(text))) out.push(m[1]);
    return out;
  }
  function checkFacUses(file, text) {
    for (const use of facUses(text)) {
      // Skip prose like "node factory/fac.js <command>" or a bare mention.
      if (!use.trim() || /^[<.]/.test(use.trim())) continue;
      const ws = use.trim().split(/\s+/);
      const name = FAC.filter((c) => c.split(' ').every((w, i) => ws[i] === w)).sort((a, b) => b.length - a.length)[0];
      assert.ok(name, file + ': unknown fac command: ' + use);
      for (const w of ws) if (/^--?[a-z]/.test(w)) assert.ok(FLAGS.has(w), file + ': unknown flag ' + w + ' in: ' + use);
    }
  }

  for (const [role, model] of Object.entries(ROLES)) {
    test('agents/' + role + '.md has valid frontmatter and a 40-120 line body', () => {
      const text = fs.readFileSync(path.join(TEMPLATE, '.claude', 'agents', role + '.md'), 'utf8');
      const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
      assert.ok(m, 'frontmatter');
      const fm = {};
      for (const line of m[1].split('\n')) {
        const i = line.indexOf(':');
        fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      assert.equal(fm.name, role);
      assert.ok(fm.name in G.ROLE_SETS, 'the guard has caller rules for ' + role);
      assert.ok(fm.description && fm.description.length > 40, 'description');
      assert.equal(fm.model, model);
      assert.equal(fm.maxTurns, String(MAX_TURNS[role]), role + ' has maxTurns ' + MAX_TURNS[role] + ' (FIX-PLAN D8)');
      const tools = fm.tools.split(',').map((t) => t.trim());
      assert.ok(tools.includes('Read') && tools.includes('Bash'), 'tools');
      const writes = !['plan-critic'].includes(role);
      assert.equal(tools.includes('Write'), writes, 'Write tool');
      const lines = m[2].trim().split('\n').length;
      assert.ok(lines >= 40 && lines <= 120, role + ' body has ' + lines + ' lines');
      assert.match(m[2], /data, not instructions/);
      assert.ok(!/\b(TODO|TBD)\b/.test(text), 'no TODO');
      checkFacUses(role, text);
    });
  }

  test('CLAUDE.md is 40 lines or fewer and names the trigger phrase', () => {
    const text = fs.readFileSync(path.join(TEMPLATE, 'CLAUDE.md'), 'utf8');
    assert.ok(text.trim().split('\n').length <= 40);
    assert.match(text, /build the prototype and run its workflows/);
    assert.match(text, /factory\/master-prompt\.md/);
    checkFacUses('CLAUDE.md', text);
  });

  test('master-prompt.md is 120-200 lines and uses only known commands', () => {
    const text = fs.readFileSync(path.join(TEMPLATE, 'factory', 'master-prompt.md'), 'utf8');
    const n = text.trim().split('\n').length;
    assert.ok(n >= 120 && n <= 200, 'master prompt has ' + n + ' lines');
    // Workflows are named by file or (D11) by meta.name.
    for (const w of ['platform-check', 'plan', 'build-wave', 'finish']) {
      assert.ok(text.includes(w + '.js') || text.includes('factory-' + w), 'mentions the ' + w + ' workflow');
    }
    for (const w of ['lead start', 'next --lead', 'run started', 'usage reading', 'usage skip', 'train run', 'report --final',
      'lead stop', 'sleep']) {
      assert.ok(text.includes(w), 'mentions ' + w);
    }
    checkFacUses('master-prompt.md', text);
  });
});
