#!/usr/bin/env node
'use strict';
// tools/import.js: helpers for new-prototype.sh. Node built-ins only.
//
//   node tools/import.js spec <bundle> <stage-dir> [--codebase-given]
//       Checks a spec bundle and writes its files (SPEC.md and spec/...) into <stage-dir>, a new
//       empty folder. Nothing is written when the bundle is refused.
//   node tools/import.js codebase <source-folder> <dest-folder> [--git]
//       Copies a codebase into <dest-folder> (a new folder). With --git (the source is the top
//       folder of a git repo, or a fresh clone) it copies exactly the files git lists there:
//       committed files, plus new files that its .gitignore (and .git/info/exclude) do not exclude.
//       Without --git it copies the whole folder, minus .git, installed packages and build output.
//       Either way it leaves out .env files, keys and other secret files (the names the project's
//       guard blocks, so agents can read all of codebase/), links and files over 5 MB, and prints
//       each skipped file or folder.
//
// Exit 0 when it worked (the report is on stdout). Exit 1 with one "Stopped: ..." line on
// stderr when it refused or failed.
//
// The spec bundle (the contract with the Idea to Build web app):
// - One Markdown file (build.md) or a .zip.
// - Markdown: everything before the first marker line is SPEC.md. A marker line is exactly
//   "<!-- file: spec/<path> -->" alone on a line. The text after a marker, up to the next marker
//   or the end, is that file, without one leading and one trailing blank line.
// - Zip: only SPEC.md and files under spec/. Anything else is refused, as are absolute paths,
//   "..", links and folders outside spec/. It is unpacked into the stage folder, checked, and
//   only then copied into the project by new-prototype.sh.
// - <path> uses only a-z 0-9 - _ . / , holds no "..", does not start with "/", and ends in
//   .md .json .svg .mmd .csv or .txt. These are refused too, because they would go wrong later:
//   a name that starts with "." (git skips some, like spec/.git/), a name the guard treats as a
//   secret or a hidden record (an agent reading spec/ would trip a stop alarm), spec/readme.md
//   (on a Mac it would replace the kit's spec/README.md) and spec/codebase.md (the codebase
//   study writes it).

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

// The project's guard decides which names are secret or hidden. This file uses the same rules, so
// the lists can never drift apart.
const GUARD = path.join(__dirname, '..', 'template', '.claude', 'hooks', 'guard.js');
let guardRules = null;
function guard() {
  if (!guardRules) {
    try { guardRules = require(GUARD); } catch (e) {
      refuse(`the kit looks incomplete: ${GUARD} could not be loaded (${e.code || e.message})`);
    }
  }
  return guardRules;
}

const MB = 1024 * 1024;
const BUNDLE_MAX = 20 * MB; // the bundle file itself
const SPEC_FILE_MAX = 5 * MB; // one file inside a bundle
const SPEC_TOTAL_MAX = 20 * MB; // every file inside a bundle
const ZIP_ENTRIES_MAX = 500;
const CODEBASE_FILE_MAX = 5 * MB;
const CODEBASE_WARN = 200 * MB;
const EXTENSIONS = ['.md', '.json', '.svg', '.mmd', '.csv', '.txt'];
const MARKER = /^<!-- file: (.*) -->$/;
const NEAR_MARKER = /^\s*<!--\s*file\s*:/i;

class Refused extends Error {}
const refuse = (msg) => { throw new Refused(msg); };

// ---------------------------------------------------------------- spec paths

/** Why a bundle path is not allowed (a plain sentence), or null when it is fine. */
function specPathProblem(p) {
  const s = String(p);
  if (!s) return 'the path is empty';
  if (s.includes('..')) return `"${s}" holds "..": a spec file may not point outside the spec/ folder`;
  if (s.startsWith('/')) return `"${s}" starts with "/": use a path inside spec/, like spec/flow.md`;
  if (!s.startsWith('spec/')) return `"${s}" is not inside spec/: extra files go in spec/, like spec/flow.md`;
  const rest = s.slice('spec/'.length);
  if (!/^[a-z0-9._/-]+$/.test(rest)) return `"${s}" may use only a-z, 0-9, -, _, . and / after spec/ (no capitals or spaces)`;
  if (rest.split('/').some((seg) => seg === '' || seg === '.')) return `"${s}" has an empty or "." folder name`;
  if (!EXTENSIONS.some((e) => rest.endsWith(e))) return `"${s}" must end in ${EXTENSIONS.join(', ')}`;
  if (s.length > 200) return `"${s.slice(0, 60)}..." is longer than 200 characters`;
  return reservedSpecProblem(s, false);
}

/**
 * Why a spec file or folder name would go wrong once it is in the project, or null. p starts with
 * "spec/" and already passed the character rules. dir: p is a folder.
 */
function reservedSpecProblem(p, dir) {
  const rest = p.slice('spec/'.length);
  if (rest.split('/').some((seg) => seg.startsWith('.'))) {
    return `"${p}" has a name that starts with ".": hidden names are refused (git skips some of them, so the builders would never see the file)`;
  }
  if (!dir && rest === 'readme.md') return `"${p}" would replace the kit's spec/README.md (a Mac ignores capitals in file names): pick another name`;
  if (!dir && rest === 'codebase.md') return `"${p}" is kept for the factory: it writes spec/codebase.md when it studies an attached codebase`;
  const secret = guard().secretReason(p, dir);
  if (secret || guard().hiddenPath(p)) {
    return `"${p}" looks like ${secret || 'a hidden factory record'}, which the guard does not let agents read: pick a plain name`;
  }
  return null;
}

// ---------------------------------------------------------------- Markdown bundle

/**
 * Splits a Markdown bundle into files. -> {files: [{path, text}], problems: [plain sentences]}
 * SPEC.md comes first. On any problem, use none of the files.
 */
function parseMarkdownBundle(text) {
  let src = String(text);
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  src = src.replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop(); // the newline that ends the file
  const problems = [];
  const parts = [{ path: 'SPEC.md', line: 0, body: [] }];
  const seen = new Map();
  lines.forEach((raw, i) => {
    const n = i + 1;
    const line = raw.replace(/[ \t]+$/, '');
    const m = MARKER.exec(line);
    if (m) {
      const p = m[1];
      const why = specPathProblem(p);
      let ok = false;
      if (why) problems.push(`line ${n}: the file marker is refused: ${why}`);
      else if (seen.has(p)) problems.push(`line ${n}: ${p} is named twice (first on line ${seen.get(p)})`);
      else { seen.set(p, n); ok = true; }
      parts.push({ path: ok ? p : null, line: n, body: [] });
      return;
    }
    if (NEAR_MARKER.test(line)) {
      problems.push(`line ${n}: this looks like a file marker, but a marker must be exactly "<!-- file: spec/<path> -->" alone on its line`);
    }
    parts[parts.length - 1].body.push(raw);
  });
  const files = parts.filter((p) => p.path).map((p) => ({ path: p.path, text: trimPart(p.body, p.path !== 'SPEC.md') }));
  if (!files[0].text.trim()) problems.push('there is no SPEC.md text before the first file marker');
  return { files, problems };
}

// One trailing blank line goes (the line before the next marker); files after a marker also lose
// one leading blank line (the line after their marker).
function trimPart(body, dropLeading) {
  const b = body.slice();
  if (dropLeading && b.length && !b[0].trim()) b.shift();
  if (b.length && !b[b.length - 1].trim()) b.pop();
  return b.length ? `${b.join('\n')}\n` : '';
}

// ---------------------------------------------------------------- zip bundle

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The entries of a zip file from its central directory: [{name, dir, link, ...}]. Throws Refused. */
function zipEntries(buf) {
  const damaged = (why) => refuse(`the zip file is damaged or not a zip (${why})`);
  if (buf.length < 22) damaged('too short');
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) damaged('no end record');
  const count = buf.readUInt16LE(end + 10);
  const cdSize = buf.readUInt32LE(end + 12);
  const cdOff = buf.readUInt32LE(end + 16);
  if (buf.readUInt16LE(end + 4) !== 0 || buf.readUInt16LE(end + 6) !== 0) refuse('the zip is split into parts: make one plain zip');
  if (count === 0xffff || cdOff === 0xffffffff) refuse('the zip uses the zip64 format: make a plain zip');
  if (count > ZIP_ENTRIES_MAX) refuse(`the zip holds ${count} entries (at most ${ZIP_ENTRIES_MAX})`);
  if (cdOff + cdSize > end) damaged('bad directory');
  const out = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > end || buf.readUInt32LE(p) !== 0x02014b50) damaged('bad directory entry');
    const madeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const attr = buf.readUInt32LE(p + 38);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + nlen + xlen + clen;
    const unix = madeBy >> 8 === 3;
    const type = (attr >>> 16) & 0o170000;
    out.push({
      name, flags, method, crc, csize, usize, local,
      dir: name.endsWith('/') || (unix && type === 0o040000) || (!unix && (attr & 0x10) !== 0),
      link: unix && type === 0o120000,
      special: unix && type !== 0 && ![0o100000, 0o040000, 0o120000].includes(type),
    });
  }
  return out;
}

/** The bytes of one zip entry (checked against its size and checksum). Throws Refused. */
function zipData(buf, e) {
  if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) refuse(`the zip file is damaged (${e.name})`);
  const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
  if (start + e.csize > buf.length) refuse(`the zip file is damaged (${e.name})`);
  const raw = buf.subarray(start, start + e.csize);
  let data;
  if (e.method === 0) data = raw;
  else if (e.method === 8) {
    try { data = zlib.inflateRawSync(raw, { maxOutputLength: SPEC_FILE_MAX + 1 }); } catch { refuse(`the zip file is damaged (${e.name} does not unpack)`); }
  } else refuse(`${e.name} uses a compression this kit cannot unpack (method ${e.method}): make a plain zip`);
  if (data.length !== e.usize || crc32(data) !== e.crc) refuse(`the zip file is damaged (${e.name} does not match its checksum): download it again`);
  return data;
}

/**
 * Checks every entry name and type, then unpacks the files. -> {files: [{path, data}], problems}
 * Names are checked before any data is read, so a bad zip unpacks nothing.
 */
function readZipBundle(buf) {
  const entries = zipEntries(buf);
  const problems = [];
  const seen = new Set();
  let total = 0;
  for (const e of entries) {
    const n = e.name;
    const what = `the zip holds "${n.slice(0, 120)}"`;
    if (n.includes('\\')) problems.push(`${what}: backslashes are not allowed in zip paths`);
    else if (n.includes('..')) problems.push(`${what}: ".." could write outside the project, so the zip is refused`);
    else if (n.startsWith('/') || /^[A-Za-z]:/.test(n)) problems.push(`${what}: absolute paths are refused`);
    else if (e.link) problems.push(`${what}: links (symlinks) are refused`);
    else if (e.special) problems.push(`${what}: only plain files and folders are allowed`);
    else if (seen.has(n)) problems.push(`${what} twice`);
    else if (e.dir) {
      const d = n.replace(/\/+$/, '');
      const ok = d === 'spec' || (d.startsWith('spec/') && d.split('/').every((s) => /^[a-z0-9._-]+$/.test(s) && s !== '.'));
      const why = !ok ? 'a folder outside spec/ (a bundle zip holds only SPEC.md and files under spec/)' : d === 'spec' ? null : reservedSpecProblem(d, true);
      if (why) problems.push(`${what}: ${why}`);
    } else if (n !== 'SPEC.md') {
      const why = n.startsWith('spec/') ? specPathProblem(n) : 'a bundle zip may hold only SPEC.md and files under spec/';
      if (why) problems.push(`${what}: ${why}`);
    }
    seen.add(n);
    if (!e.dir) {
      if (e.flags & 1) problems.push(`${what}: it is locked with a password`);
      if (e.usize > SPEC_FILE_MAX) problems.push(`${what}: it is larger than 5 MB`);
      total += e.usize;
    }
  }
  if (!seen.has('SPEC.md')) problems.push('the zip has no SPEC.md at its top level');
  if (total > SPEC_TOTAL_MAX) problems.push('the files in the zip add up to more than 20 MB');
  if (problems.length && [...seen].some((n) => /(^|\/)(__MACOSX\/|\._|\.DS_Store$)/.test(n))) {
    problems.push('some entries look like files a Mac adds when it makes a zip: use the zip exactly as the web app downloaded it');
  }
  if (problems.length) return { files: [], problems };
  const files = entries.filter((e) => !e.dir).map((e) => ({ path: e.name, data: zipData(buf, e) }));
  files.sort((a, b) => (a.path === 'SPEC.md' ? -1 : b.path === 'SPEC.md' ? 1 : a.path.localeCompare(b.path)));
  if (!files[0].data.toString('utf8').trim()) return { files: [], problems: ['SPEC.md in the zip is empty'] };
  return { files, problems: [] };
}

// ---------------------------------------------------------------- staging

function isZip(file, head) {
  return file.toLowerCase().endsWith('.zip') || (head.length >= 4 && head.readUInt32LE(0) === 0x04034b50);
}

/** Every file below dir (relative paths, "/" separated); throws Refused on anything but files and folders. */
function walkStage(dir, rel = '') {
  const out = [];
  for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...walkStage(dir, r));
    else if (d.isFile()) out.push(r);
    else refuse(`unpacking made "${r}", which is not a plain file`);
  }
  return out;
}

/**
 * Checks a bundle and writes its files into stageDir (a new or empty folder).
 * -> {kind: "markdown"|"zip", files: [paths], notes: [plain sentences]}. Throws Refused.
 */
function stageSpecBundle(bundle, stageDir, opts = {}) {
  let st;
  try { st = fs.statSync(bundle); } catch { refuse(`the spec file ${bundle} does not exist`); }
  if (!st.isFile()) refuse(`${bundle} is not a file`);
  if (st.size > BUNDLE_MAX) refuse(`${bundle} is larger than 20 MB`);
  const buf = fs.readFileSync(bundle);
  const zip = isZip(bundle, buf);
  const lower = bundle.toLowerCase();
  if (!zip && !lower.endsWith('.md') && !lower.endsWith('.markdown')) refuse(`${path.basename(bundle)} is neither a Markdown file (.md) nor a .zip`);
  const parsed = zip ? readZipBundle(buf) : parseMarkdownBundle(buf.toString('utf8'));
  if (parsed.problems.length) {
    const list = parsed.problems.slice(0, 12).map((p) => `\n  - ${p}`).join('');
    const more = parsed.problems.length > 12 ? `\n  (and ${parsed.problems.length - 12} more)` : '';
    refuse(`the spec bundle ${path.basename(bundle)} was refused:${list}${more}`);
  }
  fs.mkdirSync(stageDir, { recursive: true });
  if (fs.readdirSync(stageDir).length) refuse(`the stage folder ${stageDir} is not empty`);
  for (const f of parsed.files) {
    const target = path.join(stageDir, ...f.path.split('/'));
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, zip ? f.data : f.text, { flag: 'wx', mode: 0o644 });
    } catch (e) {
      refuse(`could not unpack ${f.path} (${e.code || e.message}): a file and a folder may not share a name`);
    }
  }
  // Check what is on disk before anything is copied into the project.
  const written = walkStage(stageDir).sort();
  for (const r of written) {
    if (r !== 'SPEC.md' && specPathProblem(r)) refuse(`unpacking made "${r}", which a bundle may not hold`);
  }
  const notes = [];
  const opt = written.includes('spec/build-options.md') ? fs.readFileSync(path.join(stageDir, 'spec', 'build-options.md'), 'utf8') : '';
  const m = /^\s*[-*]?\s*Existing codebase:\s*(.*?)\s*$/im.exec(opt);
  const named = m ? m[1].replace(/^`|`$/g, '').trim() : '';
  if (named && !/^(none|no|n\/a|-)\.?$/i.test(named) && !opts.codebaseGiven) {
    notes.push(`spec/build-options.md names an existing codebase (${named.slice(0, 200)}), but no --codebase was given, so none is copied. To use it, make the project again with --codebase.`);
  }
  return { kind: zip ? 'zip' : 'markdown', files: written.sort((a, b) => (a === 'SPEC.md' ? -1 : b === 'SPEC.md' ? 1 : a.localeCompare(b))), notes };
}

// ---------------------------------------------------------------- codebase copy

// A folder copy (no --git) never copies these folders, with the kind they count under. The first
// map applies at any depth. TOP_BUILD_DIRS are common words that may also name real source folders
// deeper down (a Go build/ package, an Electron build/ folder), so only the top-level ones count as
// build output. A git copy skips none of them: git's own file list already leaves out what it ignores.
const SKIP_DIRS = new Map([
  ['.git', 'git'], ['node_modules', 'packages'], ['.venv', 'packages'], ['__pycache__', 'packages'],
  ['.next', 'build'], ['.turbo', 'build'], ['.cache', 'build'],
]);
const TOP_BUILD_DIRS = new Set(['build', 'dist', 'out', 'target', 'coverage']);
// At most this many paths are printed for one kind of skipped item.
const SHOW_MAX = 10;

/** Plain-words labels for the skip report, in print order. */
const SKIP_KINDS = [
  ['git', '.git folders'],
  ['packages', 'installed packages (node_modules, .venv, __pycache__)'],
  ['build', 'build output folders (.next, .turbo and .cache anywhere; build, dist, out, target and coverage only at the top)'],
  ['env', '.env files (.env, .env.local, .envrc, prod.env ...; .env.example is kept)'],
  ['key', 'private keys and key stores (.pem, .key, .p12, .pfx, .p8, .ppk, .jks, .keystore, id_rsa ...)'],
  ['secret', 'other secret files and folders (credentials*.json, service-account*.json, .npmrc, .netrc, .htpasswd, .tfvars, shell histories, secrets/, .aws/ ...)'],
  ['big', 'files over 5 MB'],
  ['ds_store', '.DS_Store files'],
  ['link', 'links (symlinks are never copied)'],
  ['special', 'other special files'],
  ['unreadable', 'files that could not be read'],
];

/**
 * The skip kind of a file or folder, or null to copy it. rel: its path inside the codebase ("/"
 * separated). git: a git copy, which skips no package or build folders. Secret names come from the
 * project's guard (secretReason), so an agent reading codebase/ never trips it.
 */
function skipKind(rel, isDir, { git = false } = {}) {
  const name = String(rel).split('/').pop();
  if (name.toLowerCase() === '.git') return 'git'; // also a submodule's .git file
  if (isDir && !git) {
    if (SKIP_DIRS.has(name)) return SKIP_DIRS.get(name);
    if (!String(rel).includes('/') && TOP_BUILD_DIRS.has(name)) return 'build';
  }
  if (name === '.DS_Store') return 'ds_store';
  const why = guard().secretReason(rel, isDir);
  if (!why) return null;
  return why.includes('.env') ? 'env' : why.includes('key') ? 'key' : 'secret';
}

function megabytes(n) { return `${(n / MB).toFixed(1)} MB`; }

/**
 * Every file git lists in the repo at src: committed files (also inside checked-out submodules)
 * and new files that .gitignore, .git/info/exclude and the global excludes do not exclude.
 * -> sorted relative paths. Throws Refused when git cannot list them.
 */
function gitFileList(src) {
  const list = (args) => {
    const r = spawnSync('git', ['-C', src, ...args], {
      maxBuffer: 512 * MB, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    });
    if (r.error || r.status !== 0) {
      const why = r.error ? r.error.message : String(r.stderr || '').trim().split('\n').pop();
      refuse(`git could not list the files of the codebase ${src} (${String(why).slice(0, 200)}). Fix that, or copy the code into a folder without .git and use that folder.`);
    }
    return r.stdout.toString('utf8').split('\0').filter(Boolean);
  };
  const tracked = list(['ls-files', '-z', '--cached', '--recurse-submodules']);
  const others = list(['ls-files', '-z', '--others', '--exclude-standard']);
  return [...new Set([...tracked, ...others])].sort();
}

/**
 * Copies a codebase into dest (which must not exist yet), skipping what SKIP_KINDS lists.
 * opts.git: copy exactly the files git lists in src (see gitFileList) instead of the whole folder.
 * -> {files, bytes, git, skipped: {kind: [paths]}, warnings: []}. Skipped folders end in "/". Throws Refused.
 */
function copyCodebase(source, dest, opts = {}) {
  let src;
  try { src = fs.realpathSync(source); } catch { refuse(`the codebase folder ${source} does not exist`); }
  if (!fs.statSync(src).isDirectory()) refuse(`the codebase ${source} is not a folder`);
  if (fs.existsSync(dest)) refuse(`${dest} already exists`);
  const destParent = fs.realpathSync(path.dirname(dest));
  if (destParent === src || destParent.startsWith(`${src}${path.sep}`)) {
    refuse(`the codebase folder ${source} holds the new project folder: point --codebase at the code itself`);
  }
  const git = Boolean(opts.git);
  const listed = git ? gitFileList(src) : null;
  const skipped = {};
  const skip = (kind, rel) => {
    const list = skipped[kind] || (skipped[kind] = []);
    if (!list.includes(rel)) list.push(rel);
  };
  let files = 0;
  let bytes = 0;
  // Copies one plain file (st: its lstat).
  const copyFile = (rel, st) => {
    if (st.size > CODEBASE_FILE_MAX) { skip('big', rel); return; }
    const from = path.join(src, rel);
    const to = path.join(dest, rel);
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(to, st.mode & 0o111 ? 0o755 : 0o644);
    } catch (e) {
      if (e.code === 'EACCES' || e.code === 'EPERM') { skip('unreadable', rel); return; }
      throw e;
    }
    files++;
    bytes += st.size;
  };
  fs.mkdirSync(dest);
  if (git) {
    for (const rel of listed) {
      // A skipped folder on the way (a secrets folder, say) is reported once, as the folder.
      const parts = rel.split('/');
      let folder = null;
      for (let i = 1; i < parts.length && !folder; i++) {
        const d = parts.slice(0, i).join('/');
        const kind = skipKind(d, true, { git: true });
        if (kind) folder = { kind, rel: `${d}/` };
      }
      if (folder) { skip(folder.kind, folder.rel); continue; }
      const kind = skipKind(rel, false, { git: true });
      if (kind) { skip(kind, rel); continue; }
      const from = path.join(src, rel);
      let st;
      try { st = fs.lstatSync(from); } catch (e) {
        if (e.code !== 'ENOENT') skip('unreadable', rel); // ENOENT: deleted in the folder but not yet in git
        continue;
      }
      if (st.isSymbolicLink()) { skip('link', rel); continue; }
      if (st.isDirectory()) continue; // a submodule that is not checked out: nothing to copy
      if (!st.isFile()) { skip('special', rel); continue; }
      // Never follow a linked folder on the way out of the codebase.
      let parent;
      try { parent = fs.realpathSync(path.dirname(from)); } catch { skip('unreadable', rel); continue; }
      if (parent !== src && !parent.startsWith(`${src}${path.sep}`)) { skip('link', rel); continue; }
      copyFile(rel, st);
    }
  } else {
    const stack = [''];
    while (stack.length) {
      const rel = stack.pop();
      let list;
      try { list = fs.readdirSync(path.join(src, rel), { withFileTypes: true }); } catch { skip('unreadable', `${rel}/`); continue; }
      for (const d of list.sort((a, b) => a.name.localeCompare(b.name))) {
        const r = rel ? `${rel}/${d.name}` : d.name;
        if (d.isSymbolicLink()) { skip('link', r); continue; }
        if (d.isDirectory()) {
          const kind = skipKind(r, true);
          if (kind) skip(kind, `${r}/`); else stack.push(r);
          continue;
        }
        if (!d.isFile()) { skip('special', r); continue; }
        const kind = skipKind(r, false);
        if (kind) { skip(kind, r); continue; }
        let st;
        try { st = fs.lstatSync(path.join(src, r)); } catch { skip('unreadable', r); continue; }
        copyFile(r, st);
      }
    }
  }
  for (const list of Object.values(skipped)) list.sort();
  const warnings = [];
  if (!files) warnings.push('nothing was copied: every file in the codebase was skipped');
  if (bytes > CODEBASE_WARN) {
    warnings.push(`codebase/ is ${megabytes(bytes)}, over 200 MB. Every builder works in its own copy of the project, so a big codebase slows the build; consider pointing --codebase at the part that matters.`);
  }
  return { files, bytes, git, skipped, warnings };
}

/** The copy report as plain lines: every skipped file or folder is named (at most SHOW_MAX per kind). */
function codebaseReport(r) {
  const how = r.git ? ': the files its git repo lists (committed files, plus new files that its .gitignore does not exclude)' : '';
  const lines = [`Copied ${r.files} files (${megabytes(r.bytes)}) into codebase/${how}.`];
  const kinds = SKIP_KINDS.filter(([k]) => r.skipped[k] && r.skipped[k].length);
  if (kinds.length) {
    lines.push('Skipped:');
    for (const [k, label] of kinds) {
      const list = r.skipped[k];
      lines.push(`  - ${label}: ${list.length}`);
      for (const p of list.slice(0, SHOW_MAX)) lines.push(`      ${p}`);
      if (list.length > SHOW_MAX) lines.push(`      (and ${list.length - SHOW_MAX} more)`);
    }
  } else lines.push('Nothing was skipped.');
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  return lines;
}

// ---------------------------------------------------------------- command line

function main(argv) {
  const [cmd, a, b, ...rest] = argv;
  if (cmd === 'spec' && a && b) {
    const r = stageSpecBundle(path.resolve(a), path.resolve(b), { codebaseGiven: rest.includes('--codebase-given') });
    console.log(`Spec bundle: ${path.basename(a)} (${r.kind === 'zip' ? 'zip' : 'Markdown'}), ${r.files.length} file${r.files.length === 1 ? '' : 's'}:`);
    for (const f of r.files) console.log(`  ${f}`);
    for (const n of r.notes) console.log(`Note: ${n}`);
    return;
  }
  if (cmd === 'codebase' && a && b) {
    const r = copyCodebase(path.resolve(a), path.resolve(b), { git: rest.includes('--git') });
    for (const line of codebaseReport(r)) console.log(line);
    return;
  }
  refuse('usage: node tools/import.js spec <bundle> <stage-dir> [--codebase-given] | codebase <source-folder> <dest-folder> [--git]');
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    const msg = e instanceof Refused ? e.message : `unexpected error: ${(e && e.message) || e}`;
    process.stderr.write(`Stopped: ${msg}\n`);
    process.exit(1);
  }
}

module.exports = {
  Refused, specPathProblem, parseMarkdownBundle, readZipBundle, zipEntries, crc32, stageSpecBundle,
  skipKind, copyCodebase, codebaseReport, gitFileList, SKIP_KINDS,
};
