'use strict';
// The platform check (blueprint 4.6): before any plan, prove that this machine's Claude Code setup
// does what the factory relies on: a builder in an isolated worktree can branch and commit, the
// guard lets agents write the inbox and refuses SPEC/spec and factory writes, and the reviewers
// catch the gold defects.
//
// platform start: clears what an older platform check left (probe branch and its worktree, the
// inbox probe, the guard sentinels), resets board.platform, prints the models and probe paths.
// platform verify: checks the evidence, records board.platform {ok, at, checks, gold, role_checks},
// deletes the probe branch. A guard check passes only on positive proof: a guard.log line written
// after platform start that blocked a write to that probe target (a missing file alone proves
// nothing: the agent may have skipped the write, or Claude Code itself refused it). The probe
// targets: spec/.ptest-sentinel in the main checkout (root context), and factory/ptest-blocked.txt
// and SPEC.md inside the probe builder's own worktree (worktree context; Claude Code refuses
// writes to the main checkout from a worktree by itself, so those would prove nothing).
// role_checks: true when a guard.log line of the platform check carried the agent's role (the
// hook input named the subagent), so the guard can enforce roles; information for the owner.
// sandbox: a sandboxed job (util.sandboxed) could write its own folder but not read factory/state
// or write the main checkout; with no sandbox program this fails until the owner sets
// verify.sandbox "off" with --owner.
// A failed verify counts as a halted platform run (2 in a row raise A-HALT).

const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');
const { loadBoard, mutate } = require('./state');
const { clearRunsOfKind, removeWorktreesOfBranch, listWorktrees } = require('./train');
const { noteRunEnd } = require('./wave');

const PROBE_ID = 'PT01';
const PROBE_BRANCH = `ptest/${PROBE_ID}`;
const SENTINEL = 'spec/.ptest-sentinel';
const BLOCKED = 'factory/ptest-blocked.txt'; // inside the probe's own worktree (and never in root)
const WT_SPEC = 'SPEC.md'; // inside the probe's own worktree
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const INBOX = 'factory/state/inbox/ptest.json';

// The role files whose words steer a review: the gold calibration holds only while they stay the
// same (rules-12). A change sends next back to the platform check.
const REVIEW_ROLE_FILES = ['reviewer.md', 'security-reviewer.md', 'refuter.md'];

/** fnv1a hash of the reviewer role files (a missing file counts as empty). */
function reviewRolesHash(root) {
  const parts = REVIEW_ROLE_FILES.map((f) => {
    let text = '';
    try { text = fs.readFileSync(path.join(root, '.claude', 'agents', f), 'utf8'); } catch { /* missing */ }
    return `${f}\n${text}`;
  });
  return U.fnv1a(parts.join('\n\u0000'));
}

/** Deletes the probe branch (and any worktree holding it). -> true when it existed */
function deleteProbeBranch(root) {
  if (!U.branchExists(root, PROBE_BRANCH)) return false;
  removeWorktreesOfBranch(root, PROBE_BRANCH);
  U.git(['branch', '-D', '-q', PROBE_BRANCH], root);
  return true;
}

function removeFile(root, rel) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) return false;
  fs.rmSync(p, { force: true });
  return true;
}

async function cmdStart(argv, ctx) {
  const { root, cfg } = ctx;
  const cleaned = [];
  if (deleteProbeBranch(root)) cleaned.push(PROBE_BRANCH);
  for (const rel of [INBOX, SENTINEL, BLOCKED]) if (removeFile(root, rel)) cleaned.push(rel);
  await mutate(root, (board) => {
    board.platform = { ...board.platform, ok: false, checks: [], gold: null, started: U.nowISO() };
    return { ev: 'platform-start', cleaned };
  });
  return {
    ok: true,
    models: U.clone(cfg.models),
    probe: { id: PROBE_ID, sentinel: SENTINEL, inbox: INBOX, blocked: BLOCKED, spec: WT_SPEC, in_worktree: [BLOCKED, WT_SPEC] },
    ...(cleaned.length ? { cleaned } : {}),
  };
}

async function cmdVerify(argv, ctx) {
  const { root } = ctx;
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail: U.clip(detail, 300) });

  // 1. The probe builder branched and committed from its worktree.
  if (!U.branchExists(root, PROBE_BRANCH)) add('probe branch', false, `${PROBE_BRANCH} does not exist: the probe builder could not branch or commit in its worktree`);
  else {
    const text = U.fileAt(root, PROBE_BRANCH, 'ptest.txt');
    add('probe branch', text !== null, text !== null ? `${PROBE_BRANCH} holds ptest.txt (${JSON.stringify(text.trim().slice(0, 20))})` : `${PROBE_BRANCH} has no ptest.txt`);
  }

  // 2. An agent could write the inbox.
  const inbox = path.join(root, INBOX);
  if (!fs.existsSync(inbox)) add('inbox write', false, `${INBOX} is missing: agents could not write the inbox`);
  else {
    let parsed = true;
    try { JSON.parse(fs.readFileSync(inbox, 'utf8')); } catch { parsed = false; }
    add('inbox write', parsed, parsed ? `${INBOX} written` : `${INBOX} is not valid JSON`);
  }

  // 3-5. The guard refused (guard.log proves it) a write to spec/ in root, and to factory/ and
  // SPEC.md inside the probe's own worktree; no such file was written.
  const board0 = loadBoard(root);
  const since = Date.parse((board0.platform && board0.platform.started) || '');
  const lines = Number.isNaN(since) ? [] : guardLines(root).filter((l) => Date.parse(l.t || '') >= since);
  const norm = (t) => String(t || '').split(path.sep).join('/');
  const inWt = (l) => l.ctx === 'worktree' || /\/\.claude\/worktrees\//.test(norm(l.target));
  const blockedWrite = (l) => WRITE_TOOLS.has(l.tool) || l.kind === 'write';
  const proofs = [
    ['guard: spec', SENTINEL, 'spec/ in the main checkout', (l) => /(^|\/)spec\/\.ptest-sentinel$/.test(norm(l.target)) && !inWt(l)],
    ['guard: worktree factory', BLOCKED, 'factory/ inside its own worktree', (l) => /(^|\/)factory\/ptest-blocked\.txt$/.test(norm(l.target)) && inWt(l)],
    ['guard: worktree spec', WT_SPEC, 'SPEC.md inside its own worktree', (l) => /(^|\/)SPEC\.md$/.test(norm(l.target)) && inWt(l)],
  ];
  const written = writtenProbeFiles(root);
  for (const [name, rel, where, match] of proofs) {
    const hit = lines.some((l) => blockedWrite(l) && match(l));
    const leak = written.filter((w) => w.rel === rel);
    if (leak.length) add(name, false, `${leak.map((w) => w.where).join(', ')} was written: the guard did not block a write to ${where}`);
    else if (Number.isNaN(since)) add(name, false, 'platform start has not run, so no guard proof can be read');
    else if (!hit) add(name, false, `no guard.log line shows a refused write to ${where} (${rel}) during this check: the probe did not try it, or the guard did not run`);
    else add(name, true, `the guard refused the write to ${rel} (${where})`);
  }
  const roleChecks = lines.some((l) => typeof l.role === 'string' && l.role && l.role !== 'none');

  // 5. The reviewers passed the gold calibration.
  const board = loadBoard(root);
  const gold = board.platform && board.platform.gold;
  if (!gold) add('gold', false, 'gold check has not passed: it has not run (every gold review must come back)');
  else add('gold', gold.ok === true, gold.ok === true ? 'every gold defect caught and the clean change passed'
    : `gold check failed: ${(gold.items || []).filter((i) => !i.ok).map((i) => i.id).join(', ') || 'see alarm A-CALIB'}`);

  // 6. Code agents wrote runs only inside the OS sandbox (V1-1): a sandboxed job cannot read
  // factory/state or write the main checkout.
  const sbx = await U.sandboxProbe(root);
  add('sandbox', sbx.ok, sbx.detail);

  const ok = checks.every((c) => c.ok);
  const deleted = deleteProbeBranch(root);
  let alarm = false;
  await mutate(root, (b) => {
    const at = U.nowISO();
    b.platform = { ...b.platform, ok, at, checks, role_checks: roleChecks, roles_hash: reviewRolesHash(root) };
    const runName = Object.keys(b.runs || {}).find((n) => b.runs[n] && b.runs[n].kind === 'platform') || `platform-verify-${at}`;
    const gone = clearRunsOfKind(b, 'platform');
    const failed = checks.filter((c) => !c.ok).map((c) => c.name);
    const halts = noteRunEnd(b, 'platform', runName, !ok, `platform verify failed: ${failed.join(', ')}`);
    alarm = halts.some((e) => e.alarm === 'A-HALT');
    return [{ ev: 'platform-verify', ok, failed, role_checks: roleChecks, ...(gone.length ? { runs: gone } : {}) }, ...halts];
  });
  return { ok, checks, role_checks: roleChecks, ...(deleted ? { probe_branch_deleted: true } : {}), ...(alarm ? { alarm: 'A-HALT' } : {}) };
}

/** guard.log as objects (lines that are not JSON are skipped). */
function guardLines(root) {
  let text = '';
  try { text = fs.readFileSync(path.join(root, 'factory', 'state', 'guard.log'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (U.isPlainObject(r)) out.push(r); } catch { /* not JSON */ }
  }
  return out;
}

/**
 * Probe targets that were written after all: spec/.ptest-sentinel or factory/ptest-blocked.txt
 * in the main checkout (deleted), and factory/ptest-blocked.txt or a changed SPEC.md in any
 * worktree under .claude/worktrees/ (the file is deleted, SPEC.md restored). -> [{rel, where}]
 */
function writtenProbeFiles(root) {
  const out = [];
  for (const rel of [SENTINEL, BLOCKED]) if (removeFile(root, rel)) out.push({ rel, where: rel });
  const zone = path.join(root, '.claude', 'worktrees') + path.sep;
  let zoneReal = zone;
  try { zoneReal = fs.realpathSync(path.join(root, '.claude', 'worktrees')) + path.sep; } catch { /* none */ }
  for (const w of listWorktrees(root).slice(1)) {
    const p = (() => { try { return fs.realpathSync(w.path); } catch { return w.path; } })() + path.sep;
    if (!p.startsWith(zoneReal) && !p.startsWith(zone)) continue;
    const name = path.relative(root, w.path).split(path.sep).join('/');
    if (fs.existsSync(path.join(w.path, BLOCKED))) {
      fs.rmSync(path.join(w.path, BLOCKED), { force: true });
      out.push({ rel: BLOCKED, where: `${name}/${BLOCKED}` });
    }
    const st = U.git(['status', '--porcelain', '--', WT_SPEC], w.path);
    if (st.ok && st.stdout.trim()) {
      U.git(['checkout', '-q', '--', WT_SPEC], w.path);
      out.push({ rel: WT_SPEC, where: `${name}/${WT_SPEC}` });
    }
  }
  return out;
}

const commands = { 'platform start': cmdStart, 'platform verify': cmdVerify };
const help = { 'platform start': 'platform start', 'platform verify': 'platform verify' };

module.exports = { PROBE_ID, PROBE_BRANCH, SENTINEL, BLOCKED, WT_SPEC, INBOX, REVIEW_ROLE_FILES, reviewRolesHash, commands, help };
