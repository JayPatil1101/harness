'use strict';
// Verdicts and refutations (blueprint 4.5): `verdict add` and `refute add`.
//
// A reviewer writes a VERDICT JSON file to factory/state/inbox/ and stores it with verdict add.
// The script, not the reviewer, decides what counts:
// - every citation (file + line) is checked with git at the reviewed sha;
// - the hedge filter: a checked entry or finding that uses a hedge word and has no valid
//   file + line is unknown;
// - a checked entry without a valid citation is unknown too (checked needs a line that proves it);
// - for card roles (reviewer, security, recheck) every mandatory item (each G, each T and each
//   card rule id) that is neither checked nor in not_run is unknown.
// Bad citations come back as problems (the verdict is still stored, with those items unknown),
// so the reviewer can fix the file and run verdict add again; the new file replaces the old one.
//
// Stored: factory/state/verdicts/<card>/r<round>-<role>-<sha8>.json. Acceptance verdicts (card
// FINISH, one reviewer per group of done-means items) get a group suffix so groups never
// overwrite each other: r<round>-acceptance-<sha8>-<fnv of the group's item ids>.json.
// Refutations: factory/state/refutes/<card>/r<round>-<sha8>.json, bound to the security verdict
// they answer (verdict_hash); storing a new security verdict deletes them.
//
// Input files must sit inside factory/state/inbox/ (symlinks followed). A command that succeeds
// deletes its input file; on problems the file stays so the agent can fix it and run again.
//
// Regression-guard items: when the gate evidence for the round and sha lists regression_guard
// files, each is a mandatory item RG1..RGn (in that order). Its checked entry must cite the line on
// main (at the evidence's base commit) that already enforces the behaviour the test guards.

const fs = require('node:fs');
const path = require('node:path');
const {
  git, readJSON, writeJSON, nowISO, normPath, fnv1a, clip, isPlainObject, usage, inboxPath, removeInbox,
} = require('./util');
const { statePath, appendLedger } = require('./state');
const { loadCard, loadGoldCard, normalizeCard, ID_RE } = require('./cards');

const ROLES = Object.freeze(['reviewer', 'security', 'acceptance', 'recheck']);
/** Roles that review one card and must cover all its mandatory items. */
const CARD_ROLES = Object.freeze(['reviewer', 'security', 'recheck']);
const HEDGE_WORDS = Object.freeze([
  'should', 'likely', 'appears', 'seems', 'probably', 'presumably', 'looks fine', 'I believe', 'I think', 'might', 'perhaps',
]);
const HEDGE_RE = new RegExp(`\\b(${HEDGE_WORDS.map((w) => w.replace(/ /g, '\\s+')).join('|')})\\b`, 'i');
const ITEM_RE = /^(RG|G|T|R|D)[1-9][0-9]{0,2}$/;
const RG_RE = /^RG[1-9][0-9]{0,2}$/;
const SEVERITIES = Object.freeze(['P0', 'P1', 'P2']);
const MAX_FINDINGS = 8;
const LIMITS = { note: 200, scenario: 400, evidence: 400, fix: 300, reason: 300 };

/** True when the text holds a hedge word. */
function hasHedge(text) { return HEDGE_RE.test(String(text || '')); }

/** First 8 characters of a sha. */
function sha8(sha) { return String(sha).slice(0, 8); }

/** Resolves a commit-ish to a full sha (null when it is not a commit). */
function resolveSha(root, sha) {
  if (typeof sha !== 'string' || !/^[0-9a-fA-F]{4,64}$/.test(sha)) return null;
  const r = git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], root);
  return r.ok ? r.stdout.trim() : null;
}

/** Round from a flag: a whole number, or "rc" for recheck. */
function parseRound(v, { allowRc = true } = {}) {
  if (v === undefined || v === true) usage('--round <r> is required');
  const s = String(v);
  if (allowRc && s === 'rc') return 'rc';
  if (!/^\d+$/.test(s)) usage(`--round must be a whole number${allowRc ? ' or rc' : ''}, got "${s}"`);
  return parseInt(s, 10);
}

/** Path of a stored verdict. group: the acceptance group key (ignored for other roles). */
function verdictPath(root, card, round, role, sha, group) {
  const suffix = role === 'acceptance' && group ? `-${group}` : '';
  return statePath(root, 'verdicts', card, `r${round}-${role}-${sha8(sha)}${suffix}.json`);
}

/** Path of stored refutations. */
function refutePath(root, card, round, sha) {
  return statePath(root, 'refutes', card, `r${round}-${sha8(sha)}.json`);
}

/** A stored verdict, or null. */
function loadVerdict(root, card, round, role, sha) {
  return readJSON(verdictPath(root, card, round, role, sha), null);
}

/** Stored refutations, or null. */
function loadRefutes(root, card, round, sha) {
  return readJSON(refutePath(root, card, round, sha), null);
}

/**
 * Every stored verdict of a card matching the filters (each optional): {round, role, sha}.
 * Acceptance groups come back as separate entries. -> [{file, verdict}] sorted by file name.
 */
function listVerdicts(root, card, { round, role, sha } = {}) {
  const dir = statePath(root, 'verdicts', card);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = /^r([^-]+)-([a-z]+)-([0-9a-f]{8})(?:-[0-9a-f]+)?\.json$/.exec(n);
    if (!m) continue;
    if (round !== undefined && m[1] !== String(round)) continue;
    if (role !== undefined && m[2] !== role) continue;
    if (sha !== undefined && m[3] !== sha8(sha)) continue;
    const v = readJSON(path.join(dir, n), null);
    if (v) out.push({ file: path.join(dir, n), verdict: v });
  }
  return out;
}

/** The regression-guard files of a gate evidence (in order), or []. */
function regressionGuardFiles(evidence) {
  const list = evidence && Array.isArray(evidence.regression_guard) ? evidence.regression_guard : [];
  return list.map((x) => (isPlainObject(x) ? x.file : x)).filter((f) => typeof f === 'string' && f);
}

/**
 * Mandatory item ids of a card: every G, every T, each rule id in card.rules, and RG1..RGn for
 * the regression-guard files of the round's gate evidence (when given).
 */
function mandatoryItems(card, evidence = null) {
  const c = normalizeCard(card || {});
  return [
    ...(c.gives || []).map((_, i) => `G${i + 1}`),
    ...(c.tests || []).map((_, i) => `T${i + 1}`),
    ...(c.rules || []),
    ...regressionGuardFiles(evidence).map((_, i) => `RG${i + 1}`),
  ];
}

/** Path of the normal gate evidence for a card's round and sha. */
function evidenceFile(root, card, round, sha) {
  return statePath(root, 'evidence', card, `r${round}-${sha8(sha)}.json`);
}

/** Hash that binds refutations to the exact security verdict they answer. */
function securityHash(v) {
  if (!v) return null;
  const findings = (Array.isArray(v.findings) ? v.findings : []).map((f) => [f && f.severity, f && f.file, f && f.line, f && f.scenario]);
  return fnv1a(JSON.stringify({ at: v.at || null, sha: v.sha || null, findings }));
}

/**
 * Citation checker bound to one commit: check(file, line) -> null when the file exists at sha
 * and 1 <= line <= its line count, else a short reason. Results are cached per file.
 */
function citationChecker(root, sha) {
  const cache = new Map();
  const linesOf = (file) => {
    if (cache.has(file)) return cache.get(file);
    let n = null;
    if (git(['cat-file', '-e', `${sha}:${file}`], root).ok) {
      const r = git(['cat-file', '-p', `${sha}:${file}`], root);
      if (r.ok) {
        const text = r.stdout;
        n = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
      }
    }
    cache.set(file, n);
    return n;
  };
  return (file, line) => {
    if (typeof file !== 'string' || !file.trim()) return 'no file given';
    const f = normPath(file.trim());
    if (path.isAbsolute(f) || f.split('/').includes('..')) return `${file} must be a path relative to the repo root`;
    if (!Number.isInteger(line) || line < 1) return `no line number given for ${f}`;
    const n = linesOf(f);
    if (n === null) return `${f} does not exist at ${sha8(sha)}`;
    if (line > n) return `line ${line} is past the end of ${f} (${n} lines at ${sha8(sha)})`;
    return null;
  };
}

// Text field check: type and length (long text is cut, with a warning).
function textField(obj, key, where, { required = false, max }, problems, warnings) {
  const v = obj[key];
  if (v === undefined || v === null || v === '') {
    if (required) problems.push(`${where}.${key} is missing`);
    return '';
  }
  if (typeof v !== 'string') { problems.push(`${where}.${key} must be text`); return ''; }
  if (max && v.length > max) { warnings.push(`${where}.${key} was cut to ${max} chars`); return v.slice(0, max); }
  return v;
}

// Line field: a whole number >= 1, or absent (null).
function lineField(obj, where, problems) {
  const v = obj.line;
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && /^\d+$/.test(v)) return parseInt(v, 10);
  if (!Number.isInteger(v)) { problems.push(`${where}.line must be a whole number`); return null; }
  return v;
}

/**
 * Validates a VERDICT object's shape. -> {verdict (cleaned), problems (shape errors: not stored), warnings}
 */
function validateVerdictShape(raw) {
  const problems = [];
  const warnings = [];
  if (!isPlainObject(raw)) return { verdict: null, problems: ['the verdict file must hold one JSON object'], warnings };
  const known = ['spec', 'quality', 'checked', 'findings', 'not_run'];
  for (const k of Object.keys(raw)) if (!known.includes(k)) warnings.push(`unknown field ${k} ignored`);
  if (!['MEETS', 'MISSES'].includes(raw.spec)) problems.push('spec must be "MEETS" or "MISSES"');
  if (!['OK', 'DEFECTS'].includes(raw.quality)) problems.push('quality must be "OK" or "DEFECTS"');
  const checked = [];
  if (!Array.isArray(raw.checked)) problems.push('checked must be an array of {item, file, line, note}');
  else {
    raw.checked.forEach((c, i) => {
      const where = `checked[${i}]`;
      if (!isPlainObject(c)) { problems.push(`${where} must be an object`); return; }
      const item = typeof c.item === 'string' ? c.item.trim() : '';
      if (!item) { problems.push(`${where}.item is missing`); return; }
      if (!ITEM_RE.test(item)) problems.push(`${where}.item "${clip(item, 30)}" is not an item id (G1, T1, R1, D1)`);
      checked.push({
        item,
        file: typeof c.file === 'string' && c.file.trim() ? normPath(c.file.trim()) : null,
        line: lineField(c, where, problems),
        note: textField(c, 'note', where, { max: LIMITS.note }, problems, warnings),
      });
    });
  }
  const findings = [];
  if (!Array.isArray(raw.findings)) problems.push('findings must be an array (empty when there are none)');
  else {
    if (raw.findings.length > MAX_FINDINGS) problems.push(`at most ${MAX_FINDINGS} findings: keep the ${MAX_FINDINGS} most severe`);
    raw.findings.slice(0, MAX_FINDINGS).forEach((f, i) => {
      const where = `findings[${i}]`;
      if (!isPlainObject(f)) { problems.push(`${where} must be an object`); return; }
      if (!SEVERITIES.includes(f.severity)) problems.push(`${where}.severity must be P0, P1 or P2`);
      const out = {
        severity: f.severity,
        file: typeof f.file === 'string' && f.file.trim() ? normPath(f.file.trim()) : null,
        line: lineField(f, where, problems),
        scenario: textField(f, 'scenario', where, { required: true, max: LIMITS.scenario }, problems, warnings),
        evidence: textField(f, 'evidence', where, { max: LIMITS.evidence }, problems, warnings),
        fix: textField(f, 'fix', where, { max: LIMITS.fix }, problems, warnings),
      };
      if (f.rule !== undefined && f.rule !== null && f.rule !== '') {
        if (typeof f.rule !== 'string' || !/^R[1-9][0-9]{0,2}$/.test(f.rule)) problems.push(`${where}.rule must be a rule id like R1`);
        else out.rule = f.rule;
      }
      findings.push(out);
    });
  }
  let notRun = [];
  if (raw.not_run === undefined) notRun = [];
  else if (!Array.isArray(raw.not_run) || raw.not_run.some((x) => typeof x !== 'string')) problems.push('not_run must be an array of item ids');
  else {
    notRun = [...new Set(raw.not_run.map((x) => x.trim()).filter(Boolean))];
    for (const x of notRun) if (!ITEM_RE.test(x)) problems.push(`not_run entry "${clip(x, 30)}" is not an item id`);
  }
  return { verdict: { spec: raw.spec, quality: raw.quality, checked, findings, not_run: notRun }, problems, warnings };
}

/**
 * Applies citations, the hedge filter and the mandatory-item rule to a shape-valid verdict.
 * check: citationChecker for the sha; mandatory: item ids every card role must cover ([] for none).
 * -> {checked, findings (with valid/unknown), unknown_items, problems, verdict, blocking}
 */
function judgeVerdict(v, check, mandatory = [], checkBase = null) {
  const problems = [];
  const unknown = [];
  // RG items cite main (the base commit), not the reviewed sha.
  const noBase = () => 'no base commit is known for this item';
  const checked = v.checked.map((c, i) => {
    const rg = RG_RE.test(c.item);
    const why = (rg ? (checkBase || noBase) : check)(c.file, c.line);
    if (why && (c.file || c.line !== null)) {
      problems.push(`checked[${i}] (${c.item}): ${why}${rg ? ' (an RG item cites the line on main, at the base commit, that already enforces the behaviour)' : ''}`);
    }
    const valid = !why;
    // checked needs a line that proves the item; a hedge without one is unknown too
    if (!valid && !unknown.includes(c.item)) unknown.push(c.item);
    return { ...c, valid, hedge: hasHedge(c.note) };
  });
  const findings = v.findings.map((f, i) => {
    const why = check(f.file, f.line);
    if (why && (f.file || f.line !== null)) problems.push(`findings[${i}]: ${why}`);
    const valid = !why;
    const hedged = hasHedge(`${f.scenario} ${f.evidence} ${f.fix}`);
    const isUnknown = hedged && !valid;
    if (isUnknown) unknown.push(`F${i + 1}`);
    return { ...f, valid, unknown: isUnknown };
  });
  const validChecked = new Set(checked.filter((c) => c.valid).map((c) => c.item));
  const notRun = new Set(v.not_run);
  for (const item of mandatory) {
    if (!validChecked.has(item) && !notRun.has(item) && !unknown.includes(item)) unknown.push(item);
  }
  // An item that was checked validly elsewhere is not unknown.
  const unknownItems = unknown.filter((x) => /^F\d+$/.test(x) || !validChecked.has(x));
  const blocking = findings.filter((f) => f.severity === 'P0' || f.severity === 'P1').length;
  const definiteFail = v.spec === 'MISSES' || v.quality === 'DEFECTS'
    || findings.some((f) => (f.severity === 'P0' || f.severity === 'P1') && !f.unknown)
    || mandatory.some((m) => notRun.has(m) && !validChecked.has(m));
  const verdict = definiteFail ? 'fail' : unknownItems.length ? 'unknown' : 'pass';
  return { checked, findings, unknown_items: unknownItems, problems, verdict, blocking };
}

/** Group key of an acceptance verdict: fnv of its sorted item ids (checked and not_run). */
function groupKey(v) {
  const ids = [...new Set([...v.checked.map((c) => c.item), ...v.not_run])].sort();
  return fnv1a(ids.join(','));
}

// Loads the card a verdict is about: a stored card, a gold card, or FINISH (acceptance).
function reviewedCard(root, id, role) {
  if (id === 'FINISH') {
    if (role !== 'acceptance') return { error: 'card FINISH takes only --role acceptance' };
    return { card: null };
  }
  if (!ID_RE.test(id)) return { error: `bad card id: ${id}` };
  const c = loadCard(root, id);
  if (c) return { card: normalizeCard(c) };
  const g = loadGoldCard(root, id);
  if (g) return { card: g.card, gold: true };
  return { error: `no card ${id}` };
}

/**
 * Reads an agent's JSON input file. Only files inside factory/state/inbox/ are read; a parse
 * error gives the position only, never the file's text. -> {data, path} | {error}
 */
function readInput(ctx, file) {
  const ip = inboxPath(ctx.root, file, { kind: 'file', cwd: process.cwd() });
  if (!ip.ok) return { error: ip.problem };
  try {
    return { data: readJSON(ip.path), path: ip.path };
  } catch (e) {
    if (e.code === 'ENOENT') return { error: `file not found: ${file}` };
    const where = String(e.message || '').split(': bad JSON: ')[1];
    return { error: where ? `${file}: bad JSON: ${where}` : `${file}: cannot be read` };
  }
}

/** Deletes a consumed inbox file (only inside the inbox). */
function consumeInput(root, p) {
  if (p) removeInbox(root, p);
}

/** Path relative to root with forward slashes. */
function rel(root, p) { return path.relative(root, p).split(path.sep).join('/'); }

async function cmdVerdictAdd(argv, ctx) {
  const { root, flags } = ctx;
  const file = ctx.positional[0];
  if (!file) usage('usage: verdict add <file> --card <id> --round <r> --role <reviewer|security|acceptance|recheck> --sha <S>');
  const id = typeof flags.card === 'string' ? flags.card : usage('--card <id> is required');
  const role = typeof flags.role === 'string' ? flags.role : usage('--role is required');
  if (!ROLES.includes(role)) usage(`--role must be one of ${ROLES.join(', ')}`);
  const round = parseRound(flags.round, { allowRc: true });
  if (typeof flags.sha !== 'string') usage('--sha <S> is required');
  const fail = (problems, extra = {}) => ({ ok: false, stored: null, verdict: null, unknown_items: [], blocking: 0, problems, ...extra });
  const sha = resolveSha(root, flags.sha);
  if (!sha) return fail([`${flags.sha} is not a commit in this repo`]);
  const who = reviewedCard(root, id, role);
  if (who.error) return fail([who.error]);
  const input = readInput(ctx, file);
  if (input.error) return fail([input.error]);
  const shape = validateVerdictShape(input.data);
  if (shape.problems.length) return fail(shape.problems.slice(0, 20), { warnings: shape.warnings.slice(0, 10), stored_nothing: true });
  const v = shape.verdict;
  // The round's gate evidence names the regression-guard files (RG items) and main's base commit.
  const evidence = CARD_ROLES.includes(role) && who.card && round !== 'rc' ? readJSON(evidenceFile(root, id, round, sha), null) : null;
  const mandatory = CARD_ROLES.includes(role) && who.card ? mandatoryItems(who.card, evidence) : [];
  const baseSha = evidence && typeof evidence.base === 'string' ? resolveSha(root, evidence.base) : null;
  const warnings = [...shape.warnings];
  if (who.card) {
    const known = new Set([...mandatory, ...(who.card.covers || [])]);
    const extra = [...new Set([...v.checked.map((c) => c.item), ...v.not_run])].filter((x) => !known.has(x));
    if (extra.length) warnings.push(`items not on card ${id}: ${extra.join(', ')}`);
  }
  const j = judgeVerdict(v, citationChecker(root, sha), mandatory, baseSha ? citationChecker(root, baseSha) : null);
  const stored = {
    card: id, round, role, sha, at: nowISO(),
    verdict: j.verdict, unknown_items: j.unknown_items, blocking: j.blocking,
    spec: v.spec, quality: v.quality, checked: j.checked, findings: j.findings, not_run: v.not_run,
    problems: j.problems,
  };
  const target = verdictPath(root, id, round, role, sha, role === 'acceptance' ? groupKey(v) : null);
  writeJSON(target, stored);
  // Refutations answered the security verdict this one replaces: they no longer apply.
  if (role === 'security') fs.rmSync(refutePath(root, id, round, sha), { force: true });
  appendLedger(root, { ev: 'verdict', card: id, round, role, sha, verdict: j.verdict, blocking: j.blocking, unknown: j.unknown_items.length, problems: j.problems.length });
  if (!j.problems.length) consumeInput(root, input.path);
  return {
    ok: j.problems.length === 0,
    stored: rel(root, target),
    verdict: j.verdict,
    unknown_items: j.unknown_items,
    blocking: j.blocking,
    problems: j.problems.slice(0, 20),
    ...(warnings.length ? { warnings: warnings.slice(0, 10) } : {}),
  };
}

/**
 * Validates refutation entries against a stored security verdict. check: citationChecker.
 * -> {entries (cleaned, each with valid), problems, refuted, kept}
 * refuted = P0/P1 findings with a valid refutation; kept = P0/P1 findings that stand.
 */
function judgeRefutes(raw, verdict, check) {
  const problems = [];
  const entries = [];
  const list = Array.isArray(raw) ? raw : isPlainObject(raw) && Array.isArray(raw.refutes) ? raw.refutes : null;
  if (!list) return { entries, problems: ['the refute file must hold a JSON array of {finding, refuted, file, line, reason}'], refuted: 0, kept: 0 };
  const findings = Array.isArray(verdict.findings) ? verdict.findings : [];
  list.forEach((e, i) => {
    const where = `[${i}]`;
    if (!isPlainObject(e)) { problems.push(`${where} must be an object`); return; }
    const idx = typeof e.finding === 'string' && /^\d+$/.test(e.finding) ? parseInt(e.finding, 10) : e.finding;
    if (!Number.isInteger(idx) || idx < 0 || idx >= findings.length) {
      problems.push(`${where}.finding must be a 0-based index into the security verdict's findings (0..${findings.length - 1})`);
      return;
    }
    if (typeof e.refuted !== 'boolean') { problems.push(`${where}.refuted must be true or false`); return; }
    const file = typeof e.file === 'string' && e.file.trim() ? normPath(e.file.trim()) : null;
    const line = Number.isInteger(e.line) ? e.line : typeof e.line === 'string' && /^\d+$/.test(e.line) ? parseInt(e.line, 10) : null;
    let reason = typeof e.reason === 'string' ? e.reason : '';
    if (reason.length > LIMITS.reason) reason = reason.slice(0, LIMITS.reason);
    let valid = false;
    if (e.refuted) {
      const why = check(file, line);
      if (why) problems.push(`${where} (finding ${idx}): a refutation needs a valid file:line at the sha: ${why}`);
      else if (!reason.trim()) problems.push(`${where} (finding ${idx}): give the reason the line prevents the scenario`);
      else valid = true;
    }
    entries.push({ finding: idx, refuted: e.refuted, file, line, reason, valid });
  });
  const blockingIdx = findings.map((f, i) => (f.severity === 'P0' || f.severity === 'P1' ? i : -1)).filter((i) => i >= 0);
  const refutedSet = new Set(entries.filter((e) => e.refuted && e.valid).map((e) => e.finding));
  const refuted = blockingIdx.filter((i) => refutedSet.has(i)).length;
  return { entries, problems, refuted, kept: blockingIdx.length - refuted };
}

async function cmdRefuteAdd(argv, ctx) {
  const { root, flags } = ctx;
  const file = ctx.positional[0];
  if (!file) usage('usage: refute add <file> --card <id> --round <r> --sha <S>');
  const id = typeof flags.card === 'string' ? flags.card : usage('--card <id> is required');
  const round = parseRound(flags.round, { allowRc: false });
  if (typeof flags.sha !== 'string') usage('--sha <S> is required');
  const fail = (problems) => ({ ok: false, stored: null, refuted: 0, kept: 0, problems });
  const sha = resolveSha(root, flags.sha);
  if (!sha) return fail([`${flags.sha} is not a commit in this repo`]);
  if (!ID_RE.test(id) || !loadCard(root, id)) return fail([`no card ${id}`]);
  const sec = loadVerdict(root, id, round, 'security', sha);
  if (!sec) return fail([`no security verdict stored for ${id} round ${round} at ${sha8(sha)}: store it with verdict add first`]);
  const input = readInput(ctx, file);
  if (input.error) return fail([input.error]);
  const j = judgeRefutes(input.data, sec, citationChecker(root, sha));
  if (!j.entries.length && j.problems.length) return fail(j.problems.slice(0, 20));
  const target = refutePath(root, id, round, sha);
  writeJSON(target, { card: id, round, sha, at: nowISO(), verdict_hash: securityHash(sec), entries: j.entries, refuted: j.refuted, kept: j.kept });
  appendLedger(root, { ev: 'refute', card: id, round, sha, refuted: j.refuted, kept: j.kept });
  if (!j.problems.length) consumeInput(root, input.path);
  return { ok: j.problems.length === 0, stored: rel(root, target), refuted: j.refuted, kept: j.kept, problems: j.problems.slice(0, 20) };
}

const commands = {
  'verdict add': cmdVerdictAdd,
  'refute add': cmdRefuteAdd,
};

const help = {
  'verdict add': 'verdict add <file> --card <id> --round <r> --role <reviewer|security|acceptance|recheck> --sha <S>',
  'refute add': 'refute add <file> --card <id> --round <r> --sha <S>',
};

module.exports = {
  ROLES, CARD_ROLES, HEDGE_WORDS, ITEM_RE, RG_RE, MAX_FINDINGS,
  hasHedge, sha8, resolveSha, parseRound, verdictPath, refutePath, loadVerdict, loadRefutes, listVerdicts,
  mandatoryItems, regressionGuardFiles, evidenceFile, securityHash, citationChecker, validateVerdictShape, judgeVerdict,
  judgeRefutes, groupKey, readInput, consumeInput,
  commands, help,
};
