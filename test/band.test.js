// factory band --json: one read call for the band in the manager's terminal (factory band spec, E; AC9).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { MANAGER_COMMANDS } from "../src/manager-commands.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

const ID = "001-export";

/** @param {Awaited<ReturnType<typeof startedJob>>} s @param {(b: any) => void} fn */
function editBoard(s, fn) {
  const b = s.board();
  fn(b);
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
}

test("AC9 band in the manager terminal returns summary, now, idle, settings, questions", async () => {
  const s = await startedJob();
  editBoard(s, (b) => {
    b.jobs[0].stage = "needs-human";
    b.jobs[0].waitingFor = "spec check";
    b.auto = { on: true, left: 2 };
    b.questions.push({ id: "q1", job: ID, from: "lead-001", text: "A or B?", options: ["A", "B"], links: [],
      asked: "2026-12-10T11:00:00.000Z", answer: null, answeredAt: null, delivered: null });
    b.nextQuestion = 2;
  });
  const c = s.ctx();
  assert.equal(await main(["band", "--json"], c), 0);
  const d = lastJson(c);
  assert.equal(d.manager, true);
  assert.equal(d.summary, `${ID} needs you`);
  assert.match(d.now, /^\S.*\.$/);
  assert.match(d.now, /001-export/);
  assert.equal(d.idle === null || typeof d.idle.minutes !== "undefined", true);
  assert.deepEqual(d.settings.auto, { on: true, left: 2, mode: "standard" });
  assert.equal(d.settings.maxParallel, 3);
  assert.equal(d.settings.preset, "Claude Code low");
  assert.deepEqual(d.settings.presets, ["Claude Code low", "Claude Code high"]);
  assert.equal(d.settings.resume, false);
  assert.equal(d.questions.length, 2);
  assert.ok(d.questions.some((/** @type {any} */ q) => q.id === "q1"));
  assert.deepEqual(d.undelivered, []);
});

test("band summary shows task progress and the queue", async () => {
  const s = await startedJob();
  editBoard(s, (b) => { b.jobs.push({ ...b.jobs[0], id: "002-b", feature: "b", branch: "factory/002-b", stage: "queued", lead: null }); b.jobs[0].stage = "build"; });
  const c = s.ctx();
  await main(["band", "--json"], c);
  assert.equal(lastJson(c).summary, `${ID} build · 002-b queue`);
});

test("band in a lead terminal is {manager:false}", async () => {
  const s = await startedJob();
  const c = s.ctx({ env: { HC_TERMINAL_ID: "t9l" } });
  assert.equal(await main(["band", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { manager: false });
  const none = s.ctx({ env: {} });
  assert.equal(await main(["band", "--json"], none), 0);
  assert.deepEqual(lastJson(none), { manager: false });
});

test("band outside a factory repo is {manager:false} with exit 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-nogit-"));
  const c = fakeCtx({ cwd: dir, env: { HC_TERMINAL_ID: "t2y" } });
  assert.equal(await main(["band", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { manager: false });
  const s = await startedJob();
  const { rmSync } = await import("node:fs");
  rmSync(join(s.repo, "factory/board.json"));
  const c2 = s.ctx();
  assert.equal(await main(["band", "--json"], c2), 0);
  assert.deepEqual(lastJson(c2), { manager: false });
});

test("band with a broken board in the manager terminal is {manager:true,error} with exit 0", async () => {
  const s = await startedJob();
  writeFileSync(join(s.repo, "factory/board.json"), `{"managerAddress": "t2y", "jobs": [`);
  const c = s.ctx();
  assert.equal(await main(["band", "--json"], c), 0);
  const d = lastJson(c);
  assert.equal(d.manager, true);
  assert.equal(typeof d.error, "string");
  const other = s.ctx({ env: { HC_TERMINAL_ID: "t9l" } });
  assert.equal(await main(["band", "--json"], other), 0);
  assert.deepEqual(lastJson(other), { manager: false });
});

test("band with a broken project.json is {manager:true,error}", async () => {
  const s = await startedJob();
  writeFileSync(join(s.repo, "factory/project.json"), "{nope");
  const c = s.ctx();
  assert.equal(await main(["band", "--json"], c), 0);
  assert.equal(lastJson(c).manager, true);
  assert.match(lastJson(c).error, /project\.json/);
});

test("band lists undelivered answers", async () => {
  const s = await startedJob();
  editBoard(s, (b) => {
    b.questions.push({ id: "q1", job: ID, from: "lead-001", text: "x?", options: [], links: [], asked: "2026-12-10T11:00:00.000Z",
      answer: "yes", answeredAt: "2026-12-10T11:30:00.000Z", delivered: false });
    b.nextQuestion = 2;
  });
  const c = s.ctx();
  await main(["band", "--json"], c);
  assert.deepEqual(lastJson(c).undelivered, ["q1"]);
});

test("band lists the manager commands", async () => {
  const s = await startedJob();
  const c = s.ctx();
  await main(["band", "--json"], c);
  const cmds = lastJson(c).commands;
  assert.deepEqual(cmds, MANAGER_COMMANDS);
  assert.ok(cmds.some((/** @type {any} */ x) => x.name === "rework" && x.args === "[job-id] [note]" && x.text === "send a job back with a note"));
  const lead = s.ctx({ env: { HC_TERMINAL_ID: "t9l" } });
  await main(["band", "--json"], lead);
  assert.equal(lastJson(lead).commands, undefined);
});

test("band shows a night run's progress while it is on", async () => {
  const s = await startedJob({ files: { "factory/backlog.md": "- [x] Export (cap: cap-a) → 001-export\n- [ ] Two (cap: cap-a)\n- [-] No (cap: cap-a) (dropped: x)\n- [ ] Side\n" } });
  const night = { run: "2026-12-10", cap: "cap-a", titles: [], decide: false, jobs: [ID], started: "", until: null, ended: null, why: null, autoBefore: { on: false, left: null }, linesBefore: [], accepted: null, decisions: [], reported: false };
  const read = async () => { const c = s.ctx(); await main(["band", "--json"], c); return lastJson(c).settings.night; };
  assert.equal(await read(), null);
  editBoard(s, (b) => { b.night = night; b.jobs[0].stage = "merged"; });
  assert.deepEqual(await read(), { merged: 1, total: 2 });
  editBoard(s, (b) => { b.night.ended = "x"; });
  assert.equal(await read(), null);
});

// ---- queue settings spec, AC 10: the Settings tab's steps and reruns, only with --steps

const PLAYS = JSON.stringify({ scripts: { e2e: "playwright test" }, devDependencies: { "@playwright/test": "^1.66.0" } });
/** @param {object} ui more keys of the component ui @param {string} [pkg] ui/package.json */
async function stepsRepo(ui = {}, pkg = PLAYS) {
  const s = await startedJob({ config: { version: 1, gate: ["fmt"], components: { core: { paths: ["src/**"], gate: ["lint"], test: "make test" },
    ui: { paths: ["ui/**"], test: "vitest", e2e: "pnpm --dir ui e2e", queue: { test: "mid" }, ...ui } } }, files: { "ui/package.json": pkg } });
  const step = (/** @type {string} */ component, /** @type {string} */ kind, /** @type {string} */ command, /** @type {number} */ seconds) => ({ component, kind, command, code: 0, seconds });
  mkdirSync(join(s.repo, "factory/jobs/009-old"), { recursive: true });
  for (let i = 1; i <= 3; i++) writeFileSync(join(s.repo, `factory/jobs/009-old/check-${i}.json`),
    JSON.stringify({ steps: [step("core", "test", "make test", 5), step("ui", "test", "vitest", 48), ...(i < 3 ? [step("ui", "e2e", "pnpm --dir ui e2e", 300)] : [])] }));
  return s;
}
const settingsOf = async (/** @type {Awaited<ReturnType<typeof stepsRepo>>} */ s, /** @type {string[]} */ ...args) => {
  const c = s.ctx();
  assert.equal(await main(["band", ...args, "--json"], c), 0);
  assert.equal(lastJson(c).error, undefined);
  return lastJson(c).settings;
};
const OFFER = "pnpm --dir ui e2e --last-failed";

test("queue AC10 band --steps has each test and e2e step with its queue, time and what fits, and the rerun on offer", async () => {
  const s = await stepsRepo();
  const plain = await settingsOf(s);
  assert.deepEqual([plain.steps, plain.reruns], [undefined, undefined]);
  const { steps, reruns, ...rest } = await settingsOf(s, "--steps");
  assert.deepEqual(rest, plain);
  assert.deepEqual(steps, [
    { component: "core", kind: "test", queue: "long", time: "5 s", fits: "short" },
    { component: "ui", kind: "test", queue: "mid", time: "48 s", fits: "mid" },
    { component: "ui", kind: "e2e", queue: "long", time: null, fits: null },
  ]);
  assert.deepEqual(reruns, [{ component: "ui", command: OFFER, on: true, own: false }]);
});

test("auto-rerun AC9 null is off, the command that fits is on, another one is the project's own, and without a command there is no line", async () => {
  assert.deepEqual((await settingsOf(await stepsRepo({ rerun: { e2e: null } }), "--steps")).reruns, [{ component: "ui", command: OFFER, on: false, own: false }]);
  assert.deepEqual((await settingsOf(await stepsRepo({ rerun: { e2e: null } }, "{}"), "--steps")).reruns, []);
  assert.deepEqual((await settingsOf(await stepsRepo({ rerun: { e2e: OFFER } }), "--steps")).reruns, [{ component: "ui", command: OFFER, on: true, own: false }]);
  assert.deepEqual((await settingsOf(await stepsRepo({ rerun: { e2e: "mine" } }), "--steps")).reruns, [{ component: "ui", command: "mine", on: true, own: true }]);
  assert.deepEqual((await settingsOf(await stepsRepo({}, "{ broken"), "--steps")).reruns, []);
  assert.deepEqual((await settingsOf(await stepsRepo({ rerun: { test: "vitest --failed" } }, "{}"), "--steps")).reruns, []);
});

test("queue AC10 no results, broken ones or a broken package.json leave the rest of the band as it is", async () => {
  const s = await stepsRepo({}, "{ broken");
  writeFileSync(join(s.repo, "factory/jobs/009-old/check-9.json"), "{ broken");
  assert.deepEqual((await settingsOf(s, "--steps")).steps[0], { component: "core", kind: "test", queue: "long", time: "5 s", fits: "short" });
  rmSync(join(s.repo, "factory/jobs"), { recursive: true });
  assert.deepEqual((await settingsOf(s, "--steps")).steps.map((/** @type {any} */ x) => [x.queue, x.time, x.fits]), [["long", null, null], ["mid", null, null], ["long", null, null]]);
});

// ---- VMs tab spec, AC 8: only with --vms

test("AC8 band --vms has what the VMs of the machine may use and use, and how this project uses them", async () => {
  const s = await stepsRepo(), ask = async () => { const c = s.ctx(); assert.equal(await main(["band", "--vms", "--json"], c), 0); return lastJson(c); };
  const plain = await ask();
  assert.equal(plain.vms.project, null, "no vm in project.json");
  assert.deepEqual(plain.vms.machine, { cores: { n: 16, least: 2, most: 24, isDefault: true, used: 0 }, memoryGb: { n: 31, least: 4, most: 62, isDefault: true, used: 0 },
    minFreeDiskGb: { n: 20, least: 10, most: null, isDefault: true }, freeDiskGb: 100, running: 0, waiting: 0, keepsRoom: true, layersGb: 0 });
  const file = join(s.repo, "factory/project.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.components.ui.size = { test: "large" };
  writeFileSync(file, JSON.stringify({ ...config, vm: { on: false, image: "debian:trixie", network: "off" } }));
  mkdirSync(join(s.home, ".config/factory"), { recursive: true });
  writeFileSync(join(s.home, ".config/factory/settings.json"), JSON.stringify({ vm: { cores: 20 } }));
  const { vms } = await ask();
  assert.deepEqual([vms.machine.cores.n, vms.machine.cores.isDefault, vms.machine.memoryGb.isDefault], [20, false, true]);
  const { steps, ...project } = vms.project;
  assert.deepEqual(project, { on: false, network: "off", buildSize: "large", layersGb: 0 });
  assert.deepEqual(steps.map((/** @type {any} */ x) => [x.component, x.kind, x.size, x.time, x.fits]), [["core", "test", "medium", "5 s", null], ["ui", "test", "large", "48 s", null], ["ui", "e2e", "medium", null, null]]);
  writeFileSync(join(s.home, ".config/factory/settings.json"), JSON.stringify({ vm: { core: 20 } }));
  const broken = await ask();
  assert.match(broken.vms.machine.error, /vm has no "core"/);
  assert.equal(broken.vms.project.on, false, "the rest stays");
  writeFileSync(file, JSON.stringify({ ...config, vm: { image: "debian:trixie" } }));
  const on = await ask();
  assert.match(on.vms.machine.error, /vm has no "core"/);
  assert.deepEqual([on.error, on.vms.project.on, on.vms.project.steps.length], [undefined, true, 3]);
});
