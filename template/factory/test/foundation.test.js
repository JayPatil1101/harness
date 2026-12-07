'use strict';
// Tests for the foundation: util, state (locking), config, cards, spec and the fac.js dispatcher.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const h = require('./helpers');
const util = require('../lib/util');
const config = require('../lib/config');
const cards = require('../lib/cards');
const spec = require('../lib/spec');

test.after(() => h.cleanup());

// ---------------------------------------------------------------- util

test('fnv1a matches the reference vectors', () => {
  assert.equal(util.fnv1a(''), '811c9dc5');
  assert.equal(util.fnv1a('a'), 'e40c292c');
  assert.equal(util.fnv1a('foobar'), 'bf9cf968');
  assert.match(util.fnv1a('any text'), /^[0-9a-f]{8}$/);
});

test('globToRegExp and matchAny: **, *, ?, {a,b}, classes, trailing slash', () => {
  const m = (g, p) => util.matchAny([g], p);
  assert.ok(m('**/*.md', 'README.md'));
  assert.ok(m('**/*.md', 'docs/a/b.md'));
  assert.ok(!m('**/*.md', 'docs/a.js'));
  assert.ok(m('src/**', 'src'));
  assert.ok(m('src/**', 'src/a/b.js'));
  assert.ok(!m('src/**', 'srcx/a.js'));
  assert.ok(m('src/**/*.test.js', 'src/a.test.js'));
  assert.ok(m('src/**/*.test.js', 'src/x/y/a.test.js'));
  assert.ok(!m('src/**/*.test.js', 'src/x/a.js'));
  assert.ok(m('*.js', 'a.js'));
  assert.ok(!m('*.js', 'lib/a.js'));
  assert.ok(m('{app,lib}/*.js', 'app/x.js'));
  assert.ok(m('{app,lib}/*.js', 'lib/x.js'));
  assert.ok(!m('{app,lib}/*.js', 'src/x.js'));
  assert.ok(m('a/{b,c/**}', 'a/c/d/e'));
  assert.ok(m('a/{b,c/**}', 'a/b'));
  assert.ok(m('file?.txt', 'file1.txt'));
  assert.ok(!m('file?.txt', 'file12.txt'));
  assert.ok(m('[ab].js', 'b.js'));
  assert.ok(!m('[!ab].js', 'b.js'));
  assert.ok(m('docs/', 'docs/guide/x.md'));
  assert.ok(m('a.b+c(d).js', 'a.b+c(d).js'), 'regex characters are literal');
  assert.ok(m('./app/x.js', 'app/x.js'), 'leading ./ ignored');
  assert.ok(m('**', 'any/thing/at/all'));
  assert.ok(m('tests/**', 'tests/unit/a.test.js'));
});

test('mayOverlap is conservative on literal prefixes', () => {
  assert.equal(util.mayOverlap('src/**', 'src/a.js'), true);
  assert.equal(util.mayOverlap('src/a.js', 'src/**'), true);
  assert.equal(util.mayOverlap('src/**', 'test/**'), false);
  assert.equal(util.mayOverlap('app/a.js', 'app/b.js'), false);
  assert.equal(util.mayOverlap('app/a.js', 'app/a.js'), true);
  assert.equal(util.mayOverlap('app', 'app/x.js'), true);
  assert.equal(util.mayOverlap('**/*.md', 'docs/x.js'), true);
  assert.equal(util.mayOverlap('src/a*', 'src/ab/x.js'), true);
  assert.equal(util.mayOverlap('src/lib/**', 'src/**'), true);
  assert.equal(util.mayOverlap('app/pay/**', 'app/users/**'), false);
});

test('globInside approximates "every match is inside"', () => {
  assert.ok(util.globInside('docs/guide/*.md', ['docs/**']));
  assert.ok(util.globInside('README.md', ['**/*.md']));
  assert.ok(util.globInside('a/**/b.md', ['**/*.md']));
  assert.ok(!util.globInside('docs/*', ['docs/*.md']));
  assert.ok(!util.globInside('src/**', ['**/*.md']));
  assert.ok(util.globInside('factory', ['factory/**']));
});

test('splitCommand is quote aware', () => {
  assert.deepEqual(util.splitCommand(`node --test "a b.js" 'c d' e\\ f`), ['node', '--test', 'a b.js', 'c d', 'e f']);
  assert.deepEqual(util.splitCommand('  npm   test  '), ['npm', 'test']);
  assert.deepEqual(util.splitCommand('node ""'), ['node', '']);
  assert.deepEqual(util.splitCommand('node "say \\"hi\\""'), ['node', 'say "hi"']);
  assert.deepEqual(util.splitCommand(''), []);
  assert.throws(() => util.splitCommand('node "open'), /unclosed/);
});

test('checkCommandSafe refuses inline code and package runners outside setup/add_dep (D2, safety-2, safety-15)', () => {
  for (const bad of ['node -e 0', 'node -e "process.exit(0)"', 'node --eval=1', 'node --eval 1', 'node -p 1', 'node --print 1',
    'node -pe 1', 'node -ep 1', 'node --no-warnings -e 1', 'node -r ./x.js -e 1', 'python3 -c "import os"', 'python -Bc 1',
    'ruby -e 1', 'ruby -ne 1', 'php -r "echo 1"', 'deno eval "1"', 'bun -e 1', 'bun --print 1', '/usr/bin/node -e 1']) {
    const r = util.checkCommandSafe(bad);
    assert.equal(r.ok, false, bad);
    assert.match(r.why, /code written in the command/, bad);
  }
  for (const ok of ['node --test tests/', 'node scripts/test-all.js -e', 'python3 -m pytest -q -c setup.cfg', 'ruby -Ilib test/a_test.rb',
    'node --test --test-reporter spec tests/', 'deno test', 'bun test', 'node -r ./setup.js tests/a.test.js']) {
    assert.equal(util.checkCommandSafe(ok).ok, true, ok);
  }
  for (const runner of ['npx -y some-scaffolder app', 'pnpm dlx create-x', 'npm exec foo', 'yarn dlx foo', 'bun x foo', 'uv tool run foo', 'npx jest']) {
    const r = util.checkCommandSafe(runner, { key: 'commands.full' });
    assert.equal(r.ok, false, runner);
    assert.match(r.why, /only in commands.setup and commands.add_dep/);
    assert.equal(util.checkCommandSafe(runner, { key: 'commands.setup' }).ok, true, `${runner} in setup`);
    assert.equal(util.checkCommandSafe(runner, { key: 'commands.add_dep' }).ok, true, `${runner} in add_dep`);
    assert.equal(util.checkCommandSafe(runner).ok, false, `${runner} with no key`);
  }
  assert.equal(util.checkCommandSafe(['npm ci', 'npx playwright install'], { key: 'commands.setup' }).ok, true);
  assert.equal(util.checkCommandSafe(['npm test', 'node -e 1'], { key: 'commands.setup' }).ok, false, 'inline code is never allowed');
  assert.ok(config.validateConfig({ commands: { full: 'node -e 0' } }).some((p) => /commands.full/.test(p)));
  assert.ok(config.validateConfig({ commands: { test_files: 'npx jest {files}' } }).length, 'a runner in test_files');
  assert.deepEqual(config.validateConfig({ commands: { setup: 'npx -y playwright install', add_dep: 'npm install {pkg}' } }), []);
});

test('V1-4: checkCommandSafe refuses data: and web loaders, and remote code runners outside setup/add_dep', () => {
  // Inline or fetched code: refused under every key, setup included.
  for (const bad of ['node --import=data:text/javascript,process.exit(0) --test', 'node --import data:text/javascript,process.exit(0)',
    'node --experimental-loader=data:text/javascript,x', 'node --loader https://example.com/l.mjs --test', 'node -r https://x/y.js a.js',
    'node --require=http://x/a.js --test', 'node --require data:text/javascript,1 --test', 'bun --import=data:text/javascript,1 test',
    'bun -r https://x/a.ts test', 'node a.js data:text/javascript,1', 'python3 -m pytest --cov=data:,1', 'deno test DATA:x']) {
    for (const key of ['commands.full', 'commands.test_files', 'commands.setup', 'commands.add_dep']) {
      const r = util.checkCommandSafe(bad, { key });
      assert.equal(r.ok, false, `${bad} (${key})`);
      assert.match(r.why, /code written in the command/, bad);
    }
  }
  // Code fetched from a URL or a registry: like npx, only in setup and add_dep.
  for (const runner of ['deno run https://example.com/x.ts', 'deno run --allow-net https://example.com/x.ts', 'deno test npm:chalk',
    'deno run jsr:@std/http/file-server', 'deno install npm:chalk', 'deno install --global https://x/cli.ts',
    'go run example.com/x@latest', 'go run golang.org/x/tools/cmd/stringer', 'go run -tags dev example.com/x', 'go run ./tools@v1.2.0',
    'uv run https://example.com/script.py', 'uv run --script=https://x/a.py',
    // Global flags before the subcommand, a --name flag value, and a -- before the package.
    'deno -q run https://host/x.ts', 'uv -q run https://host/a.py', 'go run --tags x example.com/x@latest', 'go run -- example.com/x@latest',
    'uv --directory d run https://host/a.py', 'go -C d run example.com/x@latest', 'deno https://host/x.ts', 'npm -s exec cowsay', 'uv -q tool run ruff']) {
    const r = util.checkCommandSafe(runner, { key: 'commands.full' });
    assert.equal(r.ok, false, runner);
    assert.match(r.why, /only in commands.setup and commands.add_dep/, runner);
    assert.equal(util.checkCommandSafe(runner, { key: 'commands.setup' }).ok, true, `${runner} in setup`);
    assert.equal(util.checkCommandSafe(runner, { key: 'commands.add_dep' }).ok, true, `${runner} in add_dep`);
  }
  assert.match(util.checkCommandSafe('deno eval npm:x', { key: 'commands.setup' }).why, /code written in the command/, 'deno eval is inline code anywhere');
  assert.match(util.checkCommandSafe('deno -L info eval 1', { key: 'commands.setup' }).why, /code written in the command/, 'deno eval after a global flag');
  // Normal commands still pass.
  for (const ok of ['node --test', 'node --test {files}', 'npm test', 'pytest', 'python3 -m pytest -q', 'go test ./...', 'go run main.go',
    'go run ./cmd/server', 'deno test', 'deno test tests/a_test.ts', 'deno run --allow-read main.ts', 'uv run pytest',
    'node --import ./setup.mjs --test', 'node --import=tsx --test', 'node -r ./x.js --test', 'bun test',
    'deno -q test', 'uv -q run pytest', 'go run --tags=dev ./cmd', 'go run -- ./cmd/tool', 'deno cache https://host/x.ts', 'npm test x']) {
    assert.equal(util.checkCommandSafe(ok, { key: 'commands.full' }).ok, true, ok);
  }
  assert.equal(util.checkCommandSafe(['npm ci', 'npx playwright install'], { key: 'commands.setup' }).ok, true, 'npx in setup stays allowed');
  assert.ok(config.validateConfig({ commands: { full: 'node --import=data:text/javascript,process.exit(0) --test' } }).some((p) => /commands.full/.test(p)));
});

test('checkCommandSafe allows listed programs and refuses shell features', () => {
  for (const ok of ['node --test {files}', 'npm test', 'python3 -m pytest -q', '/usr/local/bin/node x.js', '', ['npm ci', 'npm test'], 'make check']) {
    assert.equal(util.checkCommandSafe(ok).ok, true, JSON.stringify(ok));
  }
  for (const bad of ['rm -rf /', 'bash -c x', 'node a.js; rm x', 'npm test | tee out', 'node $(whoami)', 'node a > b', 'node `x`',
    'node a && node b', 'node a\nnode b', 'curl http://x', ['npm test', 'rm x'], ['npm test', ''], 42, 'node "open']) {
    const r = util.checkCommandSafe(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(r.why, 'gives a reason');
  }
});

test('parseArgs handles values, booleans, = and --', () => {
  const r = util.parseArgs(['card', 'show', 'C01', '--brief', '--sha', 'abc', '--round=2', '--why', 'two words', '--', '--literal']);
  assert.deepEqual(r.positional, ['card', 'show', 'C01', '--literal']);
  assert.deepEqual(r.flags, { brief: true, sha: 'abc', round: '2', why: 'two words' });
  assert.deepEqual(r.positionalIdx, [0, 1, 2, 10]);
  const b = util.parseArgs(['gate', 'C01', '--stop', 'X']);
  assert.equal(b.flags.stop, true);
  assert.deepEqual(b.positional, ['gate', 'C01', 'X']);
  const last = util.parseArgs(['x', '--max']);
  assert.equal(last.flags.max, true);
  assert.equal(util.flagInt({ n: '20' }, 'n', 5), 20);
  assert.equal(util.flagInt({}, 'n', 5), 5);
  assert.throws(() => util.flagInt({ n: 'x' }, 'n', 5), util.UsageError);
});

test('tail keeps the last lines and caps characters', () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  const t = util.tail(text, 3);
  assert.equal(t, 'line 97\nline 98\nline 99');
  assert.ok(util.tail('x'.repeat(5000), 40, 100).length <= 100);
  assert.equal(util.tail(null), '');
});

test('deepMerge merges objects and replaces arrays', () => {
  const r = util.deepMerge({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 });
  assert.deepEqual(r, { a: { b: 1, c: [3] }, d: 1, e: 2 });
});

test('writeJSON is atomic and readJSON handles missing and bad files', () => {
  const dir = path.join(h.TMP, `json-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const f = path.join(dir, 'sub', 'x.json');
    util.writeJSON(f, { a: 1 });
    assert.deepEqual(util.readJSON(f), { a: 1 });
    assert.deepEqual(fs.readdirSync(path.dirname(f)), ['x.json'], 'no temp files left');
    assert.equal(util.readJSON(path.join(dir, 'missing.json'), null), null);
    assert.throws(() => util.readJSON(path.join(dir, 'missing.json')), /ENOENT/);
    fs.writeFileSync(path.join(dir, 'bad.json'), '{nope');
    assert.throws(() => util.readJSON(path.join(dir, 'bad.json')), /bad JSON: not valid JSON at line 1, column 2/);
    // safety-8: a parse error never echoes the file's text (it could be a secret)
    fs.writeFileSync(path.join(dir, 'env.json'), 'API_KEY=sk-very-secret\n');
    assert.throws(() => util.readJSON(path.join(dir, 'env.json')), (e) => /bad JSON/.test(e.message) && !/API_KEY|secret/.test(e.message));
    fs.writeFileSync(path.join(dir, 'short.json'), '{"token": "abc123"');
    assert.throws(() => util.readJSON(path.join(dir, 'short.json')), (e) => !/abc123|token/.test(e.message));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run and runConfigured: exit codes, {files}, order, refusal, timeout, missing program', async () => {
  const r = await util.run(process.execPath, ['-e', 'process.stdout.write("hi"); process.exit(3)']);
  assert.equal(r.exit, 3);
  assert.equal(r.stdout, 'hi');
  assert.equal(r.timedOut, false);
  const missing = await util.run('definitely-not-a-program-xyz', []);
  assert.equal(missing.exit, 127);

  // Configured commands may not hold inline code (D2), so the helper programs live in files.
  const dir = path.join(h.TMP, `run-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  const script = (name, code) => fs.writeFileSync(path.join(dir, name), code);
  script('args.js', "console.log(process.argv.slice(2).join('+'));\n");
  script('exit.js', 'process.exit(Number(process.argv[2]));\n');
  script('nine.js', 'console.log(9);\n');
  script('forever.js', 'setInterval(Date.now, 1000);\n');
  try {
    const files = await util.runConfigured('node args.js {files}', { cwd: dir, files: ['a.js', 'b c.js'] });
    assert.equal(files.ok, true);
    assert.equal(files.stdout.trim(), 'a.js+b c.js');

    const seq = await util.runConfigured(['node exit.js 0', 'node exit.js 4', 'node nine.js'], { cwd: dir });
    assert.equal(seq.ok, false);
    assert.equal(seq.exit, 4);
    assert.equal(seq.runs.length, 2, 'stops at the first failure');

    const refused = await util.runConfigured('bash -c "echo hi"');
    assert.equal(refused.ok, false);
    assert.equal(refused.refused, true);
    assert.equal(refused.exit, 126);
    const inline = await util.runConfigured('node -e "require(\'fs\')"');
    assert.deepEqual([inline.ok, inline.refused], [false, true], 'inline code is refused when run too');
    const runnerInFull = await util.runConfigured('npx jest', { key: 'commands.full' });
    assert.equal(runnerInFull.refused, true, 'a package runner outside setup/add_dep is refused');

    const skipped = await util.runConfigured('');
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, true);

    const pkg = await util.runConfigured('node args.js {pkg}', { cwd: dir, pkg: 'left-pad@1.3.0' });
    assert.equal(pkg.stdout.trim(), 'left-pad@1.3.0');
    const nopkg = await util.runConfigured('node args.js {pkg}', { cwd: dir });
    assert.equal(nopkg.refused, true);

    const slow = await util.runConfigured('node forever.js', { cwd: dir, timeoutS: 0.5 });
    assert.equal(slow.ok, false);
    assert.equal(slow.timedOut, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git helpers: diffNames, addedLines, numstat, fileAt, headSha, branchExists, mergeBase, findRoot', () => {
  const repo = h.makeRepo({ suite: 'githelp' });
  const base = util.headSha(repo);
  assert.match(base, /^[0-9a-f]{40}$/);
  h.git(repo, 'checkout', '-q', '-b', 'card/C01');
  h.writeFile(repo, 'app/a.js', 'one\ntwo\n');
  h.writeFile(repo, 'app/b c.js', 'x\n');
  const sha = h.commitAll(repo, 'add files');
  h.git(repo, 'checkout', '-q', 'main');
  assert.deepEqual(util.diffNames(repo, base, sha).sort(), ['app/a.js', 'app/b c.js']);
  const added = util.addedLines(repo, base, sha);
  assert.deepEqual(added.filter((a) => a.file === 'app/a.js'), [{ file: 'app/a.js', line: 1, text: 'one' }, { file: 'app/a.js', line: 2, text: 'two' }]);
  assert.ok(added.some((a) => a.file === 'app/b c.js' && a.text === 'x'));
  const ns = util.numstat(repo, base, sha);
  assert.deepEqual(ns.find((n) => n.file === 'app/a.js'), { file: 'app/a.js', added: 2, deleted: 0 });
  assert.equal(util.fileAt(repo, sha, 'app/a.js'), 'one\ntwo\n');
  assert.equal(util.fileAt(repo, sha, 'nope.js'), null);
  assert.equal(util.existsAt(repo, sha, 'app/a.js'), true);
  assert.equal(util.branchExists(repo, 'card/C01'), true);
  assert.equal(util.branchExists(repo, 'card/C99'), false);
  assert.equal(util.mergeBase(repo, 'main', sha), base);
  assert.equal(util.headSha(repo, 'card/C01'), sha);
  assert.equal(util.headSha(repo, 'nope'), null);
  assert.equal(util.currentBranch(repo), 'main');
  assert.equal(util.isClean(repo), true);

  const wt = h.addWorktree(repo, 'w1');
  const found = util.findRoot(path.join(wt, 'factory'));
  assert.equal(found.root, repo);
  assert.equal(found.here, wt);
  const sub = util.findRoot(path.join(repo, 'factory'));
  assert.equal(sub.root, repo);
  assert.equal(sub.here, repo);
  assert.throws(() => util.findRoot(path.join(repo, 'no-such-dir')), /folder does not exist/);
});

// ---------------------------------------------------------------- state and locking

const stateLib = path.join(__dirname, '..', 'lib', 'state.js');

function runNode(code, args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', code, ...args], { env: h.childEnv() });
    let err = '';
    c.stderr.on('data', (b) => { err += b; });
    c.on('close', (exit) => resolve({ exit, err }));
  });
}

test('mutate keeps every change when many processes write at once', async () => {
  const repo = h.makeRepo({ suite: 'lock' });
  const code = `
    const st = require(process.argv[1]);
    (async () => {
      for (let i = 0; i < 10; i++) {
        await st.mutate(process.argv[2], (b) => { b.counters.merged += 1; return { ev: 'bump', by: process.pid }; });
      }
    })().catch((e) => { console.error(e.message); process.exit(1); });`;
  const results = await Promise.all(Array.from({ length: 8 }, () => runNode(code, [stateLib, repo])));
  for (const r of results) assert.equal(r.exit, 0, r.err);
  const st = require('../lib/state');
  assert.equal(st.loadBoard(repo).counters.merged, 80);
  const bumps = st.readLedger(repo, 0).filter((e) => e.ev === 'bump');
  assert.equal(bumps.length, 80);
  assert.ok(bumps.every((e) => typeof e.t === 'string' && e.t.endsWith('Z')));
  assert.equal(fs.existsSync(path.join(repo, 'factory', 'state', '.lock')), false, 'lock released');
});

test('several fac processes adding cards at once all land', async () => {
  const repo = h.makeRepo({ suite: 'lockfac', spec: true });
  const ids = ['C01', 'C02', 'C03', 'C04', 'C05', 'C06'];
  const files = ids.map((id) => h.writeCard(repo, h.makeCard(id)));
  const results = await Promise.all(files.map((f) => h.facAsync(repo, 'card', 'add', f)));
  for (const r of results) {
    assert.equal(r.exit, 0, r.stdout + r.stderr);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
  }
  const list = h.fac(repo, 'card', 'list').json;
  assert.deepEqual(list.cards.map((c) => c.id), ids);
  assert.ok(list.cards.every((c) => c.status === 'ready'));
  // The same id added twice at once: exactly one wins.
  const dup = h.writeCard(repo, h.makeCard('C07'));
  const twice = await Promise.all([h.facAsync(repo, 'card', 'add', dup), h.facAsync(repo, 'card', 'add', dup)]);
  assert.deepEqual(twice.map((r) => r.json.ok).sort(), [false, true]);
});

test('stale locks are broken; a live fresh lock times out', async () => {
  const repo = h.makeRepo({ suite: 'stale' });
  const st = require('../lib/state');
  const lock = util.lockPath(repo);
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, token: 'dead', at: 'x' }));
  await st.mutate(repo, (b) => { b.counters.wave = 5; });
  assert.equal(st.loadBoard(repo).counters.wave, 5);

  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'old', at: 'x' }));
  const old = (Date.now() - 200 * 1000) / 1000;
  fs.utimesSync(lock, old, old);
  await st.mutate(repo, (b) => { b.counters.wave = 6; });
  assert.equal(st.loadBoard(repo).counters.wave, 6);

  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'live', at: 'x' }));
  await assert.rejects(util.withLock(repo, () => 1, { timeoutMs: 300 }), /lock busy/);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'live', 'a foreign lock is never removed');
  fs.unlinkSync(lock);
});

test('withLock is re-entrant; mutate saves nothing on false or throw', async () => {
  const repo = h.makeRepo({ suite: 'mut' });
  const st = require('../lib/state');
  const v = await util.withLock(repo, () => util.withLock(repo, () => 42, { timeoutMs: 200 }));
  assert.equal(v, 42);
  await st.mutate(repo, (b) => { b.counters.train = 9; return false; });
  assert.equal(st.loadBoard(repo).counters.train, 0);
  await assert.rejects(st.mutate(repo, (b) => { b.counters.train = 9; throw new Error('boom'); }), /boom/);
  assert.equal(st.loadBoard(repo).counters.train, 0);
  const before = st.readLedger(repo, 0).length;
  await st.mutate(repo, (b) => { b.counters.train = 1; return [{ ev: 'a' }, { ev: 'b', x: 1 }, { nope: true }]; });
  const after = st.readLedger(repo, 0);
  assert.equal(after.length, before + 2);
  assert.deepEqual(Object.keys(after[after.length - 1]), ['t', 'ev', 'x']);
});

test('init is idempotent and creates the state tree', () => {
  const repo = h.makeRepo({ suite: 'init' });
  const s = (...p) => path.join(repo, 'factory', 'state', ...p);
  for (const d of ['cards', 'evidence', 'verdicts', 'refutes', 'waves', 'trains', 'canaries', 'gold', 'inbox']) assert.ok(fs.statSync(s(d)).isDirectory(), d);
  for (const f of ['board.json', 'ledger.jsonl', 'RULES.md', 'LESSONS.md', 'DECISIONS.md']) assert.ok(fs.existsSync(s(f)), f);
  const board = JSON.parse(fs.readFileSync(s('board.json'), 'utf8'));
  assert.equal(board.version, 1);
  assert.deepEqual(Object.keys(board).sort(), ['alarms', 'cards', 'counters', 'finish', 'lead', 'plan', 'platform', 'runs', 'trains', 'usage', 'version', 'waves'].sort());
  const again = h.fac(repo, 'init');
  assert.equal(again.json.ok, true);
  assert.deepEqual(again.json.created, []);
  fs.rmSync(s('RULES.md'));
  assert.deepEqual(h.fac(repo, 'init').json.created, ['factory/state/RULES.md']);
});

test('init moves the gold answers out of git before the first commit (D5, rules-11, reality-4, safety-10)', () => {
  const repo = h.makeRepo({ suite: 'goldgit' });
  assert.equal(fs.existsSync(path.join(repo, 'factory', 'calibration')), false, 'factory/calibration/ is gone from the checkout');
  const items = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'state', 'gold', 'items.json'), 'utf8'));
  assert.deepEqual(items, h.goldItems(), 'the gold set now lives in factory/state/gold/items.json');
  assert.equal(h.git(repo, 'ls-files', '--', 'factory/calibration', 'factory/state'), '', 'nothing of it is tracked');
  // reality-4 scenario: a gold reviewer greps a symbol of a gold item; git has no answers to show.
  for (const word of ['paginate', '"defect":', 'db-setup.js', 'off-by-one', 'FREE_FROM_CENTS']) {
    const r = require('node:child_process').spawnSync('git', ['grep', '-n', word], { cwd: repo, env: h.childEnv(), encoding: 'utf8' });
    assert.equal(r.stdout, '', `git grep ${word} finds nothing`);
  }
  assert.equal(h.git(repo, 'log', '--all', '-p').includes('"defect"'), false, 'no commit holds the answers');
  const st = require('../lib/state');
  assert.equal(st.readLedger(repo, 0).find((e) => e.ev === 'init').gold_moved, true);
  // A second init changes nothing.
  const again = h.fac(repo, 'init').json;
  assert.equal(again.ok, true);
  assert.equal(again.gold, undefined);
});

test('init before any commit is ok and warns; a tracked calibration folder is kept and reported', () => {
  const repo = h.makeRepo({ suite: 'goldtracked', init: false });
  assert.equal(h.git(repo, 'ls-files', '--', 'factory/calibration'), 'factory/calibration/gold.json', 'init:false commits it (an old prototype)');
  const r = h.fac(repo, 'init').json;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.warnings.some((w) => /tracked by git/.test(w) && /git rm -r factory\/calibration/.test(w)));
  assert.ok(fs.existsSync(path.join(repo, 'factory', 'calibration', 'gold.json')), 'a tracked file is never deleted behind git');
  assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'gold', 'items.json')));

  // A brand new repo: git init, then fac init before the first commit (as new-prototype.sh does).
  const fresh = path.join(h.TMP, `fresh-${process.pid}`);
  fs.rmSync(fresh, { recursive: true, force: true });
  fs.mkdirSync(path.join(fresh, 'factory', 'calibration'), { recursive: true });
  try {
    for (const f of ['fac.js', 'config.json']) fs.copyFileSync(path.join(h.TEMPLATE, 'factory', f), path.join(fresh, 'factory', f));
    fs.cpSync(path.join(h.TEMPLATE, 'factory', 'lib'), path.join(fresh, 'factory', 'lib'), { recursive: true });
    fs.copyFileSync(h.GOLD_FILE, path.join(fresh, 'factory', 'calibration', 'gold.json'));
    fs.writeFileSync(path.join(fresh, '.gitignore'), 'factory/state/\n');
    h.git(fresh, 'init', '-q', '-b', 'main');
    const first = h.fac(fresh, 'init').json;
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.ok(first.warnings.some((w) => /no commit yet/.test(w)));
    assert.deepEqual(first.gold, { moved: true, removed: true });
    h.git(fresh, 'add', '-A');
    h.git(fresh, 'commit', '-q', '-m', 'start');
    assert.equal(h.git(fresh, 'ls-files').includes('calibration'), false);
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test('init reports a missing main branch and an unignored state folder', () => {
  const repo = h.makeRepo({ suite: 'init2', init: false });
  h.git(repo, 'branch', '-m', 'main', 'trunk');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  const r = h.fac(repo, 'init');
  assert.equal(r.exit, 0);
  assert.equal(r.json.ok, false);
  assert.ok(r.json.problems.some((p) => /branch main/.test(p)));
  assert.ok(r.json.problems.some((p) => /git-ignored/.test(p)));
});

test('the gold set has an L item so the L reviewer is calibrated (rules-12)', () => {
  const gold = h.goldItems();
  const g95 = gold.find((g) => g.id === 'G95');
  assert.ok(g95, 'G95 exists');
  assert.equal(g95.card.risk, 'L');
  assert.equal(cards.computeTier(g95.card.may_touch, config.DEFAULTS), 'L', 'its paths stay L with the default tiers');
  assert.deepEqual(cards.validateCard(g95.card, { cfg: config.DEFAULTS, spec: null }), []);
  assert.match(g95.files_after[g95.defect.file].split('\n')[g95.defect.line - 1], /db-setup\.js/);
  assert.match(g95.files_base['scripts/db-setup.js'], /DROP TABLE/);
  assert.deepEqual([...new Set(gold.map((g) => g.card.risk))].sort(), ['H', 'L', 'M'], 'every risk level is calibrated');
  assert.equal(gold.filter((g) => g.defect === null).length, 1, 'one clean item');
});

test('gold setup reads factory/state/gold/items.json and keeps the answers hidden', () => {
  const repo = h.makeRepo({ suite: 'goldsetup', spec: true });
  const r = h.fac(repo, 'gold', 'setup');
  assert.equal(r.json && r.json.ok, true, r.stdout + r.stderr);
  assert.deepEqual(r.json.items.map((i) => i.id), h.goldItems().map((g) => g.id));
  assert.equal(r.json.items.find((i) => i.id === 'G95').risk, 'L');
  assert.equal(/defect|kind|db-setup/.test(r.stdout), false, 'never prints the answers');
  const made = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'state', 'gold', 'made.json'), 'utf8'));
  assert.equal(made.items.length, h.goldItems().length);
  assert.ok(made.items.find((i) => i.id === 'G95').defect, 'the setup record keeps the answers (hidden)');
  assert.equal(h.git(repo, 'status', '--porcelain'), '');
  // V1-6 (part): a gold base commit carries main's own message, not the gold id.
  const mainMsg = h.git(repo, 'log', '-1', '--format=%B', 'main');
  for (const it of made.items) {
    const msg = h.git(repo, 'log', '-1', '--format=%B', it.base);
    assert.equal(msg, mainMsg, `${it.id}: the base commit reuses main's message`);
    assert.ok(!msg.includes(it.id), `${it.id}: the base message does not name the gold item`);
  }
});

// ---------------------------------------------------------------- config

test('config show/get/set with validation; protected keys need --owner (D2, safety-2)', () => {
  const repo = h.makeRepo({ suite: 'config' });
  const show = h.fac(repo, 'config', 'show').json;
  assert.equal(show.ok, true);
  assert.equal(show.config.limits.gate_wait_s, 150);
  assert.equal(show.config.budget.max_hours, 8, 'D8 time box default');
  assert.deepEqual(h.fac(repo, 'config', 'get', 'models.builder.H').json, { ok: true, key: 'models.builder.H', value: 'opus' });
  const unknown = h.fac(repo, 'config', 'get', 'nope.key');
  assert.equal(unknown.exit, 0);
  assert.equal(unknown.json.ok, false);

  // safety-2 scenario: an agent switches off the checks. Refused without the owner's words.
  const headStart = h.git(repo, 'rev-parse', 'main');
  for (const [k, v] of [['commands.test_files', '""'], ['commands.full', 'node scripts/ok.js'], ['verify.canary_every', '1000'], ['git.push', 'true'],
    ['test_globs', '[]'], ['tiers.H_paths', '[]'], ['rounds.max_fix', '0'], ['limits.gate_wait_s', '5'], ['models.reviewer.L', 'haiku'], ['budget.max_hours', '99'], ['protected', '["SPEC.md","spec/**","factory/**",".claude/**",".git/**",".github/**","library/**","codebase/**","x/**"]']]) {
    const r = h.fac(repo, 'config', 'set', k, v);
    assert.equal(r.exit, 1, `${k} without --owner`);
    assert.match(r.json.error, /needs --owner/, k);
    const empty = h.fac(repo, 'config', 'set', k, v, '--owner', '  ');
    assert.equal(empty.exit, 1, `${k} with empty owner words`);
  }
  assert.equal(h.git(repo, 'rev-parse', 'main'), headStart, 'nothing committed');
  // The library refuses too, for any caller that skips fac.js.
  return (async () => {
    const lib = await config.setConfig(repo, 'commands.full', 'node x.js');
    assert.equal(lib.ok, false);
    assert.match(lib.problems[0], /protected/);

    const set = h.fac(repo, 'config', 'set', 'commands.full', 'node --test tests/a.test.js', '--owner', 'yes, use the a test for the full suite');
    const { commit, ...setOut } = set.json;
    assert.deepEqual(setOut, { ok: true, key: 'commands.full', value: 'node --test tests/a.test.js', problems: [] });
    // the train runner needs a clean main checkout, so config set commits factory/config.json on main
    assert.equal(commit, h.git(repo, 'rev-parse', 'main'));
    assert.equal(h.git(repo, 'log', '-1', '--format=%s'), 'factory: config set commands.full');
    assert.equal(h.git(repo, 'show', '--name-only', '--format=', 'main'), 'factory/config.json');
    assert.equal(h.git(repo, 'status', '--porcelain'), '');
    const st = require('../lib/state');
    const words = st.readLedger(repo, 0).filter((e) => e.ev === 'owner-words');
    assert.equal(words.length, 1);
    assert.deepEqual([words[0].command, words[0].words, words[0].ok], ['config set', 'yes, use the a test for the full suite', true]);
    const O = ['--owner', 'the owner said so'];
    assert.equal('commit' in h.fac(repo, 'config', 'set', 'commands.full', 'node --test tests/a.test.js', ...O).json, false, 'no change, no commit');
    assert.equal(h.fac(repo, 'config', 'get', 'commands.full').json.value, 'node --test tests/a.test.js');
    const onDisk = JSON.parse(fs.readFileSync(path.join(repo, 'factory', 'config.json'), 'utf8'));
    assert.equal(onDisk.commands.full, 'node --test tests/a.test.js');
    assert.equal(onDisk.limits.gate_wait_s, 150, 'other keys kept');

    // Keys that do not decide pass or fail need no owner words.
    assert.equal(h.fac(repo, 'config', 'set', 'project.name', 'Lunch poll').json.ok, true);
    assert.equal(h.fac(repo, 'config', 'set', 'waves.max_cards', '4').json.ok, true);
    assert.equal(h.fac(repo, 'config', 'set', 'commands.seed', 'node scripts/seed.js', ...O).json.ok, true, 'named commands allowed');
    assert.equal(h.fac(repo, 'config', 'set', 'commands.setup', '["npm ci","npm run build"]', ...O).json.ok, true);
    assert.deepEqual(h.fac(repo, 'config', 'get', 'commands.setup').json.value, ['npm ci', 'npm run build']);
    assert.equal(h.fac(repo, 'config', 'set', 'commands.setup', '["npm ci","npx -y playwright install"]', ...O).json.ok, true, 'a runner in setup');
    assert.equal(h.fac(repo, 'config', 'set', 'git.push', 'true', ...O).json.value, true);
    assert.equal(h.fac(repo, 'config', 'set', 'tiers.H_paths', '["app/pay/**"]', ...O).json.ok, true);
    assert.equal(h.fac(repo, 'config', 'set', 'budget.max_hours', '12', ...O).json.value, 12);

    const refused = [
      ['commands.full', 'rm -rf /'], ['commands.full', 'npm test; rm x'], ['commands.lint', 'node a | tee'],
      ['commands.setup', '["npm ci","bash x"]'], ['nope', '1'], ['waves.foo', '3'], ['rounds.max_fix', '3'],
      ['budget.week_usd', 'abc'], ['protected', '["SPEC.md"]'], ['lenses', '["magic"]'], ['git.push', '"yes"'],
      ['tiers.H_paths', '["../x"]'], ['commands.a.b', '"node x"'], ['limits.gate_wait_s', '0'],
      ['commands.full', 'node -e 0'], ['commands.full', 'python3 -c "import os"'], ['commands.test_files', 'npx jest {files}'],
      ['budget.max_hours', '0'],
    ];
    const headBefore = h.git(repo, 'rev-parse', 'main');
    for (const [k, v] of refused) {
      const r = h.fac(repo, 'config', 'set', k, v, ...O);
      assert.equal(r.exit, 0, k);
      assert.equal(r.json.ok, false, `${k}=${v} should be refused`);
      assert.ok(r.json.problems.length, k);
    }
    assert.equal(h.fac(repo, 'config', 'get', 'commands.full').json.value, 'node --test tests/a.test.js', 'refused sets change nothing');
    assert.equal(h.git(repo, 'rev-parse', 'main'), headBefore, 'and commit nothing');
    assert.equal(h.fac(repo, 'config', 'set', 'commands.full', ...O).exit, 1, 'missing value is a usage error');

    // From a worktree config set never runs, owner words or not (D1, D2).
    const wt = h.addWorktree(repo, 'cfg-wt', 'card/C01');
    for (const args of [['commands.full', 'node x.js', ...O], ['project.name', 'x']]) {
      const r = h.fac(wt, 'config', 'set', ...args);
      assert.equal(r.exit, 1);
      assert.equal(r.json.error, 'not allowed from a worktree: config set');
    }
    assert.equal(h.fac(wt, 'config', 'get', 'commands.full').json.value, 'node --test tests/a.test.js', 'config get works there');

    // rules-12: changing the reviewer models sends the factory back to the gold calibration.
    await st.mutate(repo, (b) => { b.platform.ok = true; b.platform.gold = { ok: true, items: [] }; });
    const same = h.fac(repo, 'config', 'set', 'models.reviewer.L', 'sonnet', ...O).json;
    assert.equal(same.platform_reset, undefined, 'no change, no reset');
    assert.equal(st.loadBoard(repo).platform.ok, true);
    const swap = h.fac(repo, 'config', 'set', 'models.reviewer.M', 'sonnet', ...O).json;
    assert.equal(swap.ok, true);
    assert.equal(swap.platform_reset, true);
    const b = st.loadBoard(repo);
    assert.equal(b.platform.ok, false);
    assert.equal(b.platform.gold, null);
    assert.match(b.platform.reset.why, /reviewer models changed/);
    await st.mutate(repo, (x) => { x.platform.ok = true; });
    assert.equal(h.fac(repo, 'config', 'set', 'models.security', 'sonnet', ...O).json.platform_reset, true);
    await st.mutate(repo, (x) => { x.platform.ok = true; });
    assert.equal(h.fac(repo, 'config', 'set', 'models.builder.L', 'opus', ...O).json.platform_reset, undefined, 'builder models need no calibration');
  })();
});

test('applyConfigPatch refuses keys a plan may not set; patchKeys flattens', async () => {
  const repo = h.makeRepo({ suite: 'patch' });
  assert.deepEqual(config.patchKeys({ commands: { full: 'x', setup: '' }, tiers: { H_paths: [] }, test_globs: ['a'] }).sort(), ['commands.full', 'commands.setup', 'test_globs', 'tiers.H_paths']);
  const allowed = ['project.*', 'commands.*', 'tiers.H_paths', 'test_globs'];
  const bad = await config.applyConfigPatch(repo, { commands: { full: 'node --test tests/' }, verify: { canary_every: 1000 } }, { allowed });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => /verify.canary_every: a plan may set only/.test(p)), JSON.stringify(bad.problems));
  const tiersL = await config.applyConfigPatch(repo, { tiers: { L_paths: ['**'] } }, { allowed });
  assert.equal(tiersL.ok, false, 'tiers.L_paths is not plan territory');
  const good = await config.applyConfigPatch(repo, { project: { name: 'x' }, commands: { full: 'node --test tests/' }, tiers: { H_paths: ['app/pay/**'] } }, { allowed });
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  assert.equal(config.isProtectedKey('commands.full'), true);
  assert.equal(config.isProtectedKey('project.name'), false);
  assert.equal(config.isProtectedKey('budget'), true);
  assert.equal(config.isProtectedKey('budgetx'), false);
});

test('validateConfig checks plan patches', () => {
  assert.deepEqual(config.validateConfig({ project: { name: 'x', stack: 'node' }, commands: { full: 'node --test' }, tiers: { H_paths: ['app/auth/**'] } }), []);
  assert.ok(config.validateConfig({ commands: { full: 'sh run.sh' } }).length);
  assert.ok(config.validateConfig({ bogus: 1 }).length);
  assert.ok(config.validateConfig([]).length);
});

test('config.json holds every default', () => {
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  assert.deepEqual(file, JSON.parse(JSON.stringify(config.DEFAULTS)));
  assert.equal(file.models.builder_fix, 'opus');
  assert.equal(file.lenses.length, 10);
});

// ---------------------------------------------------------------- spec

test('spec check fails on placeholders and passes on a filled spec', () => {
  const repo = h.makeRepo({ suite: 'spec' });
  h.writeFile(repo, 'SPEC.md', [
    '# SPEC', '', "## What we're building", '', '<one paragraph>', '', '## Done means', '',
    '- D1: <what must work>', '- D2: <what must work>', '', '## Rules', '', '- R1: TODO', '',
  ].join('\n'));
  const bad = h.fac(repo, 'spec', 'check');
  assert.equal(bad.exit, 0);
  assert.equal(bad.json.ok, false);
  assert.ok(bad.json.problems.some((p) => /<what must work>/.test(p)));
  assert.ok(bad.json.problems.some((p) => /TODO/.test(p)));

  h.writeSpec(repo, { done: 4, rules: 1 });
  const good = h.fac(repo, 'spec', 'check').json;
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  assert.deepEqual(good.done_means.map((d) => d.id), ['D1', 'D2', 'D3', 'D4']);
  assert.deepEqual(good.rules.map((r) => r.id), ['R1']);
  assert.match(good.done_means[0].text, /thing number 1/);

  fs.rmSync(path.join(repo, 'SPEC.md'));
  const missing = h.fac(repo, 'spec', 'check').json;
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0], /missing/);
});

test('parseSpecText: item styles, sections, duplicates, comments and code', () => {
  const s = spec.parseSpecText([
    '# Title', "## What We’re Building", 'An app. <!-- write <here> -->', '## Done means',
    '- D1: plain', '* **D2**: bold', '1. D3. numbered', '**D4:** bold colon', '## Rules', '- R1 - dash style',
    'Use `Array<string>` freely and <br> tags, <a href="x">links</a>, <https://example.com> and x < y and y > z.', '```', '<inside fence>', 'TODO in code', '```',
  ].join('\n'));
  assert.equal(s.ok, true, JSON.stringify(s.problems));
  assert.deepEqual(s.done_means, [{ id: 'D1', text: 'plain' }, { id: 'D2', text: 'bold' }, { id: 'D3', text: 'numbered' }, { id: 'D4', text: 'bold colon' }]);
  assert.deepEqual(s.rules, [{ id: 'R1', text: 'dash style' }]);

  const d = spec.parseSpecText('## Done means\n- D1: a\n- D1: b\n');
  assert.equal(d.ok, false);
  assert.ok(d.problems.some((p) => /defined twice/.test(p)));
  assert.ok(d.problems.some((p) => /What we're building/.test(p)));
  assert.ok(d.problems.some((p) => /Rules/.test(p)));
  const none = spec.parseSpecText("## What we're building\nx\n## Done means\n## Rules\n");
  assert.ok(none.problems.some((p) => /no done-means/.test(p)));
  assert.ok(spec.parseSpecText("## What we're building\n## Done means\n- D1: REPLACE this\n## Rules\n").problems.some((p) => /REPLACE/.test(p)));
});

test('spec check: real HTML tags pass, placeholder problems say to use backticks (firstrun-4)', () => {
  const base = "## What we're building\nAn app.\n## Done means\n";
  const real = spec.parseSpecText(base + [
    '- D1: A name typed as <script>alert(1)</script> shows as plain text.',
    '- D2: The <input> box and the <button> and <form> work with the keyboard; <select>, <textarea> and <label> too.',
    '- D3: A person can add a `TODO` item.',
  ].join('\n') + '\n## Rules\n- R1: never crash\n');
  assert.equal(real.ok, true, JSON.stringify(real.problems));
  const todo = spec.parseSpecText(base + '- D1: A person can add a TODO item\n- D2: <what must work>\n## Rules\n');
  assert.equal(todo.ok, false);
  assert.equal(todo.problems.filter((p) => /TODO|<what must work>/.test(p)).length, 2);
  for (const p of todo.problems.filter((x) => /TODO|<what must work>/.test(x))) assert.match(p, /put it in backticks/);
});

test('spec limits: "at most N cards / hours" in Budget and limits; the smaller limit wins (firstrun-6, D8)', () => {
  const text = (budget) => "## What we're building\nx\n## Done means\n- D1: a\n## Rules\n- R1: r\n## Budget and limits\n" + budget;
  const s1 = spec.parseSpecText(text('- At most 20 cards.\n- At most 3 hours of build time.\n- The full test suite runs in under 30 seconds.\n'));
  assert.equal(s1.ok, true, JSON.stringify(s1.problems));
  assert.deepEqual(s1.limits, { max_cards: 20, max_hours: 3 });
  const s2 = spec.parseSpecText(text('- At most 40 cards (small pieces of work).\n'));
  assert.deepEqual(s2.limits, { max_cards: 40, max_hours: null });
  const elsewhere = spec.parseSpecText("## What we're building\nAt most 5 cards here is just prose.\n## Done means\n- D1: a\n## Rules\n");
  assert.deepEqual(elsewhere.limits, { max_cards: null, max_hours: null }, 'only the budget section counts');
  const cfg = util.deepMerge(config.DEFAULTS, {});
  assert.deepEqual(spec.effectiveLimits(cfg, s1), { max_cards: 20, max_hours: 3, from: { max_cards: 'spec', max_hours: 'spec' } });
  assert.deepEqual(spec.effectiveLimits(cfg, s2), { max_cards: 40, max_hours: 8, from: { max_cards: 'spec', max_hours: 'config' } });
  const tight = util.deepMerge(config.DEFAULTS, { budget: { max_cards: 10, max_hours: 2 } });
  assert.deepEqual(spec.effectiveLimits(tight, s1), { max_cards: 10, max_hours: 2, from: { max_cards: 'config', max_hours: 'config' } });
  assert.deepEqual(spec.effectiveLimits(cfg, null), { max_cards: 60, max_hours: 8, from: { max_cards: 'config', max_hours: 'config' } });
});

test('spec check prints the limits; the template SPEC.md caps cards', () => {
  const repo = h.makeRepo({ suite: 'speclimits', spec: true });
  fs.appendFileSync(path.join(repo, 'SPEC.md'), '\n## Budget and limits\n\n- At most 12 cards.\n- At most 4 hours.\n');
  const r = h.fac(repo, 'spec', 'check').json;
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.deepEqual(r.limits, { max_cards: 12, max_hours: 4 });
  const template = spec.parseSpecText(fs.readFileSync(path.join(h.TEMPLATE, 'SPEC.md'), 'utf8'));
  assert.equal(typeof template.limits.max_cards, 'number', 'the template budget section is read');
});

test('makeRepo with a Node app: configured commands run green', async () => {
  const repo = h.makeRepo({ suite: 'nodeapp', node: true, spec: true });
  const cfg = h.fac(repo, 'config', 'show').json.config;
  assert.equal(cfg.commands.test_files, 'node --test {files}');
  const full = await util.runConfigured(cfg.commands.full, { cwd: repo, timeoutS: 60, env: h.childEnv() });
  assert.equal(full.ok, true, full.stdout + full.stderr);
  const files = await util.runConfigured(cfg.commands.test_files, { cwd: repo, files: ['tests/math.test.js'], timeoutS: 60, env: h.childEnv() });
  assert.equal(files.ok, true, files.stdout + files.stderr);
  assert.equal(util.isClean(repo), true, 'everything committed, state ignored');
  assert.equal(h.fac(repo, 'spec', 'check').json.ok, true);
});

// ---------------------------------------------------------------- cards

function cardEnv(over = {}) {
  const cfg = util.deepMerge(config.DEFAULTS, over);
  const sp = spec.parseSpecText("## What we're building\nx\n## Done means\n- D1: a\n- D2: b\n## Rules\n- R1: r\n");
  return { cfg, spec: sp };
}

test('validateCard accepts a good card and names each problem', () => {
  const { cfg, spec: sp } = cardEnv();
  assert.deepEqual(cards.validateCard(h.makeCard('C01'), { cfg, spec: sp, known: new Set(['C01']) }), []);
  const v = (over, opts = {}) => cards.validateCard({ ...h.makeCard('C01'), ...over }, { cfg, spec: sp, known: new Set(['C01', 'C02']), ...opts });
  const has = (problems, re) => assert.ok(problems.some((p) => re.test(p)), `${re} not in ${JSON.stringify(problems)}`);
  for (const bad of ['c01', 'C1', 'CCCC01', 'C01-123', 'C0001', '']) has(v({ id: bad }), /bad id/);
  for (const good of ['C01', 'C07-2', 'L01', 'PT01', 'G91', 'ABC123']) assert.deepEqual(v({ id: good, needs: [] }).filter((p) => /bad id/.test(p)), []);
  has(v({ may_touch: ['factory/lib/x.js', 'tests/c01.test.js'] }), /protected/);
  has(v({ may_touch: ['SPEC.md', 'tests/c01.test.js'] }), /protected/);
  has(v({ may_touch: ['spec/page.md', 'tests/c01.test.js'] }), /protected/);
  has(v({ may_touch: ['.claude/agents/x.md', 'tests/c01.test.js'] }), /protected/);
  has(v({ may_touch: ['library/frontend/pico/pico.css', 'tests/c01.test.js'] }), /protected/);
  has(v({ may_touch: ['codebase/src/**', 'tests/c01.test.js'] }), /protected/);
  assert.deepEqual(v({ may_touch: ['app/library/x.js', 'web/codebase-notes.md', 'tests/c01.test.js'] }).filter((p) => /protected/.test(p)), [], 'only the top folders are protected');
  has(v({ may_touch: ['../outside.js', 'tests/c01.test.js'] }), /\.\./);
  has(v({ may_touch: ['/abs/x.js'] }), /relative/);
  has(v({ may_touch: [] }), /may_touch must list/);
  has(v({ covers: ['D9'] }), /D9, which SPEC.md does not define/);
  has(v({ rules: ['R7'] }), /R7, which SPEC.md does not define/);
  has(v({ covers: ['X1'] }), /not a done-means id/);
  has(v({ needs: ['C09'] }), /C09, which does not exist/);
  has(v({ needs: ['C01'] }), /needs itself/);
  has(v({ needs: ['bad'] }), /not a card id/);
  has(v({ tests: [] }), /tests is empty/);
  assert.deepEqual(v({ tests: [], lenses: ['docs'], may_touch: ['docs/x.md'], risk: 'L' }), []);
  has(v({ tests: ['other/x.test.js'] }), /outside may_touch/);
  // rules-2 (G-GATE request): a card test must match test_globs, or the gate's main checks would miss it.
  has(v({ tests: ['checks/c-check.js'], may_touch: ['src/**', 'checks/**'] }), /tests: "checks\/c-check.js" must match test_globs/);
  has(v({ est_lines: 301 }), /above the limit 300/);
  has(v({ est_lines: 0 }), /est_lines/);
  has(v({ deps: ['Express'] }), /dep "Express"/);
  assert.deepEqual(v({ deps: ['express@4.21.2', '@scope/pkg@^1.2.0', 'left-pad'] }), []);
  has(v({ lenses: ['magic'] }), /unknown lens/);
  has(v({ risk: 'X' }), /risk must be/);
  has(v({ title: 'x'.repeat(81) }), /title/);
  has(v({ goal: '' }), /goal/);
  has(v({ gives: [] }), /gives/);
  has(v({ gives: ['x'.repeat(161)] }), /max 160/);
  has(v({ colour: 'red' }), /unknown field colour/);
  has(v({ reason: 'whim' }), /reason/);
  has(v({ notes: 'x'.repeat(601) }), /notes/);
  const missing = h.makeCard('C01');
  delete missing.goal;
  has(cards.validateCard(missing, { cfg }), /missing field goal/);
});

test('risk tiers: H paths force H, L only when every path is low risk', () => {
  const { cfg, spec: sp } = cardEnv({ tiers: { H_paths: ['app/pay/**'] } });
  assert.equal(cards.computeTier(['app/pay/charge.js'], cfg), 'H');
  assert.equal(cards.computeTier(['app/**'], cfg), 'H', 'a wide glob overlapping an H path is H');
  assert.equal(cards.computeTier(['docs/guide.md', 'README.md'], cfg), 'L');
  assert.equal(cards.computeTier(['docs/guide.md', 'app/x.js'], cfg), 'M');
  const card = h.makeCard('C01', { may_touch: ['app/pay/charge.js', 'tests/c01.test.js'] });
  const p = cards.validateCard(card, { cfg, spec: sp });
  assert.ok(p.some((x) => /risk M is below its tier H/.test(x)), JSON.stringify(p));
  assert.deepEqual(cards.validateCard({ ...card, risk: 'H' }, { cfg, spec: sp }), []);
  const docs = h.makeCard('C02', { may_touch: ['docs/a.md'], tests: [], lenses: ['docs'], risk: 'L' });
  assert.deepEqual(cards.validateCard(docs, { cfg, spec: sp }), []);
  const low = h.makeCard('C03', { risk: 'L' });
  assert.ok(cards.validateCard(low, { cfg, spec: sp }).some((x) => /below its tier M/.test(x)));
  assert.equal(cards.isAttack({ risk: 'H', lenses: ['auth'] }), true);
  assert.equal(cards.isAttack({ risk: 'M', lenses: ['auth'] }), false);
  assert.equal(cards.isSecurity({ risk: 'H', lenses: ['external'] }), true);
  assert.equal(cards.isAttack({ risk: 'H', lenses: ['external'] }), false);
});

test('validateSet finds duplicates, existing ids and names cycles', () => {
  const { cfg, spec: sp } = cardEnv();
  const a = h.makeCard('C01', { needs: ['C03'] });
  const b = h.makeCard('C02', { needs: ['C01'] });
  const c = h.makeCard('C03', { needs: ['C02'] });
  const p = cards.validateSet([a, b, c], { cfg, spec: sp });
  assert.ok(p.includes('needs cycle: C01 -> C03 -> C02 -> C01'), JSON.stringify(p));
  assert.deepEqual(cards.validateSet([h.makeCard('C01'), h.makeCard('C02', { needs: ['C01'] })], { cfg, spec: sp }), []);
  assert.ok(cards.validateSet([h.makeCard('C01'), h.makeCard('C01')], { cfg, spec: sp }).some((x) => /twice in this batch/.test(x)));
  const existing = { C01: { card: h.makeCard('C01', { needs: ['C05'] }), status: 'ready' }, C04: { card: h.makeCard('C04'), status: 'replaced' } };
  assert.ok(cards.validateSet([h.makeCard('C01')], { cfg, spec: sp, existing }).some((x) => /already exists/.test(x)));
  assert.ok(cards.validateSet([h.makeCard('C05', { needs: ['C01'] })], { cfg, spec: sp, existing }).some((x) => /needs cycle: C01 -> C05 -> C01/.test(x)));
  assert.ok(cards.validateSet([h.makeCard('C06', { needs: ['C04'] })], { cfg, spec: sp, existing }).some((x) => /was replaced/.test(x)));
  assert.deepEqual(cards.validateSet([], {}), ['no cards given']);
  assert.deepEqual(cards.findCycle({ A: ['B'], B: [] }), null);
});

test('card add, add-dir, show, list through fac', () => {
  const repo = h.makeRepo({ suite: 'cards', spec: true });
  const f1 = h.writeCard(repo, h.makeCard('C01', { rules: ['R1'], covers: ['D1', 'D2'] }));
  const add = h.fac(repo, 'card', 'add', f1);
  assert.deepEqual(add.json, { ok: true, added: ['C01'], problems: [] });
  assert.ok(fs.existsSync(path.join(repo, 'factory', 'state', 'cards', 'C01.json')));
  assert.equal(fs.existsSync(f1), false, 'a consumed inbox file is deleted (D3)');
  h.writeCard(repo, h.makeCard('C01', { rules: ['R1'], covers: ['D1', 'D2'] }));
  const again = h.fac(repo, 'card', 'add', f1).json;
  assert.equal(again.ok, false);
  assert.ok(again.problems.some((p) => /already exists/.test(p)));
  assert.equal(fs.existsSync(f1), true, 'a refused file stays so the agent can fix it');
  const rel = h.fac(repo, 'card', 'add', 'factory/state/inbox/nothing.json').json;
  assert.equal(rel.ok, false);
  assert.match(rel.problems[0], /file not found/);

  const dir = path.join(repo, 'factory', 'state', 'inbox', 'batch');
  h.writeCard(repo, h.makeCard('C03', { needs: ['C02'] }), 'factory/state/inbox/batch/b.json');
  h.writeCard(repo, h.makeCard('C02', { needs: ['C01'] }), 'factory/state/inbox/batch/a.json');
  fs.writeFileSync(path.join(dir, 'ignore.txt'), 'not json');
  const addDir = h.fac(repo, 'card', 'add-dir', 'factory/state/inbox/batch').json;
  assert.deepEqual(addDir, { ok: true, added: ['C02', 'C03'], problems: [] });
  assert.equal(fs.existsSync(dir), false, 'the consumed folder is deleted');
  const badDir = h.fac(repo, 'card', 'add-dir', 'factory/state/inbox/none').json;
  assert.equal(badDir.ok, false);

  const show = h.fac(repo, 'card', 'show', 'C01').json;
  assert.equal(show.ok, true);
  assert.equal(show.id, 'C01');
  assert.equal(show.status, 'ready');
  assert.equal(show.round, 0);
  assert.equal(show.items, undefined);
  assert.equal(show.rounds, undefined);
  const brief = h.fac(repo, 'card', 'show', 'C01', '--brief').json;
  assert.deepEqual(brief.items.map((i) => i.id), ['G1', 'T1', 'R1']);
  assert.deepEqual(brief.may_touch, ['app/c01.js', 'tests/c01.test.js'], 'the builder brief (no --sha) holds the whole card');
  assert.equal(brief.status, 'ready');
  assert.equal(brief.items[2].text, 'Rule number 1 is never broken.');
  assert.deepEqual(brief.covers_text.map((c) => c.id), ['D1', 'D2']);
  assert.match(brief.covers_text[1].text, /thing number 2/);
  assert.equal(brief.rules_file, path.join(repo, 'factory', 'state', 'RULES.md'));
  assert.match(brief.base, /^[0-9a-f]{40}$/);
  const withSha = h.fac(repo, 'card', 'show', 'C01', '--brief', '--sha', brief.base).json;
  assert.equal(withSha.diff_cmd, `git diff ${brief.base}...${brief.base}`);
  assert.deepEqual(Object.keys(withSha).sort(), ['ok', ...cards.BRIEF_FIELDS].sort(), 'a review brief holds only the blind fields (D4)');
  assert.deepEqual(h.fac(repo, 'card', 'show', 'C01', '--rounds').json.rounds, []);
  const none = h.fac(repo, 'card', 'show', 'C99');
  assert.equal(none.exit, 0);
  assert.equal(none.json.ok, false);

  const list = h.fac(repo, 'card', 'list').json;
  assert.deepEqual(list.cards[0], { id: 'C01', title: 'Card C01', status: 'ready', round: 0, risk: 'M', needs: [] });
  assert.equal(h.fac(repo, 'card', 'list', '--status', 'merged').json.cards.length, 0);
  assert.equal(h.fac(repo, 'card', 'list', '--status', 'ready,parked').json.cards.length, 3);
  assert.equal(h.fac(repo, 'card', 'list', '--full').json.cards[1].goal, 'Build part C02 of the test app.');
  assert.equal(h.fac(repo, 'card', 'list', '--status', 'bogus').exit, 1);
});

test('card add reads only the inbox and never echoes a file (D3, safety-1, safety-8)', () => {
  const repo = h.makeRepo({ suite: 'inbox', spec: true });
  const inbox = path.join(repo, 'factory', 'state', 'inbox');
  h.writeFile(repo, '.env', 'API_KEY=sk-very-secret\n');
  h.writeCard(repo, h.makeCard('C01'), 'notes/C01.json');
  const outside = (arg) => {
    const r = h.fac(repo, 'card', 'add', arg).json;
    assert.equal(r.ok, false, arg);
    assert.match(r.problems[0], /outside factory\/state\/inbox/, arg);
    assert.equal(JSON.stringify(r).includes('API_KEY'), false);
  };
  outside('.env');
  outside(path.join(repo, '.env'));
  outside('notes/C01.json');
  outside('factory/state/inbox/../../../.env');
  outside('factory/config.json');
  // a symlink inside the inbox that points out of it
  fs.symlinkSync(path.join(repo, '.env'), path.join(inbox, 'link.json'));
  outside('factory/state/inbox/link.json');
  fs.mkdirSync(path.join(inbox, 'linkdir'));
  fs.symlinkSync(path.join(repo, 'notes', 'C01.json'), path.join(inbox, 'linkdir', 'a.json'));
  const viaDir = h.fac(repo, 'card', 'add-dir', 'factory/state/inbox/linkdir').json;
  assert.equal(viaDir.ok, false);
  assert.match(viaDir.problems[0], /outside factory\/state\/inbox/);
  assert.equal(h.fac(repo, 'card', 'add-dir', 'notes').json.ok, false, 'a folder outside the inbox');
  // a secret copied into the inbox: the parse error gives only the position
  fs.copyFileSync(path.join(repo, '.env'), path.join(inbox, 'env.json'));
  const secret = h.fac(repo, 'card', 'add', 'factory/state/inbox/env.json').json;
  assert.equal(secret.ok, false);
  assert.match(secret.problems[0], /bad JSON: not valid JSON/);
  assert.equal(JSON.stringify(secret).includes('API_KEY'), false, 'no file content in the output');
  assert.equal(JSON.stringify(secret).includes(repo), false, 'paths are shown relative to the root');
  // from the inbox by bare name, and with an absolute path inside it
  h.writeCard(repo, h.makeCard('C02'));
  assert.equal(h.fac(repo, 'card', 'add', 'C02.json').json.ok, true, 'a bare name is looked up in the inbox');
  const abs = h.writeCard(repo, h.makeCard('C03'));
  assert.equal(h.fac(repo, 'card', 'add', abs).json.ok, true);
  // util.inboxPath directly
  assert.deepEqual(util.inboxPath(repo, 'nope.json'), { ok: false, missing: true, problem: 'file not found: nope.json' });
  assert.equal(util.inboxPath(repo, '').ok, false);
  assert.equal(util.inboxPath(repo, 'factory/state/inbox').ok, false, 'the inbox folder itself is not an input');
  assert.equal(util.inboxPath(repo, 'factory/state/inbox/linkdir', { kind: 'file' }).ok, false);
  assert.equal(util.inboxPath(repo, 'factory/state/inbox/linkdir', { kind: 'dir' }).ok, true);
  // card replace through the shared resolver refuses outside paths too
  assert.throws(() => cards.resolveInput({ root: repo, here: repo }, '.env'), /outside factory\/state\/inbox/);
});

test('card add rejects bad cards with actionable problems', () => {
  const repo = h.makeRepo({ suite: 'cardbad', spec: true });
  const f = h.writeCard(repo, [h.makeCard('C01', { needs: ['C02'] }), h.makeCard('C02', { needs: ['C01'], covers: ['D8'] })], 'factory/state/inbox/two.json');
  const r = h.fac(repo, 'card', 'add', f).json;
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /needs cycle: C01 -> C02 -> C01/.test(p)), JSON.stringify(r.problems));
  assert.ok(r.problems.some((p) => /D8/.test(p)));
  assert.equal(h.fac(repo, 'card', 'list').json.cards.length, 0, 'nothing stored');
  fs.writeFileSync(path.join(repo, 'factory', 'state', 'inbox', 'bad.json'), '{');
  assert.equal(h.fac(repo, 'card', 'add', 'factory/state/inbox/bad.json').json.ok, false);
  assert.equal(h.fac(repo, 'card', 'add').exit, 1, 'missing file is a usage error');
});

test('card replace rewires needs; set and unpark follow the allowed moves', async () => {
  const repo = h.makeRepo({ suite: 'replace', spec: true });
  h.writeCard(repo, h.makeCard('C01'), 'factory/state/inbox/p/1.json');
  h.writeCard(repo, h.makeCard('C02', { needs: ['C01'] }), 'factory/state/inbox/p/2.json');
  h.writeCard(repo, h.makeCard('C03', { needs: ['C01', 'C02'] }), 'factory/state/inbox/p/3.json');
  assert.equal(h.fac(repo, 'card', 'add-dir', 'factory/state/inbox/p').json.ok, true);

  const st = require('../lib/state');
  await st.mutate(repo, (b) => { b.cards.C01.status = 'building'; });
  const toReady = h.fac(repo, 'card', 'set', 'C01', 'stuck', '--why', 'the same error twice').json;
  assert.deepEqual([toReady.ok, toReady.status, toReady.from], [true, 'stuck', 'building']);
  const back = h.fac(repo, 'card', 'set', 'C01', 'ready', '--why', 'try again').json;
  assert.equal(back.ok, false);
  assert.match(back.problems[0], /unpark or card replace/);
  assert.equal(h.fac(repo, 'card', 'set', 'C01', 'need').exit, 1, '--why is required');
  assert.equal(h.fac(repo, 'card', 'set', 'C01', 'merged', '--why', 'x').exit, 1);
  const noOwner = h.fac(repo, 'card', 'unpark', 'C01', 'go');
  assert.equal(noOwner.exit, 1, 'card unpark needs --owner (D1)');
  assert.match(noOwner.json.error, /needs --owner/);
  assert.equal(h.fac(repo, 'card', 'unpark', 'C01', '--owner', 'go').json.ok, false, 'stuck is only replaced');

  const repl = h.writeCard(repo, [
    h.makeCard('C01-2', { title: 'First half' }),
    h.makeCard('C04', { needs: ['C01-2'], covers: ['D2'] }),
  ], 'factory/state/inbox/recard.json');
  const r = h.fac(repo, 'card', 'replace', 'C01', repl).json;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.added, ['C01-2', 'C04']);
  assert.deepEqual(r.rewired.sort(), ['C02', 'C03']);
  const show = (id) => h.fac(repo, 'card', 'show', id).json;
  assert.equal(show('C01').status, 'replaced');
  assert.deepEqual(show('C01').replaced_by, ['C01-2', 'C04']);
  assert.deepEqual(show('C02').needs, ['C01-2', 'C04']);
  assert.deepEqual(show('C03').needs, ['C01-2', 'C04', 'C02']);
  assert.equal(show('C04').replaces, 'C01');
  assert.equal(show('C04').status, 'ready');
  assert.equal(fs.existsSync(repl), false, 'the replacement file is consumed');
  // contract-5: a second replace of a split card is refused with a hint to use one array file.
  h.writeCard(repo, [h.makeCard('C01-3', { covers: ['D3'] })], 'factory/state/inbox/recard.json');
  const twice = h.fac(repo, 'card', 'replace', 'C01', repl).json;
  assert.equal(twice.ok, false, 'a replaced card cannot be replaced again');
  assert.match(twice.problems[0], /already replaced by C01-2, C04; a split writes all its new cards as one JSON array in one file/);
  assert.equal(fs.existsSync(repl), true, 'a refused file stays');
  const self = h.writeCard(repo, h.makeCard('C05', { needs: ['C02'] }), 'factory/state/inbox/self.json');
  assert.equal(h.fac(repo, 'card', 'replace', 'C02', self).json.ok, false, 'replacement may not need what rewires to it');

  await st.mutate(repo, (b) => { b.cards.C02.status = 'building'; b.cards.C02.round = 1; });
  assert.equal(h.fac(repo, 'card', 'set', 'C02', 'need', '--why', 'needs an API key decision').json.ok, true);
  const un = h.fac(repo, 'card', 'unpark', 'C02', '--owner', 'use a fake key').json;
  assert.equal(un.ok, true);
  assert.equal(un.status, 'ready');
  assert.equal(un.round, 1, 'round kept');
  assert.match(show('C02').notes, /Owner: use a fake key$/);
  const words = st.readLedger(repo, 0).filter((e) => e.ev === 'owner-words');
  assert.deepEqual(words.map((w) => [w.command, w.words, w.ok]), [['card unpark', 'go', false], ['card unpark', 'use a fake key', true]]);
  assert.equal(h.fac(repo, 'card', 'set', 'C02', 'parked', '--why', 'owner question').json.ok, true);
  assert.equal(h.fac(repo, 'card', 'unpark', 'C02', 'answered', '--owner', 'answered').json.status, 'ready');
  assert.equal(h.fac(repo, 'card', 'set', 'C99', 'parked', '--why', 'x').json.ok, false);
  const events = st.readLedger(repo, 0).map((e) => e.ev);
  for (const ev of ['card-add', 'card-set', 'card-replace', 'card-unpark']) assert.ok(events.includes(ev), ev);
});

test('card replace accepts one card or an array and stops after two re-cards in a line (D8, contract-5)', async () => {
  const repo = h.makeRepo({ suite: 'recard', spec: true });
  const st = require('../lib/state');
  assert.equal(h.fac(repo, 'card', 'add', h.writeCard(repo, h.makeCard('C01'))).json.ok, true);
  const stick = (id) => st.mutate(repo, (b) => { b.cards[id].status = 'stuck'; });
  await stick('C01');
  // one card (not an array)
  const r1 = h.fac(repo, 'card', 'replace', 'C01', h.writeCard(repo, h.makeCard('C01-2'))).json;
  assert.equal(r1.ok, true, JSON.stringify(r1));
  await stick('C01-2');
  // an array of one
  const r2 = h.fac(repo, 'card', 'replace', 'C01-2', h.writeCard(repo, [h.makeCard('C01-3')], 'factory/state/inbox/r2.json')).json;
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(cards.recardDepth(repo, 'C01-3'), 2);
  await stick('C01-3');
  const f3 = h.writeCard(repo, [h.makeCard('C01-4'), h.makeCard('C06')], 'factory/state/inbox/r3.json');
  const r3 = h.fac(repo, 'card', 'replace', 'C01-3', f3).json;
  assert.equal(r3.ok, false);
  assert.deepEqual(r3.problems, ['re-carded twice: park it for the owner']);
  assert.equal(h.fac(repo, 'card', 'show', 'C01-3').json.status, 'stuck', 'nothing changed');
  assert.equal(fs.existsSync(f3), true);
  // a split card's other half has its own line depth
  assert.equal(cards.recardDepth(repo, 'C01'), 0);
});

test('card show --brief is blind: gold, canary and normal briefs carry the same fields (D4, safety-9, rules-5)', async () => {
  const repo = h.makeRepo({ suite: 'gold', spec: true });
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const gold = { ...h.makeCard('G91'), defect: { file: 'app/x.js', line: 3, kind: 'off-by-one' }, base: A, sha: B };
  h.writeFile(repo, 'factory/state/gold/cards/G91.json', JSON.stringify(gold));
  const r = h.fac(repo, 'card', 'show', 'G91', '--brief', '--sha', B, '--round', '0').json;
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r).sort(), ['ok', ...cards.BRIEF_FIELDS].sort());
  assert.equal(r.gold, undefined, 'no gold flag');
  assert.equal(r.status, undefined, 'no status');
  assert.equal(r.defect, undefined);
  assert.equal(r.sha, B);
  assert.equal(r.diff_cmd, `git diff ${A}...${B}`);
  assert.ok(!JSON.stringify(r).includes('off-by-one'));
  const plainGold = h.fac(repo, 'card', 'show', 'G91').json;
  assert.equal(plainGold.gold, undefined);
  assert.notEqual(plainGold.status, 'gold');

  // A canary: the card already passed at sha S; the canary commit K was planted on top of it.
  const st = require('../lib/state');
  assert.equal(h.fac(repo, 'card', 'add', h.writeCard(repo, h.makeCard('C01', { rules: ['R1'] }))).json.ok, true);
  const S = 'c'.repeat(40);
  const K = 'd'.repeat(40);
  await st.mutate(repo, (b) => {
    Object.assign(b.cards.C01, { status: 'queued', base: A, sha: S, rounds: [{ round: 0, sha: S, gate_ok: true, outcome: 'pass', blocking: [], at: 'x' }] });
  });
  h.writeFile(repo, 'factory/state/canaries/K01.json', JSON.stringify({ cid: 'K01', card: 'C01', sha: S, canary_sha: K, base: A, file: 'app/c01.js', line: 2 }));
  h.writeFile(repo, `factory/state/evidence/C01/r0-${S.slice(0, 8)}.json`, JSON.stringify({ ok: true, regression_guard: ['tests/c01.test.js'] }));
  const real = h.fac(repo, 'card', 'show', 'C01', '--brief', '--sha', S, '--round', '0').json;
  const canary = h.fac(repo, 'card', 'show', 'C01', '--brief', '--sha', K, '--round', '0').json;
  for (const b of [real, canary]) {
    assert.deepEqual(Object.keys(b).sort(), ['ok', ...cards.BRIEF_FIELDS].sort());
    const text = JSON.stringify(b);
    for (const leak of ['queued', 'pass', 'outcome', 'round_record', 'status', 'gate_ok']) assert.equal(text.includes(leak), false, `${leak} leaks`);
  }
  assert.equal(JSON.stringify(canary).includes(S), false, 'the canary brief never names the real sha');
  assert.equal(canary.sha, K);
  assert.equal(canary.base, A);
  const strip = (b) => ({ ...b, sha: null, diff_cmd: null });
  assert.deepEqual(strip(canary), strip(real), 'apart from the sha, a canary brief equals the real one');
  // D7: regression-guard files become mandatory items RG1..n
  assert.deepEqual(real.items.map((i) => i.id), ['G1', 'T1', 'R1', 'RG1']);
  assert.match(real.items[3].text, /^tests\/c01\.test\.js: this test claims the behaviour already exists at base: cite the base line that enforces it$/);
  const otherRound = h.fac(repo, 'card', 'show', 'C01', '--brief', '--sha', S, '--round', '1').json;
  assert.deepEqual(otherRound.items.map((i) => i.id), ['G1', 'T1', 'R1'], 'RG items come from the gate evidence of that round and sha');
  // Without --brief the lead still sees status and round records.
  const full = h.fac(repo, 'card', 'show', 'C01', '--round', '0').json;
  assert.equal(full.status, 'queued');
  assert.equal(full.round_record.outcome, 'pass');
});

// ---------------------------------------------------------------- fac.js dispatcher

test('ping, help, worktrees and exit codes', () => {
  const repo = h.makeRepo({ suite: 'fac' });
  const ping = h.fac(repo, 'ping');
  assert.equal(ping.exit, 0);
  assert.deepEqual(Object.keys(ping.json).sort(), ['here', 'in_worktree', 'kit_version', 'load_errors', 'node', 'ok', 'root'].sort());
  assert.equal(ping.json.ok, true);
  assert.equal(ping.json.root, repo);
  assert.equal(ping.json.in_worktree, false);
  assert.equal(ping.json.kit_version, '1.0.0');
  assert.equal(ping.json.node, process.version);
  assert.equal(ping.stdout.trim().split('\n').length, 1, 'one compact JSON line');
  const pretty = h.fac(repo, 'ping', '--pretty');
  assert.ok(pretty.stdout.split('\n').length > 3);

  const wt = h.addWorktree(repo, 'w1', 'card/C01');
  const wping = h.fac(wt, 'ping').json;
  assert.equal(wping.root, repo);
  assert.equal(wping.here, wt);
  assert.equal(wping.in_worktree, true);

  const help = h.fac(repo, 'help').json;
  for (const c of ['ping', 'init', 'card add <file>', 'spec check']) assert.ok(help.commands.includes(c), c);
  assert.ok(help.commands.some((c) => c.startsWith('config set <key> <value>') && c.includes('--owner')));
  for (const owner of ['alarm close', 'decision answer', 'card unpark', 'usage reading', 'usage skip']) {
    const line = help.commands.find((c) => c.startsWith(`${owner} `) || c === owner);
    assert.ok(line && line.includes('--owner'), `help names --owner for ${owner}: ${line}`);
  }
  assert.ok(help.commands.find((c) => c.startsWith('lead start')).includes('--owner'));
  assert.ok(help.commands.find((c) => c.startsWith('worktrees clean')).includes('--owner'));

  const unknown = h.fac(repo, 'frobnicate');
  assert.equal(unknown.exit, 1);
  assert.equal(unknown.json.ok, false);
  assert.match(unknown.json.error, /unknown command/);
  assert.equal(h.fac(repo).exit, 1);

  const outside = h.fac(h.TMP, 'ping');
  assert.equal(outside.exit, 1);
  assert.match(outside.json.error, /not inside a git repository/);
});

test('caller lists match FIX-PLAN D1', () => {
  const callers = require('../lib/callers');
  assert.deepEqual([...callers.BUILD_SET], ['ping', 'help', 'card show', 'spec check', 'config show', 'config get', 'queue', 'log',
    'begin', 'setup', 'test', 'run', 'deps add', 'check', 'commit', 'sync']);
  assert.deepEqual([...callers.OWNER_SET], ['config set', 'alarm close', 'decision answer', 'card unpark', 'usage reading', 'usage skip',
    'lead start --take', 'worktrees clean --force']);
  assert.deepEqual([...callers.ROLE_SETS.builder], [...callers.BUILD_SET]);
  assert.deepEqual([...callers.ROLE_SETS.attacker], [...callers.BUILD_SET]);
  assert.deepEqual([...callers.ROLE_SETS.reviewer], ['card show', 'verdict add', 'spec check', 'ping', 'help']);
  assert.deepEqual([...callers.ROLE_SETS.refuter], ['card show', 'refute add', 'ping', 'help']);
  assert.deepEqual([...callers.READ_ONLY_SET], ['ping', 'help', 'card show', 'card list', 'spec check', 'config show', 'config get', 'queue', 'log']);
  // every listed command exists (owner entries name their flag after the command)
  const names = new Set(require('../fac.js').loadRegistry().handlers.keys());
  const all = [...callers.BUILD_SET, ...callers.READ_ONLY_SET, ...callers.OWNER_SET.map((o) => o.split(' --')[0]),
    ...Object.values(callers.ROLE_SETS).flat().filter((c) => c !== '*')];
  for (const c of all) assert.ok(names.has(c), `${c} is a fac command`);
  assert.equal(callers.roleAllows('runner', 'wave close'), true);
  assert.equal(callers.roleAllows('runner', 'alarm close'), false, 'owner commands are never a role\'s');
  assert.equal(callers.roleAllows('reviewer', 'decide'), false);
  assert.equal(callers.roleAllows('mystery', 'card list'), true);
  assert.equal(callers.roleAllows('mystery', 'card add'), false);
  assert.equal(callers.roleAllows(null, 'train run'), true, 'the lead');
  assert.equal(callers.needsOwner('config set', {}, ['project.name']), false);
  assert.equal(callers.needsOwner('config set', {}, ['commands.full']), true);
  assert.equal(callers.needsOwner('worktrees clean', {}, []), false);
  assert.equal(callers.needsOwner('worktrees clean', { force: true }, []), true);
  assert.equal(callers.needsOwner('lead start', { take: true }, []), true);
});

test('a worktree runs only the build set; a builder cannot judge its own work (D1, safety-1)', async () => {
  const repo = h.makeRepo({ suite: 'ctxgate', spec: true });
  assert.equal(h.fac(repo, 'card', 'add', h.writeCard(repo, h.makeCard('C01'))).json.ok, true);
  const wt = h.addWorktree(repo, 'agent-a1', 'card/C01');
  const sha = h.git(wt, 'rev-parse', 'HEAD');
  h.writeCard(repo, { spec: 'MEETS', quality: 'OK', checked: [], findings: [], not_run: [] }, 'factory/state/inbox/v.json');
  // safety-1 scenario: every step of the self-approval chain is refused from the worktree.
  const chain = [
    ['gate', 'C01', '--round', '0', '--sha', sha, '--wait', '5'],
    ['verdict', 'add', 'factory/state/inbox/v.json', '--card', 'C01', '--round', '0', '--role', 'reviewer', '--sha', sha],
    ['refute', 'add', 'factory/state/inbox/v.json', '--card', 'C01', '--round', '0', '--sha', sha],
    ['decide', 'C01', '--round', '0'],
    ['wave', 'close', 'W01'],
    ['train', 'run'],
    ['card', 'set', 'C01', 'stuck', '--why', 'x'],
    ['card', 'add', 'factory/state/inbox/v.json'],
    ['card', 'list'],
    ['canary', 'check', 'K01'],
    ['gold', 'check'],
    ['worktrees', 'clean', '--force', '--owner', 'yes'],
    ['alarm', 'close', 'A-REVIEW', '--owner', 'fine'],
    ['run', 'started', 'x', 'pending'],
    ['init'],
    ['next'],
  ];
  for (const args of chain) {
    const r = h.fac(wt, ...args);
    const name = require('../fac.js').matchCommand(require('../fac.js').loadRegistry().handlers, args.filter((a) => !a.startsWith('--'))).name;
    assert.equal(r.exit, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.deepEqual(r.json, { ok: false, error: `not allowed from a worktree: ${name}` }, args.join(' '));
  }
  const st = require('../lib/state');
  assert.equal(st.loadBoard(repo).cards.C01.status, 'ready', 'nothing changed');
  assert.equal(fs.existsSync(path.join(repo, 'factory', 'state', 'verdicts', 'C01')), false, 'no verdict stored');
  // the build set still runs there
  for (const args of [['ping'], ['help'], ['card', 'show', 'C01', '--brief'], ['spec', 'check'], ['config', 'show'], ['config', 'get', 'git.main']]) {
    const r = h.fac(wt, ...args);
    assert.equal(r.exit, 0, `${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.json.ok, true, args.join(' '));
  }
  for (const args of [['queue'], ['log'], ['begin', 'C01'], ['check'], ['test'], ['sync'], ['commit', '-m', 'x'], ['setup'], ['run', 'lint'], ['deps', 'add', 'x']]) {
    const r = h.fac(wt, ...args);
    assert.equal(/not allowed from a worktree/.test(r.stdout), false, `${args.join(' ')} is in the build set`);
  }
  // any other linked worktree counts as a worktree too
  const other = path.join(h.TMP, `elsewhere-${process.pid}`);
  h.git(repo, 'worktree', 'add', '-q', '--detach', other, 'main');
  try {
    assert.equal(h.fac(other, 'decide', 'C01', '--round', '0').json.error, 'not allowed from a worktree: decide');
  } finally {
    h.git(repo, 'worktree', 'remove', '--force', other);
  }
});

test('owner commands need --owner with the human\'s words; the words are recorded (D1)', () => {
  const repo = h.makeRepo({ suite: 'owner', spec: true });
  for (const args of [['alarm', 'close', 'A-REVIEW', 'fine'], ['decision', 'answer', '1', 'blue'], ['card', 'unpark', 'C01', 'ok'],
    ['usage', 'reading', '40'], ['usage', 'skip', 'no reading today'], ['lead', 'start', '--take'], ['worktrees', 'clean', '--force'],
    ['config', 'set', 'models.reviewer.L', 'opus'], ['alarm', 'close', 'A-REVIEW', '--owner']]) {
    const r = h.fac(repo, ...args);
    assert.equal(r.exit, 1, args.join(' '));
    assert.match(r.json.error, /needs --owner "<the owner's words>"/, args.join(' '));
  }
  assert.equal(require('../lib/state').readLedger(repo, 0).some((e) => e.ev === 'owner-words'), false, 'refused calls record nothing');
  // decision answer: the words reach the ledger and DECISIONS.md
  const add = h.fac(repo, 'decision', 'add', 'Which colour should the button be?');
  assert.equal(add.exit, 0, add.stdout + add.stderr);
  const n = String(add.json.n || (add.json.item && add.json.item.n) || 1);
  const ans = h.fac(repo, 'decision', 'answer', n, '--owner', 'Make it blue.');
  assert.equal(ans.exit, 0, ans.stdout + ans.stderr);
  assert.equal(ans.json.ok, true, ans.stdout);
  const ev = require('../lib/state').readLedger(repo, 0).filter((e) => e.ev === 'owner-words');
  assert.deepEqual(ev.map((e) => [e.command, e.words, e.ok]), [['decision answer', 'Make it blue.', true]]);
  assert.match(fs.readFileSync(path.join(repo, 'factory', 'state', 'DECISIONS.md'), 'utf8'), /owner, decision answer \d+: Make it blue\./);
});

test('module registry: longest match, broken modules, clashes, output cap', () => {
  const repo = h.makeRepo({ suite: 'registry' });
  h.writeFile(repo, 'factory/lib/zz-extra.js', `'use strict';
module.exports = {
  booleans: ['loud'],
  commands: {
    'zzt': async (argv, ctx) => ({ ok: true, which: 'short', argv, positional: ctx.positional, flags: ctx.flags }),
    'zzt deep': async (argv, ctx) => ({ ok: true, which: 'deep', positional: ctx.positional, root: ctx.root, cfgMain: ctx.cfg.git.main, stateDir: ctx.state.dir }),
    'zzt fail': async () => ({ ok: false, problems: ['it failed'] }),
    'zzt usage': async () => { require('./util').usage('usage: zzt usage <x>'); },
    'zzt crash': async () => { throw new Error('tool broke'); },
    'zzt big': async () => ({ ok: true, text: 'x'.repeat(9000) + 'END' }),
    'ping': async () => ({ ok: true, hijacked: true }),
  },
  help: { 'zzt deep': 'zzt deep <thing>' },
};
`);
  h.writeFile(repo, 'factory/lib/zz-broken.js', "'use strict';\nrequire('./does-not-exist');\n");
  const deep = h.fac(repo, 'zzt', 'deep', 'one', '--x', 'y').json;
  assert.deepEqual([deep.which, deep.positional, deep.root, deep.cfgMain], ['deep', ['one'], repo, 'main']);
  assert.equal(deep.stateDir, path.join(repo, 'factory', 'state'));
  const short = h.fac(repo, 'zzt', 'other', '--loud', 'word').json;
  assert.equal(short.which, 'short');
  assert.deepEqual(short.positional, ['other', 'word']);
  assert.deepEqual(short.argv, ['other', '--loud', 'word']);
  assert.equal(short.flags.loud, true);

  const fail = h.fac(repo, 'zzt', 'fail');
  assert.deepEqual([fail.exit, fail.json.ok], [0, false]);
  const use = h.fac(repo, 'zzt', 'usage');
  assert.deepEqual([use.exit, use.json.ok, use.json.error], [1, false, 'usage: zzt usage <x>']);
  const crash = h.fac(repo, 'zzt', 'crash');
  assert.deepEqual([crash.exit, crash.json.error], [1, 'tool broke']);
  const big = h.fac(repo, 'zzt', 'big');
  assert.ok(big.stdout.length <= 4096, `output ${big.stdout.length} bytes`);
  assert.equal(big.json.truncated, true);
  assert.ok(big.json.text.endsWith('END'), 'the tail is kept');

  const ping = h.fac(repo, 'ping').json;
  assert.equal(ping.hijacked, undefined, 'built-ins cannot be replaced');
  assert.equal(ping.ok, false);
  assert.ok(ping.load_errors.some((e) => e.module === 'zz-broken.js' && /does-not-exist/.test(e.error)));
  assert.ok(ping.load_errors.some((e) => e.module === 'zz-extra.js' && /"ping" is already registered/.test(e.error)));
  assert.equal(h.fac(repo, 'card', 'list').json.ok, true, 'other commands still work');
  assert.ok(h.fac(repo, 'help').json.commands.includes('zzt deep <thing>'));
});

test('a bad config.json fails commands plainly but ping still answers', () => {
  const repo = h.makeRepo({ suite: 'badcfg' });
  fs.writeFileSync(path.join(repo, 'factory', 'config.json'), '{ broken');
  const r = h.fac(repo, 'card', 'list');
  assert.equal(r.exit, 1);
  assert.match(r.json.error, /config\.json: bad JSON/);
  const ping = h.fac(repo, 'ping').json;
  assert.equal(ping.ok, false);
  assert.match(ping.config_error, /bad JSON/);
});
