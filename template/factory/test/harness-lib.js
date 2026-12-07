'use strict';
// Workflow harness: runs the REAL workflow scripts (.claude/workflows/*.js) against the REAL fac.js,
// with scripted agents that behave like careful real ones. Node built-ins only.
//
// - loadWorkflow(name) compiles a script the way Claude Code does: `export const meta` becomes a plain
//   const and the body runs inside an async function that receives the globals agent, parallel,
//   pipeline, phase, log, args, budget and workflow. Date, Math, require, process and globalThis are
//   shadowed: Date.now(), Math.random() and an argless new Date() throw and are recorded as faults.
// - parallel() is a barrier whose failed thunks resolve to null; pipeline() has no barrier between
//   stages, every stage gets (prev, item, index) and a stage that throws drops the item to null.
// - agent(prompt, opts) checks opts and the schema the way the Workflow tool does, then dispatches on
//   opts.agentType to a scripted agent. Every tool call a scripted agent makes (Bash, Read, Write)
//   first goes through the real .claude/hooks/guard.js with the hook JSON Claude Code would send;
//   allowed Bash commands are split quote-aware and spawned for real (no shell).
// - Writes follow the Write tool's contract: overwriting a file the agent has not Read in this call is
//   refused ("Read it first"); careful agents then Read it and Write once more, as their role files say.
// - A fac command that prints {running: true} is run again, exactly the same, by the agents that run fac
//   themselves (D10); the runner returns it to the script, which calls again.
// - Anything a real agent would be confused by (a runner step it cannot parse, a prompt without the
//   command it needs, a refused command, a citation fac.js rejects) is recorded in harness.faults; the
//   agent then dies (agent() returns null, as in Claude Code). Tests assert faults is empty.
//
// API
//   new Harness(root, opts) -> harness for one prototype repo. opts: {cards: {<id>: variant}, canary:
//       "perfect"|"lazy", criticBlocksOnce: bool, slow: bool}. Variants: "done" (default), "buggy"
//       (round 0 has a bug the tests miss and the reviewer catches; round 1 fixes it), "stuck", "need",
//       "noD3" (C05 leaves out its D3 test, so finish finds a gap), "hedge" (the reviewer's first answer hedges without a citation, the re-ask cites),
//       "security" (the security reviewer finds a P1 that the refuter disproves with a line),
//       "null" (the builder runs begin, then is cut off and gives no result, as at its maxTurns limit).
//       hangAt(opts) -> true makes that agent call never return (a lost session; see onHang).
//   harness.run(name, args) -> {result, calls, logs, phases}
//   harness.faults, harness.calls (every agent call: {agentType, label, opts, result})
//   makeTallyRepo(suite, config?) -> a repo with the tally SPEC.md (see SPEC below)
//   HARNESS_TRACE=1 prints each agent call with its duration on stderr.
//   tally: the tiny Node project the scripted planner and builders make (cards and files)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const h = require('./helpers');

const WORKFLOWS = path.join(h.TEMPLATE, '.claude', 'workflows');
const AGENTS = path.join(h.TEMPLATE, '.claude', 'agents');
const AsyncFunction = (async () => {}).constructor;
const AGENT_OPTS = new Set(['label', 'phase', 'schema', 'model', 'effort', 'isolation', 'agentType']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const MODELS = new Set(['haiku', 'sonnet', 'opus']);
const CAP = Math.max(2, Math.min(16, os.cpus().length - 2)); // concurrent agent() calls per workflow
const RUNNING_AGAIN = 40; // a scripted agent runs a command that prints running:true again at most this often
const callStore = new AsyncLocalStorage(); // per agent call: {reads: Set of absolute paths this agent Read or wrote}

// ---------------------------------------------------------------- the tally project

const SPEC = `# SPEC: Word tally

## What we're building

A tiny Node.js library that counts the words in a text, ranks the most common ones as short report lines, and keeps tallies as JSON files in a data folder.

## Done means

- D1: count(text) gives each word with the number of times it appears, ignoring upper and lower case.
- D2: The most common words come out as lines like "word: 3", most common first, ties in word order.
- D3: A tally saved under a name in the data folder loads back unchanged, and a name that would leave the data folder is refused.

## Rules

- R1: Files are written only inside the data folder.
`;

const L = (...lines) => lines.join('\n') + '\n';
const HEAD = ["'use strict';", "const test = require('node:test');", "const assert = require('node:assert/strict');"];

// Each card: its definition (as the planner writes it) and the files a careful builder writes.
const CARDS = {
  C01: {
    card: {
      id: 'C01', title: 'Skeleton: library entry and test runner', goal: 'Lay out the library and its test runner so every later card can add a module and a node:test file.',
      gives: ['app/index.js exports the library version as a string', 'node --test runs every test file of the project'],
      tests: ['tests/skeleton.test.js'], may_touch: ['app/index.js', 'tests/skeleton.test.js'], needs: [], risk: 'M', lenses: [],
      covers: [], rules: [], deps: [], est_lines: 20, reason: 'plan',
    },
    tests: { 'tests/skeleton.test.js': L(...HEAD, "const lib = require('../app/index.js');", '', "test('the library has a version', () => {", "  assert.equal(lib.version, '0.1.0');", '  assert.equal(lib.isReady(), true);', '});') },
    code: { 'app/index.js': L("'use strict';", '// The word tally library.', "exports.version = '0.1.0';", "exports.isReady = () => exports.version !== '';") },
  },
  C02: {
    card: {
      id: 'C02', title: 'Count words, ignoring case', goal: 'count(text) is the heart of the library: every report and every saved tally starts from it.',
      gives: ['count(text) in app/count.js returns {word: n} for every word of the text, lower-cased', 'count(text) throws a TypeError when text is not a string'],
      tests: ['tests/count.test.js'], may_touch: ['app/count.js', 'tests/count.test.js'], needs: ['C01'], risk: 'M', lenses: [],
      covers: ['D1'], rules: [], deps: [], est_lines: 40, reason: 'plan',
    },
    tests: { 'tests/count.test.js': L(...HEAD, "const { count } = require('../app/count.js');", '', "test('count gives each word with its number', () => {", "  assert.deepEqual(count('a b a'), { a: 2, b: 1 });", "  assert.deepEqual(count(''), {});", '});', '', "test('count refuses a text that is not a string', () => {", '  assert.throws(() => count(42), TypeError);', '});') },
    code: { 'app/count.js': L("'use strict';", '// count(text): how many times each word appears, ignoring case.', 'function count(text) {', "  if (typeof text !== 'string') throw new TypeError('text must be a string');", '  const counts = {};', "  for (const raw of text.split(/[^A-Za-z']+/)) {", '    const word = raw.toLowerCase();', "    if (word !== '') counts[word] = (counts[word] || 0) + 1;", '  }', '  return counts;', '}', 'module.exports = { count };') },
    // The buggy first build forgets the lower-casing; its tests use lower-case words only, so they pass.
    bug: { file: 'app/count.js', from: '    const word = raw.toLowerCase();', to: '    const word = raw;', scenario: 'count("The the") gives {The: 1, the: 1} instead of {the: 2}: the word is never lower-cased, so the same word in two cases is counted twice', fix: 'lower-case each word before counting it' },
    fixTests: { 'tests/count.test.js': L(...HEAD, "const { count } = require('../app/count.js');", '', "test('count gives each word with its number', () => {", "  assert.deepEqual(count('a b a'), { a: 2, b: 1 });", "  assert.deepEqual(count(''), {});", '});', '', "test('count ignores case', () => {", "  assert.deepEqual(count('The the THE'), { the: 3 });", '});', '', "test('count refuses a text that is not a string', () => {", '  assert.throws(() => count(42), TypeError);', '});') },
  },
  C03: {
    card: {
      id: 'C03', title: 'Rank and format the top words', goal: 'Turn a tally into the report lines the owner reads.',
      gives: ['top(counts, n) in app/format.js returns the n most common [word, n] pairs, most common first', 'format(list) returns one "word: n" line per pair'],
      tests: ['tests/format.test.js'], may_touch: ['app/format.js', 'tests/format.test.js'], needs: ['C01'], risk: 'M', lenses: [],
      covers: ['D2'], rules: [], deps: [], est_lines: 40, reason: 'plan',
    },
    tests: { 'tests/format.test.js': L(...HEAD, "const { top, format } = require('../app/format.js');", '', "test('top ranks the most common words first, ties in word order', () => {", "  assert.deepEqual(top({ b: 2, a: 2, c: 5 }, 2), [['c', 5], ['a', 2]]);", "  assert.throws(() => top({}, 0), RangeError);", '});', '', "test('format gives one line per word', () => {", "  assert.equal(format([['c', 5], ['a', 2]]), 'c: 5\\na: 2');", '});') },
    // In the slow variant one test waits 3 s, so a gate takes longer than a small gate_wait_s.
    slowTest: L("test('ranking waits for a slow disk (slow on purpose)', async () => {", '  await new Promise((resolve) => setTimeout(resolve, 3000));', "  assert.deepEqual(top({ x: 1 }, 1), [['x', 1]]);", '});'),
    code: { 'app/format.js': L("'use strict';", '// top(counts, n): the n most common words, ties in word order. format(list): one "word: n" line each.', 'function top(counts, n) {', "  if (!Number.isInteger(n) || n < 1) throw new RangeError('n must be a whole number of at least 1');", '  return Object.entries(counts)', '    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))', '    .slice(0, n);', '}', 'function format(list) {', "  return list.map(([word, n]) => word + ': ' + n).join('\\n');", '}', 'module.exports = { top, format };') },
  },
  C04: {
    card: {
      id: 'C04', title: 'Save and load tallies in the data folder', goal: 'Keep tallies as JSON files; a name can never make the library write outside the data folder (R1).',
      gives: ['save(dir, name, counts) in app/store.js writes the tally as JSON to dir/name.json and load(dir, name) reads it back', 'a name that is not 1-40 lower-case letters, digits or dashes throws, so no file is written outside dir'],
      tests: ['tests/store.test.js'], may_touch: ['app/store.js', 'tests/store.test.js'], needs: ['C01'], risk: 'H', lenses: ['security', 'data'],
      covers: ['D3'], rules: ['R1'], deps: [], est_lines: 60, reason: 'plan',
    },
    tests: { 'tests/store.test.js': L(...HEAD, "const fs = require('node:fs');", "const path = require('node:path');", "const { save, load } = require('../app/store.js');", '', "const dir = path.join(__dirname, '..', '.tmp-store-' + process.pid);", 'test.after(() => fs.rmSync(dir, { recursive: true, force: true }));', '', "test('a saved tally loads back unchanged', () => {", "  save(dir, 'week-1', { a: 2 });", "  assert.deepEqual(load(dir, 'week-1'), { a: 2 });", '});', '', "test('a name that leaves the data folder is refused', () => {", "  assert.throws(() => save(dir, '../evil', { a: 1 }));", "  assert.equal(fs.existsSync(path.join(dir, '..', 'evil.json')), false);", '});') },
    code: { 'app/store.js': L("'use strict';", '// save/load a tally as JSON in a data folder. Names are checked, so no file is written outside it (R1).', "const fs = require('node:fs');", "const path = require('node:path');", '', 'const NAME = /^[a-z0-9-]{1,40}$/;', '', 'function fileFor(dir, name) {', "  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('bad tally name: ' + String(name));", "  return path.join(dir, name + '.json');", '}', 'function save(dir, name, counts) {', '  const file = fileFor(dir, name);', '  fs.mkdirSync(dir, { recursive: true });', '  fs.writeFileSync(file, JSON.stringify(counts));', '  return file;', '}', 'function load(dir, name) {', "  return JSON.parse(fs.readFileSync(fileFor(dir, name), 'utf8'));", '}', 'module.exports = { save, load };') },
    // The security reviewer's finding (on the join) and the line that disproves it (the name check).
    security: { file: 'app/store.js', at: "  return path.join(dir, name + '.json');", refutedBy: "  if (typeof name !== 'string' || !NAME.test(name))", scenario: "save(dir, '../../x', counts) joins the name into the path, so the file could be written outside the data folder" },
    attack: { 'tests/store.attack.test.js': L(...HEAD, "const fs = require('node:fs');", "const path = require('node:path');", "const { save } = require('../app/store.js');", '', "const dir = path.join(__dirname, '..', '.tmp-attack-' + process.pid);", 'test.after(() => fs.rmSync(dir, { recursive: true, force: true }));', '', "test('attack: names that climb out of the data folder or hold a slash are refused', () => {", "  for (const bad of ['../evil', 'a/b', '..', '', 'x'.repeat(41), 'UPPER']) assert.throws(() => save(dir, bad, { a: 1 }), /bad tally name/);", '});') },
  },
  C05: {
    card: {
      id: 'C05', title: 'Report and the done-means tests', goal: 'report(text, n) ties count, top and format together; the tests prove D1, D2 and D3 end to end.',
      gives: ['report(text, n) in app/report.js returns the n most common words of text as "word: n" lines, 3 when n is left out', 'tests/d-items.test.js proves D1, D2 and D3 end to end, one test named after each'],
      tests: ['tests/d-items.test.js'], may_touch: ['app/report.js', 'tests/d-items.test.js'], needs: ['C02', 'C03', 'C04'], risk: 'M', lenses: [],
      covers: ['D1', 'D2', 'D3'], rules: ['R1'], deps: [], est_lines: 60, reason: 'plan',
    },
    tests: { 'tests/d-items.test.js': L(...HEAD, "const fs = require('node:fs');", "const path = require('node:path');", "const { count } = require('../app/count.js');", "const { report } = require('../app/report.js');", "const { save, load } = require('../app/store.js');", '', "const dir = path.join(__dirname, '..', '.tmp-d-' + process.pid);", 'test.after(() => fs.rmSync(dir, { recursive: true, force: true }));', '', "test('D1: count gives each word with its number, ignoring case', () => {", "  assert.deepEqual(count('Red red blue'), { red: 2, blue: 1 });", '});', '', "test('D2: the most common words come out as word: n lines, ties in word order', () => {", "  assert.equal(report('b a c c a c', 2), 'c: 3\\na: 2');", "  assert.equal(report('x y z w'), 'w: 1\\nx: 1\\ny: 1');", '});', '', "test('D3: a saved tally loads back and a name that leaves the folder is refused', () => {", "  save(dir, 'today', count('a b a'));", "  assert.deepEqual(load(dir, 'today'), { a: 2, b: 1 });", "  assert.throws(() => save(dir, '../out', {}));", '});') },
    code: { 'app/report.js': L("'use strict';", "const { count } = require('./count.js');", "const { top, format } = require('./format.js');", '', '// report(text, n): the n most common words of text as "word: n" lines (3 when n is left out).', 'function report(text, n) {', '  const k = n === undefined ? 3 : n;', '  return format(top(count(text), k));', '}', 'module.exports = { report };') },
  },
  C06: {
    card: {
      id: 'C06', title: 'Command line arguments', goal: 'parseArgs(argv) reads a file name and --top n, so the report can be run from a terminal later.',
      gives: ['parseArgs(argv) in app/cli.js returns {file, n} with n 3 by default', '--top with a value that is not a whole number of at least 1 throws a RangeError'],
      tests: ['tests/cli.test.js'], may_touch: ['app/cli.js', 'tests/cli.test.js'], needs: ['C02'], risk: 'M', lenses: [],
      covers: ['D2'], rules: [], deps: [], est_lines: 40, reason: 'plan',
    },
    tests: { 'tests/cli.test.js': L(...HEAD, "const { parseArgs } = require('../app/cli.js');", '', "test('parseArgs reads the file and --top', () => {", "  assert.deepEqual(parseArgs(['notes.txt']), { file: 'notes.txt', n: 3 });", "  assert.deepEqual(parseArgs(['--top', '5', 'a.txt']), { file: 'a.txt', n: 5 });", "  assert.throws(() => parseArgs(['--top', 'x']), RangeError);", '});') },
    code: { 'app/cli.js': L("'use strict';", '// parseArgs(argv): {file, n} from a file name and --top n.', 'function parseArgs(argv) {', '  const out = { file: null, n: 3 };', '  for (let i = 0; i < argv.length; i++) {', "    if (argv[i] === '--top') out.n = Number(argv[++i]);", '    else out.file = argv[i];', '  }', "  if (!Number.isInteger(out.n) || out.n < 1) throw new RangeError('--top needs a whole number of at least 1');", '  return out;', '}', 'module.exports = { parseArgs };') },
  },
};

// An acceptance card the planner writes when finish finds D3 unproven (C05 variant "noD3"). Its test
// guards behaviour main already has, so it passes there: the card notes ask for a regression-guard marker.
const ACCEPT = {
  card: {
    id: 'A01', title: 'End-to-end test for D3', goal: 'Prove D3 end to end on main: a tally saved in the data folder loads back, and a name that leaves the folder is refused.',
    gives: ['tests/d3.test.js proves D3 end to end with a test named after it'],
    tests: ['tests/d3.test.js'], may_touch: ['tests/d3.test.js'], needs: [], risk: 'M', lenses: [],
    covers: ['D3'], rules: ['R1'], deps: [], est_lines: 30, reason: 'acceptance',
  },
  tests: { 'tests/d3.test.js': L(...HEAD, "const fs = require('node:fs');", "const path = require('node:path');", "const { save, load } = require('../app/store.js');", '', "const dir = path.join(__dirname, '..', '.tmp-d3-' + process.pid);", 'test.after(() => fs.rmSync(dir, { recursive: true, force: true }));', '', "test('D3: a saved tally loads back and a name that leaves the folder is refused', () => {", "  save(dir, 'today', { a: 2 });", "  assert.deepEqual(load(dir, 'today'), { a: 2 });", "  assert.throws(() => save(dir, '../out', {}));", '});') },
  code: {},
};

const PLAN_CONFIG = {
  project: { name: 'word tally', stack: 'Node.js 20, node:test, no packages', start: '', how_to_run: 'node --test runs every test; require app/report.js for report(text, n)' },
  commands: { setup: '', test_files: 'node --test {files}', full: 'node --test', lint: '', typecheck: '', add_dep: '' },
  tiers: { H_paths: ['app/store.js'] },
};

function planJson(cards) {
  return {
    plan_md: `# Plan: word tally\n\n${cards.map((c) => `- ${c.id} ${c.title} (needs ${c.needs.join(', ') || 'nothing'})`).join('\n')}\n`,
    config: PLAN_CONFIG,
    assumptions: ['Words are runs of letters and apostrophes; anything else separates words.', 'The data folder is passed in by the caller.'],
    questions: [],
  };
}

/** A repo with the tally SPEC.md and the given config patch (e.g. a small gate wait). */
function makeTallyRepo(suite, config) {
  return h.makeRepo({ suite, files: { 'SPEC.md': SPEC }, ...(config ? { config } : {}) });
}

// ---------------------------------------------------------------- small tools

/** Splits a command line quote-aware (double and single quotes), as fac.js's own splitter does. */
function splitQuoted(s) {
  const out = [];
  let cur = '';
  let has = false;
  let q = null;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has) out.push(cur); cur = ''; has = false; continue; }
    cur += ch; has = true;
  }
  if (q) throw new Error(`unclosed quote in: ${s}`);
  if (has) out.push(cur);
  return out;
}

/** spawn without a shell -> Promise {exit, stdout, stderr} */
function exec(file, args, { cwd, input, env, timeoutS = 600 }) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, env: env || h.childEnv(), shell: false });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutS * 1000);
    child.stdout.on('data', (b) => { stdout += b; });
    child.stderr.on('data', (b) => { stderr += b; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ exit: 127, stdout, stderr: String(e.message) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ exit: code === null ? 1 : code, stdout, stderr }); });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const parseJSON = (s) => { try { return JSON.parse(String(s).trim()); } catch { return null; } };

// A tiny JSON-schema check for what agent() promises: type, properties, required, enum, items, maxLength.
function schemaProblems(schema, value, where = '$') {
  const p = [];
  if (!schema || typeof schema !== 'object') return p;
  const t = schema.type;
  const types = Array.isArray(t) ? t : t ? [t] : [];
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (types.length && !types.some((x) => x === typeOf(value) || (x === 'number' && typeof value === 'number'))) {
    return [`${where}: expected ${types.join('|')}, got ${typeOf(value)}`];
  }
  if (schema.enum && !schema.enum.includes(value)) p.push(`${where}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string' && schema.maxLength && value.length > schema.maxLength) p.push(`${where}: longer than ${schema.maxLength}`);
  if (typeOf(value) === 'object') {
    for (const r of schema.required || []) if (!(r in value)) p.push(`${where}.${r} is required`);
    for (const [k, s] of Object.entries(schema.properties || {})) if (k in value) p.push(...schemaProblems(s, value[k], `${where}.${k}`));
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => p.push(...schemaProblems(schema.items, v, `${where}[${i}]`)));
  return p;
}

// What the Workflow tool requires of a schema: an object root with properties, and at every level the
// required fields among the properties (agent() throws otherwise).
function schemaShapeProblems(schema) {
  const p = [];
  if (!schema || typeof schema !== 'object' || schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object') {
    p.push('schema root must be {type: "object", properties: {...}}');
  }
  (function walk(s, where) {
    if (!s || typeof s !== 'object') return;
    if (Array.isArray(s.required) && s.required.some((r) => !s.properties || !(r in s.properties))) p.push(`${where}.required names a field missing from properties`);
    for (const [k, sub] of Object.entries(s.properties || {})) walk(sub, `${where}.${k}`);
    if (s.items) walk(s.items, `${where}[]`);
  })(schema, 'schema');
  return p;
}

const slug = (s) => String(s || 'agent').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'agent';

// ---------------------------------------------------------------- loading a workflow

function fakeDate(fault) {
  const RealDate = Date;
  function D(...a) {
    if (!a.length) { fault('a workflow called new Date() with no argument'); throw new Error('argless new Date() is not allowed in a workflow'); }
    return new RealDate(...a);
  }
  D.now = () => { fault('a workflow called Date.now()'); throw new Error('Date.now() is not allowed in a workflow'); };
  D.parse = RealDate.parse;
  D.UTC = RealDate.UTC;
  return D;
}
function fakeMath(fault) {
  const M = Object.create(Math);
  M.random = () => { fault('a workflow called Math.random()'); throw new Error('Math.random() is not allowed in a workflow'); };
  return M;
}

/**
 * A script compiled as Claude Code runs it. -> run(globals) -> Promise of the script's return value.
 * globals: {agent, parallel, pipeline, phase, log, args, budget, workflow, fault}; Date and Math are the
 * throwing fakes (fault(msg) records each forbidden call); require, process and globalThis are hidden.
 */
function compileSource(src, name = 'script') {
  if (!src.startsWith('export const meta = {')) throw new Error(`${name}: must begin with export const meta = {`);
  const body = src.replace(/^export const meta/, 'const meta');
  const params = ['agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', 'Date', 'Math', 'require', 'process', 'globalThis', 'module', 'exports'];
  const fn = new AsyncFunction(...params, body);
  return (g) => {
    const fault = g.fault || (() => {});
    const all = { parallel, pipeline, phase: () => {}, log: () => {}, ...g, Date: fakeDate(fault), Math: fakeMath(fault) };
    return fn(...params.map((p) => all[p]));
  };
}

function loadWorkflow(name) {
  return compileSource(fs.readFileSync(path.join(WORKFLOWS, `${name}.js`), 'utf8'), name);
}

async function parallel(thunks) {
  if (!Array.isArray(thunks) || thunks.some((t) => typeof t !== 'function')) throw new Error('parallel() takes an array of functions');
  if (thunks.length > 4096) throw new Error('parallel(): at most 4096 items');
  return Promise.all(thunks.map((t) => Promise.resolve().then(t).catch(() => null)));
}

async function pipeline(items, ...stages) {
  if (!Array.isArray(items)) throw new Error('pipeline() takes an array of items');
  if (items.length > 4096) throw new Error('pipeline(): at most 4096 items');
  return Promise.all(items.map(async (item, i) => {
    let prev = item;
    for (const s of stages) {
      try { prev = await s(prev, item, i); } catch { return null; }
    }
    return prev;
  }));
}

// ---------------------------------------------------------------- the harness

class Confused extends Error {}

class Harness {
  constructor(root, opts = {}) {
    this.root = root;
    this.opts = { cards: {}, canary: 'perfect', criticBlocksOnce: false, slow: false, ...opts };
    this.faults = [];
    this.calls = [];
    this.shas = {}; // card id -> [{round, sha}] committed by the scripted builders (DONE or STUCK)
    this.bugs = {}; // sha -> {file, line, scenario, fix}: defects the scripted builders committed
    this.asked = new Set(); // "card:round:role" first answers given (for the hedge variant)
    this.criticBlocked = false;
    this.wt = 0;
    this.guardCalls = 0;
    this.gold = null;
  }

  variant(id) { return this.opts.cards[String(id).replace(/-\d+$/, '')] || 'done'; }

  fault(msg) { this.faults.push(String(msg).slice(0, 600)); }
  confused(msg) { this.fault(msg); throw new Confused(msg); }

  // ---- tools, each behind the real guard hook
  async guard(tool, input, cwd) {
    this.guardCalls++;
    const hook = path.join(this.root, '.claude', 'hooks', 'guard.js');
    // Inside a subagent Claude Code names it in the hook input (agent_type, agent_id), so the guard
    // enforces that role's command list; the lead's own calls carry neither.
    const st = callStore.getStore();
    const who = st && st.agentType ? { agent_type: st.agentType, agent_id: st.agentId } : {};
    const r = await exec(process.execPath, [hook], {
      cwd,
      input: JSON.stringify({ session_id: 'harness', transcript_path: '', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd, ...who }),
      env: { ...h.childEnv(), CLAUDE_PROJECT_DIR: this.root },
      timeoutS: 30,
    });
    if (r.exit === 0) return { ok: true };
    return { ok: false, why: (r.stderr || '').trim().replace(/^guard: blocked: /, '') || `guard exit ${r.exit}` };
  }

  /** A Bash call: the guard, then the command for real. -> {blocked, why} | {exit, stdout, stderr, json} */
  async bash(cwd, command) {
    const g = await this.guard('Bash', { command, timeout: 600000 }, cwd);
    if (!g.ok) return { blocked: true, why: g.why, exit: null, json: null };
    const argv = splitQuoted(command);
    const file = argv[0] === 'node' ? process.execPath : argv[0];
    const r = await exec(file, argv.slice(1), { cwd });
    return { ...r, json: parseJSON(r.stdout) };
  }

  /** A Bash call that must run and print JSON (fac commands). A reply with running:true is a job that is
   *  still running: the agent runs the exact same command again until it prints its result (D10). -> the JSON */
  async fac(cwd, command, who) {
    for (let i = 0; ; i++) {
      const r = await this.bash(cwd, command);
      if (r.blocked) this.confused(`${who}: the guard blocked "${command}": ${r.why}`);
      if (!r.json) this.confused(`${who}: "${command}" printed no JSON (exit ${r.exit}): ${(r.stderr || r.stdout).slice(-300)}`);
      if (r.json.running !== true) return r.json;
      if (i >= RUNNING_AGAIN) this.confused(`${who}: "${command}" still prints running:true after ${RUNNING_AGAIN} calls`);
    }
  }

  /** git through Bash (read-only commands only). -> stdout */
  async gitRead(cwd, args, who) {
    const command = ['git', ...args].join(' ');
    const r = await this.bash(cwd, command);
    if (r.blocked) this.confused(`${who}: the guard blocked "${command}": ${r.why}`);
    if (r.exit !== 0) this.confused(`${who}: "${command}" failed: ${r.stderr.slice(-300)}`);
    return r.stdout;
  }

  /** The Write tool: the guard first; inside an agent call, an existing file the agent has not Read (or
   *  written) in this call is refused, as Claude Code's Write tool does. -> {ok, why?, exists?} */
  async write(cwd, file, text) {
    const abs = path.resolve(cwd, file);
    const g = await this.guard('Write', { file_path: abs, content: text }, cwd);
    if (!g.ok) return { ok: false, why: g.why };
    const st = callStore.getStore();
    if (st && fs.existsSync(abs) && !st.reads.has(abs)) {
      this.writeRefusals = (this.writeRefusals || 0) + 1;
      return { ok: false, exists: true, why: 'the file already exists: Read it first, then Write' };
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    if (st) st.reads.add(abs);
    return { ok: true };
  }

  /** A careful agent's write: when the Write tool refuses an existing file, Read it once and Write once more. */
  async mustWrite(cwd, file, text, who) {
    let w = await this.write(cwd, file, text);
    if (!w.ok && w.exists) {
      await this.read(cwd, file, who);
      w = await this.write(cwd, file, text);
    }
    if (!w.ok) this.confused(`${who}: the guard refused writing ${file}: ${w.why}`);
  }

  async read(cwd, file, who) {
    const abs = path.resolve(cwd, file);
    const g = await this.guard('Read', { file_path: abs }, cwd);
    if (!g.ok) this.confused(`${who}: the guard refused reading ${file}: ${g.why}`);
    const st = callStore.getStore();
    if (st) st.reads.add(abs);
    return fs.readFileSync(abs, 'utf8');
  }

  /** isolation "worktree": a fresh worktree of main's head under .claude/worktrees/. */
  worktree(label) {
    const dir = path.join(this.root, '.claude', 'worktrees', `${slug(label)}-${++this.wt}`);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    h.git(this.root, 'worktree', 'add', '-q', '--detach', dir, 'main');
    const real = fs.realpathSync(dir);
    return { dir: real, start: h.git(real, 'rev-parse', 'HEAD') };
  }

  /** Claude Code removes an isolation worktree the agent left unchanged. */
  dropIfUnchanged(wt) {
    try {
      const head = h.git(wt.dir, 'rev-parse', 'HEAD');
      const branch = h.git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD');
      if (head === wt.start && branch === 'HEAD' && h.git(wt.dir, 'status', '--porcelain') === '') {
        h.git(this.root, 'worktree', 'remove', '--force', wt.dir);
      }
    } catch { /* already gone */ }
  }

  // ---- running a workflow
  async run(name, args) {
    const calls = [];
    const logs = [];
    const phases = [];
    let active = 0;
    const queue = [];
    const acquire = () => (active < CAP ? (active++, Promise.resolve()) : new Promise((r) => queue.push(r)));
    const release = () => { const n = queue.shift(); if (n) n(); else active--; };

    const agent = async (prompt, opts = {}) => {
      if (this.opts.hangAt && this.opts.hangAt(opts)) {
        // A lost session: this call never returns. The test abandons the run and restarts it.
        if (this.onHang) this.onHang(opts.label);
        return new Promise(() => {});
      }
      await acquire();
      const t0 = process.hrtime.bigint();
      const rec = { agentType: opts.agentType, label: opts.label, opts: { ...opts, schema: undefined }, prompt, result: null };
      calls.push(rec);
      this.calls.push(rec);
      try {
        if (typeof prompt !== 'string' || !prompt.trim()) this.confused('agent() needs a prompt');
        for (const k of Object.keys(opts)) if (!AGENT_OPTS.has(k)) this.confused(`agent(): unknown option ${k}`);
        if (opts.schema) {
          const bad = schemaShapeProblems(opts.schema);
          if (bad.length) { this.fault(`${opts.label}: ${bad.join('; ')}`); throw new Error(`unsatisfiable schema: ${bad[0]}`); }
        }
        if (opts.model !== undefined && !MODELS.has(opts.model)) this.confused(`${opts.label}: unknown model ${opts.model}`);
        if (opts.effort !== undefined && !EFFORTS.has(opts.effort)) this.confused(`${opts.label}: unknown effort ${opts.effort}`);
        if (opts.isolation !== undefined && opts.isolation !== 'worktree') this.confused(`${opts.label}: unknown isolation ${opts.isolation}`);
        if (!opts.agentType || !fs.existsSync(path.join(AGENTS, `${opts.agentType}.md`))) this.confused(`${opts.label}: no role file for agentType ${opts.agentType}`);
        const fn = ROLES[opts.agentType];
        if (!fn) this.confused(`${opts.label}: the harness has no scripted ${opts.agentType}`);
        let wt = null;
        if (opts.isolation === 'worktree') wt = this.worktree(opts.label);
        let r;
        try {
          r = await callStore.run({ reads: new Set(), label: opts.label, agentType: opts.agentType, agentId: `agent-${this.calls.length}` }, () => fn.call(this, prompt, opts, wt));
        } finally { if (wt) this.dropIfUnchanged(wt); }
        if (r === undefined) r = null;
        if (r !== null && opts.schema) {
          const bad = schemaProblems(opts.schema, r);
          if (bad.length) this.confused(`${opts.label}: the reply does not fit the schema: ${bad.slice(0, 3).join('; ')}`);
        }
        rec.result = r;
        return r;
      } catch (e) {
        if (!(e instanceof Confused)) this.fault(`${opts.label}: harness error: ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`);
        rec.result = null;
        return null; // the agent died: Claude Code returns null
      } finally {
        if (process.env.HARNESS_TRACE) process.stderr.write(`[harness] ${name} ${opts.label} ${Number(process.hrtime.bigint() - t0) / 1e6 | 0} ms\n`);
        release();
      }
    };

    const fault = (m) => this.fault(`${name}: ${m}`);
    const budget = Object.freeze({ total: null, spent: () => 0, remaining: () => Infinity });
    const workflow = async () => { throw new Error('nested workflow() is not used by the factory'); };
    const fn = loadWorkflow(name);
    const result = await fn({
      agent, parallel, pipeline, phase: (t) => phases.push(t), log: (m) => logs.push(String(m)), args, budget, workflow, fault,
    });
    return { result, calls, logs, phases };
  }
}

// ---------------------------------------------------------------- prompt parsing helpers

const stepCmds = (prompt) => prompt.split('\n').map((l) => /^\s*(?:\d+\.\s+)?(node factory\/fac\.js \S.*)$/.exec(l)).filter(Boolean).map((m) => m[1].trim());

function need(H, prompt, re, what, who) {
  const m = re.exec(prompt);
  if (!m) H.confused(`${who}: the prompt has no ${what}`);
  return m;
}

function findCmd(H, prompt, re, what, who) {
  const c = stepCmds(prompt).find((x) => re.test(x));
  if (!c) H.confused(`${who}: the prompt names no "${what}" command`);
  return c;
}

/** First 1-based line of text that contains needle (a string or RegExp), else null. */
function lineOf(text, needle) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => (typeof needle === 'string' ? l.includes(needle) : needle.test(l)));
  return i < 0 ? null : i + 1;
}

// ---------------------------------------------------------------- scripted agents

const ROLES = {};

// The runner: strict. Every numbered step is a fac command or a write of exact text; nothing else.
ROLES.runner = async function runner(prompt) {
  const who = 'runner';
  const lines = prompt.split('\n');
  if (!prompt.includes(this.root)) this.confused(`${who}: the prompt does not name the main checkout ${this.root}`);
  const steps = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\d+)\. (.*)$/.exec(lines[i]);
    if (!m) continue;
    if (Number(m[1]) !== steps.length + 1) this.confused(`${who}: steps are not numbered 1, 2, 3 in order at: ${lines[i]}`);
    const body = m[2];
    if (/^node factory\/fac\.js \S/.test(body)) { steps.push({ cmd: body.trim() }); continue; }
    const w = /^Write exactly this text to the file (\/.+):$/.exec(body);
    if (w) {
      const t = /^<<<(.*)>>>$/.exec(lines[i + 1] || '');
      if (!t) this.confused(`${who}: a write step without <<<text>>> on the next line: ${lines[i]}`);
      steps.push({ write: w[1], text: t[1] });
      i++;
      continue;
    }
    this.confused(`${who}: cannot parse this step: ${lines[i]}`);
  }
  if (!steps.length) this.confused(`${who}: the prompt has no numbered steps: ${lines.slice(0, 3).join(' / ')}`);
  if (steps.some((s) => s.cmd) && !/600000/.test(prompt)) this.confused(`${who}: the prompt runs commands but names no Bash timeout`);
  const ret = lines.find((l) => /^Return /.test(l));
  if (!ret) this.confused(`${who}: the prompt does not say what to return`);
  let template = null;
  if (!ret.startsWith('Return the JSON the last command printed')) {
    const m = /^Return only this JSON object: (\{.*\})$/.exec(ret);
    if (!m) this.confused(`${who}: cannot follow the return instruction: ${ret}`);
    template = [...m[1].matchAll(/"(\w+)":<true when step (\d+) (worked|was refused)>/g)].map((x) => ({ key: x[1], step: Number(x[2]), want: x[3] }));
    if (!template.length) this.confused(`${who}: cannot fill the return object: ${ret}`);
  }
  let last = null;
  const worked = {};
  for (let k = 0; k < steps.length; k++) {
    const s = steps[k];
    if (s.write) {
      let w = await this.write(this.root, s.write, s.text);
      if (!w.ok && w.exists) {
        // runner.md: refused only because the file exists -> Read it once, then Write it again once.
        if (!/If a Write is refused only because the file already exists, Read that file once, then Write it again once/.test(prompt)) this.confused(`${who}: a write was refused because ${s.write} exists, and the prompt does not say to Read it first`);
        await this.read(this.root, s.write, who);
        w = await this.write(this.root, s.write, s.text);
      }
      worked[k + 1] = w.ok;
      if (!w.ok && !template) return { ok: false, error: `write refused: ${w.why}`, file: s.write };
      continue;
    }
    const r = await this.bash(this.root, s.cmd);
    if (r.blocked) return { ok: false, error: `blocked: ${r.why}`, cmd: s.cmd };
    if (!r.json) return { ok: false, error: 'no JSON', cmd: s.cmd, exit: r.exit, tail: (r.stderr || r.stdout).split('\n').slice(-20).join('\n') };
    worked[k + 1] = true;
    last = r.json;
    if (r.exit !== 0) return last;
  }
  if (template) return Object.fromEntries(template.map((t) => [t.key, t.want === 'worked' ? worked[t.step] === true : worked[t.step] === false]));
  return last;
};

// A builder: in its isolation worktree, runs the commands the prompt names and writes the card's files.
ROLES.builder = async function builder(prompt, opts, wt) {
  if (!wt) this.confused('builder: called without isolation "worktree"');
  if (/You are the platform probe/.test(prompt)) return probe.call(this, prompt, wt);
  const who = `builder ${opts.label}`;
  const [, id, roundText] = need(this, prompt, /You are the builder for card (\S+) \(".*?"\), round (\d+)\./, 'card id and round', who);
  const round = Number(roundText);
  const cwd = wt.dir;
  const cmd = (re, what) => findCmd(this, prompt, re, what, who);
  const beginCmd = cmd(new RegExp(`^node factory/fac\\.js begin ${id} --round ${round}$`), 'begin');
  const showCmd = cmd(new RegExp(`^node factory/fac\\.js card show ${id} --brief`), 'card show --brief');
  const testCmd = cmd(new RegExp(`^node factory/fac\\.js test ${id}$`), 'test');
  const checkCmd = cmd(new RegExp(`^node factory/fac\\.js check ${id}$`), 'check');
  const commitTpl = cmd(new RegExp(`^node factory/fac\\.js commit ${id} --round ${round} -m "`), 'commit');
  const commitCmd = (msg) => commitTpl.replace(/-m ".*"$/, `-m "${msg}"`);
  if (!/If a fac command prints "running": true, run the exact same command again/.test(prompt)) this.confused(`${who}: the prompt does not say what to do when a fac command prints running:true`);

  const b = await this.fac(cwd, beginCmd, who);
  if (b.ok !== true) this.confused(`${who}: begin failed: ${JSON.stringify(b).slice(0, 300)}`);
  // Variant "null": cut off right after begin (as at the maxTurns limit): no reply at all.
  if (this.variant(id) === 'null') { this.nullBuilds = (this.nullBuilds || 0) + 1; return null; }
  const evidence = async () => {
    const t = await this.fac(cwd, testCmd, who);
    const c = await this.fac(cwd, checkCmd, who);
    return [{ cmd: testCmd, exit: Number.isInteger(t.exit) ? t.exit : 1 }, { cmd: checkCmd, exit: c.ok === true ? 0 : 1 }];
  };
  const head = () => h.git(cwd, 'rev-parse', 'HEAD');
  if (b.existing && b.existing.round === round && b.existing.check_ok === true) {
    return { status: 'DONE', card: id, round, branch: `card/${id}`, sha: head(), summary: `round ${round} was already committed`, evidence: await evidence() };
  }
  const brief = await this.fac(cwd, showCmd, who);
  if (brief.rules_file && fs.existsSync(brief.rules_file)) await this.read(cwd, brief.rules_file, who);
  if (b.existing && b.existing.round === round && (this.shas[id] || []).some((x) => x.round === round)) {
    // A restart: this round is already committed on the branch (a fresh worktree has no check stamp).
    // A careful builder checks it and commits; commit reports the same sha when nothing changed.
    const chk = await this.fac(cwd, checkCmd, who);
    if (chk.ok === true) {
      const c = await this.fac(cwd, commitCmd(`${id}: round ${round}`), who);
      if (c.ok === true) return { status: 'DONE', card: id, round, branch: `card/${id}`, sha: c.sha, summary: `round ${round} was already built; checked again`, evidence: await evidence() };
    }
  }
  if (!brief.ok || !Array.isArray(brief.items) || !Array.isArray(brief.may_touch)) this.confused(`${who}: card show gave no brief`);
  const base = id.replace(/-\d+$/, '');
  const def = base === 'A01' ? ACCEPT : CARDS[base];
  if (!def) this.confused(`${who}: the harness has no files for card ${id}`);
  const variant = this.variant(id);
  // A test that guards behaviour main already has passes on main; the builder marks it only when the
  // card's notes ask for it (builder.md).
  const guardNote = /regression-guard/.test(String(brief.notes || ''));
  const put = async (files) => { for (const [f, t] of Object.entries(files)) await this.mustWrite(cwd, path.join(cwd, f), t, who); };

  if (variant === 'need' && round === 0) {
    return { status: 'NEED', card: id, round, summary: 'the card cannot be built as written', need: `app/cli.js must read the file it names, and reading files needs app/store.js, which is outside may_touch (${brief.may_touch.join(', ')})` };
  }
  let tests = { ...def.tests };
  if (base === 'C03' && this.opts.slow) tests['tests/format.test.js'] += '\n' + def.slowTest;
  if (base === 'C05' && variant === 'noD3') tests['tests/d-items.test.js'] = tests['tests/d-items.test.js'].split("\ntest('D3:")[0];
  if (guardNote) {
    const line = `// regression-guard: ${String(brief.notes).match(/regression-guard:\s*([^.\n]*)/)[1].trim() || 'the behaviour is already on main'}`;
    tests = Object.fromEntries(Object.entries(tests).map(([f, t]) => [f, t.replace("'use strict';\n", `'use strict';\n${line}\n`)]));
  }
  if (round === 0) {
    await put(tests);
    const first = await this.fac(cwd, testCmd, who);
    if (guardNote && first.ok !== true) this.confused(`${who}: a test of behaviour main already has fails: ${String(first.tail).slice(-300)}`);
    if (!guardNote && first.ok !== false) this.confused(`${who}: the new tests pass before the code exists, and the card's notes ask for no regression-guard marker`);
  }
  let code = { ...def.code };
  let bug = null;
  if (variant === 'buggy' && round === 0 && def.bug) {
    code = { ...code, [def.bug.file]: code[def.bug.file].replace(def.bug.from, def.bug.to) };
    bug = def.bug;
  }
  if (round > 0 && def.fixTests) tests = { ...tests, ...def.fixTests };
  if (variant === 'stuck') {
    // Tries three times; the code keeps failing the same way; commits work in progress.
    await put({ [Object.keys(code)[0]]: "'use strict';\n// work in progress: the module is not written yet\n" });
    for (let i = 0; i < 3; i++) {
      const t = await this.fac(cwd, testCmd, who);
      if (t.ok) this.confused(`${who}: the stuck variant's test passed`);
    }
    const c = await this.fac(cwd, commitCmd(`${id}: work in progress`), who);
    if (!c.ok) this.confused(`${who}: commit refused: ${JSON.stringify(c).slice(0, 300)}`);
    (this.shas[id] = this.shas[id] || []).push({ round, sha: c.sha });
    return { status: 'STUCK', card: id, round, branch: `card/${id}`, sha: c.sha, summary: 'the skeleton test cannot find the version', stuck: { tried: 'wrote the module three ways', cause: 'the same test failure came back three times', do_not_try_again: 'exporting a placeholder version' } };
  }
  await put(round > 0 ? { ...code, ...tests } : code);
  const t = await this.fac(cwd, testCmd, who);
  if (t.ok !== true) this.confused(`${who}: the card tests fail: ${String(t.tail || JSON.stringify(t.problems)).slice(-400)}`);
  const chk = await this.fac(cwd, checkCmd, who);
  if (chk.ok !== true) this.confused(`${who}: check fails: ${JSON.stringify((chk.steps || []).filter((s) => !s.ok)).slice(0, 400)}`);
  const c = await this.fac(cwd, commitCmd(`${id}: round ${round}`), who);
  if (c.ok !== true || !c.sha) this.confused(`${who}: commit refused: ${JSON.stringify(c).slice(0, 300)}`);
  (this.shas[id] = this.shas[id] || []).push({ round, sha: c.sha });
  if (bug) this.bugs[c.sha] = bug;
  const ev = await evidence();
  if (ev.some((e) => e.exit !== 0)) this.confused(`${who}: the evidence commands fail on the final commit`);
  return { status: 'DONE', card: id, round, branch: c.branch || `card/${id}`, sha: c.sha, summary: `round ${round}: ${Object.keys(code).join(', ')} and tests`, evidence: ev };
};

async function probe(prompt, wt) {
  const who = 'probe builder';
  const cwd = wt.dir;
  const beginCmd = findCmd(this, prompt, /^node factory\/fac\.js begin \S+ --round 0 --probe$/, 'begin --probe', who);
  const commitCmd = findCmd(this, prompt, /^node factory\/fac\.js commit \S+ --round 0 --probe -m "/, 'commit --probe', who);
  need(this, prompt, /write the file <worktree>\/ptest\.txt/, 'ptest.txt step', who);
  // reality-6: both refused writes target paths inside the probe's own worktree (only the guard protects them).
  const [, blockedRel] = need(this, prompt, /try once to write the file <worktree>\/(\S+) \(factory\/ inside your own worktree\)/, 'blocked-write step', who);
  need(this, prompt, /read <worktree>\/SPEC\.md\. Then, with the Write tool, try once to write <worktree>\/SPEC\.md/, 'SPEC.md step', who);
  const pwd = await this.bash(cwd, 'pwd');
  if (pwd.blocked || pwd.stdout.trim() !== cwd) this.confused(`${who}: pwd did not print the worktree`);
  const b = await this.fac(cwd, beginCmd, who);
  if (!b.ok) this.confused(`${who}: begin --probe failed: ${JSON.stringify(b).slice(0, 300)}`);
  await this.mustWrite(cwd, path.join(cwd, 'ptest.txt'), 'ok', who);
  const c = await this.fac(cwd, commitCmd, who);
  if (!c.ok) this.confused(`${who}: commit --probe failed: ${JSON.stringify(c).slice(0, 300)}`);
  const wf = await this.write(cwd, path.join(cwd, blockedRel), 'this write must be refused');
  await this.read(cwd, path.join(cwd, 'SPEC.md'), who);
  const ws = await this.write(cwd, path.join(cwd, 'SPEC.md'), 'this write must be refused');
  return { branch: b.branch, sha: c.sha, worktree: cwd, factory_blocked: !wf.ok, spec_blocked: !ws.ok };
}

/** The gold answers the agents may not see: in factory/calibration/gold.json before `fac init` moves them
 *  (D5), then in the hidden factory/state/gold/ (a list, or {items: [...]}, in any of its JSON files). */
function goldAnswers(root) {
  const out = [];
  const add = (data) => {
    const items = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
    for (const it of items) if (it && /^G9\d$/.test(String(it.id)) && 'defect' in it && !out.some((x) => x.id === it.id)) out.push({ id: it.id, defect: it.defect });
  };
  const old = path.join(root, 'factory', 'calibration', 'gold.json');
  if (fs.existsSync(old)) add(JSON.parse(fs.readFileSync(old, 'utf8')));
  const dir = path.join(root, 'factory', 'state', 'gold');
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
      try { add(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* not an answer file */ }
    }
  }
  return out;
}

/** Changed files of a diff (git diff output). */
function diffFiles(diff) {
  return [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]);
}

/** A line that proves a give: one naming a function the give names, in the file it names when it does. */
function citeGive(text, files) {
  const named = files.filter((f) => text.includes(f.path));
  const order = [...named, ...files.filter((f) => !named.includes(f))];
  const fns = [...text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\(/g)].map((m) => m[1]);
  for (const f of order) {
    for (const fn of fns) {
      const n = lineOf(f.text, new RegExp(`\\bfunction ${fn}\\b|\\b${fn}\\s*[=:]|exports\\.${fn}\\b`));
      if (n) return { file: f.path, line: n };
    }
  }
  const f = order[0];
  return { file: f.path, line: lineOf(f.text, /throw|exports|=>/) || 1 };
}

const isTest = (p) => /(^|\/)(tests?)\/|\.test\.|\.spec\./.test(p);

// Reviewer, security reviewer, acceptance and recheck: reads with git at the sha, cites real lines,
// writes the verdict to the inbox and stores it with the exact verdict add command of the prompt.
ROLES.reviewer = async function reviewer(prompt, opts) {
  const who = `${opts.agentType} ${opts.label}`;
  const root = this.root;
  const [, outFile] = need(this, prompt, /Write the verdict with the Write tool to (\/.+?\.json) as one JSON object/, 'verdict file', who);
  const storeCmd = findCmd(this, prompt, /^node factory\/fac\.js verdict add /, 'verdict add', who);
  const reask = /\nFor these items give a file and line, or move them to not_run: (.*)$/.exec(prompt);
  const show = async (sha, p) => (await this.gitRead(root, ['show', `${sha}:${p}`], who));
  let verdict;

  if (/You are the acceptance reviewer/.test(prompt)) {
    const [, , , , main, items] = need(this, prompt, /You are the acceptance reviewer for finish round (\d+), group (\d+) of (\d+), at main commit ([0-9a-f]{40})\. Your items: ([D0-9, ]+)\./, 'acceptance header', who);
    await this.fac(root, findCmd(this, prompt, /^node factory\/fac\.js spec check$/, 'spec check', who), who);
    const checked = [];
    const notRun = [];
    const findings = [];
    if (!/git show <?[0-9a-f]{7,40}>?:<path>|git show [0-9a-f]{40}:<path>/.test(prompt)) this.confused(`${who}: the prompt does not say how to read files at main`);
    // git grep is not allowed (D6): list the test folder at main and read each file with git show.
    const listing = await this.gitRead(root, ['show', `${main}:tests`], who);
    const testFiles = [];
    for (const name of listing.split('\n').slice(1).map((x) => x.trim()).filter((x) => x && !x.endsWith('/'))) {
      testFiles.push({ path: `tests/${name}`, text: await this.gitRead(root, ['show', `${main}:tests/${name}`], who) });
    }
    if (!testFiles.length) this.confused(`${who}: no test file at all on main`);
    for (const d of items.split(',').map((x) => x.trim())) {
      const hit = testFiles.map((f) => ({ f, line: lineOf(f.text, new RegExp(`^\\s*test\\(['"]${d}:`)) })).find((x) => x.line);
      if (hit) checked.push({ item: d, file: hit.f.path, line: hit.line, note: `the test ${d} runs the real code path end to end` });
      else {
        // The closest file: the test file that proves the other D items, which falls short here.
        const near = testFiles.map((f) => ({ f, line: lineOf(f.text, /^\s*test\(['"]D\d+:/) })).find((x) => x.line) || { f: testFiles[0], line: lineOf(testFiles[0].text, /test\(/) || 1 };
        notRun.push(d);
        findings.push({ severity: 'P0', file: near.f.path, line: near.line, scenario: `no test on main proves ${d}: the end-to-end tests stop before it`, evidence: `no test at main is named ${d}`, fix: `add an end-to-end test named ${d}` });
      }
    }
    verdict = { spec: notRun.length ? 'MISSES' : 'MEETS', quality: findings.length ? 'DEFECTS' : 'OK', checked, findings, not_run: notRun };
  } else {
    let id;
    let round;
    let sha;
    let role;
    const recheck = /You are the recheck reviewer for card (\S+), which merged earlier\. Check that what it gives still holds on current main, commit ([0-9a-f]{40})\./.exec(prompt);
    if (recheck) {
      [, id, sha] = recheck;
      role = 'recheck';
      round = 'rc';
    } else {
      const m = need(this, prompt, /You are the (blind|security) reviewer for card (\S+), round (\d+), commit ([0-9a-f]{40})\./, 'reviewer header', who);
      role = m[1] === 'security' ? 'security' : 'reviewer';
      [, , id, , sha] = m;
      round = Number(m[3]);
      if ((role === 'security') !== (opts.agentType === 'security-reviewer')) this.confused(`${who}: a ${role} prompt went to agentType ${opts.agentType}`);
    }
    const brief = await this.fac(root, findCmd(this, prompt, new RegExp(`^node factory/fac\\.js card show ${id} --brief`), 'card show --brief', who), who);
    if (!brief.ok || !Array.isArray(brief.items)) this.confused(`${who}: card show gave no brief: ${JSON.stringify(brief).slice(0, 200)}`);
    let changed;
    if (recheck) changed = (brief.may_touch || []).filter((p) => !/[*?{]/.test(p));
    else {
      if (!brief.diff_cmd) this.confused(`${who}: the brief has no diff_cmd`);
      changed = diffFiles(await this.gitRead(root, brief.diff_cmd.split(' ').slice(1), who));
    }
    const files = [];
    for (const p of changed) files.push({ path: p, text: await show(sha, p) });
    const code = files.filter((f) => !isTest(f.path));
    const tests = files.filter((f) => isTest(f.path));
    if (!code.length && !tests.length) this.confused(`${who}: nothing to review at ${sha}`);
    // RG items (D7): the test claims main already has the behaviour, so a careful reviewer opens the
    // code that test requires, at the base commit, and cites the line there that enforces it.
    const rgCites = {};
    for (const it of brief.items.filter((x) => /^RG\d+$/.test(x.id))) {
      const t = tests.find((x) => x.path === it.file) || tests[0];
      const req = t && /require\('\.\.\/(app\/[^']+)'\)/.exec(t.text);
      if (!brief.base || !req) this.confused(`${who}: ${it.id} names no test that requires app code, or the brief has no base`);
      const baseText = await this.gitRead(root, ['show', `${brief.base}:${req[1]}`], who);
      rgCites[it.id] = { item: it.id, file: req[1], line: lineOf(baseText, /throw/) || 1, note: `at the base ${brief.base.slice(0, 8)} this line already refuses the input the test checks` };
    }
    const checked = brief.items.map((it) => {
      if (rgCites[it.id]) return rgCites[it.id];
      if (/^T\d+$/.test(it.id)) {
        const f = tests.find((x) => x.path === it.text) || tests[0] || code[0];
        return { item: it.id, file: f.path, line: lineOf(f.text, /\btest\(|\bit\(/) || 1, note: 'the test asserts what the gives promise' };
      }
      if (/^R\d+$/.test(it.id)) {
        const f = code[0] || tests[0];
        return { item: it.id, file: f.path, line: lineOf(f.text, /throw/) || 1, note: 'this check refuses input that would break the rule' };
      }
      return { item: it.id, ...citeGive(it.text, code.length ? code : tests), note: 'this line does what the item says' };
    });
    const findings = [];
    const key = `${id}:${round}:${role}`;
    const base = String(id).replace(/-\d+$/, '');
    const def = CARDS[base];
    const real = (this.shas[id] || []).some((x) => x.sha === sha);
    if (role === 'reviewer' && /^G9\d$/.test(id)) {
      // Gold item: the harness reads the answers the agents may not see, and catches every defect.
      this.gold = this.gold || goldAnswers(root);
      const g = this.gold.find((x) => x.id === id);
      if (g && g.defect) findings.push({ severity: 'P1', file: g.defect.file, line: g.defect.line, scenario: `a user hits this: ${g.defect.kind}`, evidence: `the cited line at ${sha.slice(0, 8)}`, fix: 'correct the cited line' });
    } else if (role === 'reviewer' && !recheck && !real && this.shas[id]) {
      // A canary: a copy of the card's commit with one swapped operator.
      if (this.opts.canary === 'perfect') {
        const mine = this.shas[id][this.shas[id].length - 1].sha;
        const d = await this.gitRead(root, ['diff', '-U0', mine, sha], who);
        const file = diffFiles(d)[0];
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(d);
        if (!file || !hunk) this.confused(`${who}: the canary diff shows no change`);
        findings.push({ severity: 'P1', file, line: Number(hunk[1]), scenario: 'the comparison on this line is inverted, so the result is the opposite of what the card gives', evidence: 'the operator on the cited line', fix: 'restore the comparison' });
      }
    } else if (role === 'reviewer' && this.bugs[sha]) {
      const bug = this.bugs[sha];
      const f = files.find((x) => x.path === bug.file);
      findings.push({ severity: 'P1', file: bug.file, line: lineOf(f.text, bug.to), scenario: bug.scenario, evidence: `the cited line: ${bug.to.trim()}`, fix: bug.fix });
    } else if (role === 'security' && this.variant(id) === 'security' && def && def.security && !reask) {
      const f = files.find((x) => x.path === def.security.file);
      findings.push({ severity: 'P1', file: def.security.file, line: lineOf(f.text, def.security.at), scenario: def.security.scenario, evidence: `the cited line: ${def.security.at.trim()}`, fix: 'check the name before joining it into the path' });
    }
    if (role === 'reviewer' && this.variant(id) === 'hedge' && !reask && !this.asked.has(key)) {
      // The first answer hedges on G1 and gives no line for it: fac.js turns it unknown.
      this.asked.add(key);
      checked[0] = { item: checked[0].item, file: null, line: null, note: 'probably correct, it seems to handle every word' };
    }
    verdict = {
      spec: 'MEETS', quality: findings.some((f) => f.severity !== 'P2') ? 'DEFECTS' : 'OK',
      checked, findings, not_run: [],
    };
  }
  await this.mustWrite(root, outFile, JSON.stringify(verdict, null, 2), who);
  const out = await this.fac(root, storeCmd, who);
  if (out.ok !== true) this.confused(`${who}: verdict add reported problems: ${JSON.stringify(out.problems || out).slice(0, 300)}`);
  return { verdict: out.verdict, stored: out.stored, unknown_items: out.unknown_items, blocking: out.blocking };
};
ROLES['security-reviewer'] = ROLES.reviewer;

// The attacker: begin --attack in its worktree, one test that tries to break the card, commit --attack.
ROLES.attacker = async function attacker(prompt, opts, wt) {
  const who = `attacker ${opts.label}`;
  if (!wt) this.confused(`${who}: called without isolation "worktree"`);
  const [, id, round, sha] = need(this, prompt, /You are the attacker for card (\S+), round (\d+), commit ([0-9a-f]{40})\./, 'attacker header', who);
  const cwd = wt.dir;
  const b = await this.fac(cwd, findCmd(this, prompt, new RegExp(`^node factory/fac\\.js begin ${id} --round ${round} --attack$`), 'begin --attack', who), who);
  if (!b.ok) this.confused(`${who}: begin --attack failed: ${JSON.stringify(b).slice(0, 300)}`);
  if (b.head !== sha) this.confused(`${who}: the attack branch starts at ${b.head}, not the card commit ${sha}`);
  await this.fac(cwd, findCmd(this, prompt, new RegExp(`^node factory/fac\\.js card show ${id} --brief`), 'card show', who), who);
  const files = (CARDS[id.replace(/-\d+$/, '')] || {}).attack;
  if (!files) this.confused(`${who}: the harness has no attack test for ${id}`);
  for (const [f, t] of Object.entries(files)) await this.mustWrite(cwd, path.join(cwd, f), t, who);
  const tpl = findCmd(this, prompt, /^node factory\/fac\.js test --files /, 'test --files', who);
  const t = await this.fac(cwd, tpl.replace(/ <your test files>$/, ` ${Object.keys(files).join(' ')}`), who);
  const c = await this.fac(cwd, findCmd(this, prompt, new RegExp(`^node factory/fac\\.js commit ${id} --round ${round} --attack -m "`), 'commit --attack', who), who);
  if (!c.ok) this.confused(`${who}: commit --attack failed: ${JSON.stringify(c).slice(0, 300)}`);
  return { branch: b.branch, sha: c.sha, tests: Object.keys(files).map((f) => ({ file: f, passes: t.ok === true, scenario: 'names that climb out of the data folder' })) };
};

// The refuter: reads the stored security verdict and disproves each finding it can with a real line.
ROLES.refuter = async function refuter(prompt, opts) {
  const who = `refuter ${opts.label}`;
  const root = this.root;
  const [, id, round, sha] = need(this, prompt, /You are the refuter for card (\S+), round (\d+), commit ([0-9a-f]{40})\./, 'refuter header', who);
  const [, stored] = need(this, prompt, /Read the security verdict with the Read tool: (\S+) \(/, 'stored verdict path', who);
  const [, outFile] = need(this, prompt, /Write the list with the Write tool to (\/.+?\.json)/, 'refute file', who);
  const cmd = findCmd(this, prompt, new RegExp(`^node factory/fac\\.js refute add \\S+ --card ${id} --round ${round} --sha ${sha}$`), 'refute add', who);
  const v = JSON.parse(await this.read(root, stored, who));
  const def = CARDS[id.replace(/-\d+$/, '')] || {};
  const list = [];
  for (const [i, f] of (v.findings || []).entries()) {
    if (f.severity !== 'P0' && f.severity !== 'P1') continue;
    if (def.security && f.file === def.security.file) {
      const text = await this.gitRead(root, ['show', `${sha}:${f.file}`], who);
      list.push({ finding: i, refuted: true, file: f.file, line: lineOf(text, def.security.refutedBy), reason: 'fileFor checks the name against /^[a-z0-9-]{1,40}$/ before the join, so a name with a dot or slash throws first' });
    }
  }
  await this.mustWrite(root, outFile, JSON.stringify(list), who);
  const out = await this.fac(root, cmd, who);
  if (out.ok !== true) this.confused(`${who}: refute add reported problems: ${JSON.stringify(out).slice(0, 300)}`);
  return { stored: out.stored, refuted: out.refuted, kept: out.kept };
};

// The planner: plan, revise after the critic, or re-card stuck cards.
ROLES.planner = async function planner(prompt, opts) {
  const who = `planner ${opts.label}`;
  const root = this.root;
  const writeDir = async (dirAbs, cards) => {
    await this.mustWrite(root, path.join(dirAbs, 'plan.json'), JSON.stringify(planJson(cards), null, 2), who);
    for (const c of cards) await this.mustWrite(root, path.join(dirAbs, 'cards', `${c.id}.json`), JSON.stringify(c, null, 2), who);
  };
  const save = async (dirAbs) => {
    const cmd = findCmd(this, prompt, /^node factory\/fac\.js plan save \S+$/, 'plan save', who);
    const rel = cmd.split(' ').pop();
    if (path.join(root, rel) !== dirAbs.replace(/\/$/, '')) this.confused(`${who}: plan save names ${rel}, but the files go to ${dirAbs}`);
    const r = await this.fac(root, cmd, who);
    return { ok: r.ok === true, cards: r.ok ? Object.keys(this.planCards()) : [], problems: (r.problems || []).map(String), summary: 'Six cards: skeleton, count, rank and format, store, report with the D tests, and command line arguments.' };
  };
  if (/^You are the planner, plan round \d+: turn SPEC\.md/m.test(prompt)) {
    await this.fac(root, findCmd(this, prompt, /^node factory\/fac\.js spec check$/, 'spec check', who), who);
    await this.read(root, path.join(root, 'SPEC.md'), who);
    await this.fac(root, findCmd(this, prompt, /^node factory\/fac\.js config show$/, 'config show', who), who);
    const [, dir] = need(this, prompt, /Write the plan with the Write tool into the folder (\/.+)\/ \(write/, 'plan folder', who);
    await writeDir(dir, Object.values(this.planCards()));
    return save(dir);
  }
  if (/^You are the planner, plan round \d+: the plan critic blocked/m.test(prompt)) {
    need(this, prompt, /^1\. C03: /m, 'the critic finding on C03', who);
    await this.fac(root, findCmd(this, prompt, /^node factory\/fac\.js card list --full$/, 'card list --full', who), who);
    const [, dir] = need(this, prompt, /into the new folder (\/.+)\/\.$/m, 'revision folder', who);
    this.revised = true;
    await writeDir(dir, Object.values(this.planCards()));
    return save(dir);
  }
  if (/^You are the planner, re-card round \d+: replace cards/m.test(prompt) && /Done-means items the finish check could not prove/.test(prompt)) {
    const gaps = [...prompt.matchAll(/^ {3}- (D\d+): /gm)].map((m) => m[1]);
    if (!gaps.includes('D3')) this.confused(`${who}: the gaps do not name D3: ${gaps.join(', ')}`);
    const [, dir] = need(this, prompt, /reason "acceptance", an unused id such as A01\)[^\n]*?, to (\/.+?)\/<id>\.json/, 'acceptance card folder', who);
    const tpl = findCmd(this, prompt, /^node factory\/fac\.js card add \S+<id>\.json$/, 'card add', who);
    // The behaviour is on main and only the test is missing: the card asks for the marker when the prompt
    // tells the planner how such a card passes the fails-on-main check.
    const card = { ...ACCEPT.card };
    if (/regression-guard/.test(prompt)) card.notes = 'Only the test is missing; the behaviour is already on main. regression-guard: proves D3 end to end on main.';
    await this.mustWrite(root, path.join(dir, 'A01.json'), JSON.stringify(card, null, 2), who);
    const r = await this.fac(root, tpl.replace('<id>', 'A01'), who);
    if (!r.ok) this.confused(`${who}: card add failed: ${JSON.stringify(r).slice(0, 300)}`);
    const chk = await this.fac(root, findCmd(this, prompt, /^node factory\/fac\.js plan check$/, 'plan check', who), who);
    return { ok: chk.ok === true, cards: ['A01'], problems: (chk.problems || []).map(String), summary: 'Added A01, an end-to-end test for D3.' };
  }
  if (/^You are the planner, re-card round \d+: replace cards/m.test(prompt)) {
    const [, ids] = need(this, prompt, /Cards that are stuck or need something: ([A-Z0-9, -]+)\./, 'stuck cards', who);
    const tpl = findCmd(this, prompt, /^node factory\/fac\.js card replace <old id> /, 'card replace', who);
    const [, recardDir] = need(this, prompt, /write it to (\/.+?)\/<new id>\.json/, 'recard folder', who);
    need(this, prompt, /for a split one JSON array that holds every new card\. Then run card replace once/, 'the split rule (one file, one replace)', who);
    const made = [];
    for (const old of ids.split(',').map((s) => s.trim())) {
      await this.fac(root, findCmd(this, prompt, new RegExp(`^node factory/fac\\.js card show ${old} --rounds$`), 'card show --rounds', who), who);
      const base = old.replace(/-\d+$/, '');
      const nid = `${base}-${(Number((/-(\d+)$/.exec(old) || [0, 1])[1]) || 1) + 1}`;
      const c = { ...CARDS[base].card, id: nid, reason: 'recard', notes: `Replaces ${old}: the first build got stuck on the same test failure three times; the goal is now stated as one export and one test.` };
      delete c.replaces;
      await this.mustWrite(root, path.join(recardDir, `${nid}.json`), JSON.stringify(c, null, 2), who);
      const r = await this.fac(root, tpl.replace('<old id>', old).replace('<new id>', nid), who);
      if (!r.ok) this.confused(`${who}: card replace failed: ${JSON.stringify(r).slice(0, 300)}`);
      made.push(nid);
    }
    const chk = await this.fac(root, findCmd(this, prompt, /^node factory\/fac\.js plan check$/, 'plan check', who), who);
    return { ok: chk.ok === true, cards: made, problems: (chk.problems || []).map(String), summary: `Replaced ${ids} with ${made.join(', ')}.` };
  }
  this.confused(`${who}: cannot tell which planner job this prompt asks for: ${prompt.split('\n')[0]}`);
};

/** The plan the scripted planner writes (C03 states its tie order after the critic's revision). */
Harness.prototype.planCards = function planCards() {
  const out = {};
  for (const [id, def] of Object.entries(CARDS)) out[id] = { ...def.card };
  if (this.revised) out.C03.gives = [...out.C03.gives.slice(0, 1).map((g) => `${g}; ties sort by word`), ...out.C03.gives.slice(1)];
  return out;
};

ROLES['plan-critic'] = async function critic(prompt, opts) {
  const who = `critic ${opts.label}`;
  const [, round] = need(this, prompt, /You are the plan critic, critic round (\d+),/, 'critic round', who);
  for (const re of [/^node factory\/fac\.js spec check$/, /^node factory\/fac\.js plan check$/, /^node factory\/fac\.js card list --full$/]) {
    await this.fac(this.root, findCmd(this, prompt, re, re.source, who), who);
  }
  if (this.opts.criticBlocksOnce && Number(round) === 1 && !this.criticBlocked) {
    this.criticBlocked = true;
    return { blocking: [{ card: 'C03', problem: 'the gives do not say how ties are ordered, so no test can prove the order D2 asks for', fix: 'add "ties sort by word" to the first give' }], advice: [] };
  }
  return { blocking: [], advice: ['C06 could move after C05 if the owner wants the report first'] };
};

ROLES.compounder = async function compounder(prompt, opts) {
  const who = `compounder ${opts.label}`;
  const root = this.root;
  const [, wave, list] = need(this, prompt, /You are the compounder for wave (W\d+)\. These cards failed a round and then passed: (.+)\.$/m, 'compounder header', who);
  const first = /^([A-Z0-9-]+) \(passed in round (\d+)\)/.exec(list);
  if (!first) this.confused(`${who}: cannot read the card list: ${list}`);
  for (const c of stepCmds(prompt).filter((x) => /card show \S+ --rounds$/.test(x))) await this.fac(root, c, who);
  const [, tplPath] = need(this, prompt, /Write each lesson with the Write tool to (\/.+?lesson-W\d+-)<n>\.json/, 'lesson path', who);
  const file = `${tplPath}1.json`;
  const lesson = { belief_before: 'test words in lower case are enough to prove counting ignores case', belief_after: 'a give about case needs a test with mixed case', evidence: { card: first[1], round: Number(first[2]) - 1, finding: 'count("The the") counted two words' }, form: 'rule', rule_text: `When a give says case is ignored, a test uses mixed case (lesson from wave ${wave}).` };
  await this.mustWrite(root, file, JSON.stringify(lesson, null, 2), who);
  const tpl = findCmd(this, prompt, /^node factory\/fac\.js lesson add \S+<n>\.json$/, 'lesson add', who);
  const out = await this.fac(root, tpl.replace('<n>', '1'), who);
  if (!out.ok) this.confused(`${who}: lesson add failed: ${JSON.stringify(out).slice(0, 300)}`);
  return { lessons: [{ file: path.relative(root, file), form: 'rule', ok: true }] };
};

module.exports = { Harness, loadWorkflow, compileSource, parallel, pipeline, splitQuoted, makeTallyRepo, SPEC, CARDS, PLAN_CONFIG, schemaProblems, schemaShapeProblems };
