'use strict';
// Gold calibration (blueprint 4.6): small Node.js changes with known answers, reviewed in the
// platform check exactly like normal cards. Most hold one planted defect at an exact line, one is
// clean, and at least one is risk L so the L reviewer model is calibrated too. The reviewer must
// catch every defect (a P0/P1 finding within 3 lines) and must not fail the clean one; otherwise
// A-CALIB stops the factory.
//
// The gold set ships as factory/calibration/gold.json in the kit template; `fac init` moves it to
// factory/state/gold/items.json (git-ignored, hidden by the guard) before the first commit, so the
// answers never enter git (D5). Shape: [{id, card, files_base:{path: text}, files_after:{path:
// text}, defect:{file, line, kind} | null}]
// gold setup: per item a base commit (main's tree, without factory/calibration, plus files_base)
//   and an after commit (plus files_after), made with git plumbing; the after commit is kept under
//   refs/factory/g/<id>. Gold cards (card fields + base + sha, no defect data) go to
//   factory/state/gold/cards/<id>.json; the setup record with the answers to
//   factory/state/gold/made.json (hidden).
// gold check: reads the reviewer verdict stored for each item's sha -> board.platform.gold.
// gold clean: deletes the refs.

const fs = require('node:fs');
const U = require('./util');
const { statePath, mutate, goldItemsPath, moveGoldSet } = require('./state');
const { validateCard, computeTier, riskRank } = require('./cards');
const { mainBranch, raiseAlarm, identityEnv } = require('./train');
const { buildTree, commitTree, readVerdicts, catches, blockingOf } = require('./canary');

const GOLD_ID = /^G9[0-9]$/;
const REF_PREFIX = 'refs/factory/g/';

/** Absolute path of the gold set (moved there by fac init). */
function goldPath(root) { return goldItemsPath(root); }

/** Absolute path of the gold setup record (shas and answers; hidden). */
function madePath(root) { return statePath(root, 'gold', 'made.json'); }

function badPath(p) {
  return typeof p !== 'string' || !p || p.startsWith('/') || U.normPath(p).split('/').includes('..') || U.matchAny(['factory/**', '.git/**', '.claude/**', 'SPEC.md', 'spec/**'], p);
}

/** Loads and checks the gold set. -> {items, problems} */
function loadGold(root) {
  let data;
  // A prototype made before init moved the set: move it now (same rules as init).
  if (!fs.existsSync(goldPath(root))) { try { moveGoldSet(root); } catch { /* reported below */ } }
  try { data = U.readJSON(goldPath(root)); } catch (e) {
    return { items: [], problems: [e.code === 'ENOENT' ? 'factory/state/gold/items.json is missing: run node factory/fac.js init (it moves the gold set there)' : e.message] };
  }
  const items = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : null);
  if (!items || !items.length) return { items: [], problems: ['factory/state/gold/items.json must hold a list of items'] };
  const problems = [];
  const seen = new Set();
  for (const it of items) {
    const id = it && it.id;
    const p = `${id || '(no id)'}: `;
    if (!U.isPlainObject(it) || !GOLD_ID.test(String(id))) { problems.push(`${p}id must be G90-G99`); continue; }
    if (seen.has(id)) problems.push(`${p}id appears twice`);
    seen.add(id);
    if (!U.isPlainObject(it.card) || it.card.id !== id) problems.push(`${p}card must be an object with id ${id}`);
    for (const k of ['files_base', 'files_after']) {
      if (!U.isPlainObject(it[k])) { problems.push(`${p}${k} must map paths to text`); continue; }
      for (const [f, t] of Object.entries(it[k])) {
        if (badPath(f)) problems.push(`${p}${k} path "${f}" is not allowed`);
        if (typeof t !== 'string') problems.push(`${p}${k}["${f}"] must be text`);
      }
    }
    if (it.defect !== null) {
      const d = it.defect;
      const text = U.isPlainObject(d) && U.isPlainObject(it.files_after) ? it.files_after[d.file] : undefined;
      if (!U.isPlainObject(d) || typeof text !== 'string') problems.push(`${p}defect must be null or {file, line, kind} with file in files_after`);
      else if (!Number.isInteger(d.line) || d.line < 1 || d.line > text.split('\n').length) problems.push(`${p}defect line ${d.line} is outside ${d.file}`);
    }
  }
  if (!items.some((it) => it && it.defect === null)) problems.push('the gold set needs one clean item (defect null)');
  return { items, problems };
}

async function cmdSetup(argv, ctx) {
  const { root, cfg } = ctx;
  const { items, problems } = loadGold(root);
  if (problems.length) return { ok: false, items: [], problems };
  const main = U.headSha(root, mainBranch(cfg));
  if (!main) return { ok: false, items: [], problems: [`branch ${mainBranch(cfg)} does not resolve`] };
  // Gold cards must pass the normal card rules; the risk is raised to the project's tier when needed.
  const cards = {};
  for (const it of items) {
    const card = U.clone(it.card);
    const tier = computeTier(card.may_touch, cfg);
    if (riskRank(card.risk) < riskRank(tier)) card.risk = tier;
    const probs = validateCard(card, { cfg, spec: null });
    if (probs.length) problems.push(...probs);
    cards[it.id] = card;
  }
  if (problems.length) return { ok: false, items: [], problems: problems.slice(0, 40) };

  const env = identityEnv(root);
  const mainTree = `${main}^{tree}`;
  const out = [];
  const hidden = [];
  // V1-6 (part): the base commit reuses main's own message, so `git log` of a gold base does not
  // name the gold item. The G9x ids and the empty covers_text still differ from a normal card.
  const mainMsg = U.gitOut(['log', '-1', '--format=%B', main], root).replace(/\s+$/, '') || 'Update';
  for (const it of items) {
    const card = cards[it.id];
    const baseTree = buildTree(root, mainTree, { files: it.files_base, remove: ['factory/calibration'] });
    const base = commitTree(root, baseTree, [main], `${mainMsg}\n`, env);
    const afterTree = buildTree(root, baseTree, { files: it.files_after });
    const sha = commitTree(root, afterTree, [base], `${card.title}\n\nCard: ${it.id}\nRound: 0\n`, env);
    U.gitOut(['update-ref', `${REF_PREFIX}${it.id}`, sha], root);
    out.push({ id: it.id, base, sha, risk: card.risk });
    hidden.push({ id: it.id, base, sha, defect: it.defect });
  }
  await mutate(root, () => {
    fs.mkdirSync(statePath(root, 'gold', 'cards'), { recursive: true });
    for (const o of out) U.writeJSON(statePath(root, 'gold', 'cards', `${o.id}.json`), { ...cards[o.id], base: o.base, sha: o.sha });
    U.writeJSON(madePath(root), { made: U.nowISO(), main, items: hidden });
    return { ev: 'gold-setup', items: out.map((o) => o.id) };
  });
  return { ok: true, items: out };
}

async function cmdCheck(argv, ctx) {
  const { root } = ctx;
  const rec = U.readJSON(madePath(root), null);
  if (!rec || !Array.isArray(rec.items) || !rec.items.length) return { ok: false, items: [], problems: ['no gold items: run gold setup first'] };
  const results = [];
  const missing = [];
  for (const it of rec.items) {
    const found = readVerdicts(root, it.id, { role: 'reviewer', sha: it.sha });
    if (!found.length) { missing.push(it.id); continue; }
    const v = found[0].verdict; // the newest stored review decides
    const ok = it.defect ? catches(v, it.defect.file, it.defect.line) : blockingOf(v).length === 0;
    results.push({ id: it.id, expected: it.defect ? 'defect' : 'clean', ok });
  }
  if (missing.length) {
    return { ok: false, items: results, missing, problems: [`no reviewer verdict stored yet for ${missing.join(', ')}: gold check waits for every gold review`] };
  }
  const ok = results.every((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  await mutate(root, (board) => {
    board.platform.gold = { ok, at: U.nowISO(), items: results.map((r) => ({ id: r.id, ok: r.ok })) };
    const evs = [{ ev: 'gold-check', ok, failed: failed.map((r) => r.id) }];
    if (!ok) {
      const missed = failed.filter((r) => r.expected === 'defect').map((r) => r.id);
      const falseFail = failed.filter((r) => r.expected === 'clean').map((r) => r.id);
      evs.push(raiseAlarm(board, 'A-CALIB', `gold check failed: ${[
        missed.length ? `missed the planted defect in ${missed.join(', ')}` : '',
        falseFail.length ? `failed the clean change ${falseFail.join(', ')}` : '',
      ].filter(Boolean).join('; ')}. Advice: ask the owner, then route every review to opus (node factory/fac.js config set models.reviewer "{\\"L\\":\\"opus\\",\\"M\\":\\"opus\\",\\"H\\":\\"opus\\"}" --owner "<the owner's words>"), close this alarm and run the platform check again.`));
    }
    return evs;
  });
  return {
    ok, items: results,
    ...(ok ? {} : { alarm: 'A-CALIB', advice: 'ask the owner, then route every review to opus: config set models.reviewer {"L":"opus","M":"opus","H":"opus"} --owner "<the owner\'s words>", close A-CALIB, run the platform check again' }),
  };
}

async function cmdClean(argv, ctx) {
  const { root } = ctx;
  const r = U.git(['for-each-ref', '--format=%(refname)', REF_PREFIX], root);
  const refs = r.ok ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  for (const ref of refs) U.git(['update-ref', '-d', ref], root);
  if (refs.length) await mutate(root, () => ({ ev: 'gold-clean', refs: refs.length }));
  return { ok: true, removed: refs };
}

const commands = { 'gold setup': cmdSetup, 'gold check': cmdCheck, 'gold clean': cmdClean };
const help = { 'gold setup': 'gold setup', 'gold check': 'gold check', 'gold clean': 'gold clean' };

module.exports = { goldPath, madePath, loadGold, commands, help };
