'use strict';
// The codebase study. new-prototype.sh --codebase copies the owner's code into codebase/, a
// read-only reference (protected in config and in the guard). Before the first plan is saved, the
// plan workflow's planner studies it and writes notes into the inbox; `codebase save <file>`
// checks them and stores them as spec/codebase.md, which plan save then commits with the rest of
// the spec. Agents never write spec/ themselves. With no codebase/ folder nothing here applies.

const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic, usage, clip } = require('./util');
const { loadBoard, mutate } = require('./state');
const { inboxFile, consumeInbox } = require('./wave');
const { scanSecrets } = require('./build');

const NOTES_FILE = 'spec/codebase.md';
const NOTES_MAX = 16000;
/** Headings the notes must have (any level from # to ###; more words after the name are fine). */
const NOTES_HEADINGS = Object.freeze(['Stack', 'Folder map', 'How to run and test', 'House style', 'Frontend']);

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * -> {codebase: codebase/ is a folder, studied: spec/codebase.md exists,
 *     study: the planner must study codebase/ before it plans (codebase, not studied, no plan saved)}
 */
function codebaseState(root, board) {
  const codebase = isDir(path.join(root, 'codebase'));
  const studied = fs.existsSync(path.join(root, ...NOTES_FILE.split('/')));
  const saved = Boolean(board && board.plan && board.plan.saved);
  return { codebase, studied, study: codebase && !studied && !saved };
}

/** Problems with the notes text (no secret text is ever repeated). -> [problem] */
function notesProblems(text) {
  const problems = [];
  if (!text.trim()) return ['the notes are empty'];
  if (text.length > NOTES_MAX) problems.push(`the notes are ${text.length} characters; keep them under ${NOTES_MAX} (short facts, not copied code)`);
  const lines = text.split('\n');
  for (const name of NOTES_HEADINGS) {
    const want = name.toLowerCase();
    const has = lines.some((l) => {
      const m = /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(l);
      return m && (m[1].toLowerCase() === want || m[1].toLowerCase().startsWith(`${want} `) || m[1].toLowerCase().startsWith(`${want}:`));
    });
    if (!has) problems.push(`missing the heading "## ${name}"`);
  }
  const found = scanSecrets(lines.map((t, i) => ({ file: NOTES_FILE, line: i + 1, text: t })));
  for (const f of found.slice(0, 5)) problems.push(`line ${f.line} looks like a secret (${f.kind}): leave keys and passwords out of the notes`);
  return problems;
}

async function cmdCodebaseSave(argv, ctx) {
  const fileArg = ctx.positional[0];
  if (!fileArg) usage('usage: codebase save <file>   (the study notes, written into factory/state/inbox/)');
  const { root } = ctx;
  const refuse = (st) => {
    if (!st.codebase) return 'there is no codebase/ folder, so there is nothing to study';
    if (st.studied) return `${NOTES_FILE} exists already: the codebase was studied once, and the notes stay as they are`;
    if (!st.study) return 'a plan is saved, so the spec (and spec/codebase.md) is frozen';
    return null;
  };
  const early = refuse(codebaseState(root, loadBoard(root)));
  if (early) return { ok: false, problems: [early] };
  const where = inboxFile(root, fileArg, { kind: 'file' });
  if (!where.ok) return { ok: false, problems: [where.problem] };
  let text;
  try { text = fs.readFileSync(where.path, 'utf8'); } catch (e) {
    return { ok: false, problems: [`could not read ${fileArg}: ${clip(e.message, 200)}`] };
  }
  text = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\s*$/, '\n');
  const problems = notesProblems(text);
  if (problems.length) return { ok: false, problems };
  let out = null;
  await mutate(root, (board) => {
    const why = refuse(codebaseState(root, board));
    if (why) { out = { ok: false, problems: [why] }; return false; }
    writeFileAtomic(path.join(root, ...NOTES_FILE.split('/')), text);
    const lines = text.split('\n').length - 1;
    out = { ok: true, file: NOTES_FILE, lines, note: 'plan save commits it with the rest of the spec' };
    return { ev: 'codebase-save', file: NOTES_FILE, lines };
  });
  if (out && out.ok) consumeInbox(root, where.path);
  return out;
}

const commands = { 'codebase save': cmdCodebaseSave };
const help = { 'codebase save': 'codebase save <file>' };

module.exports = { NOTES_FILE, NOTES_HEADINGS, NOTES_MAX, codebaseState, notesProblems, commands, help };
