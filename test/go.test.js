import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson, useMixed, patchJob } from "./helpers/job-setup.js";
import { jobMeta } from "../src/job-meta.js";

const PKG = "## Tasks\n- t1-a | core | after: - | src/types.ts\n";
/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const sends = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args);

/** Job 002 at `stage` with a plan sharing the hotspot src/types.ts. */
async function withOther(/** @type {string} */ stage) {
  const s = await startedJob({ plan: PKG });
  await main(["job", "new", "import"], s.ctx());
  await main(["job", "start", "002-import"], s.ctx());
  writeFiles(join(s.repo, "factory/jobs/002-import"), { "plan.md": PKG });
  const b = s.board();
  b.jobs[1].stage = stage;
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  return s;
}

test("go: no overlap → stage plan and \"go\" to the lead", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { go: true, wait: null, files: [] });
  assert.equal(s.board().jobs[0].stage, "plan");
  assert.equal(s.board().jobs[0].waitingFor, null);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go"]]);
});

test("go --self sends nothing", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 0);
  assert.equal(s.board().jobs[0].stage, "plan");
  assert.deepEqual(sends(c), []);
});

test("overlap → waiting, exit 3, the lead is told", async () => {
  const s = await withOther("build");
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--json"], c), 3);
  assert.equal(lastJson(c).wait, "002-import");
  assert.equal(s.board().jobs[0].stage, "waiting");
  assert.equal(s.board().jobs[0].waitingFor, "002-import");
  assert.deepEqual(sends(c), [["send", "lead-mr001", "wait for 002-import – both change src/types.ts"]]);
  const self = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], self), 3);
  assert.deepEqual(sends(self), []);
});

/** hc send fails with "<to> is blocked (question)" `fails` times, then answers exit 0. @param {number} fails @param {() => void} [each] */
const sendFails = (fails, each) => {
  let n = 0;
  return (/** @type {string[]} */ args) => {
    each?.();
    n++;
    return n <= fails ? { code: 1, stdout: "", stderr: `${args[1]} is blocked (question)\n` } : { code: 0, stdout: "", stderr: "" };
  };
};

test("AC2 a refused go is sent again after 3 and 10 s and then delivered", async () => {
  const s = await startedJob();
  const c = s.ctx({ responses: { hc: { send: sendFails(2) } } });
  assert.equal(await main(["go", "001-export", "--json"], c), 0);
  assert.deepEqual(sends(c), Array(3).fill(["send", "lead-mr001", "go"]));
  assert.deepEqual(c.slept, [3000, 10000]);
  assert.deepEqual(lastJson(c), { go: true, wait: null, files: [] });
  assert.equal(c.errors[0], "message to lead-mr001 not delivered (try 1: hc send lead-mr001: lead-mr001 is blocked (question)), next try in 3 s");
});

test("AC2 go --self sends nothing and does not wait", async () => {
  const s = await startedJob();
  const c = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  assert.equal(await main(["go", "001-export", "--self"], c), 0);
  assert.deepEqual([sends(c), c.slept], [[], []]);
});

test("AC3 a failed send is a warning that says what to send, the board stays changed", async () => {
  const s = await startedJob();
  const c = s.ctx({ responses: { hc: { send: { code: 1, stdout: "", stderr: "no such terminal" } } } });
  assert.equal(await main(["go", "001-export", "--json"], c), 0);
  assert.equal(sends(c).length, 3);
  assert.deepEqual(c.slept, [3000, 10000]);
  assert.equal(lastJson(c).warning,
    "hc send lead-mr001: no such terminal (3 tries) – when the lead is free, send it again: hc send lead-mr001 'go'");
  assert.equal(s.board().jobs[0].stage, "plan");
  const t = s.ctx({ responses: { hc: { send: { code: 1, stdout: "", stderr: "no such terminal" } } } });
  await main(["go", "001-export"], t);
  assert.match(t.output.at(-1) ?? "", /^warning: hc send lead-mr001: no such terminal \(3 tries\)/m);
});

test("AC3 no wait ends more than 15 s after the first try", async () => {
  const s = await startedJob();
  let t = Date.parse("2026-12-10T12:00:00Z");
  const c = s.ctx({ now: () => new Date(t), responses: { hc: { send: sendFails(99, () => { t += 6000; }) } } });
  assert.equal(await main(["go", "001-export", "--json"], c), 0);
  assert.deepEqual(c.slept, [3000]);
  assert.equal(sends(c).length, 2);
  assert.match(lastJson(c).warning, /\(2 tries\)/);
});

test("go refuses a job waiting for the human", async () => {
  const s = await startedJob();
  const b = s.board();
  b.jobs[0].stage = "needs-human";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["go", "001-export"], c), 3);
  assert.match(c.errors.join("\n"), /001-export waits for the human: factory approve/);
  assert.equal(s.board().jobs[0].stage, "needs-human");
});

test("go refuses merge-queue and merging, unknown job fails", async () => {
  const s = await startedJob();
  for (const stage of ["merge-queue", "merging"]) {
    const b = s.board();
    b.jobs[0].stage = stage;
    writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
    const c = s.ctx();
    assert.equal(await main(["go", "001-export"], c), 3);
    assert.match(c.errors.join("\n"), new RegExp(stage));
  }
  assert.notEqual(await main(["go", "009-nope"], s.ctx()), 0);
});

test("go refuses a plan with an unknown component", async () => {
  const s = await startedJob({ plan: "## Tasks\n- t1-x | settings | after: - | src/a.ts\n" });
  const before = s.board().jobs[0].stage;
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.match(c.errors.join("\n"), /plan.md: t1-x names component "settings", factory\/project.json has core, ui/);
  assert.equal(s.board().jobs[0].stage, before);
});

test("go without components (walking skeleton) does not check the plan", async () => {
  const s = await startedJob({ config: { version: 1, components: {} }, plan: "## Tasks\n- t1-x | settings | after: - | src/a.ts\n" });
  assert.equal(await main(["go", "001-export", "--self"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].stage, "plan");
});

test("go does not check components when a plan task changes factory/project.json (the job adds a component)", async () => {
  const s = await startedJob({ plan: "## Tasks\n- t1-cfg | core | after: - | factory/project.json, src/a.ts\n- t2-x | settings | after: t1 | settings/a.ts\n" });
  assert.equal(await main(["go", "001-export", "--self"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].stage, "plan");
});

/** A started job at stage spec with the board fields `fields` and, if given, the lead's size. @param {Record<string, unknown>} fields @param {string} [size] */
async function atSpec(fields, size) {
  const s = await startedJob();
  const b = s.board();
  Object.assign(b.jobs[0], { stage: "spec", ...fields });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  if (size) writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size }) });
  return s;
}
const SPEC_WAIT = "001-export waits for the spec check: the human has not approved the spec yet";

test("AC1 AC2 go --self refuses a --spec-check or L job before the human approved the spec, the board unchanged", async () => {
  for (const s of [await atSpec({ specCheck: true }), await atSpec({}, "L")]) {
    const before = s.board();
    const c = s.ctx();
    assert.equal(await main(["go", "001-export", "--self"], c), 3);
    assert.equal(c.errors.join("\n"), SPEC_WAIT);
    assert.deepEqual(s.board(), before);
  }
});

test("AC3 after approve or rework in the spec check, go --self goes on", async () => {
  for (const answer of [["approve", "001-export"], ["rework", "001-export", "note.md"]]) {
    const s = await atSpec({ specCheck: true }, "L");
    assert.equal(await main(["hold", "001-export", "spec", "check"], s.ctx()), 0);
    writeFiles(s.repo, { "note.md": "- shorter\n" });
    const ca = s.ctx();
    assert.equal(await main(answer, ca), 0, ca.errors.join("\n"));
    assert.equal(s.board().jobs[0].specApproved, true);
    const c = s.ctx();
    assert.equal(await main(["go", "001-export", "--self"], c), 0, c.errors.join("\n"));
    assert.equal(s.board().jobs[0].stage, "plan");
  }
});

test("AC4 hold spec check removes specApproved", async () => {
  const s = await atSpec({ specCheck: true, specApproved: true });
  assert.equal(await main(["hold", "001-export", "spec", "check"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].specApproved, undefined);
});

test("AC5 a design job, an M job without --spec-check and a waiting job are not held for the spec check", async () => {
  for (const s of [await atSpec({ specCheck: true, design: true, designPick: "A" }, "L"), await atSpec({}, "M"), await atSpec({}),
    await atSpec({ specCheck: true, stage: "waiting", waitingFor: "002-import" }, "L")]) {
    const c = s.ctx();
    assert.equal(await main(["go", "001-export", "--self"], c), 0, c.errors.join("\n"));
  }
});

test("two leads that share a hotspot and run go at once never both build", async () => {
  for (let i = 0; i < 5; i++) {
    const s = await withOther("spec");
    writeFiles(s.jobDir, { "plan.md": PKG });
    const [a, b] = [s.ctx(), s.ctx()];
    await Promise.all([main(["go", "001-export", "--self"], a), main(["go", "002-import", "--self"], b)]);
    const stages = s.board().jobs.map((/** @type {{stage: string}} */ j) => j.stage);
    assert.notDeepEqual(stages, ["plan", "plan"], [...a.errors, ...b.errors].join("\n"));
  }
});

test("an L review job at stage audit (after the findings check) also waits for the spec check", async () => {
  const s = await atSpec({ stage: "audit", review: ["src"], approvedFix: ["F1"] }, "L");
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.equal(c.errors.join("\n"), SPEC_WAIT);
  const m = await atSpec({ stage: "audit", review: ["src"], approvedFix: ["F1"] }, "M");
  const cm = m.ctx();
  assert.equal(await main(["go", "001-export", "--self"], cm), 3);
  assert.match(cm.errors.join("\n"), /no findings\.md yet/);
});

test("go refuses a job whose lead.json is broken", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": '{"size":"L",' });
  patchJob(s, (j) => { j.stage = "spec"; });
  const c = s.ctx();
  assert.equal(await main(["go", "001-export"], c), 3);
  assert.match(c.errors.join(""), /JOB\/status\/lead\.json is not valid JSON: factory status set 001-export lead --reset/);
  assert.equal(s.board().jobs[0].stage, "spec");
  assert.deepEqual(sends(c), []);
});

test("go fixes the lead's size on the board: a hand edit of lead.json or a smaller size no longer changes it", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "L" }) });
  const b = s.board();
  Object.assign(b.jobs[0], { specApproved: true });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal(await main(["go", "001-export", "--self"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].size, "L");
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });
  assert.equal((await jobMeta(s.repo, "001-export")).size, "L");
  const c = s.ctx();
  assert.equal(await main(["status", "set", "001-export", "lead", "size=S"], c), 3);
  assert.match(c.errors.join(""), /size is L: a job never gets smaller/);
});

test("go keeps a size the board already has", async () => {
  const s = await startedJob();
  const b = s.board();
  Object.assign(b.jobs[0], { size: "XL", specApproved: true });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal(await main(["go", "001-export", "--self"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].size, "XL");
});

test("an L job that grows to XL still waits for the spec check", async () => {
  const s = await atSpec({ size: "L" });
  const c = s.ctx();
  assert.equal(await main(["status", "set", "001-export", "lead", "size=XL"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].size, "XL");
  assert.equal((await jobMeta(s.repo, "001-export")).size, "L");
  const g = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], g), 3);
  assert.equal(g.errors.join("\n"), SPEC_WAIT);
});

// Three jobs: 001 changes package.json, 002 package.json and shared.ts, 003 shared.ts (both hotspots).
const HOT = { version: 1, hotspots: ["package.json", "shared.ts"], components: { core: { paths: ["**"], test: "true" } } };
/** 001 waits for 002; 002 (and 003 when given) at stage plan with their plans. @param {boolean} third */
async function waitChain(third) {
  const s = await startedJob({ config: HOT, plan: "## Tasks\n- t1-a | core | after: - | package.json\n" });
  for (const [id, name, plan] of [["002-import", "import", "- t1-a | core | after: - | package.json, shared.ts"],
    ...(third ? [["003-sync", "sync", "- t1-a | core | after: - | shared.ts"]] : [])]) {
    await main(["job", "new", name], s.ctx());
    await main(["job", "start", id], s.ctx());
    writeFiles(join(s.repo, "factory/jobs", id), { "plan.md": `## Tasks\n${plan}\n` });
  }
  const b = s.board();
  b.jobs[1].stage = "plan";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal(await main(["go", "001-export"], s.ctx()), 3);
  assert.equal(s.board().jobs[0].waitingFor, "002-import");
  return s;
}

test("less-waiting AC3 hold releases the jobs that wait for the held job", async () => {
  const s = await waitChain(false);
  const c = s.ctx();
  assert.equal(await main(["hold", "002-import", "manual", "check", "--json"], c), 0);
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["plan", null]);
  assert.deepEqual(lastJson(c).released, ["001-export"]);
  assert.ok(sends(c).some((a) => a[1] === "lead-mr001" && a[2] === "go"));
});

test("less-waiting AC3 hold names the released jobs in its text", async () => {
  const s = await waitChain(false);
  const c = s.ctx();
  assert.equal(await main(["hold", "002-import", "manual", "check"], c), 0);
  assert.match(c.output.join("\n"), /^001-export: go$/m);
});

test("less-waiting AC4a split releases the jobs that wait for the split job", async () => {
  const s = await waitChain(false);
  const c = s.ctx();
  assert.equal(await main(["split", "002-import", "--json"], c), 0);
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["plan", null]);
  assert.deepEqual(lastJson(c).released, ["001-export"]);
});

test("less-waiting AC4a go that sets a job waiting releases the jobs that waited for it", async () => {
  const s = await waitChain(true);
  const b = s.board();
  b.jobs[2].stage = "plan";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["go", "002-import", "--json"], c), 3);
  assert.equal(s.board().jobs[1].waitingFor, "003-sync");
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["plan", null]);
  assert.deepEqual(lastJson(c).released, ["001-export"]);
});

test("less-waiting a released job that must wait for a third job keeps waiting, with a warning", async () => {
  const s = await waitChain(true);
  // 003 now also changes package.json: after the hold, 001 must wait for 003.
  writeFiles(join(s.repo, "factory/jobs/003-sync"), { "plan.md": "## Tasks\n- t1-a | core | after: - | shared.ts, package.json\n" });
  const b = s.board();
  b.jobs[2].stage = "plan";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["hold", "002-import", "manual", "check", "--json"], c), 0);
  assert.equal(s.board().jobs[0].waitingFor, "003-sync");
  assert.deepEqual(lastJson(c).released, []);
  assert.match(lastJson(c).warning, /^001-export now waits for 003-sync$/m);
});

test("less-waiting review: go text names the jobs its wait released", async () => {
  const s = await waitChain(true);
  const b = s.board();
  b.jobs[2].stage = "plan";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["go", "002-import"], c), 3);
  assert.match(c.output.join("\n"), /^001-export: go$/m);
});

// ---------- the test-writer's task ----------

const DEV = "- t1-contract | core | after: - | src/types.ts\n- t2-api | core | after: t1 | src/api/*\n";
const ACCEPT = "- t3-accept | core | after: t1 | tests/accept.test.js | by: test-writer\n";

/** A mixed job at the spec stage. @param {{plan?: string, spec?: string, config?: object, change?: (job: any) => void, mixed?: boolean}} [opts] */
async function mixedJob({ plan = DEV + ACCEPT, spec = "- **AC1** [unit] x\n", config, change, mixed = true } = {}) {
  const s = await startedJob({ plan, ...(config ? { config } : {}) });
  patchJob(s, (j) => { j.stage = "spec"; });
  writeFiles(s.jobDir, { "spec.md": spec });
  if (mixed) useMixed(s);
  if (change) {
    const b = s.board();
    change(b.jobs[0]);
    writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  }
  const c = s.ctx();
  return { s, c, code: await main(["go", "001-export", "--self"], c), error: c.errors.join("\n") };
}

test("go stores the test tasks on the board; a second go keeps an entry and drops one that never started", async () => {
  const { s, code, error } = await mixedJob();
  assert.equal(code, 0, error);
  assert.deepEqual(s.board().jobs[0].testTasks, { "t3-accept": {} });
  const b = s.board();
  b.jobs[0].testTasks = { "t3-accept": { base: "abc" }, "t8-gone": {}, "t9-old": { base: "def" } };
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal(await main(["go", "001-export", "--self"], s.ctx()), 0);
  assert.deepEqual(s.board().jobs[0].testTasks, { "t3-accept": { base: "abc" }, "t9-old": { base: "def" } });
});

test("go refuses a plan without a test task and an AC without a kind; the stage stays", async () => {
  const none = await mixedJob({ plan: DEV });
  assert.equal(none.code, 3);
  assert.match(none.error, /plan\.md has no test task.*\| by: test-writer/s);
  assert.equal(none.s.board().jobs[0].stage, "spec");
  assert.ok(!none.s.board().jobs[0].testTasks);
  const untagged = await mixedJob({ spec: "- **AC1** [unit] x\n- **AC2** y\n- **AC5** z\n" });
  assert.equal(untagged.code, 3);
  assert.match(untagged.error, /AC2, AC5/);
});

test("go refuses a test task after a feature task; the contract and the task that adds the component are fine", async () => {
  const feature = await mixedJob({ plan: `${DEV}- t3-accept | core | after: t1, t2 | tests/a.js | by: test-writer\n` });
  assert.equal(feature.code, 3);
  assert.match(feature.error, /t3-accept.*t2/s);
  const missing = await mixedJob({ plan: `${DEV}- t3-accept | core | after: t7 | tests/a.js | by: test-writer\n` });
  assert.equal(missing.code, 3);
  const setup = await mixedJob({ plan: "- t1-setup | web | after: - | web/package.json, factory/project.json\n- t2-page | web | after: t1 | web/src/*\n- t3-accept | web | after: t1 | web/tests/a.js | by: test-writer\n" });
  assert.equal(setup.code, 0, setup.error);
});

test("go refuses a contract task that waits for a feature task: the test-writer would start after its code", async () => {
  const r = await mixedJob({ plan: `- t1-schema | core | after: - | src/db/*\n- t2-contract | core | after: t1 | src/types.ts\n- t3-accept | core | after: t2 | tests/a.js | by: test-writer\n` });
  assert.equal(r.code, 3);
  assert.match(r.error, /t3-accept.*t1-schema/s);
});

test("go refuses a spec without a line that starts an AC, in a job with a test-writer only", async () => {
  for (const spec of ["1. [unit] exports a file\n", "- **AC 1** [unit] x\n"]) {
    const r = await mixedJob({ spec });
    assert.equal(r.code, 3);
    assert.match(r.error, /spec\.md has no acceptance criteria.*AC1/s);
  }
  assert.equal((await mixedJob({ spec: "1. [unit] x\n", plan: DEV, mixed: false })).code, 0);
});

test("go refuses a file that a test task and another task share", async () => {
  const r = await mixedJob({ plan: `${DEV}- t4-x | core | after: t1 | src/x.js, tests/*\n${ACCEPT}` });
  assert.equal(r.code, 3);
  assert.match(r.error, /tests\/accept\.test\.js.*t4-x/s);
});

test("go needs no test task: only reviewed and manual ACs, no component on main, codex off, no test-writer", async () => {
  for (const opts of [
    { spec: "- **AC1** [review] x\n- **AC2** [manual] y\n" },
    { config: { version: 1 } },
    { change: (/** @type {any} */ j) => { j.codexOff = true; } },
    { change: (/** @type {any} */ j) => { delete j.testWriter; } },
    { mixed: false },
  ]) {
    const r = await mixedJob({ plan: DEV, ...opts });
    assert.equal(r.code, 0, `${JSON.stringify(opts)} ${r.error}`);
    assert.ok(!r.s.board().jobs[0].testTasks);
  }
});

test("go: under codex-off test task lines do not count; without a test-writer they are refused", async () => {
  const off = await mixedJob({ change: (j) => { j.codexOff = true; } });
  assert.equal(off.code, 0, off.error);
  assert.ok(!off.s.board().jobs[0].testTasks);
  const never = await mixedJob({ mixed: false });
  assert.equal(never.code, 3);
  assert.match(never.error, /t3-accept.*no test-writer/s);
});

test("go reads the components from main's commit, not from the files in REPO", async () => {
  const s = await startedJob({ plan: DEV });
  writeFiles(s.jobDir, { "spec.md": "- **AC1** [unit] x\n" });
  useMixed(s);
  writeFiles(s.repo, { "factory/project.json": JSON.stringify({ version: 1 }) });
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.match(c.errors.join("\n"), /no test task/);
});

/** Job 001 as an M job with specReview; more board fields, spec.md and its review (null: none). @param {{fields?: object, size?: string, verdict?: string|null, edit?: string}} [o] */
async function reviewedJob({ fields = {}, size = "M", verdict = "PASS", edit = "" } = {}) {
  const s = await startedJob();
  const b = s.board();
  Object.assign(b.jobs[0], { stage: "spec", specReview: true, size, ...fields });
  const spec = "# Export\n- AC1 [unit] a\n";
  const hash = createHash("sha256").update(spec).digest("hex");
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b), "factory/jobs/001-export/spec.md": spec + edit,
    ...(verdict ? { "factory/jobs/001-export/spec-review.md": `VERDICT: ${verdict}\nSpec: ${hash}\n\n## Coverage\n\n## Assumptions\nNone.\n\n## CHANGES\nNone.\n` } : {}) });
  return s;
}

test("go: a job with specReview needs a passed review of its current spec", async () => {
  for (const [o, why] of /** @type {[object, RegExp][]} */ ([[{ verdict: null }, /no JOB\/spec-review\.md yet/], [{ verdict: "HUMAN" }, /VERDICT: HUMAN, not PASS/],
    [{ edit: "- AC2 [unit] b\n" }, /spec\.md changed after its review/]])) {
    const s = await reviewedJob(o), c = s.ctx();
    assert.equal(await main(["go", "001-export"], c), 3);
    assert.match(c.errors.join("\n"), /001-export needs a passed spec review: /);
    assert.match(c.errors.join("\n"), why);
    assert.equal(s.board().jobs[0].stage, "spec");
    assert.deepEqual(sends(c), []);
  }
  const s = await reviewedJob(), c = s.ctx();
  assert.equal(await main(["go", "001-export"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "plan");
});

test("go: size S, an approved spec, a picked artboard and a job without specReview need no spec review", async () => {
  /** @type {object[]} */
  const cases = [{ size: "S" }, { fields: { specCheck: true, specApproved: true } }, { size: "L", fields: { specApproved: true } },
    { fields: { design: true, designPick: "A" } }, { fields: { specReview: undefined } }];
  for (const o of cases) {
    const s = await reviewedJob({ verdict: null, ...o }), c = s.ctx();
    assert.equal(await main(["go", "001-export"], c), 0, `${JSON.stringify(o)} ${c.errors.join("\n")}`);
  }
});

test("a job that waited under the old contract rule goes on with factory go", async () => {
  const s = await withOther("build");
  writeFiles(s.jobDir, { "plan.md": "## Tasks\n- t1-a | core | after: - | src/api/x.ts\n" });
  writeFiles(join(s.repo, "factory/jobs/002-import"), { "plan.md": "## Tasks\n- t1-contract | core | after: - | src/api/*\n" });
  const b = s.board();
  Object.assign(b.jobs[0], { stage: "waiting", waitingFor: "002-import" });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["go", "001-export"], c), 0, c.errors.join(""));
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["plan", null]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go"]]);
});
