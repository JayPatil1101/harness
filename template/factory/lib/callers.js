'use strict';
// Caller rules (FIX-PLAN D1, D2): which fac commands may run from where, and which need the
// owner's own words. fac.js main() enforces the worktree gate and the --owner rule from these
// lists; .claude/hooks/guard.js keeps a copy of the same lists (guard.test.js checks they match)
// and enforces ROLE_SETS when the hook input names the calling subagent (agent_type).
//
// No `commands` export: fac.js loads this file but registers nothing from it. No dependencies,
// so the guard (or a test) can require it on its own.

/** Commands a worktree checkout (a builder or attacker) may run. Everything else is refused there. */
const BUILD_SET = Object.freeze([
  'ping', 'help', 'card show', 'spec check', 'config show', 'config get', 'queue', 'log',
  'begin', 'setup', 'test', 'run', 'deps add', 'check', 'commit', 'sync',
]);

/**
 * Commands only the lead may run, and only after the human said so in their own words. Each needs
 * --owner "<the human's words>". "lead start --take" and "worktrees clean --force" need it only
 * with that flag; "config set" only for a protected key (PROTECTED_CONFIG).
 */
const OWNER_SET = Object.freeze([
  'config set', 'alarm close', 'decision answer', 'card unpark', 'usage reading', 'usage skip',
  'lead start --take', 'worktrees clean --force',
]);

/** Commands every agent may run (any agent_type not named in ROLE_SETS). */
const READ_ONLY_SET = Object.freeze([
  'ping', 'help', 'card show', 'card list', 'spec check', 'config show', 'config get', 'queue', 'log',
]);

/**
 * Commands each subagent role may run in the main checkout (root context). "*" means every
 * command (OWNER_SET is still refused to the runner). A role not listed gets READ_ONLY_SET.
 */
const ROLE_SETS = Object.freeze({
  runner: Object.freeze(['*']),
  planner: Object.freeze([
    'plan save', 'plan check', 'plan status', 'card add', 'card add-dir', 'card replace', 'card show', 'card list',
    'spec check', 'config show', 'config get', 'queue', 'ping', 'help', 'log', 'codebase save',
  ]),
  'plan-critic': Object.freeze([
    'plan check', 'plan status', 'card show', 'card list', 'spec check', 'config show', 'config get', 'queue', 'ping', 'help',
  ]),
  reviewer: Object.freeze(['card show', 'verdict add', 'spec check', 'ping', 'help']),
  'security-reviewer': Object.freeze(['card show', 'verdict add', 'spec check', 'ping', 'help']),
  refuter: Object.freeze(['card show', 'refute add', 'ping', 'help']),
  compounder: Object.freeze(['lesson add', 'card show', 'card list', 'ping', 'help']),
  builder: BUILD_SET,
  attacker: BUILD_SET,
});

/**
 * Config keys that decide pass or fail (D2). A key is protected when it equals one of these or
 * starts with one followed by a dot. Setting one needs --owner and never works from a worktree.
 */
const PROTECTED_CONFIG = Object.freeze([
  'commands', 'test_globs', 'protected', 'tiers', 'verify', 'rounds', 'limits', 'models', 'git', 'budget',
]);

/** True when a dotted config key is protected (see PROTECTED_CONFIG). */
function isProtectedKey(key) {
  const k = String(key || '');
  return PROTECTED_CONFIG.some((p) => k === p || k.startsWith(`${p}.`));
}

function flagOn(flags, name) {
  const v = flags && flags[name];
  return v !== undefined && v !== false && v !== 'false';
}

/**
 * True when this call needs --owner: name is the matched command, flags and positional as fac.js
 * parsed them (positional without the command words).
 */
function needsOwner(name, flags = {}, positional = []) {
  if (name === 'config set') return isProtectedKey(positional[0]);
  if (name === 'lead start') return flagOn(flags, 'take');
  if (name === 'worktrees clean') return flagOn(flags, 'force');
  return OWNER_SET.includes(name);
}

/** The owner's words from --owner, trimmed, or null when missing or empty. */
function ownerWords(flags = {}) {
  const v = flags.owner;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t : null;
}

/** True when a command may run from a worktree checkout. */
function allowedInWorktree(name) { return BUILD_SET.includes(name); }

/**
 * True when a subagent role may run the command in root context (null or "" role: the lead,
 * every command). OWNER_SET calls are refused to every role.
 */
function roleAllows(role, name, flags = {}, positional = []) {
  if (!role || role === 'none') return true;
  if (needsOwner(name, flags, positional)) return false;
  const set = Object.prototype.hasOwnProperty.call(ROLE_SETS, role) ? ROLE_SETS[role] : READ_ONLY_SET;
  return set.includes('*') || set.includes(name);
}

module.exports = {
  BUILD_SET, OWNER_SET, READ_ONLY_SET, ROLE_SETS, PROTECTED_CONFIG,
  isProtectedKey, needsOwner, ownerWords, allowedInWorktree, roleAllows,
};
