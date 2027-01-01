// How much a job's check runs by its risk and the mode, and what the gate and the merge make of it, all the way through the commands.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commit, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, patchJob, setManager, startedJob } from "./helpers/job-setup.js";
import { mergingJob, patchBoard, run } from "./helpers/staging-setup.js";
import { E2E, installUi, setUi, specFile, UI_FILES, uiRan } from "./helpers/ui-specs.js";

const ID = "001-export", SLOW = "true # slow", CORE = "true # core";
const COMPONENTS = { core: { paths: ["src/**"], test: CORE }, app: { paths: ["app/**", "src/**"], shared: ["src/**"], test: SLOW }, ui: { paths: ["ui/**"], e2e: E2E } };
const ALL = ["a1", "a2", "b1", "c1", "c2"];

/** A job in such a project, whose slow step usually takes 14 minutes and whose UI tests have a map. @param {Record<string, string>} files of the job @param {{mode?: string, size?: string, config?: object, map?: boolean}} [opts] */
async function levelJob(files, { mode = "standard", size = "M", config = {}, map = true } = {}) {
  const s = await mergingJob(files, { components: COMPONENTS, ...config }, { ...UI_FILES, "app/main.ts": "m\n" });
  for (let n = 1; n <= 9; n++) writeFiles(s.repo, { [`factory/jobs/000-old/check-${n}.json`]: JSON.stringify({ steps: [{ component: "app", kind: "test", command: SLOW, code: 0, seconds: 840 }] }) });
  patchJob(s, (j) => Object.assign(j, { mode, size }));
  patchBoard(s, (b) => { b.auto = { on: true, left: null, mode: "supervised" }; });
  const j = { ...s,
    /** @param {...string} args */
    async check(...args) {
      installUi(s.jobWt);
      const r = await run(s, "check", ID, ...args), names = (/** @type {any[]} */ list) => (list ?? []).map((st) => `${st.component ?? "repo"} ${st.kind}`);
      return { ...r, ran: names(r.data.steps?.filter((/** @type {any} */ st) => st.kind !== "gate")), later: names(r.data.later), ui: uiRan(s.jobWt).map((u) => u.tests), says: r.c.errors[0] };
    },
    merge: async () => run(s, "merge", ID, "--keep"),
  };
  if (map) {
    await j.check("--full");
    mkdirSync(join(s.repo, "factory/log"), { recursive: true });
    copyFileSync(join(s.jobDir, "ui-tests-check-1-ui.json"), join(s.repo, "factory/log/test-map-ui.json"));
    for (const f of ["check-1.json", "ui-tests-check-1-ui.json"]) rmSync(join(s.jobDir, f));
  }
  return j;
}

test("AC6 smoke: what the job owns is tested whole, a long step it only touches through a shared folder is left out and named, no UI test without a changed spec", async () => {
  const s = await levelJob({ "src/types.ts": "b\n" }, { mode: "supervised" });
  const r = await s.check("--merge");
  assert.equal(r.code, 0, JSON.stringify(r.data));
  assert.equal(r.says, "medium risk (core, app), mode supervised: smoke");
  assert.deepEqual([r.ran, r.later, r.data.level, r.data.full, r.data.merge], [["core test"], ["app test"], "smoke", false, true]);
  const c = s.ctx();
  await (await import("../src/cli.js")).main(["check", ID], c);
  assert.match(c.output.join("\n"), /^ {2}left for the check of staging: app test \(usually 14 min\)$/m);
  const m = await s.merge();
  assert.equal(m.code, 0, m.data.error);
  assert.deepEqual(s.board().staging.merges.map((/** @type {any} */ x) => [x.job, x.level, x.left]), [[ID, "smoke", [{ component: "app", kind: "test", command: SLOW }]]]);
  const st = s.ctx();
  await (await import("../src/cli.js")).main(["staging"], st);
  assert.match(st.output.join("\n"), /^not checked since the last green: app test \(1 merge\)$/m);
});

test("AC6 smoke: only the changed specs of a UI, and the UI step waits for staging without one", async () => {
  const s = await levelJob({ "ui/src/a.ts": "a2\n" }, { mode: "supervised" });
  const none = await s.check("--merge");
  assert.deepEqual([none.ran, none.later, none.ui], [[], ["ui e2e"], []]);
  commit(s.jobWt, { "ui/e2e/b.spec.ts": specFile({ b1: ["app.ts", "b.ts"], b2: ["b.ts"] }) });
  assert.match((await s.merge()).data.error, /^no green check before the merge/);
  const r = await s.check("--merge");
  assert.deepEqual([r.ui, r.data.steps.at(-1).cut.level, r.data.steps.at(-1).picked.specs], [[["b1", "b2"]], "smoke", 1]);
  assert.deepEqual((await s.check("--merge")).data.skipped, `already checked at ${r.data.head.slice(0, 7)} (check-3.json)`);
  assert.equal((await s.merge()).code, 0);
  assert.deepEqual(s.board().staging.merges[0].left.map((/** @type {any} */ x) => x.component), ["ui"], "not all of its tests ran");
});

test("AC7 targeted: the specs the change can concern by REPO's recording, without one all of them", async () => {
  const s = await levelJob({ "ui/src/a.ts": "a2\n" });
  assert.deepEqual((await s.check("--merge")).ui, [["a1", "a2"]]);
  assert.equal((await s.merge()).code, 0);
  const t = await levelJob({ "ui/src/a.ts": "a2\n" }, { map: false });
  assert.deepEqual((await t.check("--merge")).ui, [ALL]);
  assert.deepEqual((await t.check()).ui, [], "and now it is green");
  commit(t.jobWt, { "ui/src/a.ts": "a3\n" });
  assert.deepEqual((await t.check()).ui, [ALL], "a recording of the job itself decides nothing");
});

test("AC7 a red test runs again in every later check, whatever it can concern, and the merge waits for it", async () => {
  const s = await levelJob({ "ui/src/a.ts": "a2\n" });
  installUi(s.jobWt);
  setUi(s.jobWt, "red", "b1");
  await s.check("--full");
  setUi(s.jobWt, "red");
  const r = await s.check("--merge");
  assert.deepEqual(r.ui, [["a1", "a2", "b1"]]);
  assert.equal((await s.merge()).code, 0);
});

const NEW_FOLDER = { "ui/smoke/new.spec.ts": specFile({ n1: ["app.ts"] }), "ui/playwright.config.ts": "export default { projects: [{ testDir: 'e2e' }, { testDir: 'smoke' }] };\n" };
for (const mode of ["supervised", "standard"]) test(`AC7 a red test the recording does not know runs again, and a new one runs: ${mode}`, async () => {
  const s = await levelJob({ "ui/src/a.ts": "a2\n" }, { mode });
  commit(s.jobWt, { "ui/smoke/new.spec.ts": NEW_FOLDER["ui/smoke/new.spec.ts"], "ui/e2e/b.spec.ts": specFile({ b1: ["app.ts", "b.ts"], b2: ["b.ts"] }) });
  setUi(s.jobWt, "red", "n1");
  await s.check("--full");
  const red = await s.check("--merge");
  assert.deepEqual([red.code, red.ui[0].includes("n1"), (await s.merge()).code], [1, true, 3]);
  setUi(s.jobWt, "red");
  assert.equal((await s.check("--merge")).code, 0);
  assert.equal((await s.merge()).code, 0);
  const t = await levelJob({ "ui/src/a.ts": "a2\n", ...NEW_FOLDER }, { mode });
  assert.ok((await t.check("--merge")).ui[0].includes("n1"), "in a new test folder");
  const u = await levelJob({ "ui/src/a.ts": "a2\n" }, { mode });
  commit(u.jobWt, { "ui/e2e/new.test.ts": specFile({ n1: ["app.ts"] }) });
  assert.deepEqual((await u.check("--merge")).ui, [ALL], "with a name unlike the others (the stand-in lists only .spec.ts)");
  const unit = await levelJob({ "ui/src/a.ts": "a2\n", "ui/src/a.test.ts": "unit\n", "ui/src/b.spec.ts": "unit\n" }, { mode });
  assert.deepEqual((await unit.check("--merge")).ui, mode === "supervised" ? [] : [["a1", "a2"]], "a unit test in the sources is none of them");
});

test("AC10 without staging every merge needs the check of everything, in every mode", async () => {
  for (const [auto, mode] of /** @type {[object, string|undefined][]} */ ([[{ on: false, left: null }, "manual"], [{ on: true, left: null, mode: "supervised" }, "supervised"], [{ on: true, left: null, mode: "standard" }, "standard"], [{ on: true, left: null }, undefined]])) {
    const s = await startedJob({ config: { ...CONFIG, critical: [] } });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    patchJob(s, (j) => Object.assign(j, { stage: "merging", mode, size: "S" }));
    patchBoard(s, (b) => { b.auto = auto; b.mergeQueue = [ID]; });
    const part = await run(s, "check", ID);
    assert.deepEqual([part.code, part.data.level, part.data.later], [0, undefined, undefined], part.c.errors.join());
    assert.match((await run(s, "merge", ID, "--keep")).data.error, /factory check 001-export --full/);
    assert.equal((await run(s, "check", ID, "--full")).code, 0);
    assert.equal((await run(s, "merge", ID, "--keep")).code, 0, String(mode));
  }
});

test("AC8 the merge refuses a check that is not enough any more, and the command it names really runs one", async () => {
  const again = async (/** @type {any} */ s, /** @type {RegExp} */ why, /** @type {string[]} */ ran) => {
    const m = await s.merge();
    assert.equal(m.code, 3);
    assert.match(m.data.error, why);
    const r = await s.check("--merge");
    assert.equal(r.data.skipped, undefined);
    assert.deepEqual(r.data.steps.filter((/** @type {any} */ st) => !st.reused).map((/** @type {any} */ st) => `${st.component} ${st.kind}`), ran);
    assert.equal((await s.merge()).code, 0);
  };
  const smoke = async (/** @type {Record<string, string>} */ files, opts = {}) => {
    const s = await levelJob(files, { mode: "supervised", ...opts });
    const r = await s.check("--merge");
    assert.equal(r.data.level, "smoke");
    return s;
  };
  const files = { "src/types.ts": "b\n" };
  // A stricter mode.
  let s = await smoke(files);
  patchJob(s, (j) => { j.mode = "autonomous"; });
  assert.equal((await s.merge()).code, 0, "targeted asks for no more here");
  s = await smoke({ "ui/src/a.ts": "a2\n" });
  patchJob(s, (j) => { j.mode = "standard"; });
  await again(s, /^check-2 does not cover ui e2e \(medium risk \(ui\), mode standard: targeted\): the lead runs factory check 001-export --merge/, ["ui e2e"]);
  // What the human says is critical since then.
  s = await smoke(files, { size: "S" });
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")), critical: ["src/types.ts"] }) }, "critical");
  await again(s, /^check-2 does not cover app test \(high risk \(critical: src\/types\.ts\), mode supervised: affected\)/, ["app test"]);
  // factory job full.
  s = await smoke(files);
  setManager(s.repo);
  assert.equal((await run(s, "job", "full", ID)).code, 0);
  await again(s, /^check-2 does not cover app test, ui e2e \(full check, because the human wants it\)/, ["app test", "ui e2e"]);
  // Red in a check of a task since.
  s = await smoke(files);
  writeFileSync(join(s.jobDir, "check-t1-a-1.json"), JSON.stringify({ steps: [{ component: "app", kind: "test", command: SLOW, code: 1 }] }));
  await again(s, /^check-2 does not cover app test/, ["app test"]);
});

test("AC8 a changed file of its own makes a long step the job's, and a small job in the standard mode gets a smoke check", async () => {
  const s = await levelJob({ "src/types.ts": "b\n", "app/main.ts": "n\n" }, { mode: "supervised" });
  assert.deepEqual((await s.check("--merge")).ran, ["core test", "app test"]);
  const t = await levelJob({ "app/main.ts": "n\n" }, { size: "S" });
  assert.equal((await t.check("--merge")).says, "small risk (app), mode standard: smoke");
  assert.equal((await t.merge()).code, 0);
});

test("AC9 what a result says of its level or of what it left out changes nothing", async () => {
  const s = await levelJob({ "src/types.ts": "b\n", "app/main.ts": "n\n" });
  await s.check("--merge");
  const file = join(s.jobDir, "check-2.json"), r = JSON.parse(readFileSync(file, "utf8"));
  r.steps = r.steps.filter((/** @type {any} */ st) => st.component !== "app");
  Object.assign(r, { level: "smoke", risk: "small", mode: "manual", later: [{ component: "app", kind: "test", command: SLOW, usual: 840, of: "staging" }] });
  writeFileSync(file, JSON.stringify(r));
  assert.match((await s.merge()).data.error, /^check-2 does not cover app test/);
});

test("the gate asks for the same as the merge, and takes steps that are green on the same files", async () => {
  const s = await levelJob({ "ui/src/a.ts": "a2\n" }, { mode: "supervised" });
  await s.check();
  const open = async () => JSON.stringify((await run(s, "gate", ID)).data);
  assert.doesNotMatch(await open(), /does not cover/);
  patchJob(s, (j) => { j.mode = "standard"; });
  assert.match(await open(), /check-2 does not cover ui e2e: factory check 001-export/);
  await s.check();
  assert.doesNotMatch(await open(), /does not cover/);
});

test("a check without REPO's taskBudget leaves no test step out, and --full is always allowed", async () => {
  const s = await levelJob({ "src/types.ts": "b\n" }, { mode: "supervised", config: { taskBudget: 0 } });
  const r = await s.check("--merge");
  assert.deepEqual([r.ran, r.later], [["core test", "app test"], []]);
  const full = await s.check("--full");
  assert.deepEqual([full.data.full, full.says, full.ran], [true, undefined, ["core test", "app test", "ui e2e"]]);
  assert.equal((await s.merge()).code, 0);
  assert.deepEqual(s.board().staging.merges[0].left, []);
});

test("factory job full: only the manager, only with staging, and not for a merged job", async () => {
  const s = await levelJob({ "src/types.ts": "b\n" }, { map: false });
  setManager(s.repo);
  const c = s.ctx({ env: { HC_TERMINAL_ID: "t99" } });
  assert.equal(await (await import("../src/cli.js")).main(["job", "full", ID, "--json"], c), 3);
  assert.equal(s.board().jobs[0].fullCheck, undefined);
  patchBoard(s, (b) => { b.jobs[0].stage = "merged"; });
  assert.equal((await run(s, "job", "full", ID)).code, 3);
});
