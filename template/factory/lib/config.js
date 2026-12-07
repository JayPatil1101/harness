'use strict';
// factory/config.json: built-in defaults, loading (deep merge), validation and the
// `config show|get|set` commands. The file holds the full config; missing keys fall back to
// DEFAULTS. Writes are atomic and made under the state lock.

const path = require('node:path');
const {
  readJSON, writeJSON, withLock, deepMerge, clone, isPlainObject, checkCommandSafe, usage,
  git, currentBranch, headSha, clip, nowISO,
} = require('./util');
const { PROTECTED_CONFIG, isProtectedKey, ownerWords } = require('./callers');

const LENSES = Object.freeze(['security', 'data', 'money', 'auth', 'external', 'concurrency', 'api', 'ui', 'deps', 'docs']);

/**
 * Default protected paths; config may add more but never drop these. library/ (the kit's UI
 * parts) and codebase/ (a copy of the owner's code) are read-only references: agents copy
 * from them, never change them.
 */
const BASE_PROTECTED = Object.freeze(['SPEC.md', 'spec/**', 'factory/**', '.claude/**', '.git/**', '.github/**',
  'library/**', 'codebase/**']);

function deepFreeze(o) {
  if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
  return o;
}

/** Built-in defaults (blueprint section 10), deep-frozen. factory/config.json starts as a copy. */
const DEFAULTS = deepFreeze({
  kit_version: '1.0.0',
  project: { name: '', stack: '', start: '', how_to_run: '' },
  commands: { setup: '', test_files: '', full: '', lint: '', typecheck: '', add_dep: '' },
  test_globs: ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.py', 'tests/**', 'test/**'],
  protected: [...BASE_PROTECTED],
  tiers: { H_paths: [], L_paths: ['**/*.md', 'docs/**'] },
  lenses: [...LENSES],
  waves: { max_cards: 6 },
  trains: { max_cards: 6, max_cards_if_H: 3 },
  rounds: { max_fix: 2 },
  limits: {
    card_est_lines: 300, card_added_warn: 600, card_added_fail: 1500,
    command_timeout_s: 170, gate_wait_s: 150, full_timeout_s: 480,
  },
  models: {
    planner: 'opus', critic: 'opus',
    builder: { L: 'sonnet', M: 'sonnet', H: 'opus' }, builder_fix: 'opus',
    reviewer: { L: 'sonnet', M: 'opus', H: 'opus' },
    security: 'opus', attacker: 'opus', refuter: 'opus', compounder: 'sonnet', runner: 'haiku',
  },
  verify: { canary_every: 10, recheck_every: 20, sandbox: 'auto' },
  budget: {
    max_cards: 60, max_hours: 8, stop_at_pct: 97, kill_check_after: 10, kill_ratio: 2.5, week_usd: 2500,
    usd_per_card: { L: 5, M: 10, H: 24 }, min_per_card: { L: 6, M: 10, H: 18 },
  },
  git: { main: 'main', push: false, remote: 'origin' },
});

// Objects whose keys are open (any name allowed). commands.* are command lines; project.* text.
const OPEN_KEYS = { commands: 'command', project: 'string' };
// Values that must be whole numbers, with their allowed range.
const INT_RANGES = {
  'waves.max_cards': [1, 50], 'trains.max_cards': [1, 50], 'trains.max_cards_if_H': [1, 50],
  'rounds.max_fix': [0, 2], 'verify.canary_every': [1, 1000], 'verify.recheck_every': [1, 1000],
  'budget.max_cards': [1, 1000], 'budget.max_hours': [1, 1000], 'budget.kill_check_after': [1, 1000],
};
const GLOB_LISTS = new Set(['test_globs', 'protected', 'tiers.H_paths', 'tiers.L_paths']);

/** Absolute path of factory/config.json. */
function configPath(root) { return path.join(root, 'factory', 'config.json'); }

/** Loads factory/config.json deep-merged over DEFAULTS (a missing file means all defaults). */
function loadConfig(root) {
  const raw = readJSON(configPath(root), {});
  if (!isPlainObject(raw)) throw new Error(`${configPath(root)}: must hold a JSON object`);
  return deepMerge(clone(DEFAULTS), raw);
}

/** Value at a dotted key ("limits.gate_wait_s"), or undefined. */
function getKey(obj, key) {
  let cur = obj;
  for (const part of String(key).split('.')) {
    if (!isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Sets a dotted key in obj (creating objects on the way). Returns obj. */
function setKey(obj, key, value) {
  const parts = String(key).split('.');
  let cur = obj;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(cur[part])) cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

function typeName(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v === 'object' ? 'object' : typeof v;
}

function checkGlob(key, g, problems) {
  if (typeof g !== 'string' || g.trim() === '') { problems.push(`${key}: every entry must be a non-empty string`); return; }
  if (g.startsWith('/') || /^[A-Za-z]:/.test(g)) problems.push(`${key}: "${g}" must be relative to the repo root`);
  if (g.split('/').includes('..')) problems.push(`${key}: "${g}" must not use ..`);
}

// Validates `value` placed at dotted `key`, against the default `def` found there.
function validateValue(key, value, def, problems) {
  const top = key.split('.')[0];
  const depth = key.split('.').length;
  if (OPEN_KEYS[top] && depth === 2) {
    if (!/^[a-z][a-z0-9_-]*$/.test(key.split('.')[1])) problems.push(`${key}: names use a-z, 0-9, _ and -`);
    if (OPEN_KEYS[top] === 'command') {
      const r = checkCommandSafe(value, { key });
      if (!r.ok) problems.push(`${key}: ${r.why}`);
    } else if (typeof value !== 'string') problems.push(`${key}: must be text`);
    return;
  }
  if (def === undefined) { problems.push(`unknown config key: ${key}`); return; }
  if (isPlainObject(def)) {
    if (!isPlainObject(value)) { problems.push(`${key}: must be an object, got ${typeName(value)}`); return; }
    for (const [k, v] of Object.entries(value)) validateValue(`${key}.${k}`, v, def[k], problems);
    return;
  }
  if (Array.isArray(def)) {
    if (!Array.isArray(value)) { problems.push(`${key}: must be an array, got ${typeName(value)}`); return; }
    if (GLOB_LISTS.has(key)) value.forEach((g) => checkGlob(key, g, problems));
    else if (value.some((x) => typeof x !== 'string' || !x)) problems.push(`${key}: every entry must be a non-empty string`);
    if (key === 'protected') {
      const missing = BASE_PROTECTED.filter((p) => !value.includes(p));
      if (missing.length) problems.push(`protected: may add paths but must keep ${missing.join(', ')}`);
    }
    if (key === 'lenses') {
      const bad = value.filter((l) => !LENSES.includes(l));
      if (bad.length) problems.push(`lenses: unknown lens ${bad.join(', ')} (allowed: ${LENSES.join(', ')})`);
    }
    return;
  }
  if (typeof def === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) { problems.push(`${key}: must be a number >= 0`); return; }
    const range = INT_RANGES[key];
    if (range && (!Number.isInteger(value) || value < range[0] || value > range[1])) {
      problems.push(`${key}: must be a whole number from ${range[0]} to ${range[1]}`);
    }
    if (key.startsWith('limits.') && (!Number.isInteger(value) || value < 1)) problems.push(`${key}: must be a whole number >= 1`);
    if (key === 'budget.stop_at_pct' && value > 100) problems.push(`${key}: must be at most 100`);
    return;
  }
  if (typeof def === 'boolean') { if (typeof value !== 'boolean') problems.push(`${key}: must be true or false`); return; }
  if (typeof def === 'string') {
    if (typeof value !== 'string') { problems.push(`${key}: must be text`); return; }
    if (key.startsWith('models.') && value.trim() === '') problems.push(`${key}: must name a model`);
    if (key === 'git.main' && !/^[A-Za-z0-9._/-]+$/.test(value)) problems.push(`${key}: not a valid branch name`);
    if (key === 'verify.sandbox' && !['auto', 'off'].includes(value)) problems.push(`${key}: must be "auto" or "off"`);
  }
}

/**
 * Validates a whole or partial config object (e.g. a plan.json config patch).
 * Unknown keys are refused except names under commands and project. -> problems[]
 */
function validateConfig(obj) {
  const problems = [];
  if (!isPlainObject(obj)) return ['config must be a JSON object'];
  for (const [k, v] of Object.entries(obj)) validateValue(k, v, DEFAULTS[k], problems);
  return problems;
}

/**
 * Dotted leaf keys a patch sets: {"commands": {"full": "x"}, "tiers": {"H_paths": []}} ->
 * ["commands.full", "tiers.H_paths"]. Arrays and scalars are leaves.
 */
function patchKeys(patch, prefix = '') {
  const out = [];
  if (!isPlainObject(patch)) return prefix ? [prefix] : [];
  for (const [k, v] of Object.entries(patch)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v) && Object.keys(v).length) out.push(...patchKeys(v, key));
    else out.push(key);
  }
  return out;
}

/** True when a dotted key matches a pattern: "a.b" exactly, or "a.*" for anything under a. */
function keyMatches(key, pattern) {
  if (pattern.endsWith('.*')) return key === pattern.slice(0, -2) || key.startsWith(pattern.slice(0, -1));
  return key === pattern || key.startsWith(`${pattern}.`);
}

/**
 * Deep-merges a validated patch into factory/config.json under the state lock.
 * opts: {allowed: ["project.*", "commands.*", "tiers.H_paths", "test_globs"]} refuses any key
 * not matching one of the patterns (plan save uses this, D2).
 * -> Promise<{ok, problems, config}> (config = the merged result over DEFAULTS).
 */
async function applyConfigPatch(root, patch, opts = {}) {
  const problems = validateConfig(patch);
  if (Array.isArray(opts.allowed)) {
    for (const k of patchKeys(patch)) {
      if (!opts.allowed.some((p) => keyMatches(k, p))) problems.push(`${k}: a plan may set only ${opts.allowed.join(', ')}`);
    }
  }
  if (problems.length) return { ok: false, problems };
  return withLock(root, () => {
    const file = configPath(root);
    const current = readJSON(file, {});
    const next = deepMerge(current, patch);
    writeJSON(file, next);
    return { ok: true, problems: [], config: deepMerge(clone(DEFAULTS), next) };
  });
}

/**
 * Commits factory/config.json on main after plan save or config set changed it. The train runner
 * needs a clean main checkout, and only fac changes main, so a config change is committed at once
 * (only that file; nothing else in the checkout is touched). -> {commit: sha|null, warning?}
 */
function commitConfig(root, message) {
  const rel = path.relative(root, configPath(root)).split(path.sep).join('/');
  const st = git(['status', '--porcelain', '--', rel], root);
  if (!st.ok || !st.stdout.trim()) return { commit: null };
  const cur = readJSON(configPath(root), {});
  const main = (cur.git && cur.git.main) || DEFAULTS.git.main;
  if (currentBranch(root) !== main) {
    return { commit: null, warning: `${rel} changed but the main checkout is not on ${main}, so it was not committed; commit it on ${main} before train run` };
  }
  const r = git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--only', '-m', message, '--', rel], root);
  if (!r.ok) return { commit: null, warning: `could not commit ${rel}: ${clip((r.stderr || r.stdout).trim(), 300)}` };
  return { commit: headSha(root) };
}

/** Parses a command-line value: JSON when it parses, else the raw text. */
function parseValue(raw) {
  try { return JSON.parse(raw); } catch { return raw; }
}

/** Keys whose change means the reviewers must be calibrated again (rules-12). */
const CALIBRATED_KEYS = Object.freeze(['models.reviewer', 'models.security']);

function touchesCalibration(key) {
  return key === 'models' || CALIBRATED_KEYS.some((k) => key === k || key.startsWith(`${k}.`));
}

/**
 * Sets one dotted key in factory/config.json after validation. A protected key (callers.js
 * PROTECTED_CONFIG: the keys that decide pass or fail) needs opts.owner, the human's own words.
 * A change to the reviewer or security models sets board.platform.ok false, so the platform
 * check (gold calibration) runs again. opts: {owner}. -> Promise<{ok, key, value, problems}>
 */
async function setConfig(root, key, value, opts = {}) {
  if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(String(key))) {
    return { ok: false, key, problems: [`bad key "${key}": use dotted names like limits.gate_wait_s`] };
  }
  if (isProtectedKey(key) && !(typeof opts.owner === 'string' && opts.owner.trim())) {
    return { ok: false, key, problems: [`${key} is protected (it decides pass or fail): only the lead may set it, after the owner says so, with --owner "<the owner's words>"`] };
  }
  const problems = [];
  const parts = key.split('.');
  if (parts.length > 2 && OPEN_KEYS[parts[0]]) problems.push(`${key}: ${parts[0]} entries are one level deep`);
  else validateValue(key, value, getKey(DEFAULTS, key), problems);
  if (problems.length) return { ok: false, key, problems };
  return withLock(root, async () => {
    const file = configPath(root);
    const current = readJSON(file, {});
    const before = JSON.stringify(getKey(deepMerge(clone(DEFAULTS), current), 'models'));
    setKey(current, key, clone(value));
    writeJSON(file, current);
    const c = commitConfig(root, `factory: config set ${key}`);
    let recalibrate = false;
    if (touchesCalibration(key) && JSON.stringify(getKey(deepMerge(clone(DEFAULTS), current), 'models')) !== before) {
      recalibrate = true;
      // Lazy require: state.js loads util only, but keep config.js loadable on its own.
      const { mutate } = require('./state');
      await mutate(root, (board) => {
        board.platform = { ...(board.platform || {}), ok: false, gold: null, reset: { at: nowISO(), why: `config set ${key}: the reviewer models changed, so the gold calibration must run again` } };
        return { ev: 'platform-reset', why: `config set ${key}` };
      });
    }
    return {
      ok: true, key, value, problems: [],
      ...(c.commit ? { commit: c.commit } : {}),
      ...(recalibrate ? { platform_reset: true } : {}),
      ...(c.warning ? { warnings: [c.warning] } : {}),
    };
  });
}

const commands = {
  'config show': async (argv, ctx) => ({ ok: true, config: ctx.cfg }),

  'config get': async (argv, ctx) => {
    const key = ctx.positional[0];
    if (!key) usage('usage: config get <key>');
    const value = getKey(ctx.cfg, key);
    if (value === undefined) return { ok: false, key, value: null, problems: [`unknown config key: ${key}`] };
    return { ok: true, key, value };
  },

  'config set': async (argv, ctx) => {
    const [key, raw, ...extra] = ctx.positional;
    if (!key || raw === undefined) usage('usage: config set <key> <value> [--owner "<the owner\'s words>"]   (quote a value that has spaces)');
    if (extra.length) usage('config set takes one value: put it in double quotes');
    if (ctx.here && ctx.root && ctx.here !== ctx.root) {
      return { ok: false, key, problems: ['config set is not allowed from a worktree'] };
    }
    return setConfig(ctx.root, key, parseValue(raw), { owner: ownerWords(ctx.flags) });
  },
};

const help = {
  'config show': 'config show',
  'config get': 'config get <key>',
  'config set': 'config set <key> <value> [--owner "<words>"]',
};

module.exports = {
  DEFAULTS, LENSES, BASE_PROTECTED, PROTECTED_CONFIG, CALIBRATED_KEYS, configPath, loadConfig, getKey, setKey,
  isProtectedKey, patchKeys, keyMatches, validateConfig, applyConfigPatch, commitConfig, setConfig, parseValue, commands, help,
};
