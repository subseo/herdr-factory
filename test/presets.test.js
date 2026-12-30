import { factoryError } from "./helpers/assert.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODELS } from "../src/config.js";
import {
  ROLES, BUILTIN, BUILTIN_HIGH, highPreset, presetName, PRESETS_SHOWN, presetsPath, builtinPreset, validatePresets, readPresets, readPresetsSafe,
  loadPreset, activePresetName, assertPiOn, jobPreset, newJobPreset, noPresetError, piOffError, goneError, EFFORTS,
  MANAGER_ROLES, OPTIONAL_ROLES, managerModel, CODEX_BLOCK_ROLES, codexRole, usesCodex,
} from "../src/presets.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { DEEPSEEK, GPT, MIXED, writePresets } from "./helpers/presets.js";

const home = () => mkdtempSync(join(tmpdir(), "fx-home-"));
const ctxWith = (/** @type {unknown} */ presets) => {
  const h = home();
  if (presets !== undefined) writePresets(h, presets);
  return fakeCtx({ cwd: h, home: h });
};
const TODAY = { lead: "sonnet", developer: "opus", architect: "opus", "spec-writer": "opus", "code-reviewer": "sonnet",
  "security-reviewer": "opus", "ui-reviewer": "sonnet", "ux-reviewer": "sonnet", approver: "opus", "spec-reviewer": "opus", debugger: "opus" };
/** A pi preset "X" with every role on model "m", changed by `patch`. */
const piX = (/** @type {Record<string, unknown>} */ patch = {}) =>
  ({ presets: { X: { harness: "pi", models: { ...Object.fromEntries(ROLES.map((r) => [r, "m"])), ...patch } } } });
/** Runs validatePresets and returns the FactoryError message (fails when it does not throw). */
const problems = (/** @type {unknown} */ raw) => {
  try { validatePresets(raw); } catch (e) {
    assert.equal(/** @type {any} */ (e).code, 1);
    return /** @type {Error} */ (e).message;
  }
  assert.fail("validatePresets did not throw");
};

// AC1
test("AC1 no presets.json: only the two built-in presets", async () => {
  const c = ctxWith(undefined);
  const list = await readPresets(c);
  assert.deepEqual(list.map((p) => [p.name, p.harness]), [["Claude Code low", "claude"], ["Claude Code high", "claude"]]);
  assert.equal(presetsPath(c), join(c.home, ".config/factory/presets.json"));
  assert.equal(PRESETS_SHOWN, "~/.config/factory/presets.json");
});

test("AC1 the DeepSeek file: the built-in ones first, then DeepSeek with its 9 models, the spec reviewer on the code reviewer's and the debugger on the architect's", async () => {
  const list = await readPresets(ctxWith(DEEPSEEK));
  assert.deepEqual(list.map((p) => p.name), ["Claude Code low", "Claude Code high", "DeepSeek"]);
  assert.deepEqual(list[2], { name: "DeepSeek", harness: "pi", models: { ...DEEPSEEK.presets.DeepSeek.models, "spec-reviewer": DEEPSEEK.presets.DeepSeek.models["code-reviewer"],
    debugger: DEEPSEEK.presets.DeepSeek.models.architect } });
});

test("AC1 an unknown harness", async () => {
  await assert.rejects(readPresets(ctxWith({ presets: { X: { harness: "gemini" } } })),
    factoryError(/presets\.X\.harness: must be claude, pi or codex/, 1));
});

test("codex: a preset with all roles and effort is accepted", () => {
  const models = { ...GPT.presets.GPT.models, "spec-reviewer": "gpt-code-reviewer", debugger: "gpt-architect" };
  assert.deepEqual(validatePresets(GPT), [{ name: "GPT", ...GPT.presets.GPT, models }]);
});

test("codex: a preset without effort has no effort field", () => {
  const { effort, ...rest } = GPT.presets.GPT;
  assert.deepEqual(validatePresets({ presets: { GPT: rest } }), [{ name: "GPT", ...rest, models: { ...rest.models, "spec-reviewer": "gpt-code-reviewer", debugger: "gpt-architect" } }]);
});

test("codex: a preset missing a role", () => {
  const raw = structuredClone(GPT);
  delete (/** @type {any} */ (raw).presets.GPT.models.approver);
  assert.match(problems(raw), /presets\.GPT\.models: approver is missing/);
});

test("codex: bad effort values and roles", () => {
  const withEffort = (/** @type {unknown} */ effort) => ({ presets: { GPT: { ...GPT.presets.GPT, effort } } });
  assert.match(problems(withEffort({ lead: "huge" })), /presets\.GPT\.effort\.lead: must be one of none, minimal, low, medium, high, xhigh, max, ultra/);
  assert.match(problems(withEffort({ boss: "low" })), /presets\.GPT\.effort\.boss: unknown role/);
  assert.match(problems(withEffort(["high"])), /presets\.GPT\.effort: must be an object/);
  assert.deepEqual(EFFORTS, ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
});

test("effort on a pi preset is a problem", () => {
  assert.match(problems({ presets: { X: { ...piX().presets.X, effort: { lead: "high" } } } }), /presets\.X\.effort: pi presets have no effort/);
});

test("AC1 a pi preset without approver", async () => {
  const raw = piX();
  delete (/** @type {any} */ (raw).presets.X.models.approver);
  await assert.rejects(readPresets(ctxWith(raw)), factoryError(/presets\.X\.models: approver is missing/, 1));
});

test("AC1 an unknown role in models", async () => {
  await assert.rejects(readPresets(ctxWith(piX({ boss: "m" }))), (/** @type {any} */ e) => {
    assert.equal(e.code, 1);
    assert.ok(e.message.includes("presets.X.models.boss: unknown role (use lead, developer, architect, spec-writer, code-reviewer, security-reviewer, ui-reviewer, ux-reviewer, approver, spec-reviewer, debugger)"), e.message);
    return true;
  });
});

test("AC1 the built-in name in any case", async () => {
  await assert.rejects(readPresets(ctxWith({ presets: { "claude code": { harness: "claude" } } })),
    factoryError(/presets\.claude code: this name is built in/, 1));
  for (const name of ["Claude Code", "Claude Code low", "Claude Code high", "CLAUDE CODE HIGH"])
    assert.ok(problems({ presets: { [name]: { harness: "claude" } } }).includes(`presets.${name}: this name is built in, rename or remove it`), name);
});

test("AC1 invalid JSON", async () => {
  await assert.rejects(readPresets(ctxWith('{"presets":')), (/** @type {any} */ e) => {
    assert.equal(e.code, 1);
    assert.ok(e.message.startsWith("~/.config/factory/presets.json is not valid JSON ("), e.message);
    assert.ok(e.message.endsWith("): fix it, then run this again"), e.message);
    return true;
  });
});

test("AC1 shape problems are listed all at once, one per line", () => {
  assert.equal(problems({ presets: { A: { harness: "gemini" }, B: "x", C: { harness: "pi" } } }),
    "~/.config/factory/presets.json has problems:\n" +
    "  presets.A.harness: must be claude, pi or codex\n" +
    "  presets.B: must be an object\n" +
    "  presets.C.models: must be an object");
});

test("AC1 the root must hold a presets object", () => {
  for (const raw of [[], null, 3, {}, { presets: [] }, { presets: "x" }]) {
    assert.equal(problems(raw), "~/.config/factory/presets.json has problems:\n  presets: must be an object of presets");
  }
});

test("AC1 a pi preset names every missing role, one item each", () => {
  const msg = problems({ presets: { X: { harness: "pi", models: { lead: "m" } } } });
  for (const r of ROLES.slice(1).filter((r) => !OPTIONAL_ROLES.includes(r))) assert.ok(msg.includes(`  presets.X.models: ${r} is missing`), msg);
  assert.ok(!msg.includes("lead is missing") && !msg.includes("spec-reviewer"));
});

test("AC1 a claude preset without models gets the built-in's; with some, the rest is filled in", () => {
  const [a, b] = validatePresets({ presets: { A: { harness: "claude" }, B: { harness: "claude", models: { lead: "haiku" } } } });
  assert.deepEqual(a, { name: "A", harness: "claude", models: TODAY });
  assert.deepEqual(b, { name: "B", harness: "claude", models: { ...TODAY, lead: "haiku" }, own: { models: { lead: "haiku" }, effort: {} } });
});

test("AC1 a claude preset's models are checked like a pi preset's", () => {
  const msg = problems({ presets: { A: { harness: "claude", models: { boss: "m", lead: "-x" } } } });
  assert.match(msg, /presets\.A\.models\.boss: unknown role/);
  assert.match(msg, /presets\.A\.models\.lead: not a model id/);
  assert.ok(!msg.includes("is missing"), msg);
});

test("a codex preset that does not name the debugger gives it the architect's effort too; one that names it keeps its own", () => {
  const models = { ...Object.fromEntries(ROLES.map((r) => [r, "m"])), architect: "big" };
  const { debugger: _, ...without } = /** @type {Record<string, string>} */ (models);
  const [a, b, c] = validatePresets({ presets: { A: { harness: "codex", models: without, effort: { architect: "xhigh" } },
    B: { harness: "codex", models: { ...models, debugger: "own" }, effort: { architect: "xhigh" } },
    C: { harness: "codex", models: { ...models, debugger: "own" }, effort: { architect: "low", debugger: "high" } } } });
  assert.deepEqual([a, b, c].map((p) => [p.models.debugger, p.effort?.debugger]), [["big", "xhigh"], ["own", undefined], ["own", "high"]]);
});

// AC2
test("AC2 a model id with a newline cannot inject frontmatter", () => {
  assert.match(problems(piX({ lead: "x\ntools: Bash" })), /presets\.X\.models\.lead: not a model id/);
});

test("AC2 flags, spaces, the empty string and non-strings are not model ids", () => {
  for (const bad of ["-rf", "a b", "", 7, null, "a".repeat(201), "a;b", "a$b"]) {
    assert.match(problems(piX({ lead: bad })), /presets\.X\.models\.lead: not a model id/, JSON.stringify(bad));
  }
});

test("AC2 real model ids are accepted", () => {
  const ids = ["claude-sonnet-4-5", "openrouter/~deepseek/deepseek-flash-latest", "anthropic/claude-opus-4@20250514",
    "a".repeat(200), "x.y_z:1+2"];
  for (const id of ids) assert.equal(validatePresets(piX({ lead: id }))[0].models.lead, id);
});

test("AC2 bad preset names", () => {
  const long = "n".repeat(41);
  assert.ok(problems({ presets: { [long]: { harness: "claude" } } })
    .includes(`presets.${long}: not a preset name (1–40 characters, no control characters)`));
  const nl = problems({ presets: { "a\nb": { harness: "claude" } } });
  assert.ok(nl.includes('presets."a\\nb": not a preset name'), nl);
  assert.equal(nl.split("\n").length, 2, "one item per line");
  assert.match(problems({ presets: { "": { harness: "claude" } } }), /not a preset name/);
  assert.match(problems({ presets: { "a\u007fb": { harness: "claude" } } }), /not a preset name/);
  // 40 characters, counted as characters (not UTF-16 units), are fine.
  assert.equal(validatePresets({ presets: { ["ü".repeat(39) + "😀"]: { harness: "claude" } } }).length, 1);
});

// AC3
test("AC3 the built-in preset equals today's models", () => {
  assert.deepEqual(builtinPreset(), { name: "Claude Code low", harness: "claude", models: TODAY,
    own: { models: { manager: "opus" }, effort: { manager: "medium" } } });
  assert.equal(BUILTIN, "Claude Code low");
});

test("the high preset: every role at high, only the code reviewer and the manager get a model of their own", () => {
  const high = highPreset();
  assert.deepEqual([high.name, high.harness, BUILTIN_HIGH], ["Claude Code high", "claude", "Claude Code high"]);
  assert.deepEqual(high.own?.models, { manager: "opus", "code-reviewer": "opus" });
  assert.deepEqual(high.own?.effort, { ...Object.fromEntries(ROLES.map((r) => [r, "high"])), manager: "medium" });
  assert.deepEqual(high.models, { ...TODAY, "code-reviewer": "opus" });
  assert.equal(usesCodex(high), false);
});

test("the old name Claude Code means low, others stay as they are", () => {
  assert.equal(presetName("Claude Code"), "Claude Code low");
  for (const name of ["Claude Code low", "Claude Code high", "claude code", "DeepSeek"]) assert.equal(presetName(name), name);
});

test("AC3 the built-in preset reads DEFAULT_MODELS at call time", () => {
  const old = DEFAULT_MODELS.code;
  try {
    DEFAULT_MODELS.code = "haiku";
    assert.equal(builtinPreset().models["code-reviewer"], "haiku");
  } finally { DEFAULT_MODELS.code = old; }
  assert.equal(builtinPreset().models["code-reviewer"], "sonnet");
});

// The rest of the contract
test("readPresetsSafe gives the built-in and the message for a broken file", async () => {
  const broken = await readPresetsSafe(ctxWith("{"));
  assert.deepEqual(broken.presets, [builtinPreset(), highPreset()]);
  assert.match(String(broken.error), /^~\/\.config\/factory\/presets\.json is not valid JSON \(/);
  const ok = await readPresetsSafe(ctxWith(DEEPSEEK));
  assert.deepEqual([ok.presets.length, ok.error], [3, null]);
});

test("loadPreset: the built-in needs no file, others match exactly", async () => {
  for (const name of ["Claude Code", "Claude Code low"]) assert.deepEqual(await loadPreset(ctxWith("{broken"), name), builtinPreset());
  assert.deepEqual(await loadPreset(ctxWith("{broken"), "Claude Code high"), highPreset());
  const c = ctxWith(DEEPSEEK);
  assert.equal((await loadPreset(c, "DeepSeek"))?.harness, "pi");
  assert.equal(await loadPreset(c, "deepseek"), null);
  assert.equal(await loadPreset(c, "Nope"), null);
  await assert.rejects(loadPreset(ctxWith("{broken"), "DeepSeek"), factoryError(/is not valid JSON/, 1));
});

test("activePresetName", () => {
  assert.equal(activePresetName({}), "Claude Code low");
  assert.equal(activePresetName({ preset: "" }), "Claude Code low");
  assert.equal(activePresetName(/** @type {any} */ ({ preset: 3 })), "Claude Code low");
  assert.equal(activePresetName({ preset: "Claude Code" }), "Claude Code low");
  assert.equal(activePresetName({ preset: "DeepSeek" }), "DeepSeek");
});

test("newJobPreset: the old name on a board counts as low", () => {
  assert.deepEqual(newJobPreset({ preset: "Claude Code" }, { preset: "DeepSeek" }), { name: "Claude Code low", source: "project" });
  assert.deepEqual(newJobPreset({}, { preset: "Claude Code" }), { name: "Claude Code low", source: "machine" });
});

test("assertPiOn refuses a pi preset unless pi is true", () => {
  const pi = { name: "DeepSeek", harness: /** @type {const} */ ("pi"), models: builtinPreset().models };
  const msg = 'preset "DeepSeek" uses pi, but Pi is off in ~/.config/factory/settings.json: run factory settings --pi on, or choose a claude preset';
  for (const s of [{}, { pi: false }]) assert.throws(() => assertPiOn(pi, s), factoryError(new RegExp(`^${msg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), 3));
  assertPiOn(pi, { pi: true });
  assertPiOn(builtinPreset(), {});
});

test("the error texts and exit codes", () => {
  const no = noPresetError("Nope", [builtinPreset(), { name: "DeepSeek", harness: "pi", models: builtinPreset().models }]);
  assert.equal(no.message, 'no preset "Nope": use one of Claude Code low, DeepSeek, or add it to ~/.config/factory/presets.json');
  assert.equal(no.code, 2);
  const off = piOffError("DeepSeek");
  assert.equal(off.message, 'preset "DeepSeek" uses pi, but Pi is off in ~/.config/factory/settings.json: run factory settings --pi on, or choose a claude preset');
  assert.equal(off.code, 3);
  const gone = goneError("001-demo", "Gone");
  assert.equal(gone.message, 'job 001-demo uses preset "Gone", which is not in ~/.config/factory/presets.json: add it back, then run this again');
  assert.equal(gone.code, 3);
});

/** @param {Partial<import("../src/board.js").Job>} fields @returns {import("../src/board.js").Job} */
const job = (fields) => /** @type {any} */ ({ id: "001-demo", feature: "f", stage: "queued", ...fields });

test("jobPreset: a first start takes the job's preset, else the active one", async () => {
  const c = ctxWith(DEEPSEEK);
  assert.equal((await jobPreset(c, job({ preset: null }), { pi: true, preset: "DeepSeek" }, {})).name, "DeepSeek");
  assert.equal((await jobPreset(c, job({}), { pi: true, preset: "DeepSeek" }, {})).name, "DeepSeek");
  assert.equal((await jobPreset(c, job({ preset: "Claude Code" }), { pi: true, preset: "DeepSeek" }, {})).name, "Claude Code low");
  // The project's preset comes before the machine's, the job's own before both; a started job ignores it.
  assert.equal((await jobPreset(c, job({}), { pi: true, preset: "Gone" }, { preset: "DeepSeek" })).name, "DeepSeek");
  assert.equal((await jobPreset(c, job({ preset: "Claude Code" }), { pi: true }, { preset: "DeepSeek" })).name, "Claude Code low");
});

test("jobPreset: a resume keeps the stored preset; none stored counts as Claude Code low", async () => {
  const c = ctxWith(DEEPSEEK);
  assert.equal((await jobPreset(c, job({ stage: "build", preset: "DeepSeek" }), { pi: true }, null)).name, "DeepSeek");
  assert.equal((await jobPreset(c, job({ stage: "build" }), { pi: true, preset: "DeepSeek" }, null)).name, "Claude Code low");
  assert.equal((await jobPreset(c, job({ stage: "build", preset: null }), { pi: true, preset: "DeepSeek" }, null)).name, "Claude Code low");
});

test("jobPreset: a gone preset, Pi off, a broken file", async () => {
  const c = ctxWith(DEEPSEEK);
  await assert.rejects(jobPreset(c, job({ preset: null }), { pi: true, preset: "Gone" }, {}),
    factoryError(/^job 001-demo uses preset "Gone", which is not in/, 3));
  await assert.rejects(jobPreset(c, job({ stage: "review", preset: "DeepSeek" }), { pi: false }, null),
    factoryError(/^preset "DeepSeek" uses pi, but Pi is off/, 3));
  await assert.rejects(jobPreset(ctxWith("{"), job({ preset: "DeepSeek" }), { pi: true }, {}), factoryError(/is not valid JSON/, 1));
  // The built-in never reads the file.
  assert.equal((await jobPreset(ctxWith("{"), job({ preset: "Claude Code" }), {}, {})).name, "Claude Code low");
});

// ---------- manager roles (codex manager) ----------

test("manager roles: optional in a codex preset, models and effort", () => {
  assert.deepEqual(MANAGER_ROLES, ["manager", "designer", "recon", "capability-planner"]);
  const raw = structuredClone(GPT);
  Object.assign(raw.presets.GPT.models, { manager: "gpt-mgr", recon: "gpt-recon" });
  Object.assign(raw.presets.GPT.effort, { manager: "high", designer: "low" });
  const [p] = validatePresets(raw);
  assert.equal(p.models.manager, "gpt-mgr");
  assert.equal(p.effort?.designer, "low");
});

test("manager roles: a pi preset may not name them, a claude preset only manager", () => {
  assert.match(problems(piX({ manager: "m" })), /presets\.X\.models\.manager: only codex presets have manager roles/);
  assert.match(problems({ presets: { C: { harness: "claude", models: { recon: "sonnet" } } } }), /presets\.C\.models\.recon: a claude preset may name only manager, not its subagents/);
  assert.match(problems({ presets: { C: { harness: "claude", effort: { recon: "low" } } } }), /presets\.C\.effort\.recon: a claude preset may name only manager, not its subagents/);
});

test("managerModel: the role's own model and effort, else the lead's", () => {
  const raw = structuredClone(GPT);
  Object.assign(raw.presets.GPT.models, { recon: "gpt-recon" });
  Object.assign(raw.presets.GPT.effort, { recon: "low" });
  const [p] = validatePresets(raw);
  assert.deepEqual(managerModel(p, "recon"), { model: "gpt-recon", effort: "low" });
  assert.deepEqual(managerModel(p, "manager"), { model: "gpt-lead", effort: "high" });
  const { effort, ...plain } = GPT.presets.GPT;
  const [q] = validatePresets({ presets: { GPT: plain } });
  assert.deepEqual(managerModel(q, "designer"), { model: "gpt-lead" });
});

// ---------- mixed presets (a claude preset with a codex block) ----------

const mixed = () => structuredClone(MIXED);
const NAME = "Claude + Codex";

test("mixed: the spec's preset is valid and says which roles run on Codex", () => {
  const [p] = validatePresets(MIXED);
  assert.equal(p.harness, "claude");
  assert.deepEqual([...Object.keys(p.codex?.models ?? {}), "spec-reviewer"], CODEX_BLOCK_ROLES);
  assert.deepEqual(codexRole(p, "code-reviewer"), { model: "gpt-6.3-astra", effort: "high" });
  assert.equal(codexRole(p, "architect"), null);
  assert.equal(p.own?.effort.architect, "high");
  assert.equal(p.own?.models.manager, "opus");
  assert.equal(usesCodex(p), true);
  assert.equal(usesCodex(builtinPreset()), false);
  const [gpt] = validatePresets(GPT);
  assert.equal(usesCodex(gpt), true);
  assert.equal(codexRole(gpt, "code-reviewer"), null, "a codex preset has no block");
  const raw = mixed();
  delete (/** @type {any} */ (raw).presets[NAME].codex.effort);
  assert.deepEqual(codexRole(validatePresets(raw)[0], "approver"), { model: "gpt-6.3-astra" });
});

test("mixed: each mistake names its field", () => {
  const block = { models: { approver: "gpt-x" } };
  /** @param {(p: any) => void} change */
  const broken = (change) => { const raw = mixed(); change(/** @type {any} */ (raw).presets[NAME]); return problems(raw); };
  assert.match(problems({ presets: { X: { ...piX().presets.X, codex: block } } }), /presets\.X\.codex: only claude presets have a codex block/);
  assert.match(problems({ presets: { GPT: { ...GPT.presets.GPT, codex: block } } }), /presets\.GPT\.codex: only claude presets have a codex block/);
  assert.match(broken((p) => { p.codex.models.developer = "gpt-x"; }), /\.codex\.models\.developer: unknown role \(use test-writer, code-reviewer/);
  assert.match(broken((p) => { p.models["code-reviewer"] = "opus"; }), /\.codex\.models\.code-reviewer: is in models too: a role runs on Claude or on Codex/);
  assert.match(broken((p) => { p.effort["code-reviewer"] = "low"; }), /\.codex\.models\.code-reviewer: is in effort too/);
  assert.match(broken((p) => { p.effort.lead = "ultra"; }), /\.effort\.lead: must be one of low, medium, high, xhigh, max/);
  assert.match(broken((p) => { p.codex.effort.approver = "huge"; }), /\.codex\.effort\.approver: must be one of none/);
  assert.match(broken((p) => { delete p.codex.models.approver; }), /\.codex\.effort\.approver: names no model in codex\.models/);
  assert.match(broken((p) => { p.codex.models.approver = "-x"; }), /\.codex\.models\.approver: not a model id/);
  assert.match(broken((p) => { p.codex = {}; }), /\.codex\.models: must name at least one role/);
  assert.match(broken((p) => { p.codex = []; }), /\.codex: must be an object/);
  assert.match(broken((p) => { p.codex.model = {}; }), /\.codex\.model: unknown field \(use models, effort\)/);
});

test("mixed: jobPreset drops the codex block for a job with codexOff", async () => {
  const c = ctxWith(MIXED);
  assert.equal(usesCodex(await jobPreset(c, job({ stage: "build", preset: NAME }), {}, null)), true);
  const off = await jobPreset(c, job({ stage: "build", preset: NAME, codexOff: true }), {}, null);
  assert.equal(usesCodex(off), false);
  assert.equal(off.own?.models.lead, "sonnet");
});

test("spec-reviewer: a pi or codex preset may leave it out (then the code reviewer's model and effort) or name it", () => {
  const raw = structuredClone(GPT);
  Object.assign(raw.presets.GPT.effort, { "code-reviewer": "medium" });
  assert.equal(validatePresets(raw)[0].effort?.["spec-reviewer"], "medium");
  Object.assign(raw.presets.GPT.models, { "spec-reviewer": "gpt-own" });
  const [own] = validatePresets(raw);
  assert.deepEqual([own.models["spec-reviewer"], own.effort?.["spec-reviewer"]], ["gpt-own", undefined], "the effort belongs to the other model");
  Object.assign(raw.presets.GPT.effort, { "spec-reviewer": "high" });
  assert.equal(validatePresets(raw)[0].effort?.["spec-reviewer"], "high");
  assert.equal(validatePresets(piX({ "spec-reviewer": "own" }))[0].models["spec-reviewer"], "own");
});

test("spec-reviewer: in a codex block it follows the code reviewer unless the preset names it", () => {
  /** @param {(p: any) => void} change */
  const role = (change) => { const raw = mixed(); change(/** @type {any} */ (raw).presets[NAME]); return codexRole(validatePresets(raw)[0], "spec-reviewer"); };
  assert.deepEqual(role(() => {}), { model: "gpt-6.3-astra", effort: "high" });
  assert.deepEqual(role((p) => { p.codex.models["spec-reviewer"] = "gpt-own"; }), { model: "gpt-own" });
  assert.deepEqual(role((p) => { p.codex.effort["spec-reviewer"] = "low"; }), { model: "gpt-6.3-astra", effort: "low" });
  assert.equal(role((p) => { p.models["spec-reviewer"] = "opus"; }), null, "named for Claude");
  assert.equal(role((p) => { p.effort["spec-reviewer"] = "high"; }), null, "named for Claude");
  assert.equal(role((p) => { delete p.codex.models["code-reviewer"]; delete p.codex.effort["code-reviewer"]; }), null);
});
