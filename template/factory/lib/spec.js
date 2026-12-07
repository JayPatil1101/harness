'use strict';
// SPEC.md parsing and the `spec check` command. The owner writes SPEC.md; the factory reads
// its done-means items (D1, D2, ...) and rules (R1, R2, ...) and refuses to plan while
// required sections are missing or placeholder text is left.

const fs = require('node:fs');
const path = require('node:path');

/** Sections SPEC.md must have: a heading containing each phrase (case and apostrophe style ignored). */
const REQUIRED_SECTIONS = Object.freeze(["What we're building", 'Done means', 'Rules']);

// A list line holding an item id: "- D1: text", "* **D1**: text", "1. D1. text", "**D1:** text", "D1 - text".
const ITEM_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|__)?([DR])(\d{1,3})(?:\*\*|__)?\s*(?:[:.)]|\s[-–—])\s*(?:\*\*|__)?\s*(.*)$/;

// HTML tags that are not placeholders (a spec may name them: "<script> shows as plain text").
const HTML_TAGS = new Set(['a', 'b', 'i', 'u', 'p', 'br', 'hr', 'em', 'strong', 'code', 'pre', 'kbd', 'sub', 'sup', 'div', 'span',
  'img', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'col', 'colgroup', 'details',
  'summary', 'blockquote', 'small', 'mark', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'del', 's', 'ins', 'q', 'cite', 'abbr',
  'time', 'var', 'samp', 'wbr', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'picture', 'source', 'video', 'audio', 'track',
  'canvas', 'svg', 'iframe', 'embed', 'object', 'script', 'noscript', 'style', 'link', 'meta', 'base', 'html', 'head',
  'body', 'title', 'header', 'footer', 'main', 'nav', 'section', 'article', 'aside', 'form', 'input', 'button', 'select',
  'option', 'optgroup', 'textarea', 'label', 'fieldset', 'legend', 'datalist', 'output', 'progress', 'meter', 'dialog',
  'template', 'slot', 'map', 'area']);

const PLACEHOLDER_WORDS = /\b(TODO|REPLACE)\b/;
// Ends every placeholder problem: real text that looks like a placeholder passes in backticks.
const BACKTICK_HINT = '(if this is real text, put it in backticks: `like this`)';

function normHeading(s) {
  return s.toLowerCase().replace(/[‘’`]/g, "'").replace(/\s+/g, ' ').trim();
}

// Finds <...> placeholders in a line (inline code already removed). Returns the first one or null.
function findPlaceholder(line) {
  const re = /<([A-Za-z/][^<>\n]*)>/g; // "x < y and y > z" is not a placeholder
  let m;
  while ((m = re.exec(line))) {
    const inner = m[1].trim();
    if (/^(https?:|mailto:)/i.test(inner)) continue; // autolink
    const tag = /^\/?([a-z][a-z0-9]*)(\s[^<>]*)?\/?$/i.exec(inner);
    if (tag && HTML_TAGS.has(tag[1].toLowerCase()) && (!tag[2] || /=/.test(tag[2]))) continue; // real HTML tag
    return m[0];
  }
  return null;
}

/**
 * Parses SPEC.md text. -> {ok, done_means:[{id,text}], rules:[{id,text}], problems:[], warnings:[], sections:[],
 *   limits:{max_cards, max_hours}} (limits from the 'Budget and limits' section, null when not given)
 */
function parseSpecText(text) {
  const problems = [];
  const warnings = [];
  const done = [];
  const rules = [];
  const seen = new Map();
  const sections = [];
  // Drop HTML comments (owner instructions in the template) but keep line numbers.
  const src = String(text).replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ''));
  const lines = src.split('\n');
  let inFence = false;
  let placeholderLines = 0;
  let section = '';
  const limits = { max_cards: null, max_hours: null };
  lines.forEach((raw, idx) => {
    const n = idx + 1;
    if (/^\s*(```|~~~)/.test(raw)) { inFence = !inFence; return; }
    if (inFence) return;
    const line = raw.replace(/`[^`\n]*`/g, '');
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) sections.push(h[1]);
    const ph = findPlaceholder(line);
    if (ph) {
      placeholderLines++;
      if (placeholderLines <= 10) problems.push(`line ${n}: placeholder ${ph} is still there: replace it with your own words ${BACKTICK_HINT}`);
    } else if (PLACEHOLDER_WORDS.test(line)) {
      placeholderLines++;
      if (placeholderLines <= 10) problems.push(`line ${n}: "${PLACEHOLDER_WORDS.exec(line)[1]}" is still there: finish this line ${BACKTICK_HINT}`);
    }
    if (h) section = normHeading(h[1]);
    if (/budget|limit/.test(section)) readLimits(line, limits);
    const m = ITEM_RE.exec(line);
    if (!m) return;
    const id = m[1] + String(parseInt(m[2], 10));
    const itemText = m[3].replace(/\s+$/, '');
    if (seen.has(id)) { problems.push(`line ${n}: ${id} is defined twice (also line ${seen.get(id)})`); return; }
    seen.set(id, n);
    if (!itemText) { problems.push(`line ${n}: ${id} has no text`); return; }
    (m[1] === 'D' ? done : rules).push({ id, text: itemText });
  });
  if (placeholderLines > 10) problems.push(`${placeholderLines - 10} more lines still hold placeholders`);
  const heads = sections.map(normHeading);
  for (const s of REQUIRED_SECTIONS) {
    if (!heads.some((hd) => hd.includes(normHeading(s)))) problems.push(`missing section: add a heading "## ${s}"`);
  }
  if (!done.length) problems.push('no done-means items: add lines like "- D1: <something a user can do that must work>" under "## Done means"');
  if (!rules.length) warnings.push('no rules (R1, R2, ...): fine if nothing must never happen');
  const gaps = (list, letter) => {
    const nums = list.map((x) => parseInt(x.id.slice(1), 10)).sort((a, b) => a - b);
    nums.forEach((v, i) => { if (v !== i + 1) warnings.push(`${letter} items are not numbered 1, 2, 3...: ${list.map((x) => x.id).join(', ')}`); });
  };
  gaps(done, 'D');
  gaps(rules, 'R');
  const uniqueWarnings = [...new Set(warnings)];
  return { ok: problems.length === 0, done_means: done, rules, problems, warnings: uniqueWarnings, sections, limits };
}

// Reads "at most N cards" and "at most N hours" from a line of the 'Budget and limits' section.
function readLimits(line, limits) {
  const c = /\bat most\s+(\d{1,4})\s+(?:\w+\s+)?cards?\b/i.exec(line);
  if (c) limits.max_cards = limits.max_cards === null ? parseInt(c[1], 10) : Math.min(limits.max_cards, parseInt(c[1], 10));
  const hrs = /\bat most\s+(\d{1,4}(?:\.\d+)?)\s*(?:h|hrs?|hours?)\b/i.exec(line);
  if (hrs) {
    const v = parseFloat(hrs[1]);
    if (v > 0) limits.max_hours = limits.max_hours === null ? v : Math.min(limits.max_hours, v);
  }
}

/**
 * The limits that apply: the smaller of SPEC.md's 'Budget and limits' ("at most N cards", "at most
 * N hours") and config budget.max_cards / budget.max_hours (D8). spec: a parseSpec result (or null).
 * -> {max_cards, max_hours, from: {max_cards: "spec"|"config", max_hours: "spec"|"config"}}
 */
function effectiveLimits(cfg, spec) {
  const budget = (cfg && cfg.budget) || {};
  const sl = (spec && spec.limits) || {};
  const out = { from: {} };
  for (const [k, def] of [['max_cards', 60], ['max_hours', 8]]) {
    const c = Number.isFinite(budget[k]) ? budget[k] : def;
    const s = Number.isFinite(sl[k]) ? sl[k] : null;
    out[k] = s !== null && s < c ? s : c;
    out.from[k] = s !== null && s < c ? 'spec' : 'config';
  }
  return out;
}

/** Absolute path of SPEC.md in the main checkout. */
function specPath(root) { return path.join(root, 'SPEC.md'); }

/** Parses <root>/SPEC.md. A missing file gives ok:false with one problem. Same shape as parseSpecText. */
function parseSpec(root) {
  let text;
  try { text = fs.readFileSync(specPath(root), 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { ok: false, done_means: [], rules: [], problems: ['SPEC.md is missing: write it in the prototype folder'], warnings: [], sections: [], limits: { max_cards: null, max_hours: null } };
  }
  return parseSpecText(text);
}

/** Map of item id -> text for D and R items of a parsed spec. */
function specIndex(spec) {
  const map = new Map();
  for (const it of [...(spec?.done_means || []), ...(spec?.rules || [])]) map.set(it.id, it.text);
  return map;
}

const commands = {
  'spec check': async (argv, ctx) => {
    const s = parseSpec(ctx.root);
    return { ok: s.ok, done_means: s.done_means, rules: s.rules, limits: s.limits, problems: s.problems, warnings: s.warnings };
  },
};

const help = { 'spec check': 'spec check' };

module.exports = { REQUIRED_SECTIONS, HTML_TAGS, parseSpecText, parseSpec, specPath, specIndex, effectiveLimits, commands, help };
