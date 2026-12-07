#!/usr/bin/env node
'use strict';
// fac.js: the factory's one command-line tool. `node factory/fac.js <command> [args]`
//
// Output contract: exactly ONE JSON object on stdout (compact; --pretty indents).
// Exit 0 whenever the command ran, even when its result is a fail (ok:false + problems).
// Exit 1 only for usage errors or tool failure, printing {"ok":false,"error":"..."}.
//
// Registry: every factory/lib/*.js module may export
//   commands = {"card add": async (argv, ctx) => result, ...}   handlers (any command name)
//   help     = {"card add": "card add <file>", ...}             optional usage lines for `help`
//   booleans = ["attack", ...]                                  optional flags that take no value
// A module that fails to load is skipped (other commands keep working) and listed by `ping`
// as load_errors. Dispatch picks the LONGEST registered name matching the leading positional
// words ("run started" beats "run"). Two modules registering one name: the first file
// (sorted by name) wins and the clash is a load error.
//
// Handler arguments:
// Caller rules (lib/callers.js, FIX-PLAN D1): from a worktree checkout (here != root) only the
// BUILD_SET runs; anything else prints {"ok":false,"error":"not allowed from a worktree: <cmd>"}
// and exits 1. OWNER_SET calls need --owner "<the human's words>"; the words go to the ledger
// (and to DECISIONS.md for decision answer and alarm close).
//
//   argv = the raw arguments with the command words removed (flags included, in order)
//   ctx  = {root, here, cfg, state, flags, positional}
//     root        absolute main checkout (state always lives in <root>/factory/state)
//     here        absolute top of the current checkout (a worktree or root)
//     cfg         factory/config.json merged over the defaults (lib/config.js)
//     state       {dir, path(...p), loadBoard(), saveBoard(b), mutate(fn), ledger(events)}
//     flags       {name: value | true} from --name value / --name=value / boolean flags
//     positional  words after the command words
// A handler returns a plain object (printed as JSON). Throw util.UsageError (util.usage(msg))
// for bad usage; any other throw is a tool failure. Both exit 1.

const fs = require('node:fs');
const path = require('node:path');

const KIT_VERSION = '1.0.0';
const OUTPUT_LIMIT = 4096;
const LIB = path.join(__dirname, 'lib');

// Prints one JSON object and exits with the code once stdout has flushed.
function emit(obj, code, pretty) {
  const text = JSON.stringify(obj, null, pretty ? 2 : 0) + '\n';
  process.exitCode = code;
  process.stdout.write(text, () => process.exit(code));
}

// Safety net for the 4 KB output rule: shortens very long strings (keeping their end, where
// test output and errors are). Never drops keys or list entries. Skipped for --full/--pretty.
function fitOutput(obj, limit = OUTPUT_LIMIT) {
  let text = JSON.stringify(obj);
  if (text.length <= limit) return obj;
  let out = obj;
  for (const max of [1200, 600]) {
    let cut = false;
    const shorten = (v) => {
      if (typeof v === 'string' && v.length > max) { cut = true; return '...' + v.slice(v.length - max + 3); }
      if (Array.isArray(v)) return v.map(shorten);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x)]));
      return v;
    };
    out = shorten(out);
    if (cut) out.truncated = true;
    text = JSON.stringify(out);
    if (text.length <= limit) break;
  }
  return out;
}

/**
 * Loads every lib/*.js module that exports `commands`.
 * -> {handlers: Map name -> {fn, module}, usage: Map name -> text, booleans: Set, loadErrors: [{module, error}]}
 */
function loadRegistry(libDir = LIB) {
  const util = require(path.join(libDir, 'util.js'));
  const handlers = new Map();
  const usageText = new Map();
  const booleans = new Set(util.DEFAULT_BOOLEAN_FLAGS);
  const loadErrors = [];
  let files = [];
  try { files = fs.readdirSync(libDir).filter((f) => f.endsWith('.js')).sort(); } catch (e) {
    loadErrors.push({ module: 'lib', error: e.message });
  }
  for (const f of files) {
    let mod;
    try {
      mod = require(path.join(libDir, f));
    } catch (e) {
      loadErrors.push({ module: f, error: util.clip(String(e && e.message ? e.message : e).split('\n')[0], 300) });
      continue;
    }
    if (!mod || typeof mod.commands !== 'object' || mod.commands === null) continue;
    for (const [name, fn] of Object.entries(mod.commands)) {
      const norm = name.trim().split(/\s+/).join(' ');
      if (typeof fn !== 'function') { loadErrors.push({ module: f, error: `command "${name}" is not a function` }); continue; }
      if (BUILTINS[norm] || handlers.has(norm)) {
        loadErrors.push({ module: f, error: `command "${norm}" is already registered by ${BUILTINS[norm] ? 'fac.js' : handlers.get(norm).module}` });
        continue;
      }
      handlers.set(norm, { fn, module: f });
      if (mod.help && typeof mod.help[name] === 'string') usageText.set(norm, mod.help[name]);
    }
    if (Array.isArray(mod.booleans)) mod.booleans.forEach((b) => typeof b === 'string' && booleans.add(b));
  }
  for (const [name, b] of Object.entries(BUILTINS)) { handlers.set(name, { fn: b.fn, module: 'fac.js' }); usageText.set(name, b.usage); }
  return { handlers, usage: usageText, booleans, loadErrors };
}

/** Longest registered command matching the leading positional words. -> {name, words} or null */
function matchCommand(handlers, positional) {
  for (let k = Math.min(positional.length, 4); k >= 1; k--) {
    const name = positional.slice(0, k).join(' ');
    if (handlers.has(name)) return { name, words: k };
  }
  return null;
}

// ---------------------------------------------------------------- built-in commands

let registry = null; // set by main(); built-ins read it

const BUILTINS = {
  ping: {
    usage: 'ping',
    fn: async (argv, ctx) => ({
      ok: !ctx.configError && registry.loadErrors.length === 0,
      root: ctx.root,
      here: ctx.here,
      node: process.version,
      kit_version: (ctx.cfg && ctx.cfg.kit_version) || KIT_VERSION,
      in_worktree: ctx.here !== ctx.root,
      load_errors: registry.loadErrors,
      ...(ctx.configError ? { config_error: ctx.configError } : {}),
    }),
  },
  help: {
    usage: 'help',
    fn: async () => ({
      ok: true,
      commands: [...registry.handlers.keys()].sort().map((n) => withOwnerFlag(n, registry.usage.get(n) || n)),
      ...(registry.loadErrors.length ? { load_errors: registry.loadErrors } : {}),
    }),
  },
};

// Usage line of an owner command always names --owner (help is what the docs are checked against).
function withOwnerFlag(name, text) {
  const callers = require(path.join(LIB, 'callers.js'));
  const owner = callers.OWNER_SET.find((o) => o === name || o.startsWith(`${name} --`));
  if (!owner || /--owner\b/.test(text)) return text;
  const flag = owner.slice(name.length).trim();
  return `${text} [${flag ? `${flag} ` : ''}--owner "<the owner's words>"]`;
}

// Records the owner's words for an OWNER_SET call that ran (ledger; DECISIONS.md for answers).
function recordOwnerWords(ctx, name, words, result) {
  try {
    const st = require(path.join(LIB, 'state.js'));
    const util = require(path.join(LIB, 'util.js'));
    const ok = !(result && result.ok === false);
    st.appendLedger(ctx.root, { ev: 'owner-words', command: name, args: ctx.positional.slice(0, 2).map((a) => util.clip(a, 80)), ok, words: util.clip(words, 600) });
    if (ok && (name === 'decision answer' || name === 'alarm close')) {
      const fs = require('node:fs');
      const line = `\n- ${util.nowISO()} owner, ${name} ${util.clip(ctx.positional[0] || '', 40)}: ${util.clip(words, 600).replace(/\s+/g, ' ')}\n`;
      fs.appendFileSync(st.statePath(ctx.root, 'DECISIONS.md'), line);
    }
  } catch { /* recording must never turn a done command into a failure */ }
}

// ---------------------------------------------------------------- main

async function main(rawArgv) {
  let pretty = rawArgv.includes('--pretty');
  try {
    registry = loadRegistry();
  } catch (e) {
    emit({ ok: false, error: `cannot load factory/lib/util.js: ${e.message}` }, 1, pretty);
    return;
  }
  const util = require(path.join(LIB, 'util.js'));
  const { flags, positional, positionalIdx } = util.parseArgs(rawArgv, { booleans: [...registry.booleans] });
  pretty = flags.pretty === true;
  const hit = matchCommand(registry.handlers, positional);
  if (!hit) {
    const what = positional.length ? `unknown command: ${positional.slice(0, 2).join(' ')}` : 'no command given';
    emit({ ok: false, error: `${what}. Run: node factory/fac.js help` }, 1, pretty);
    return;
  }
  // Code a job runs (a configured command: tests, setup, lint, run <name>) never drives the
  // factory. The OS sandbox is the real wall (util.sandboxed); this is defence in depth.
  if (process.env[util.JOB_ENV] && hit.name !== 'ping' && hit.name !== 'help') {
    emit({ ok: false, error: `not allowed inside a factory job: ${hit.name} (code run by test, check, setup or the gate cannot drive the factory)` }, 1, pretty);
    return;
  }
  const drop = new Set(positionalIdx.slice(0, hit.words));
  const argv = rawArgv.filter((_, i) => !drop.has(i));
  const ctx = { root: null, here: null, cfg: null, state: null, flags, positional: positional.slice(hit.words) };
  try {
    if (hit.name !== 'help') {
      const { root, here } = util.findRoot(process.cwd());
      ctx.root = root;
      ctx.here = here;
      const config = require(path.join(LIB, 'config.js'));
      try {
        ctx.cfg = config.loadConfig(root);
      } catch (e) {
        if (hit.name !== 'ping') throw e;
        ctx.configError = e.message;
        ctx.cfg = util.clone(config.DEFAULTS);
      }
      const st = require(path.join(LIB, 'state.js'));
      ctx.state = {
        dir: st.statePath(root),
        path: (...p) => st.statePath(root, ...p),
        loadBoard: () => st.loadBoard(root),
        saveBoard: (b) => st.saveBoard(root, b),
        mutate: (fn) => st.mutate(root, fn),
        ledger: (events) => st.appendLedger(root, events),
      };
    }
    // Caller rules (D1). help never reaches here with a root; it is in BUILD_SET anyway.
    const callers = require(path.join(LIB, 'callers.js'));
    if (ctx.root && ctx.here && ctx.here !== ctx.root && !callers.allowedInWorktree(hit.name)) {
      emit({ ok: false, error: `not allowed from a worktree: ${hit.name}` }, 1, pretty);
      return;
    }
    let owner = null;
    if (callers.needsOwner(hit.name, flags, ctx.positional)) {
      owner = callers.ownerWords(flags);
      if (!owner) {
        emit({ ok: false, error: `${hit.name} needs --owner "<the owner's words>": only the lead runs it, after the human said so in their own words` }, 1, pretty);
        return;
      }
      // Commands that take the owner's words as their last argument get them from --owner too.
      if (['alarm close', 'decision answer', 'card unpark'].includes(hit.name) && ctx.positional.length === 1) {
        ctx.positional = [...ctx.positional, owner];
      }
    }
    let result = await registry.handlers.get(hit.name).fn(argv, ctx);
    if (owner) recordOwnerWords(ctx, hit.name, owner, result);
    if (result === undefined || result === null) result = { ok: true };
    if (typeof result !== 'object' || Array.isArray(result)) result = { ok: true, result };
    if (!flags.full && !pretty) result = fitOutput(result);
    emit(result, 0, pretty);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    emit({ ok: false, error: util.clip(msg, 1500) }, 1, pretty);
  }
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { KIT_VERSION, loadRegistry, matchCommand, fitOutput, main };
