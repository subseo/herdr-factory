import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const PANEL = readFileSync(new URL("../mod/main.js", import.meta.url), "utf8");

test("mod install copies the panel, keeps one backup of a different main.js and a jsconfig.json, runs herdr-app check", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const dest = join(home, ".config/herdr-app/mods/factory");
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "main.js"), "old panel");
  writeFileSync(join(dest, "jsconfig.json"), "{\"mine\": true}");
  const c = fakeCtx({ cwd: home, home });
  assert.equal(await main(["mod", "install", "--json"], c), 0);
  assert.equal(readFileSync(join(dest, "main.js"), "utf8"), PANEL);
  assert.equal(readFileSync(join(dest, "main.js.bak"), "utf8"), "old panel");
  assert.equal(readFileSync(join(dest, "jsconfig.json"), "utf8"), "{\"mine\": true}");
  assert.ok(existsSync(join(dest, "mod.json")));
  assert.deepEqual(c.calls.filter((x) => x.cmd === "herdr-app").map((x) => x.args), [["check", dest]]);
  assert.deepEqual(JSON.parse(c.output.at(-1) ?? "{}"), { path: dest, checked: true, backup: join(dest, "main.js.bak") });

  writeFileSync(join(dest, "main.js"), "edited again");
  await main(["mod", "install"], fakeCtx({ cwd: home, home }));
  assert.equal(readFileSync(join(dest, "main.js.bak"), "utf8"), "old panel", "the first backup stays");
});

test("mod install ships no jsconfig.json or gpui-kit.d.ts: herdr-app check writes them", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const dest = join(home, ".config/herdr-app/mods/factory");
  assert.equal(await main(["mod", "install"], fakeCtx({ cwd: home, home })), 0);
  assert.ok(existsSync(join(dest, "main.js")));
  assert.ok(!existsSync(join(dest, "jsconfig.json")));
  assert.ok(!existsSync(join(dest, "gpui-kit.d.ts")));
});

test("a failing herdr-app check: exit 3 with its output", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const c = fakeCtx({ cwd: home, home, responses: { "herdr-app": { check: { code: 1, stdout: "", stderr: "main.js:3 bad" } } } });
  assert.equal(await main(["mod", "install"], c), 3);
  assert.match(c.errors.join(""), /herdr-app check failed: main\.js:3 bad/);
});

test("the panel knows the factory-* agents and reads names from the board", () => {
  assert.match(PANEL, /"factory-architect"/);
  assert.match(PANEL, /job\.lead \?\?/);
  assert.match(PANEL, /developer-\$\{task\.id\}/);
});

test("the panel lists job folders with one find per job, not fs.readdir (which is denied outside herdr's read roots)", () => {
  assert.doesNotMatch(PANEL, /fs\/promises|readdir\(/);
  assert.match(PANEL, /exec\("find", \[base, "-mindepth", "1", "-maxdepth", "2"/);
});

test("the panel shows the job size (the board's first, as jobMeta) and the board's stage once the manager owns the job", () => {
  assert.match(PANEL, /const size = line\(job\.size \?\? lead\.size\);/);
  assert.match(PANEL, /pill\(size, /);
  assert.match(PANEL, /MANAGER_STAGES\.includes\(job\.stage\)/);
});

test("the panel shows agent-written status fields as text, also when done is a list", () => {
  const src = /^const line = .*$/m.exec(PANEL)?.[0];
  assert.ok(src, "the panel has a line() helper");
  const line = new Function(`${src}; return line;`)();
  assert.equal(line("writing tests"), "writing tests");
  assert.equal(line(["t1 tests", "t1 code"]), "t1 code");
  assert.equal(line([]), "");
  assert.equal(line(3), "3");
  assert.equal(line(null), "");
  assert.equal(line(undefined), "");
  assert.equal(line({ step: 1 }), "");
  assert.match(PANEL, /\.child\(line\(st\.doing\) \|\| line\(st\.done\) \|\|/);
  assert.match(PANEL, /\.child\(line\(leadDoing\(job, lead\)\) \|\| line\(job\.feature\)\)/);
  assert.doesNotMatch(PANEL, /child\(st\.doing|child\(lead\.doing/);
});

test("the panel shows capability progress and split jobs", () => {
  assert.match(PANEL, /readTextFile\(`\$\{root\}\/backlog\.md`\)/);
  assert.match(PANEL, /job\.capability/);
  assert.match(PANEL, /"split"/);
  assert.match(PANEL, /c\.held, \(el\) => el\.child\(pill\("held", t\.blocked/);
});

test("capProgress counts a capability's lines and merged jobs", () => {
  const src = /^const capProgress = [\s\S]*?^};$/m.exec(PANEL)?.[0];
  assert.ok(src, "the panel has a capProgress() helper");
  const capProgress = new Function(`${src}; return capProgress;`)();
  const backlog = [
    "- [x] Login – form (cap: cap-auth, after: Session)",
    "- [x] Session – store (cap: cap-auth) → job-1",
    "- [~] Logout – button (cap: cap-auth, after: Login)",
    "- [ ] Plain – no tag",
    "- [x] Done – all (cap: cap-done) → job-2",
    "- [-] Gone – dropped (cap: cap-done)",
    "- [x] A – a (cap: cap-drop) → job-1",
    "- [-] B – b (cap: cap-drop)",
    "- [-] C – c (cap: cap-none)",
  ].join("\n");
  const board = { jobs: [{ id: "job-1", stage: "merged" }, { id: "job-2", stage: "merged" }] };
  // total counts [-] lines like `factory status`; a capability is done when every line is merged or
  // dropped and at least one is merged (cap-done, cap-drop are hidden).
  assert.deepEqual(capProgress(backlog, board), [
    { id: "cap-auth", merged: 1, total: 3, held: true },
    { id: "cap-none", merged: 0, total: 1, held: false }]);
  assert.deepEqual(capProgress(null, board), []);
});

test("023 AC1 capProgress counts a line whose tag bracket ends in design", () => {
  const src = /^const capProgress = [\s\S]*?^};$/m.exec(PANEL)?.[0];
  const capProgress = new Function(`${src}; return capProgress;`)();
  const backlog = "- [~] A – a (cap: cap-ui, design)\n- [~] B – b (cap: cap-ui, after: A, design)\n- [ ] C – c (design)";
  assert.deepEqual(capProgress(backlog, { jobs: [] }), [{ id: "cap-ui", merged: 0, total: 2, held: true }]);
});

test("AC17: the panel takes the live state from status for any app: no claude-code check", () => {
  assert.doesNotMatch(PANEL, /claude-code/);
  assert.doesNotMatch(PANEL, /\.agent\s*[!=]==?/);
  assert.match(PANEL, /live\?\.status \?\?/);
});

test("AC12: the panel puts a review job's audit stage at spec's place and links findings.md", () => {
  const at = /const STAGE_AT = \{([^}]*)\}/.exec(PANEL)?.[1] ?? "";
  assert.match(at, /\bspec: 0\b/);
  assert.match(at, /\baudit: 0\b/);
  assert.match(PANEL, /\["spec\.md", "spec"\], \["findings\.md", "findings"\]/);
});

test("AC6 the panel shows a spec check pill and an undelivered report in the blocked colour", () => {
  assert.match(PANEL, /job\.specCheck/);
  assert.match(PANEL, /pill\("spec check", t\.muted, false\)/);
  assert.match(PANEL, /lead\.pendingReport/);
  assert.match(PANEL, /text_color\(t\.blocked\)\.child\(`report not delivered: \$\{/);
  // An undelivered report outlines the lane like a job that waits for the human.
  assert.match(PANEL, /const human = [^\n]*pending/);
});

test("019 AC9 the panel shows a design pill for a design job, and the spec check pill only without it", () => {
  assert.match(PANEL, /\.when\(!!job\.design, \(el\) => el\.child\(pill\("design", t\.muted, false\)\)\)/);
  assert.match(PANEL, /\.when\(!!job\.specCheck && !job\.design, \(el\) => el\.child\(pill\("spec check", t\.muted, false\)\)\)/);
});

/** A one-line `const name = …;` of the panel as a function value. @param {string} name */
const panelConst = (name) => {
  const src = new RegExp(`^const ${name} = [\\s\\S]*?;$`, "m").exec(PANEL)?.[0];
  assert.ok(src, `the panel has ${name}`);
  return new Function(`${src}; return ${name};`)();
};

test("the panel's copies of CLI rules match the CLI (reviewers, verdicts, task lines, lead names, stages)", async () => {
  const { REVIEWER_KEYS, REV_ROLES } = await import("../src/config.js");
  const { verdictOf } = await import("../src/review-files.js");
  const { parsePlanTasks } = await import("../src/plan.js");
  const { terminalName } = await import("../src/names.js");
  assert.deepEqual(panelConst("REVIEWERS").map((/** @type {string[]} */ r) => r[0]), REVIEWER_KEYS);
  const verdict = panelConst("verdict");
  for (const text of ["VERDICT: PASS\n", "# Review\n\nVERDICT: changes\n", "APPROVE", "", "\n  Notes\nVERDICT: ESCALATE"])
    assert.equal(verdict(text), text ? verdictOf(text) : null, JSON.stringify(text));
  const taskLine = panelConst("TASK_LINE");
  for (const l of ["- t2-api | core | after: t1 | src/a.rs", "- notes | core | after: - | x", "  - t10 | ui | after: - |"])
    assert.equal(!!taskLine.exec(l), parsePlanTasks(l).length === 1, l);
  assert.equal(panelConst("leadName")({ id: "001-export" }), terminalName("lead", "001-export"));
  assert.equal(panelConst("devName")({ id: "001-export" }, { id: "t1-contract" }), terminalName("dev", "001-export", "t1-contract"));
  const { jobNames } = await import("../src/names.js");
  for (const job of [{ id: "051-x", lead: "lead-hm051" }, { id: "051-x", lead: "lead-051" }, { id: "051-x" }, { id: "051-x", lead: "lead-12051" }]) {
    assert.equal(panelConst("devName")(job, { id: "t1" }), jobNames(job).dev("t1"), JSON.stringify(job));
    assert.equal(panelConst("leadName")(job), jobNames(job).lead, JSON.stringify(job));
    assert.deepEqual(panelConst("revNames")(job), Object.keys(REV_ROLES).map((k) => jobNames(job).rev(k)), JSON.stringify(job));
  }
  assert.doesNotMatch(PANEL, /"plan-check"/);
});

test("the panel's jobStage matches factory status: a lead's stale waiting gives way to the board", () => {
  const src = (/** @type {string} */ name) => new RegExp(`^const ${name} = [\\s\\S]*?;$`, "m").exec(PANEL)?.[0];
  const jobStage = new Function(`${src("MANAGER_STAGES")}; ${src("jobStage")}; return jobStage;`)();
  assert.equal(jobStage({ stage: "spec", waitingFor: null }, { stage: "waiting" }), "spec");
  assert.equal(jobStage({ stage: "waiting", waitingFor: "002-x" }, { stage: "waiting" }), "waiting");
  assert.equal(jobStage({ stage: "plan" }, { stage: "review" }), "review");
  assert.equal(jobStage({ stage: "merging" }, { stage: "review" }), "merging");
  assert.equal(jobStage({ stage: "needs-human", waitingFor: "spec check" }, { stage: "waiting" }), "needs-human");
  const leadDoing = panelConst("leadDoing");
  assert.equal(leadDoing({ stage: "spec", waitingFor: null }, { stage: "waiting", doing: "spec check by human" }), null);
  assert.equal(leadDoing({ stage: "waiting", waitingFor: "002-x" }, { stage: "waiting", doing: "overlap" }), "overlap");
  assert.equal(leadDoing({ stage: "plan" }, { stage: "build", doing: "t1" }), "t1");
});

test("the panel shows a status file that does not parse", () => {
  assert.match(PANEL, /status file broken/);
});

test("the panel's isBrokenStatus matches readStatus in src/status-file.js", async () => {
  const { readStatus } = await import("../src/status-file.js");
  const isBrokenStatus = panelConst("isBrokenStatus");
  const dir = mkdtempSync(join(tmpdir(), "fx-"));
  mkdirSync(join(dir, "status"));
  for (const text of ["", " ", "{", '{"round":1 0}', "[]", '"x"', "null", "1", "true", "{}", '{"stage":"plan"}']) {
    writeFileSync(join(dir, "status/lead.json"), text);
    assert.equal(isBrokenStatus(text), (await readStatus(dir, "lead")).broken, JSON.stringify(text));
  }
});

test("less-waiting AC10 the panel's idleOf matches src/idle.js", async () => {
  const { idleOf } = await import("../src/idle.js");
  const { IDLE_CASES } = await import("./helpers/idle-cases.js");
  const src = (/** @type {string} */ name) => new RegExp(`^const ${name} = [\\s\\S]*?;$`, "m").exec(PANEL)?.[0];
  assert.ok(src("IDLE_MS") && src("idleOf"), "the panel has IDLE_MS and idleOf");
  const panel = new Function(`${src("IDLE_MS")}; ${src("idleOf")}; return idleOf;`)();
  for (const [jobs, now] of IDLE_CASES) assert.deepEqual(panel(jobs, now), idleOf(jobs, now));
});

test("less-waiting AC12 the panel shows the idle line, the designer line, and counts the designer as work", () => {
  assert.match(PANEL, /no job works – /);
  assert.match(PANEL, /status\["factory-designer"\]/);
  assert.match(PANEL, /`designer: \$\{/);
  assert.match(PANEL, /designerWorking/);
});

/**
 * The panel with stand-ins for the herdr runtime, so its timers and its programs can be looked at without herdr.
 * @param {(args: string[]) => Promise<{code: number, stdout: string}>} factory answers `factory …`
 */
function openPanel(factory) {
  /** @type {{cmd: string, args: string[]}[]} */
  const calls = [];
  /** @type {{ms: number, tick: () => void}[]} */
  const timers = [];
  /** @type {Promise<void>[]} */
  const tasks = [];
  const shown = { visible: true };
  /** An element: every call returns it, and texts given to child() are kept. As in herdr, child() takes no plain object. @param {string[]} texts */
  const element = (texts) => {
    /** @type {any} */
    const el = new Proxy({}, { get: (_, name) => (/** @type {any[]} */ ...args) => {
      if (name === "child" && args[0].constructor === Object) throw new TypeError("child() got an object");
      if (name === "child" && typeof args[0] === "string") texts.push(args[0]);
      if (name === "when" && args[0]) args[1](el);
      return el;
    } });
    return el;
  };
  /** @type {string[]} */
  let texts = [];
  const cx = { spawn: (/** @type {(cx: object) => Promise<void>} */ f) => { tasks.push(f(cx)); }, notify: () => {},
    timer: { every: (/** @type {number} */ ms, /** @type {(cx: object) => void} */ f) => { timers.push({ ms, tick: () => f(cx) }); } } };
  const runtime = {
    View: class {}, div: () => element(texts), v_flex: () => element(texts), h_flex: () => element(texts),
    terminals: () => [], panes: () => [], focused: () => null, run: () => {}, setShared: () => {}, theme: () => ({}),
    readTextFile: async () => null, props: () => ({ folder: "/r" }), window: () => shown,
    exec: (/** @type {string} */ cmd, /** @type {string[]} */ args) => { calls.push({ cmd, args }); return cmd === "factory" ? factory(args) : Promise.resolve({ code: 0, stdout: "" }); },
  };
  const Panel = new Function(...Object.keys(runtime), PANEL.replace(/^import .*$/gm, "").replace("export default class", "return class"))(...Object.values(runtime));
  const panel = new Panel();
  panel.init({}, cx);
  return { calls: () => calls.filter((c) => c.cmd === "factory").map((c) => c.args), timers, shown,
    settle: async () => { while (tasks.length) await tasks.shift(); },
    texts: () => { texts = []; panel.render(); return texts; } };
}

test("the panel asks factory checks --json on a timer of its own, every 15 s and only while it is visible", async () => {
  const p = openPanel(async () => ({ code: 0, stdout: '{"line":null}' }));
  await p.settle();
  assert.deepEqual(p.calls(), [["checks", "--json"]], "once when it opens");
  assert.deepEqual(p.timers.map((t) => t.ms), [2500, 15_000]);
  p.timers[0].tick();
  await p.settle();
  assert.equal(p.calls().length, 1, "the timer of the files starts no factory");
  p.timers[1].tick();
  p.timers[1].tick();
  assert.equal(p.calls().length, 2, "not again while the last call still runs");
  await p.settle();
  p.shown.visible = false;
  p.timers[1].tick();
  await p.settle();
  assert.equal(p.calls().length, 2);
});

test("the panel shows the line of factory checks or nothing: no line after an error, or from a CLI without the command", async () => {
  const line = "checks: 3 running, 1 waiting, longest 12 min";
  /** @type {(() => Promise<{code: number, stdout: string}>)[]} */
  const answers = [async () => ({ code: 0, stdout: JSON.stringify({ line, running: [] }) }), async () => ({ code: 0, stdout: '{"line":null}' }),
    async () => ({ code: 2, stdout: JSON.stringify({ error: "unknown command: checks", line }) }), async () => ({ code: 0, stdout: "no json" }),
    async () => { throw new Error("factory is not on the PATH"); }, async () => ({ code: 0, stdout: JSON.stringify({ line: { a: 1 } }) })];
  const seen = [];
  const calls = answers.length, p = openPanel(() => (answers.shift() ?? assert.fail("one call too many"))());
  while (seen.length < calls) {
    if (seen.length) p.timers[1].tick();
    await p.settle();
    seen.push(p.texts().filter((t) => t === "" || t.includes("checks") || t.includes("[object")));
  }
  assert.deepEqual(seen, [[line], [], [], [], [], []]);
});
