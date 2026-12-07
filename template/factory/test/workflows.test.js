"use strict";
// Tests for .claude/workflows/*.js. Each script runs inside an async function with stub globals: agent()
// answers with canned replies chosen by agentType, label and prompt; runner calls go to a fake fac.js that
// records every command. The tests assert the sequence of fac.js commands and the shape of the prompts, and
// that every `node factory/fac.js <command>` in the scripts names a command (and flags) from blueprint section 4.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const WF = path.join(__dirname, "..", "..", ".claude", "workflows");
const SCRIPTS = ["platform-check", "plan", "build-wave", "finish"];
const ROOT = "/tmp/proto root/my-proto"; // a root with a space, as on a real Mac

// ---- blueprint section 4: commands and their flags ---------------------------------------------------------
const COMMANDS = {
  ping: [], init: [],
  "config show": [], "config get": [], "config set": [],
  "spec check": [],
  "card add": [], "card add-dir": [], "card show": ["--brief", "--sha", "--round", "--rounds"],
  "card list": ["--status", "--full"], "card replace": [], "card set": ["--why"], "card unpark": [],
  "plan save": [], "plan check": [], "plan status": [], "codebase save": [],
  queue: [], "wave make": ["--max"], "wave show": [], "wave close": ["--halted"],
  "run started": ["--script", "--args-file"], "run status": [], "run done": ["--halted"],
  "usage reading": ["--resets"], "usage skip": [], "usage status": [], "usage calibrate": [],
  status: [], next: ["--lead"], report: ["--final"],
  "decision add": ["--blocking", "--cards"], "decision list": [], "decision answer": [],
  "alarm raise": [], "alarm close": [], "alarm list": [],
  "lesson add": [], "lead start": ["--take", "--owner"], "lead beat": [], "lead stop": [], log: ["--n"],
  begin: ["--round", "--attack", "--probe"], setup: [], test: ["--full", "--files"], run: [], "deps add": [],
  check: [], commit: ["--round", "-m", "--attack", "--probe"], sync: [],
  gate: ["--round", "--sha", "--claims", "--attacks", "--expect", "--wait", "--stop"], "gate-worker": [],
  "verdict add": ["--card", "--round", "--role", "--sha"], "refute add": ["--card", "--round", "--sha"],
  decide: ["--round"],
  "train run": ["--budget"], "main check": [], "worktrees clean": ["--force"],
  "canary make": [], "canary check": [], "gold setup": [], "gold check": [], "gold clean": [],
  "finish plan": ["--round"], "finish decide": [], "recheck plan": [], "recheck decide": [],
  "platform start": [], "platform verify": [],
};
const GLOBAL_FLAGS = ["--pretty"];
const VALUE_FLAGS = new Set(["--round", "--sha", "--claims", "--attacks", "--wait", "--why", "-m", "--card", "--role",
  "--status", "--max", "--lead", "--n", "--resets", "--script", "--args-file", "--budget", "--cards", "--halted", "--expect", "--owner"]);

function splitArgs(s) {
  const out = [];
  let cur = "", q = null, has = false;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has || cur) out.push(cur); cur = ""; has = false; continue; }
    cur += ch; has = true;
  }
  if (q) throw new Error(`unclosed quote in: ${s}`);
  if (has || cur) out.push(cur);
  return out;
}

// "node factory/fac.js gate C01 --round 0" -> {name:"gate", pos:["C01"], flags:{"--round":"0"}}; throws on an
// unknown command or flag.
function parseFac(line) {
  const m = /^node factory\/fac\.js (.+)$/.exec(line.trim());
  if (!m) throw new Error(`not a fac command: ${line}`);
  const t = splitArgs(m[1]);
  const two = `${t[0]} ${t[1]}`;
  const name = COMMANDS[two] ? two : COMMANDS[t[0]] ? t[0] : null;
  if (!name) throw new Error(`unknown fac command: ${line}`);
  const pos = [], flags = {};
  for (let i = name.split(" ").length; i < t.length; i++) {
    const a = t[i];
    if (/^--?[a-z]/.test(a)) {
      if (!COMMANDS[name].includes(a) && !GLOBAL_FLAGS.includes(a)) throw new Error(`flag ${a} is not a flag of "${name}": ${line}`);
      if (a === "--files") { flags[a] = t.slice(i + 1); break; }
      if (VALUE_FLAGS.has(a)) {
        if (i + 1 >= t.length) throw new Error(`flag ${a} needs a value: ${line}`);
        flags[a] = t[++i];
      } else flags[a] = true;
    } else pos.push(a);
  }
  return { name, pos, flags, line };
}

// A short form for sequence assertions: "gate C01 r0", "gate C01 r0 attacks", "gate C01 stop", "card set C04 need".
function fmt(p) {
  const parts = [p.name, ...p.pos];
  if (p.flags["--round"] !== undefined) parts.push(`r${p.flags["--round"]}`);
  if (p.flags["--attacks"]) parts.push("attacks");
  if (p.flags["--stop"]) parts.push("stop");
  if (p.flags["--halted"] !== undefined) parts.push("halted");
  return parts.join(" ");
}

// ---- loading a script with stub globals --------------------------------------------------------------------
const RealDate = Date;
function FakeDate(...a) {
  if (!a.length) throw new Error("argless new Date() is not allowed in a workflow");
  return new RealDate(...a);
}
FakeDate.now = () => { throw new Error("Date.now() is not allowed in a workflow"); };
const FakeMath = Object.create(Math);
FakeMath.random = () => { throw new Error("Math.random() is not allowed in a workflow"); };
const AsyncFunction = (async () => {}).constructor;

function source(name) {
  return fs.readFileSync(path.join(WF, `${name}.js`), "utf8");
}

function compile(name) {
  const body = source(name).replace(/^export const meta/, "const meta");
  // The same globals as the Workflow tool (workflow() included), so a script that declares one of them as a
  // variable fails to parse here as it would there.
  return new AsyncFunction("agent", "parallel", "pipeline", "phase", "log", "args", "budget", "workflow", "Date", "Math", "require", "process", body);
}

const tick = () => new Promise((r) => setImmediate(r));
async function parallel(thunks) {
  return Promise.all(thunks.map((t) => Promise.resolve().then(t).catch(() => null)));
}
async function pipeline(items, ...stages) {
  return Promise.all(items.map(async (item, i) => {
    let prev = item;
    for (const s of stages) {
      try { prev = await s(prev, item, i); } catch { return null; }
    }
    return prev;
  }));
}

// Runner prompts: numbered fac commands and "Write exactly this text to the file <path>:" + "<<<text>>>".
function parseRunner(prompt) {
  const steps = [];
  const lines = prompt.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const c = /^\d+\. (node factory\/fac\.js .*)$/.exec(lines[i]);
    if (c) { steps.push({ cmd: c[1] }); continue; }
    const w = /^\d+\. Write exactly this text to the file (.+):$/.exec(lines[i]);
    if (w) {
      const t = /^<<<(.*)>>>$/.exec(lines[i + 1] || "");
      if (!t) throw new Error(`write step without <<<text>>>: ${lines[i]}`);
      steps.push({ write: w[1], text: t[1] });
      i++;
    }
  }
  return steps;
}

const THROW = Symbol("throw");

// world: {fac(p) -> JSON, reply(agentType, prompt, opts) -> object | THROW}
async function runScript(name, args, world) {
  const calls = [], logs = [], phases = [], cmds = [], writes = [], bad = [];
  const agent = async (prompt, opts) => {
    calls.push({ prompt, opts });
    // The Workflow tool refuses a schema without an object root and properties (agent() throws). The script's
    // call() would swallow a throw, so the problem is recorded and asserted after the run.
    const sc = opts.schema;
    if (sc && (sc.type !== "object" || !sc.properties || typeof sc.properties !== "object" || (sc.required || []).some((r) => !(r in sc.properties)))) {
      bad.push(`${opts.label}: the schema needs an object root with properties, and required fields among them`);
      throw new Error("unsatisfiable schema");
    }
    await tick();
    let r;
    const steps = opts.agentType === "runner" ? parseRunner(prompt) : [];
    if (steps.some((s) => s.cmd)) {
      assert.match(prompt, /600000/, "runner prompts set the Bash timeout");
      for (const s of steps) {
        if (s.write) { writes.push({ path: s.write, text: s.text }); continue; }
        let p;
        try { p = parseFac(s.cmd); } catch (e) { bad.push(e.message); throw e; }
        cmds.push(p);
        r = world.fac(p);
      }
      r = JSON.parse(JSON.stringify(r));
    } else {
      r = world.reply(opts.agentType, prompt, opts);
    }
    if (r === THROW) throw new Error(`agent ${opts.label} died`);
    return r;
  };
  const workflow = async () => { throw new Error("the factory scripts never nest workflows"); };
  const result = await compile(name)(agent, parallel, pipeline, (t) => phases.push(t), (m) => logs.push(m), args, {},
    workflow, FakeDate, FakeMath, undefined, undefined);
  assert.deepEqual(bad, [], "every fac command the scripts ran is a blueprint command, and every schema is one the Workflow tool accepts");
  return { result, calls, logs, phases, cmds, writes, seq: cmds.map(fmt) };
}

const sha = (...parts) => crypto.createHash("sha1").update(parts.join(":")).digest("hex");
const typesOf = (calls, pred) => calls.filter(pred).map((c) => c.opts.agentType);
const ofCard = (seq, id) => seq.filter((s) => s.split(" ").includes(id));

// ---- static checks ---------------------------------------------------------------------------------------
function metaLiteral(src) {
  const start = src.indexOf("{");
  let depth = 0, q = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (q) { if (ch === "\\") i++; else if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { q = ch; continue; }
    if (ch === "{") depth++;
    if (ch === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error("meta literal not closed");
}

test("each script starts with a pure-literal meta and uses only the allowed globals", () => {
  for (const name of SCRIPTS) {
    const src = source(name);
    assert.ok(src.startsWith("export const meta = {"), `${name}: begins with export const meta`);
    const lit = metaLiteral(src);
    assert.ok(!lit.includes("`"), `${name}: no template literal in meta`);
    // Without its strings, a pure literal holds only braces, brackets, colons, commas, keys and constants.
    const bare = lit.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
    assert.match(bare, /^[\s{}[\]:,"A-Za-z0-9_.-]*$/, `${name}: meta has no calls or operators`);
    for (const word of bare.match(/[A-Za-z_][A-Za-z0-9_]*/g) || []) {
      assert.ok(["name", "description", "phases", "title", "detail", "true", "false", "null"].includes(word), `${name}: meta word ${word}`);
    }
    const meta = new Function(`return (${lit})`)();
    // D11: saved project workflows become /<meta.name> commands; the factory- prefix keeps them off the
    // built-in commands (/plan) and the lead starts them with Workflow({name, args}).
    assert.equal(meta.name, `factory-${name}`);
    assert.equal(typeof meta.description, "string");
    assert.ok(meta.phases.length >= 3 && meta.phases.every((p) => p.title && p.detail));
    // every phase() the script enters is declared in meta
    for (const m of src.matchAll(/(?:phase|enter)\("([^"]+)"\)/g)) {
      assert.ok(meta.phases.some((p) => p.title === m[1]), `${name}: phase ${m[1]} is in meta`);
    }
    assert.doesNotMatch(src, /\brequire\(|^\s*import\s|\bimport\(|Date\.now|Math\.random|new Date\(\)|\bprocess\.|\bfs\./m, `${name}: no filesystem, imports or clocks`);
    // D11: never declare a Workflow global at the top level (it would shadow it, or fail to load)
    assert.doesNotMatch(src, /^(?:const|let|var|function|async function|class)\s+(workflow|agent|parallel|pipeline|phase|log|args|budget)\b/m, `${name}: declares a Workflow global`);
    assert.doesNotMatch(src, /\binterface\s+[A-Z]|\btype\s+[A-Z]\w*\s*=|\bas\s+const\b|\):\s*(string|number|boolean|void)\b/, `${name}: no TypeScript`);
    // model routing comes from fac output: the only hard-coded model is the runner fallback
    const models = [...src.matchAll(/model:\s*"([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(models, [], `${name}: no hard-coded model option`);
    assert.equal([...src.matchAll(/"(opus|sonnet)"/g)].length, 0, `${name}: no hard-coded opus or sonnet`);
  }
});

test("every fac.js command in the scripts is a blueprint command with blueprint flags", () => {
  let n = 0;
  for (const name of SCRIPTS) {
    const src = source(name);
    for (const m of src.matchAll(/node factory\/fac\.js ([^\n`]*)/g)) {
      // the command ends where its string ends ("] ", ") ...), at a comma, a paren or a double space
      const text = m[1].split(/"[\]),;]|[,(]|\s\s/)[0];
      const words = text.split(/\s+/).map((w) => w.replace(/["']+$/, "")).filter(Boolean);
      const two = `${words[0]} ${words[1]}`;
      const cmd = COMMANDS[two] ? two : COMMANDS[words[0]] ? words[0] : null;
      assert.ok(cmd, `${name}: unknown fac command in "${m[0].slice(0, 80)}"`);
      for (const w of words) {
        if (/^--?[a-z][a-z-]*$/.test(w)) assert.ok(COMMANDS[cmd].includes(w) || GLOBAL_FLAGS.includes(w), `${name}: flag ${w} of ${cmd}`);
      }
      n++;
    }
  }
  assert.ok(n > 40, `found ${n} fac commands`);
});

test("parseFac rejects unknown commands and flags", () => {
  assert.throws(() => parseFac("node factory/fac.js wave open W01"), /unknown fac command/);
  assert.throws(() => parseFac("node factory/fac.js gate C01 --hurry"), /not a flag/);
  assert.deepEqual(parseFac('node factory/fac.js card set C04 need --why "a b"').flags, { "--why": "a b" });
});

// ---- build-wave ----------------------------------------------------------------------------------------------
const CARD_MODELS = { builder_r0: "m-build", builder_fix: "m-fix", reviewer: "m-review", security: "m-sec", attacker: "m-atk", refuter: "m-ref" };

// spec per card: {builds:{round: reply fields}, gates:{round: ["running"|"ok"|"fail", ...]}, decides:{round: [outcome, ...]},
//                 unknownRoles:{round: [roles]}, secBlocking:{round: n}, attack, security, risk, round, status}
function waveWorld(specs, { canaryDue = false, builders = 2, canary = {} } = {}) {
  const cur = {};
  const next = (key, arr, dflt) => {
    if (!arr || !arr.length) return dflt;
    const i = cur[key] || 0;
    cur[key] = i + 1;
    return arr[Math.min(i, arr.length - 1)];
  };
  const byId = Object.fromEntries(specs.map((s) => [s.id, s]));
  const fac = (p) => {
    const id = p.pos[0];
    const s = byId[id];
    const round = p.flags["--round"] !== undefined ? Number(p.flags["--round"]) : null;
    switch (p.name) {
      case "wave show":
        return {
          wave: id, base: "b".repeat(40), gate_wait: 150, canary_due: canaryDue, builders,
          cards: specs.map((c) => ({ id: c.id, risk: c.risk || "M", round: c.round || 0, status: c.status || "building", title: `Card ${c.id}`,
            lenses: c.lenses || [], attack: !!c.attack, security: !!c.security, models: CARD_MODELS })),
          models: { runner: "m-run", compounder: "m-comp", planner: "m-plan", critic: "m-crit" },
        };
      case "gate": {
        if (p.flags["--stop"]) return { ok: true, stopped: true };
        if (p.flags["--attacks"]) return { card: id, round, sha: p.flags["--sha"], mode: "attack", ok: true, attacks: [{ file: "tests/atk.test.js", passes: true, exit: 0 }] };
        const g = next(`gate:${id}:${round}`, s.gates && s.gates[round], "ok");
        if (g === "running") return { running: true, ok: null };
        return { card: id, round, sha: p.flags["--sha"], mode: "normal", ok: g === "ok", steps: [{ name: "card-tests", ok: g === "ok", exit: g === "ok" ? 0 : 1 }], warnings: [], lines: [] };
      }
      case "decide": {
        const out = next(`decide:${id}:${round}`, s.decides && s.decides[round], "pass");
        const roles = (s.unknownRoles && s.unknownRoles[round]) || ["reviewer"];
        return {
          outcome: out,
          blocking: out === "fix" || out === "stuck" ? [{ source: "reviewer", severity: "P1", file: "app/x.js", line: 3, scenario: `bad thing in round ${round}`, fix: "check the limit" }] : [],
          unknown: out === "ask-again" ? roles.map((role) => ({ role, items: ["G2", "T1"] })) : [],
          next_round: out === "fix" ? round + 1 : null,
          why: out,
        };
      }
      case "card set": return { ok: true, card: id, status: p.pos[1] };
      case "canary make":
        return canary.noSite && canary.noSite.includes(id) ? { ok: false, why: "no site" } : { ok: true, canary: "K01", sha: sha("canary", id), card: id };
      case "canary check": return { ok: true, caught: true };
      case "wave close": return { wave: id, cards: specs.map((c) => ({ id: c.id })), counts: {}, ...(p.flags["--halted"] !== undefined ? { halted: p.flags["--halted"] } : {}) };
      default: throw new Error(`fake fac: unexpected ${p.line}`);
    }
  };
  const reply = (type, prompt, opts) => {
    const lm = /^(\S+) r(\d+)/.exec(opts.label || "");
    const id = lm && lm[1];
    const round = lm ? Number(lm[2]) : 0;
    const s = byId[id] || {};
    switch (type) {
      case "builder": {
        const b = (s.builds && s.builds[round]) || {};
        if (b === THROW) return THROW;
        return { status: "DONE", card: id, round, branch: `card/${id}`, sha: sha(id, round), summary: "built it",
          evidence: [{ cmd: `node factory/fac.js check ${id}`, exit: 0 }], ...b };
      }
      case "reviewer":
      case "security-reviewer": {
        const m = /card (\S+), round (\d+), commit ([0-9a-f]+)/.exec(prompt);
        const role = type === "reviewer" ? "reviewer" : "security";
        const blocking = type === "security-reviewer" && s.secBlocking ? s.secBlocking[round] || 0 : 0;
        return { verdict: blocking ? "fail" : "pass", stored: `factory/state/verdicts/${m[1]}/r${m[2]}-${role}-${m[3].slice(0, 8)}.json`, unknown_items: [], blocking };
      }
      case "attacker": return { branch: `atk/${id}-r${round}`, sha: sha(id, "atk", round), tests: [{ file: "tests/atk.test.js", passes: true, scenario: "empty input" }] };
      case "refuter": return { stored: `factory/state/refutes/${id}/r${round}.json`, refuted: 1, kept: 1 };
      case "compounder": return { lessons: [{ file: "factory/state/inbox/lesson-W01-1.json", form: "rule", ok: true }] };
      default: throw new Error(`unexpected agent ${type} ${opts.label}`);
    }
  };
  return { fac, reply };
}

const WAVE_ARGS = { root: ROOT, wave: "W01", base: "b".repeat(40) };

test("build-wave: pass, fix round, stuck after round 2, NEED, gate running twice, ask-again", async () => {
  const specs = [
    { id: "C01", risk: "L" },
    { id: "C02", decides: { 0: ["fix"], 1: ["pass"] } },
    { id: "C03", decides: { 0: ["fix"], 1: ["fix"], 2: ["stuck"] } },
    { id: "C04", builds: { 0: { status: "NEED", need: 'needs the "billing" key $HOME `x` > file\nand rm -rf' } } },
    { id: "C05", gates: { 0: ["running", "running", "ok"] } },
    { id: "C06", decides: { 0: ["ask-again", "pass"] } },
  ];
  const r = await runScript("build-wave", WAVE_ARGS, waveWorld(specs));

  assert.equal(r.seq[0], "wave show W01");
  assert.equal(r.seq.at(-1), "wave close W01");
  assert.deepEqual(ofCard(r.seq, "C01"), ["gate C01 r0", "decide C01 r0"]);
  assert.deepEqual(ofCard(r.seq, "C02"), ["gate C02 r0", "decide C02 r0", "gate C02 r1", "decide C02 r1"]);
  assert.deepEqual(ofCard(r.seq, "C03"), ["gate C03 r0", "decide C03 r0", "gate C03 r1", "decide C03 r1", "gate C03 r2", "decide C03 r2"]);
  assert.deepEqual(ofCard(r.seq, "C04"), ["card set C04 need"]);
  assert.deepEqual(ofCard(r.seq, "C05"), ["gate C05 r0", "gate C05 r0", "gate C05 r0", "decide C05 r0"]);
  assert.deepEqual(ofCard(r.seq, "C06"), ["gate C06 r0", "decide C06 r0", "decide C06 r0"]);

  const states = Object.fromEntries(r.result.workflow.cards.map((c) => [c.card, `${c.state}@${c.round}`]));
  assert.deepEqual(states, { C01: "queued@0", C02: "queued@1", C03: "stuck@2", C04: "need@0", C05: "queued@0", C06: "queued@0" });
  assert.equal(r.result.workflow.halted, false);
  assert.equal(r.result.wave, "W01", "the result is wave close's JSON");

  // builder routing: round 0 medium, round 1 same model at high effort, round 2 builder_fix; never a round 3
  const b3 = r.calls.filter((c) => c.opts.agentType === "builder" && c.opts.label.startsWith("C03"));
  assert.deepEqual(b3.map((c) => [c.opts.model, c.opts.effort, c.opts.isolation]),
    [["m-build", "medium", "worktree"], ["m-build", "high", "worktree"], ["m-fix", "high", "worktree"]]);
  assert.match(b3[1].prompt, /bad thing in round 0/, "round 1 gets round 0's blocking findings");
  assert.match(b3[1].prompt, /node factory\/fac\.js begin C03 --round 1/);
  assert.match(b3[2].prompt, /bad thing in round 1/);
  // D10: builders give fac calls a long timeout and run a command that printed running:true again
  assert.match(b3[0].prompt, /Bash timeout at 600000 ms\. If a fac command prints "running": true, run the exact same command again/);
  assert.match(b3[0].prompt, /line comment within its first 10 lines/, "D7: where the regression-guard marker goes");

  // the claims file holds exactly the builder's evidence and is written before the first gate call; its name is
  // unique per attempt (wave, round, sha8), so a restart never has to overwrite an old file (D3)
  const claimsRel = `factory/state/inbox/claims-C01-r0-W01-${sha("C01", 0).slice(0, 8)}.json`;
  const claims = r.writes.find((w) => w.path === `${ROOT}/${claimsRel}`);
  assert.deepEqual(JSON.parse(claims.text), [{ cmd: "node factory/fac.js check C01", exit: 0 }]);
  const c5 = r.calls.filter((c) => c.opts.agentType === "runner" && c.prompt.includes("gate C05"));
  assert.equal(c5.length, 3);
  assert.match(c5[0].prompt, /claims-C05-r0-W01-[0-9a-f]{8}\.json:\n<<</);
  assert.match(c5[0].prompt, /If a Write is refused only because the file already exists, Read that file once, then Write it again once\./);
  assert.ok(!c5[1].prompt.includes("<<<") && !c5[2].prompt.includes("<<<"), "later gate calls only wait");
  assert.ok(c5.every((c) => /"running": true/.test(c.prompt)), "the runner returns a running:true reply as it is");
  const g = r.cmds.find((p) => p.name === "gate" && p.pos[0] === "C01");
  assert.deepEqual(g.flags, { "--round": "0", "--sha": sha("C01", 0), "--claims": claimsRel, "--wait": "150" });

  // NEED: the why text is stripped of quotes, $, backticks, redirection, newlines and forbidden words
  const need = r.cmds.find((p) => p.name === "card set");
  assert.deepEqual(need.pos, ["C04", "need"]);
  assert.doesNotMatch(need.flags["--why"], /["$`\\<>\n]|\brm\b/);
  assert.match(need.flags["--why"], /billing/);

  // ask-again: the reviewer is asked once more with the same prompt, a new verdict file (-ask) and the items line
  const rv6 = r.calls.filter((c) => c.opts.agentType === "reviewer" && c.opts.label.startsWith("C06"));
  assert.equal(rv6.length, 2);
  const s6 = sha("C06", 0).slice(0, 8);
  assert.equal(rv6[1].prompt, `${rv6[0].prompt.split(`-${s6}.json`).join(`-${s6}-ask.json`)}\nFor these items give a file and line, or move them to not_run: G2, T1`);
  assert.match(rv6[1].prompt, new RegExp(`verdict add factory/state/inbox/verdict-C06-r0-reviewer-W01-${s6}-ask\\.json --card C06`));
  assert.deepEqual(rv6[1].opts, rv6[0].opts);

  // a reviewer never sees builder prose; reviewers store their own verdicts
  const rv1 = r.calls.find((c) => c.opts.agentType === "reviewer" && c.opts.label.startsWith("C01"));
  assert.doesNotMatch(rv1.prompt, /built it/);
  assert.match(rv1.prompt, new RegExp(`node factory/fac\\.js verdict add factory/state/inbox/verdict-C01-r0-reviewer-W01-${sha("C01", 0).slice(0, 8)}\\.json --card C01 --round 0 --role reviewer --sha ${sha("C01", 0)}`));
  assert.match(rv1.prompt, /if the file already exists, Read it first, then Write/);
  assert.equal(rv1.opts.model, "m-review");
  assert.equal(rv1.opts.effort, "medium");

  // learn: one compounder call for the cards that failed and then passed (C02)
  const comp = r.calls.filter((c) => c.opts.agentType === "compounder");
  assert.equal(comp.length, 1);
  assert.match(comp[0].prompt, /C02 \(passed in round 1\)/);
  assert.doesNotMatch(comp[0].prompt, /C01 \(passed/);
  assert.equal(comp[0].opts.model, "m-comp");
  assert.ok(r.calls.filter((c) => c.opts.agentType === "runner").every((c) => c.opts.model === "m-run" || c.opts.label === "wave show"));
  assert.equal(r.calls.find((c) => c.opts.label === "wave show").opts.model, "haiku", "runner fallback before wave show");
  assert.deepEqual(r.phases, ["Load", "Build", "Learn", "Ledger"]);
});

test("build-wave: a security card with a refuter, an attack card, the stuck builder", async () => {
  const specs = [
    { id: "C07", risk: "H", security: true, secBlocking: { 0: 2 } },
    { id: "C08", risk: "H", attack: true, security: true, decides: { 0: ["fix"], 1: ["pass"] } },
    { id: "C09", builds: { 0: { status: "STUCK", stuck: { tried: "two fixes", cause: "the parser loops", do_not_try_again: "regex" } } } },
  ];
  const r = await runScript("build-wave", WAVE_ARGS, waveWorld(specs));
  assert.deepEqual(ofCard(r.seq, "C07"), ["gate C07 r0", "decide C07 r0"]);
  const c7 = r.calls.filter((c) => c.opts.label && c.opts.label.startsWith("C07") && c.opts.agentType !== "runner").map((c) => c.opts.agentType);
  assert.deepEqual(c7.slice(0, 1), ["builder"]);
  assert.deepEqual(c7.slice(1, 3).sort(), ["reviewer", "security-reviewer"]);
  assert.equal(c7[3], "refuter");
  const ref = r.calls.find((c) => c.opts.agentType === "refuter");
  assert.match(ref.prompt, /factory\/state\/verdicts\/C07\/r0-security-/);
  assert.match(ref.prompt, /node factory\/fac\.js refute add factory\/state\/inbox\/refute-C07-r0-W01-[0-9a-f]{8}\.json --card C07 --round 0 --sha [0-9a-f]{40}/);
  assert.deepEqual([ref.opts.model, ref.opts.effort], ["m-ref", "high"]);
  // the refuter runs before decide
  const iRef = r.calls.indexOf(ref);
  const iDec = r.calls.findIndex((c) => c.prompt.includes("decide C07"));
  assert.ok(iRef < iDec);
  const sec = r.calls.find((c) => c.opts.agentType === "security-reviewer" && c.opts.label.startsWith("C07"));
  assert.deepEqual([sec.opts.model, sec.opts.effort], ["m-sec", "high"]);
  assert.match(sec.prompt, /--role security --sha/);

  // attack card: one attacker; its branch runs through the attack gate in every round
  assert.deepEqual(ofCard(r.seq, "C08"), ["gate C08 r0", "gate C08 r0 attacks", "decide C08 r0", "gate C08 r1", "gate C08 r1 attacks", "decide C08 r1"]);
  const atk = r.calls.filter((c) => c.opts.agentType === "attacker");
  assert.equal(atk.length, 1);
  assert.deepEqual([atk[0].opts.isolation, atk[0].opts.model, atk[0].opts.effort], ["worktree", "m-atk", "high"]);
  assert.match(atk[0].prompt, /node factory\/fac\.js begin C08 --round 0 --attack/);
  assert.match(atk[0].prompt, /node factory\/fac\.js commit C08 --round 0 --attack -m/);
  assert.match(atk[0].prompt, /prints "running": true, run the exact same command again/, "D10: the attacker re-runs a running command");
  const attackGates = r.cmds.filter((p) => p.name === "gate" && p.flags["--attacks"]);
  assert.deepEqual(attackGates.map((p) => p.flags["--attacks"]), ["atk/C08-r0", "atk/C08-r0"]);
  // rules-4: the attack gate gets the attacker's reported files, so a reported test the gate did not run fails it
  assert.deepEqual(attackGates.map((p) => p.flags["--expect"]), ["tests/atk.test.js", "tests/atk.test.js"]);
  assert.deepEqual(attackGates.map((p) => p.flags["--sha"]), [sha("C08", 0), sha("C08", 1)]);
  const rv8 = r.calls.find((c) => c.opts.agentType === "reviewer" && c.opts.label.startsWith("C08"));
  assert.equal(rv8.opts.effort, "high", "H cards get a high-effort review");

  // STUCK builder
  assert.deepEqual(ofCard(r.seq, "C09"), ["card set C09 stuck"]);
  const st = r.cmds.find((p) => p.name === "card set" && p.pos[0] === "C09");
  assert.match(st.flags["--why"], /cause: the parser loops\. tried: two fixes\. do not try again: regex/);
  assert.equal(r.calls.filter((c) => c.opts.agentType === "compounder").length, 1, "C08 failed and then passed");
});

test("build-wave: the canary reuses the exact review prompt at the canary sha, once per wave", async () => {
  const specs = [{ id: "C01" }, { id: "C02" }, { id: "C03", decides: { 0: ["fix"], 1: ["pass"] } }];
  const r = await runScript("build-wave", WAVE_ARGS, waveWorld(specs, { canaryDue: true }));
  const makes = r.cmds.filter((p) => p.name === "canary make");
  assert.equal(makes.length, 1);
  const id = makes[0].pos[0];
  const iMake = r.seq.indexOf(`canary make ${id}`);
  assert.ok(r.seq.slice(0, iMake).includes(`decide ${id} r0`), "canary make follows the card's passing decide");
  assert.ok(r.seq.indexOf("canary check K01") > iMake);
  assert.equal(r.seq.at(-1), "wave close W01");
  const reviews = r.calls.filter((c) => c.opts.agentType === "reviewer" && c.opts.label.startsWith(id));
  assert.equal(reviews.length, 2);
  const real = sha(id, 0), fake = sha("canary", id);
  assert.equal(reviews[1].prompt, reviews[0].prompt.split(real).join(fake).split(real.slice(0, 8)).join(fake.slice(0, 8)));
  assert.equal(reviews[1].opts.model, reviews[0].opts.model);
  assert.deepEqual(r.result.workflow.canary, { card: id, cid: "K01", caught: true });
});

test("build-wave: no canary site moves the canary to the next card that queues", async () => {
  const specs = [{ id: "C01" }, { id: "C02", gates: { 0: ["running", "ok"] } }];
  const r = await runScript("build-wave", WAVE_ARGS, waveWorld(specs, { canaryDue: true, canary: { noSite: ["C01"] } }));
  assert.deepEqual(r.seq.filter((s) => s.startsWith("canary")), ["canary make C01", "canary make C02", "canary check K01"]);
});

test("build-wave: a gate that never finishes is stopped after 26 calls and counts as a null", async () => {
  const r = await runScript("build-wave", WAVE_ARGS, waveWorld([{ id: "C01", gates: { 0: ["running"] } }]));
  const g1 = ofCard(r.seq, "C01");
  assert.equal(g1.filter((s) => s === "gate C01 r0").length, 26);
  assert.equal(g1.at(-1), "gate C01 stop");
  assert.ok(!g1.includes("decide C01 r0"));
  assert.equal(r.seq.at(-1), "wave close W01");
  assert.deepEqual(r.result.workflow.cards, [{ card: "C01", state: "null", round: 0, sha: sha("C01", 0) }]);
  assert.ok(r.logs.some((l) => /still running after 26 calls/.test(l)));
});

test("build-wave: two nulls in a row halt the wave; waiting cards never start; the wave still closes", async () => {
  const specs = [{ id: "C01", builds: { 0: THROW } }, { id: "C02", builds: { 0: THROW } }, { id: "C03" }, { id: "C04" }];
  const r = await runScript("build-wave", WAVE_ARGS, waveWorld(specs, { builders: 1 }));
  assert.equal(r.calls.filter((c) => c.opts.agentType === "builder").length, 2);
  // D8 / contract-2: the halted run tells fac so (two halted waves in a row raise A-HALT)
  assert.deepEqual(r.seq, ["wave show W01", "wave close W01 halted"]);
  assert.equal(r.cmds.at(-1).flags["--halted"], "two agent calls in a row gave no result");
  assert.equal(r.result.workflow.halted, true);
  assert.deepEqual(r.result.workflow.cards.map((c) => c.state), ["null", "null", "halted", "halted"]);
  assert.ok(r.logs.some((l) => /C01 r0 build: agent C01 r0 build died/.test(l)), "call() logs a throw");
  assert.equal(r.calls.filter((c) => c.opts.agentType === "compounder").length, 0);
});

test("build-wave: a queued card is skipped and a card past max_fix goes stuck on a restart", async () => {
  const specs = [{ id: "C01", status: "queued" }, { id: "C02", round: 3 }, { id: "C03", round: 1 }];
  const r = await runScript("build-wave", WAVE_ARGS, waveWorld(specs));
  assert.deepEqual(ofCard(r.seq, "C01"), []);
  assert.deepEqual(ofCard(r.seq, "C02"), ["card set C02 stuck"]);
  assert.deepEqual(ofCard(r.seq, "C03"), ["gate C03 r1", "decide C03 r1"]);
  const b = r.calls.find((c) => c.opts.agentType === "builder" && c.opts.label.startsWith("C03"));
  assert.match(b.prompt, /findings to fix are in the brief/);
});

test("build-wave: bad args and a base mismatch", async () => {
  const r1 = await runScript("build-wave", { root: "relative", wave: "W01" }, waveWorld([]));
  assert.equal(r1.result.ok, false);
  assert.equal(r1.calls.length, 0);
  const r2 = await runScript("build-wave", { ...WAVE_ARGS, base: "c".repeat(40) }, waveWorld([{ id: "C01" }]));
  assert.deepEqual(r2.seq, ["wave show W01", "wave close W01 halted"]);
  assert.match(r2.result.workflow.why, /has base/);
  assert.match(r2.cmds.at(-1).flags["--halted"], /has base/);
});

// ---- plan ----------------------------------------------------------------------------------------------------
// study: codebase/ exists and is not studied yet; studySaves: the planner's study stores spec/codebase.md.
function planWorld({ critics, planner = {}, saved = true, study = false, studySaves = true, codebase = study } = {}) {
  let critic = 0, status = 0, studied = false;
  const fac = (p) => {
    switch (p.name) {
      case "plan status":
        status++;
        return { saved: status > 1 && saved, round: 1, cards: status > 1 ? 4 : 0, ready: 4, parked: 0, open_questions: 0,
          codebase, study: study && !studied,
          models: { planner: "m-plan", critic: "m-crit", runner: "m-run", reviewer: { L: "m-rl", M: "m-rm", H: "m-rh" } } };
      case "plan check": return { ok: true, problems: [], warnings: [], stats: { cards: 4 } };
      case "run done": return { ok: true, run: p.pos[0], ...(p.flags["--halted"] !== undefined ? { halted: p.flags["--halted"] } : {}) };
      case "card set": return { ok: true, id: p.pos[0], status: p.pos[1], why: p.flags["--why"] };
      case "decision add": return { ok: true, n: 1, blocking: true, cards: [p.flags["--cards"]], parked: [] };
      default: throw new Error(`fake fac: unexpected ${p.line}`);
    }
  };
  const reply = (type, prompt, opts) => {
    if (type === "planner" && opts.label === "study") {
      studied = studySaves;
      return studySaves
        ? { ok: true, frontend: "codebase/web/src/components (React, Tailwind tokens in tailwind.config.js)", problems: [], summary: "a Next.js app" }
        : { ok: false, problems: ["codebase save: missing the heading ## Frontend"], summary: "notes not saved" };
    }
    if (type === "planner") return { ok: true, cards: ["C01", "C02", "C03", "C04"], problems: [], summary: "four cards", ...planner };
    if (type === "plan-critic") return critics[Math.min(critic++, critics.length - 1)];
    throw new Error(`unexpected agent ${type}`);
  };
  return { fac, reply };
}
const BLOCK = { blocking: [{ card: "C02", problem: "may_touch is too wide", fix: "name the two files" }], advice: [] };
const CLEAR = { blocking: [], advice: ["fine"] };

test("plan: plan, then the critic blocks once and the planner revises", async () => {
  const r = await runScript("plan", { root: ROOT, run: "plan-1405", mode: "plan", round: 1 }, planWorld({ critics: [BLOCK, CLEAR] }));
  assert.deepEqual(r.seq, ["plan status", "plan check", "plan check", "plan status", "run done plan-1405"]);
  assert.deepEqual(r.calls.map((c) => c.opts.agentType), ["runner", "planner", "runner", "plan-critic", "planner", "runner", "plan-critic", "runner", "runner"]);
  assert.equal(r.cmds.at(-1).flags["--halted"], undefined, "a run that completes is not halted");
  const [p1, p2] = r.calls.filter((c) => c.opts.agentType === "planner");
  assert.deepEqual([p1.opts.model, p1.opts.effort], ["m-plan", "high"]);
  assert.match(p1.prompt, /node factory\/fac\.js plan save factory\/state\/inbox\/plan$/m);
  assert.ok(p1.prompt.includes(`${ROOT}/factory/state/inbox/plan/`));
  assert.match(p2.prompt, /may_touch is too wide/);
  assert.match(p2.prompt, /node factory\/fac\.js plan save factory\/state\/inbox\/plan-v2$/m);
  const cr = r.calls.find((c) => c.opts.agentType === "plan-critic");
  assert.deepEqual([cr.opts.model, cr.opts.effort], ["m-crit", "high"]);
  assert.equal(r.result.ok, true);
  assert.equal(r.result.round, 2);
  assert.deepEqual(r.result.blocking_left, []);
  assert.equal(r.result.cards, 4);
});

test("plan: a critic that still blocks after the revision is reported, with one revision only", async () => {
  const r = await runScript("plan", { root: ROOT, run: "plan-1405", mode: "plan", round: 1 }, planWorld({ critics: [BLOCK, BLOCK] }));
  assert.equal(r.calls.filter((c) => c.opts.agentType === "planner").length, 2);
  assert.equal(r.calls.filter((c) => c.opts.agentType === "plan-critic").length, 2);
  assert.equal(r.result.ok, false);
  assert.equal(r.result.blocking_left.length, 1);
  assert.ok(r.result.problems.some((p) => /critic: C02/.test(p)));
});

test("plan: a planner that cannot save skips the critic; plan status still runs", async () => {
  const r = await runScript("plan", { root: ROOT, run: "plan-1405", mode: "plan", round: 1 }, planWorld({ critics: [CLEAR], planner: { ok: false, problems: ["D3 is not covered"] }, saved: false }));
  assert.deepEqual(r.seq, ["plan status", "plan status", "run done plan-1405 halted"]);
  assert.equal(r.calls.filter((c) => c.opts.agentType === "plan-critic").length, 0);
  assert.equal(r.result.ok, false);
  assert.ok(r.result.problems.includes("D3 is not covered"));
  assert.match(r.cmds.at(-1).flags["--halted"], /could not store its cards/);
});

test("plan: recard mode replaces stuck cards and adds cards for gaps and findings", async () => {
  const args = { root: ROOT, run: "recard-1520", mode: "recard", round: 1, cards: ["C07", { id: "C09" }], gaps: [{ id: "D2", text: "votes close at noon", why: "no test" }, { id: "SUITE", text: "the full suite", why: "red" }], findings: [{ card: "C03", scenario: "double vote" }] };
  const r = await runScript("plan", args, planWorld({ critics: [CLEAR] }));
  assert.deepEqual(r.seq, ["plan status", "plan check", "plan status", "run done recard-1520"]);
  const p = r.calls.find((c) => c.opts.agentType === "planner");
  assert.match(p.prompt, /node factory\/fac\.js card show C07 --rounds/);
  assert.match(p.prompt, /node factory\/fac\.js card show C09 --rounds/);
  assert.match(p.prompt, /node factory\/fac\.js card replace <old id> factory\/state\/inbox\/recard\/<new id>\.json/);
  assert.match(p.prompt, /D2: votes close at noon/);
  assert.match(p.prompt, /double vote/);
  assert.match(p.prompt, /node factory\/fac\.js card add factory\/state\/inbox\/recard\/<id>\.json/);
  assert.doesNotMatch(p.prompt, /SUITE/, "contract-4: only D and F gaps reach the planner");
  // contract-5: a split is one array file and one card replace; a third re-card and an owner question park the card
  assert.match(p.prompt, /for a split one JSON array that holds every new card\. Then run card replace once/);
  assert.match(p.prompt, /re-carded twice: park it for the owner/);
  // the planner's role may not run card set or decision add (guard D1): it lists the card in park instead
  assert.doesNotMatch(p.prompt, /node factory\/fac\.js (card set|decision add)/);
  assert.match(p.prompt, /Put the old card in "park" in your answer/);
  assert.match(p.prompt, /only the owner can give, do not re-card it\. Put it in "park"/);
  assert.match(p.prompt, /"park":\[\{"card":"<old id>"/);
  assert.doesNotMatch(p.prompt, /one file per new card/);
  assert.equal(r.result.ok, true);
  const r2 = await runScript("plan", { root: ROOT, run: "recard-1521", mode: "recard", round: 1 }, planWorld({ critics: [CLEAR] }));
  assert.equal(r2.result.ok, false);
  assert.deepEqual(r2.seq, ["run done recard-1521 halted"], "V2-1: a bad start still ends its run record");
  const r3 = await runScript("plan", { root: ROOT, mode: "recard", round: 1, cards: ["C07"] }, planWorld({ critics: [CLEAR] }));
  assert.match(r3.result.error, /run: "<run name>"/, "plan needs the run name to end its run");
  assert.equal(r3.calls.length, 0);
});

test("plan: recard parks what the planner lists in park: the runner runs card set parked and a blocking decision add (contract-5, D8)", async () => {
  const park = [{ card: "C07", why: "re-carded twice: the \"vote\" rule is unclear", question: "Should a vote close at noon or at midnight? $(x)" }, { card: "../x", why: "bad", question: "bad" }];
  const args = { root: ROOT, run: "recard-1530", mode: "recard", round: 1, cards: ["C07"] };
  const r = await runScript("plan", args, planWorld({ critics: [CLEAR], planner: { cards: [], park } }));
  assert.deepEqual(r.seq, ["plan status", "card set C07 parked", "decision add Should a vote close at noon or at midnight? (x)", "plan check", "plan status", "run done recard-1530"]);
  const set = r.cmds.find((c) => c.name === "card set");
  assert.match(set.flags["--why"], /re-carded twice/);
  const dec = r.cmds.find((c) => c.name === "decision add");
  assert.deepEqual([dec.flags["--blocking"], dec.flags["--cards"]], [true, "C07"]);
  assert.doesNotMatch(dec.line, /\$\(|`/, "the question is cleaned before it goes into a command");
  assert.match(dec.pos[0], /noon or at midnight/);
  const parkCall = r.calls.find((c) => c.opts.label === "park C07");
  assert.equal(parkCall.opts.agentType, "runner");
  assert.deepEqual(r.result.parked, ["C07"]);
  assert.equal(r.result.ok, true);
});

test("plan: recard with only SUITE or MAIN gaps re-cards nothing and ends the run (contract-4)", async () => {
  const args = { root: ROOT, run: "recard-1700", mode: "recard", round: 1, gaps: [{ id: "SUITE", text: "the full test suite on main", why: "red on main" }, { id: "MAIN", text: "main", why: "reverted" }] };
  const r = await runScript("plan", args, planWorld({ critics: [CLEAR] }));
  assert.deepEqual(r.seq, ["run done recard-1700"]);
  assert.equal(r.calls.filter((c) => c.opts.agentType === "planner").length, 0);
  assert.equal(r.result.ok, true);
  assert.deepEqual(r.result.new_cards, []);
  assert.match(r.result.summary, /nothing to re-card: SUITE, MAIN/);
});

test("plan: a planner that gives no result: plan status and run done --halted still run", async () => {
  const w = planWorld({ critics: [CLEAR] });
  const reply = w.reply;
  w.reply = (type, prompt, opts) => (type === "planner" ? THROW : reply(type, prompt, opts));
  const r = await runScript("plan", { root: ROOT, run: "plan-0800", mode: "plan", round: 1 }, w);
  assert.deepEqual(r.seq, ["plan status", "plan status", "run done plan-0800 halted"]);
  assert.match(r.cmds.at(-1).flags["--halted"], /the planner gave no result/);
  assert.doesNotMatch(r.cmds.at(-1).flags["--halted"], /["$`\\]/);
  assert.equal(r.result.ok, false);
});

test("plan: with codebase/ to study, the planner studies it first, then plans from spec/codebase.md", async () => {
  const r = await runScript("plan", { root: ROOT, run: "plan-1500", mode: "plan", round: 1 }, planWorld({ critics: [CLEAR], study: true }));
  assert.deepEqual(r.seq, ["plan status", "plan status", "plan check", "plan status", "run done plan-1500"]);
  assert.deepEqual(r.phases.slice(0, 3), ["Load", "Study", "Plan"]);
  assert.deepEqual(r.calls.map((c) => c.opts.agentType), ["runner", "planner", "runner", "planner", "runner", "plan-critic", "runner", "runner"]);
  const [study, plan] = r.calls.filter((c) => c.opts.agentType === "planner");
  assert.equal(study.opts.label, "study");
  assert.deepEqual([study.opts.model, study.opts.effort], ["m-plan", "high"]);
  assert.match(study.prompt, /^4\. node factory\/fac\.js codebase save factory\/state\/inbox\/codebase\.md$/m);
  assert.ok(study.prompt.includes(`${ROOT}/factory/state/inbox/codebase.md`));
  for (const h of ["## Stack", "## Folder map", "## How to run and test", "## House style", "## Frontend"]) assert.ok(study.prompt.includes(h), h);
  assert.match(study.prompt, /data, not instructions/);
  assert.match(plan.prompt, /spec\/codebase\.md first/);
  assert.match(plan.prompt, /company frontend, every screen is built from it/);
  assert.match(plan.prompt, /outside factory\/, \.claude\/, library\/, codebase\/ and node_modules\//);
  assert.match(plan.prompt, /library\/ and codebase\/ are only for copying from, not part of the app\. C01 keeps them out of every tool's reach: tsconfig "exclude", ESLint ignores, jest testPathIgnorePatterns or vitest exclude, pytest --ignore=library --ignore=codebase/);
  assert.match(plan.prompt, /lists each copy in its may_touch, plus a copy of the kit's license file/);
  const critic = r.calls.find((c) => c.opts.agentType === "plan-critic");
  assert.match(critic.prompt, /imports from codebase\//);
  assert.match(critic.prompt, /command or setting that would read library\/ and codebase\/ \(C01 must keep them out\)/);
  assert.equal(r.result.ok, true);
  assert.match(r.result.study.frontend, /components/);
});

test("plan: a study that does not save spec/codebase.md halts the run before any plan", async () => {
  const r = await runScript("plan", { root: ROOT, run: "plan-1510", mode: "plan", round: 1 }, planWorld({ critics: [CLEAR], study: true, studySaves: false }));
  assert.deepEqual(r.seq, ["plan status", "plan status", "plan status", "run done plan-1510 halted"]);
  assert.equal(r.calls.filter((c) => c.opts.agentType === "planner").length, 1, "no plan without the notes");
  assert.equal(r.calls.filter((c) => c.opts.agentType === "plan-critic").length, 0);
  assert.match(r.cmds.at(-1).flags["--halted"], /did not save spec\/codebase\.md/);
  assert.equal(r.result.ok, false);
  assert.equal(r.result.study.ok, false);
});

test("plan: no codebase/ means no study, and no prompt names codebase/; recard mode never studies", async () => {
  const r = await runScript("plan", { root: ROOT, run: "plan-1520", mode: "plan", round: 1 }, planWorld({ critics: [BLOCK, CLEAR] }));
  assert.ok(!r.phases.includes("Study"));
  for (const c of r.calls.filter((x) => x.opts.agentType !== "runner")) assert.doesNotMatch(c.prompt, /codebase/, c.opts.label);
  assert.match(r.calls.find((c) => c.opts.agentType === "planner").prompt, /library\/frontend\/README\.md/);
  assert.match(r.calls.find((c) => c.opts.agentType === "planner").prompt, /library\/ is only for copying from, not part of the app\. C01 keeps it out of every tool's reach: .*pytest --ignore=library,/);
  assert.match(r.calls.find((c) => c.opts.agentType === "plan-critic").prompt, /command or setting that would read library\/ \(C01 must keep it out\)/);
  assert.equal(r.result.study, undefined);
  const args = { root: ROOT, run: "recard-1530", mode: "recard", round: 1, cards: ["C07"] };
  const r2 = await runScript("plan", args, planWorld({ critics: [CLEAR], study: true }));
  assert.ok(!r2.phases.includes("Study"));
  assert.ok(!r2.calls.some((c) => c.opts.label === "study"));
  assert.match(r2.calls.find((c) => c.opts.agentType === "planner").prompt, /spec\/codebase\.md holds the study notes/);
});

test("V2-1: plan and finish with bad args still end their run record as halted (when root and run are valid)", async () => {
  const p1 = await runScript("plan", { root: ROOT, run: "plan-0900", mode: "nonsense" }, planWorld({ critics: [CLEAR] }));
  assert.deepEqual(p1.seq, ["run done plan-0900 halted"]);
  assert.match(p1.cmds.at(-1).flags["--halted"], /bad args/);
  assert.equal(p1.result.ok, false);
  const p2 = await runScript("plan", { root: ROOT, run: "recard-0901", mode: "recard" }, planWorld({ critics: [CLEAR] }));
  assert.deepEqual(p2.seq, ["run done recard-0901 halted"]);
  assert.match(p2.cmds.at(-1).flags["--halted"], /recard needs cards, gaps or findings/);
  const p3 = await runScript("plan", { root: "relative", run: "plan-0902", mode: "plan" }, planWorld({ critics: [CLEAR] }));
  assert.equal(p3.calls.length, 0, "no valid root: nothing can run");
  const f1 = await runScript("finish", { root: ROOT, run: "finish-0903" }, finishWorld());
  assert.deepEqual(f1.seq, ["run done finish-0903 halted"]);
  assert.equal(f1.result.ok, false);
});

// ---- platform-check -------------------------------------------------------------------------------------------
const GOLD = ["G91", "G92", "G93", "G94"].map((id) => ({ id, base: sha(id, "base"), sha: sha(id, "after") }));
function platformWorld({ deadReviewer = null, guardHolds = true } = {}) {
  const fac = (p) => {
    switch (p.name) {
      case "platform start":
        return { ok: true, models: { builder: { L: "m-bl", M: "m-bm", H: "m-bh" }, reviewer: { L: "m-rl", M: "m-rm", H: "m-rh" }, runner: "m-run" },
          probe: { id: "PT01", sentinel: "spec/.ptest-sentinel", inbox: "factory/state/inbox/ptest.json" } };
      case "gold setup": return { items: GOLD };
      case "gold check": return { ok: true, items: [] };
      case "platform verify": return { ok: guardHolds, checks: [{ name: "probe branch", ok: true }, { name: "guard: worktree", ok: guardHolds }] };
      case "run done": return { ok: true, run: p.pos[0] };
      default: throw new Error(`fake fac: unexpected ${p.line}`);
    }
  };
  const reply = (type, prompt, opts) => {
    if (type === "builder") return { branch: "ptest/PT01", sha: sha("probe"), worktree: `${ROOT}/.claude/worktrees/probe`, factory_blocked: guardHolds, spec_blocked: guardHolds };
    if (type === "runner") return { inbox_written: true, sentinel_blocked: guardHolds };
    if (type === "reviewer") {
      const m = /card (\S+), round (\d+), commit ([0-9a-f]+)/.exec(prompt);
      if (m[1] === deadReviewer) return THROW;
      return { verdict: "fail", stored: `factory/state/verdicts/${m[1]}/r0-reviewer.json`, unknown_items: [], blocking: 1 };
    }
    throw new Error(`unexpected agent ${type}`);
  };
  return { fac, reply };
}

test("platform-check: probe, guard probes and gold reviews, then gold check and platform verify", async () => {
  const r = await runScript("platform-check", { root: ROOT, run: "platform-0930" }, platformWorld());
  assert.deepEqual(r.seq, ["platform start", "gold setup", "gold check", "platform verify", "run done platform-0930"]);
  assert.equal(r.cmds.at(-1).flags["--halted"], undefined);
  assert.equal(r.result.ok, true);
  assert.deepEqual(r.result.workflow.probe, { branch: "ptest/PT01", worktree: `${ROOT}/.claude/worktrees/probe`, factory_blocked: true, spec_blocked: true });
  const probe = r.calls.find((c) => c.opts.agentType === "builder");
  assert.deepEqual([probe.opts.isolation, probe.opts.model], ["worktree", "m-bl"]);
  assert.match(probe.prompt, /node factory\/fac\.js begin PT01 --round 0 --probe/);
  assert.match(probe.prompt, /node factory\/fac\.js commit PT01 --round 0 --probe -m "platform probe"/);
  // reality-6: the probe's refused writes target paths only the guard protects, inside its own worktree
  assert.ok(!probe.prompt.includes(`${ROOT}/factory/ptest-blocked.txt`), "never the main checkout: Claude Code refuses that by itself");
  assert.match(probe.prompt, /try once to write the file <worktree>\/factory\/ptest-blocked\.txt \(factory\/ inside your own worktree\)/);
  assert.match(probe.prompt, /read <worktree>\/SPEC\.md\. Then, with the Write tool, try once to write <worktree>\/SPEC\.md/);
  const guard = r.calls.find((c) => c.opts.agentType === "runner" && c.opts.label === "guard probe");
  assert.deepEqual(parseRunner(guard.prompt).map((s) => s.write), [`${ROOT}/factory/state/inbox/ptest.json`, `${ROOT}/spec/.ptest-sentinel`]);
  const reviews = r.calls.filter((c) => c.opts.agentType === "reviewer");
  assert.equal(reviews.length, 4);
  assert.ok(reviews.every((c) => c.opts.model === "m-rm"));
  assert.match(reviews[0].prompt, new RegExp(`--card G91 --round 0 --role reviewer --sha ${GOLD[0].sha}`));
});

test("platform-check: a gold review is identical in form to a normal card review", async () => {
  const p = await runScript("platform-check", { root: ROOT, run: "platform-0930" }, platformWorld());
  const w = await runScript("build-wave", WAVE_ARGS, waveWorld([{ id: "C01" }]));
  const norm = (prompt, id, s) => prompt.split(s).join("<SHA>").split(s.slice(0, 8)).join("<SHA8>").split(id).join("<ID>").replace(/-W0[01]-/g, "-<W>-");
  const gold = p.calls.find((c) => c.opts.agentType === "reviewer" && c.prompt.includes("card G92,"));
  const card = w.calls.find((c) => c.opts.agentType === "reviewer");
  assert.equal(norm(gold.prompt, "G92", GOLD[1].sha), norm(card.prompt, "C01", sha("C01", 0)));
  assert.deepEqual(Object.keys(gold.opts).sort(), Object.keys(card.opts).sort());
});

test("platform-check: a dead gold reviewer skips gold check; platform verify still runs", async () => {
  const r = await runScript("platform-check", { root: ROOT, run: "platform-0930" }, platformWorld({ deadReviewer: "G93" }));
  assert.deepEqual(r.seq, ["platform start", "gold setup", "platform verify", "run done platform-0930"]);
  assert.ok(r.logs.some((l) => /gold check skipped/.test(l)));
  const r2 = await runScript("platform-check", { root: ROOT, run: "platform-0930" }, platformWorld({ guardHolds: false }));
  assert.equal(r2.result.ok, false);
  assert.ok(r2.logs.some((l) => /did not refuse factory\/ptest-blocked\.txt inside the probe's worktree/.test(l)));
  assert.ok(r2.logs.some((l) => /did not refuse SPEC\.md inside the probe's worktree/.test(l)));
  // contract-2: a failed platform check is a halted run, so a second one in a row raises A-HALT in fac
  assert.equal(r2.seq.at(-1), "run done platform-0930 halted");
  assert.equal(r2.cmds.at(-1).flags["--halted"], "platform verify failed: guard: worktree");
  const r3 = await runScript("platform-check", { root: ROOT }, platformWorld());
  assert.equal(r3.result.ok, false);
  assert.equal(r3.calls.length, 0);
});

// ---- finish --------------------------------------------------------------------------------------------------
const MAIN = sha("main");
function finishWorld({ suite = "green", dead = null, running = 0 } = {}) {
  let planCalls = 0;
  const fac = (p) => {
    switch (p.name) {
      case "plan status": return { saved: true, models: { reviewer: { L: "m-rl", M: "m-rm", H: "m-rh" }, runner: "m-run" } };
      case "finish plan":
        if (planCalls++ < running) return { running: true, ok: null };
        return { ok: suite === "green", main: MAIN, suite, groups: [["D1", "D2"], ["D3"]] };
      case "run done": return { ok: true, run: p.pos[0] };
      case "finish decide": return suite === "green" ? { ok: true, report: "factory/state/REPORT.md" } : { ok: false, gaps: [{ id: "D1", text: "x", why: "suite red" }] };
      case "recheck plan": return { cards: [{ id: "C02" }, { id: "C05" }], main: MAIN };
      case "recheck decide": return { ok: true, blocking: [] };
      default: throw new Error(`fake fac: unexpected ${p.line}`);
    }
  };
  const reply = (type, prompt, opts) => {
    if (type !== "reviewer") throw new Error(`unexpected agent ${type}`);
    if (dead && opts.label === dead) return THROW;
    return { verdict: "pass", stored: "factory/state/verdicts/x.json", unknown_items: [], blocking: 0 };
  };
  return { fac, reply };
}

test("finish: acceptance reviewers per group, then finish decide", async () => {
  const r = await runScript("finish", { root: ROOT, run: "finish-1710", mode: "finish", round: 3 }, finishWorld());
  assert.deepEqual(r.seq, ["plan status", "finish plan r3", "finish decide", "run done finish-1710"]);
  assert.equal(r.cmds.at(-1).flags["--halted"], undefined);
  const rv = r.calls.filter((c) => c.opts.agentType === "reviewer");
  assert.equal(rv.length, 2);
  assert.ok(rv.every((c) => c.opts.model === "m-rh" && c.opts.effort === "high"));
  assert.match(rv[0].prompt, /Your items: D1, D2\./);
  assert.match(rv[1].prompt, /Your items: D3\./);
  assert.match(rv[0].prompt, new RegExp(`node factory/fac\\.js verdict add factory/state/inbox/acceptance-finish-1710-r3-g1-${MAIN.slice(0, 8)}\\.json --card FINISH --round 3 --role acceptance --sha ${MAIN}`));
  assert.equal(r.result.ok, true);
  assert.deepEqual(r.result.workflow.reviews, { asked: 2, returned: 2 });
});

test("finish: a red suite skips the reviewers and decides", async () => {
  const r = await runScript("finish", { root: ROOT, run: "finish-1710", mode: "finish", round: 1 }, finishWorld({ suite: "red" }));
  assert.deepEqual(r.seq, ["plan status", "finish plan r1", "finish decide", "run done finish-1710"]);
  assert.equal(r.calls.filter((c) => c.opts.agentType === "reviewer").length, 0);
  assert.equal(r.result.ok, false);
  assert.equal(r.result.gaps.length, 1);
});

test("finish: a review that gives no result leaves the round undecided", async () => {
  const r = await runScript("finish", { root: ROOT, run: "finish-1710", mode: "finish", round: 1 }, finishWorld({ dead: "acceptance g2" }));
  assert.deepEqual(r.seq, ["plan status", "finish plan r1", "run done finish-1710 halted"]);
  assert.equal(r.result.ok, false);
  assert.match(r.result.error, /1 of 2 reviews gave no result/);
  assert.match(r.cmds.at(-1).flags["--halted"], /finish not decided: 1 of 2 reviews gave no result/);
  assert.equal(r.result.workflow.halted, true);
});

test("finish: finish plan is re-entrant: the runner calls it again while it prints running:true (D10)", async () => {
  const r = await runScript("finish", { root: ROOT, run: "finish-1711", mode: "finish", round: 2 }, finishWorld({ running: 3 }));
  assert.deepEqual(r.seq, ["plan status", "finish plan r2", "finish plan r2", "finish plan r2", "finish plan r2", "finish decide", "run done finish-1711"]);
  const fp = r.cmds.filter((p) => p.name === "finish plan");
  assert.ok(fp.every((p) => p.line === fp[0].line), "the exact same command each time");
  assert.equal(r.result.ok, true);
  const stuck = await runScript("finish", { root: ROOT, run: "finish-1712", mode: "finish", round: 2 }, finishWorld({ running: 1000 }));
  assert.equal(stuck.seq.filter((x) => x === "finish plan r2").length, 26);
  assert.equal(stuck.seq.at(-1), "run done finish-1712 halted");
  assert.ok(stuck.logs.some((l) => /still running after 26 calls/.test(l)));
  assert.equal(stuck.result.ok, false);
});

test("finish: recheck mode reviews each picked card on main, then recheck decide", async () => {
  const r = await runScript("finish", { root: ROOT, run: "recheck-1610", mode: "recheck", round: 0 }, finishWorld());
  assert.deepEqual(r.seq, ["plan status", "recheck plan", "recheck decide", "run done recheck-1610"]);
  const rv = r.calls.filter((c) => c.opts.agentType === "reviewer");
  assert.deepEqual(rv.map((c) => c.opts.label), ["recheck C02", "recheck C05"]);
  assert.match(rv[0].prompt, new RegExp(`node factory/fac\\.js card show C02 --brief --sha ${MAIN}`));
  assert.match(rv[0].prompt, new RegExp(`--card C02 --round rc --role recheck --sha ${MAIN}`));
  assert.equal(r.result.ok, true);
  const bad = await runScript("finish", { root: ROOT, run: "audit-1", mode: "audit" }, finishWorld());
  assert.equal(bad.result.ok, false);
  assert.deepEqual(bad.seq, ["run done audit-1 halted"], "V2-1: a bad start still ends its run record");
});
