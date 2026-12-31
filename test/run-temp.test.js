// The runs of factory check, test and live: the TMPDIR they get, and the build folders a task's run copies first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { seed } from "../src/seed.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

/** Beside the run's log, in JOB: a command has the environment of the test's process, so its home is the real one. */
const TELL = 'echo "$TMPDIR" >> "$FACTORY_RUN.told"';
/** @param {object} [more] */
const config = (more = {}) => ({ version: 1, components: { core: { paths: ["src/**"], setup: `echo setup >/dev/null; ${TELL}`, test: TELL }, ui: { paths: ["ui/**"], test: "true" } }, ...more });
const told = (/** @type {string} */ jobDir) => readdirSync(jobDir).filter((f) => f.endsWith(".told"))
  .flatMap((f) => readFileSync(join(jobDir, f), "utf8").trim().split("\n"));
const temp = (/** @type {string} */ home, /** @type {string} */ part) => join(home, ".cache/factory/tmp/mr001", part);

// scripts/test.mjs sets a TMPDIR of its own: the commands must not see that one.
test("check, test and live give their commands the temp folder of the job", async () => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "src/x.ts": "x" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.equal(await main(["test", "001-export", "--", TELL], s.ctx()), 0);
  assert.equal(await main(["live", "001-export", "--", TELL], s.ctx()), 0);
  assert.deepEqual(told(s.jobDir), Array(4).fill(temp(s.home, "job")), "setup, test, factory test, factory live");
  assert.ok(existsSync(temp(s.home, "job")));
});

test("with --task it is the task's", async () => {
  const s = await startedJob({ config: config() });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" });
  for (const args of [["check", "001-export", "--task", "t1-contract"], ["test", "001-export", "--task", "t1-contract", "--", TELL], ["live", "001-export", "--task", "t1-contract", "--", TELL]])
    assert.equal(await main(args, s.ctx()), 0);
  assert.deepEqual(told(s.jobDir), Array(4).fill(temp(s.home, "t1")));
});

test("a small job's task works in the job worktree and has the job's folder", async () => {
  const s = await startedJob({ config: config(), plan: "## Tasks\n- t1-contract | core | after: - | src/types.ts\n" });
  assert.equal(await main(["status", "set", "001-export", "lead", "size=S"], s.ctx()), 0);
  commit(s.jobWt, { "src/types.ts": "b\n" });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], s.ctx()), 0);
  assert.equal(await main(["live", "001-export", "--task", "t1-contract", "--", TELL], s.ctx()), 0);
  assert.deepEqual(told(s.jobDir), Array(3).fill(temp(s.home, "job")));
});

/**
 * A job on a machine with a RAM folder, an ordinary one here. `free`: its room at each look, the last one stays; `duGb`: what `du` says about every folder.
 * @param {Record<string, any>} component @param {object} [more] of project.json
 */
async function ramJob(component, more = {}) {
  const s = await startedJob({ config: { version: 1, components: { core: { paths: ["src/**"], ...component } }, ...more } });
  commit(s.jobWt, { "src/x.ts": "x" });
  const shm = mkdtempSync(join(tmpdir(), "fx-shm-"));
  const run = async (/** @type {string[]} */ args, free = [30], /** @type {number|undefined} */ duGb = undefined) => {
    const c = s.ctx({ freeGb: 20, ramDir: () => ({ path: shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: free.length > 1 ? free.shift() : free[0] }) });
    const { run: real } = c;
    if (duGb !== undefined) c.run = async (cmd, a, opts) => cmd === "du" ? { code: 0, stdout: `${duGb * 1024 ** 2}\tx\n`, stderr: "" } : real(cmd, a, opts);
    const code = await main([args[0], "--json", ...args.slice(1)], c);
    return { code, r: lastJson(c), log: readFileSync(lastJson(c).log, "utf8") };
  };
  return { ...s, shm, run, check: (free = [30], /** @type {number|undefined} */ duGb = undefined) => run(["check", "001-export"], free, duGb), disk: temp(s.home, "job"),
    /** Every folder a command told, and that none is left. */
    seen: () => { assert.deepEqual(readdirSync(shm).flatMap((d) => readdirSync(join(shm, d))), [], "nothing stays in RAM"); return told(s.jobDir); } };
}
const inRam = (/** @type {{shm: string}} */ s, /** @type {string} */ dir) => dir.startsWith(`${s.shm}/factory-`) && /\/mr001-job-\w{6}\/t$/.test(dir);
/** Red the first time, green the second. */
const RED_ONCE = `${TELL}; echo x >> "$TMPDIR/left"; [ -e "$FACTORY_RUN.red" ] || { touch "$FACTORY_RUN.red"; exit 1; }`;

test("AC1 test and e2e work in RAM, each in a folder of its own; setup and gate on disk; nothing stays there", async () => {
  const s = await ramJob({ setup: TELL, gate: [TELL], test: `${TELL}; true`, e2e: `${TELL}; : e2e` });
  const { code, r, log } = await s.check();
  assert.equal(code, 0);
  const [setup, gate, unit, e2e] = s.seen();
  assert.deepEqual([setup, gate], [s.disk, s.disk]);
  assert.ok(inRam(s, unit) && inRam(s, e2e) && unit !== e2e, `${unit} ${e2e}`);
  assert.equal(log.match(/^# temp: RAM$/gm)?.length, 2);
  assert.deepEqual(r.steps.map((/** @type {any} */ x) => [x.kind, typeof x.tempGb]), [["setup", "undefined"], ["gate", "undefined"], ["test", "number"], ["e2e", "number"]]);
});

test("AC1 a red step: both runs have the same folder, and it goes", async () => {
  const s = await ramJob({ test: `${TELL}; exit 1` });
  assert.equal((await s.check()).code, 1);
  const [one, two, ...more] = s.seen();
  assert.ok(inRam(s, one) && one === two && !more.length);
});

test("AC1 a commit while the step runs ends the check, and the folder goes", async () => {
  const s = await ramJob({ test: `${TELL}; git -c user.name=x -c user.email=x@x commit -q --allow-empty -m x` });
  const c = s.ctx({ freeGb: 20, ramDir: () => ({ path: s.shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: 30 }) });
  assert.equal(await main(["check", "001-export"], c), 3);
  assert.ok(inRam(s, s.seen()[0]));
});

test("AC2 tempInRam: false keeps the disk, and the log says so", async () => {
  const s = await ramJob({ test: TELL }, { tempInRam: false });
  const { r, log } = await s.check();
  assert.deepEqual(s.seen(), [s.disk]);
  assert.match(log, /# temp: disk \(tempInRam is false/);
  assert.ok(!("tempGb" in r.steps[0]));
});

test("AC3 a step that needed more than 1 GB works on disk the next time", async () => {
  const s = await ramJob({ test: TELL });
  writeFileSync(join(s.jobDir, "check-1.json"), JSON.stringify({ steps: [{ component: "core", kind: "test", command: TELL, code: 1, tempGb: 1.5 }] }));
  const { log } = await s.check();
  assert.deepEqual(s.seen(), [s.disk]);
  assert.match(log, /# temp: disk \(one of its last 20 runs/);
});

test("AC4 the RAM ran full: the whole step runs again on disk, also when it has a rerun", async () => {
  for (const rerun of [undefined, { test: "exit 9" }]) {
    const s = await ramJob({ test: `echo x > "\${FACTORY_RERUN_DIR:-$TMPDIR}/list"; ${RED_ONCE}`, ...(rerun ? { rerun } : {}) });
    const { code, r, log } = await s.check([30, 30, 0.1]);
    assert.equal(code, 0, log);
    const [one, two] = s.seen();
    assert.ok(inRam(s, one));
    assert.equal(two, s.disk);
    assert.match(log, /# rerun after exit 1, the whole step: it needed too much RAM for its temp files/);
    assert.equal(r.steps[0].ramFull, true);
    assert.deepEqual([r.flaky, "flaky" in r.steps[0]], [[], false], "a full RAM is no flaky test");
    // It stays on disk: the RAM may be too small for it.
    commit(s.jobWt, { "src/x.ts": "y" });
    await s.check();
    assert.equal(s.seen().at(-1), s.disk);
  }
});

test("AC1 a step over its time limit leaves no folder", async () => {
  const s = await ramJob({ test: `${TELL}; sleep 60` });
  const c = s.ctx({ freeGb: 20, ramDir: () => ({ path: s.shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: 30 }) }), { sh } = c;
  c.sh = (command, opts) => sh(command, { ...opts, timeoutMs: 500 });
  assert.equal(await main(["check", "001-export"], c), 1);
  assert.match(c.output.join("\n"), /time limit:/);
  assert.ok(inRam(s, s.seen()[0]));
});

test("the RAM ran full in the second run: the check says so, and nothing about a red test alone", async () => {
  const s = await ramJob({ test: `${TELL}; exit 1` });
  // Looks: two before the step, one after each run.
  const { r, log } = await s.check([30, 30, 30, 0.1]);
  assert.deepEqual([r.steps[0].ramFull, "movedToDisk" in r.steps[0]], [true, false], log);
  const c = s.ctx({ freeGb: 20, ramDir: (() => { let n = 0; return () => ({ path: s.shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: n++ > 2 ? 0.1 : 30 }); })() });
  rmSync(join(s.jobDir, "check-1.json"));
  await main(["check", "001-export"], c);
  assert.match(c.output.join("\n"), /failed: .*exit 1\n {2}it needed too much RAM for its temp files: run it again/);
});

test("factory test --keep-going: when the RAM ran full, the runs that are left work on disk", async () => {
  const s = await ramJob({ test: "true" });
  const { r } = await s.run(["test", "001-export", "--repeat", "3", "--keep-going", "--", `${TELL}; exit 1`], [30, 30, 0.1]);
  const [one, ...others] = s.seen();
  assert.ok(inRam(s, one));
  assert.deepEqual([others, r.red], [[s.disk, s.disk], 3]);
});

test("AC1 factory test works in RAM too, all its runs in one folder", async () => {
  const s = await ramJob({ test: "true" });
  const { code, r } = await s.run(["test", "001-export", "--repeat", "2", "--", `${TELL}; [ -z "$(ls "$TMPDIR")" ] && touch "$TMPDIR/x"`]);
  assert.equal(code, 0);
  const [one, two] = s.seen();
  assert.ok(inRam(s, one) && one === two);
  assert.equal(typeof r.tempGb, "number");
});

test("factory test: red with a full RAM says to run it again, and that run works on disk", async () => {
  const s = await ramJob({ test: "true" });
  const c = s.ctx({ freeGb: 20, ramDir: (() => { let n = 0; return () => ({ path: s.shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: n++ > 1 ? 0.1 : 30 }); })() });
  assert.equal(await main(["test", "001-export", "--", `${TELL}; exit 1`], c), 1);
  assert.match(c.output.join("\n"), /it needed too much RAM for its temp files: run it again, it works on disk then/);
  await s.run(["test", "001-export", "--", `${TELL}; exit 1`]);
  assert.equal(s.seen()[1], s.disk);
});

/** Hangs in RAM, green on disk: only the CLI can end it there. */
const HANGS_IN_RAM = `${TELL}; case "$TMPDIR" in */factory-*) sleep 20;; esac`;

test("a step that uses more than 4 GB while it runs is ended, and runs again on disk as a whole", async () => {
  const s = await ramJob({ test: HANGS_IN_RAM });
  const { code, r, log } = await s.check([30, 30, 20], 5);
  assert.equal(code, 0, log);
  assert.match(log, /→ ended, exit 125 \(.*\n\n# temp: disk \(it needed too much RAM.*\n\n# rerun after exit 125, the whole step: it needed too much RAM/);
  const [one, two] = s.seen(), { tempGb, ramFull, movedToDisk, flaky } = r.steps[0];
  assert.ok(inRam(s, one));
  assert.equal(two, s.disk);
  assert.deepEqual({ tempGb, ramFull, movedToDisk, flaky }, { tempGb: 5, ramFull: true, movedToDisk: true, flaky: undefined });
});

test("factory test: a run that uses more than 4 GB is ended too", async () => {
  const s = await ramJob({ test: "true" });
  const { code, r, log } = await s.run(["test", "001-export", "--", HANGS_IN_RAM], [30, 30, 20], 5);
  assert.deepEqual([code, r.runs[0].code, r.ramFull], [1, 125, true]);
  assert.match(log, /→ ended, exit 125 /);
  assert.ok(inRam(s, s.seen()[0]));
});

test("a red run that left more than 1 GB: the second one has the disk, and green is flaky as always", async () => {
  const s = await ramJob({ test: RED_ONCE });
  const { code, r, log } = await s.check([30], 2.4);
  assert.equal(code, 0, log);
  const [one, two] = s.seen(), { ramFull, movedToDisk, flaky } = r.steps[0];
  assert.ok(inRam(s, one));
  assert.equal(two, s.disk);
  assert.deepEqual({ ramFull, movedToDisk, flaky }, { ramFull: undefined, movedToDisk: true, flaky: { code: 1 } });
});

test("factory test --keep-going: no word about the disk when a run was red there too", async () => {
  const s = await ramJob({ test: "true" });
  const text = async (/** @type {string} */ command) => {
    let n = 0;
    const c = s.ctx({ freeGb: 20, ramDir: () => ({ path: s.shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: n++ > 1 ? 0.1 : 30 }) });
    assert.equal(await main(["test", "001-export", "--repeat", "3", "--keep-going", "--", command], c), 1);
    return c.output.join("\n");
  };
  assert.doesNotMatch(await text("exit 1"), /run it again/);
  assert.match(await text('case "$TMPDIR" in */factory-*) exit 1;; esac'), /1 red.*\nit needed too much RAM for its temp files: run it again/);
});

test("factory test: tempInRam: false keeps the disk; an error in its run leaves no folder", async () => {
  const off = await ramJob({ test: "true" }, { tempInRam: false });
  await off.run(["test", "001-export", "--", TELL]);
  assert.deepEqual(off.seen(), [off.disk]);
  const s = await ramJob({ test: "true" });
  const c = s.ctx({ freeGb: 20, ramDir: () => ({ path: s.shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: 30 }) });
  let folder = "";
  c.sh = async (_, opts) => { folder = opts.env?.TMPDIR ?? ""; throw new Error("no shell"); };
  await main(["test", "001-export", "--", "true"], c).catch(() => 1);
  assert.ok(inRam(s, folder), folder);
  assert.ok(!existsSync(join(folder, "..")));
});

test("tempInRam counts as the main checkout says it, not the job's branch", async () => {
  const s = await ramJob({ test: TELL });
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1, tempInRam: false, components: { core: { paths: ["src/**"], test: TELL } } }) });
  await s.check();
  assert.ok(inRam(s, s.seen()[0]));
});

/** A ctx whose copy-on-write copy is a plain one: the temp folder of the tests may be a tmpfs, which has no reflinks.
 *  @param {ReturnType<typeof fakeCtx>} c @param {{before?: (dest: string) => void, fail?: boolean}} [opts] `before`: runs when the copy is done */
function copying(c, { before, fail } = {}) {
  const { run } = c;
  c.run = async (cmd, args, opts) => {
    if (cmd !== "flock") return run(cmd, args, opts);
    const r = await run("cp", ["-a", ...args.slice(args.indexOf("--reflink=always") + 1)], opts);
    before?.(/** @type {string} */ (args.at(-1)));
    return fail ? { code: 1, stdout: "", stderr: "no" } : r;
  };
  return c;
}
const SEED = { seed: [{ dir: "target/debug", lock: "target/debug/.cargo-lock" }] };
const BUILT = { "target/debug/.cargo-lock": "", "target/debug/app": "binary" };

test("a run of a task without build folders copies them from the job worktree first", async () => {
  for (const args of [["check", "001-export", "--task", "t1-contract"], ["test", "001-export", "--task", "t1-contract", "--", "true"], ["live", "001-export", "--task", "t1-contract", "--", "true"]]) {
    const s = await startedJob({ config: config(SEED), files: { ".gitignore": "/target\n" } });
    assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
    const app = join(s.taskWt("t1-contract"), "target/debug/app");
    writeFiles(s.jobWt, BUILT);
    assert.ok(!existsSync(app));
    assert.equal(await main(args, copying(s.ctx())), 0);
    assert.equal(readFileSync(app, "utf8"), "binary", args[0]);
    writeFileSync(app, "mine");
    assert.equal(await main(args, copying(s.ctx())), 0);
    assert.equal(readFileSync(app, "utf8"), "mine", "what is there stays");
  }
});

test("a run in the job worktree copies nothing", async () => {
  const s = await startedJob({ config: config(SEED), files: { ".gitignore": "/target\n" } });
  writeFiles(s.repo, BUILT);
  assert.equal(await main(["test", "001-export", "--", "true"], copying(s.ctx())), 0);
  assert.ok(!existsSync(join(s.jobWt, "target")));
});

function worktrees() {
  const base = mkdtempSync(join(tmpdir(), "fx-seed-"));
  const from = join(base, "from"), to = join(base, "to");
  writeFiles(from, BUILT);
  mkdirSync(to);
  return { from, to, debug: join(to, "target/debug") };
}

test("seed: a build that began meanwhile stays, and the copy goes", async () => {
  const { from, to, debug } = worktrees();
  const c = copying(fakeCtx({ cwd: from }), { before: () => { mkdirSync(debug, { recursive: true }); writeFileSync(join(debug, "own"), ""); } });
  assert.deepEqual(await seed(c, from, to, SEED.seed), { seeded: [], skipped: [{ dir: "target/debug", why: "exists" }] });
  assert.deepEqual(readdirSync(join(to, "target")), ["debug"]);
  assert.deepEqual(readdirSync(debug), ["own"]);
});

test("seed: a copy that fails leaves nothing, and never touches a folder of the same name", async () => {
  const { from, to, debug } = worktrees();
  const c = copying(fakeCtx({ cwd: from }), { fail: true, before: () => { mkdirSync(debug); writeFileSync(join(debug, "own"), ""); } });
  assert.deepEqual((await seed(c, from, to, SEED.seed)).skipped, [{ dir: "target/debug", why: "no copy-on-write" }]);
  assert.deepEqual(readdirSync(join(to, "target")), ["debug"]);
  assert.deepEqual(readdirSync(debug), ["own"]);
});

test("seed: two at once make one whole copy", async () => {
  const { from, to, debug } = worktrees();
  const both = await Promise.all([1, 2].map(() => seed(copying(fakeCtx({ cwd: from })), from, to, SEED.seed)));
  assert.equal(both.filter((r) => r.seeded.length).length, 1);
  assert.deepEqual(readdirSync(join(to, "target")), ["debug"]);
  assert.deepEqual(readdirSync(debug).sort(), [".cargo-lock", "app"]);
});

test("seed: a copied build is older than every file of the worktree, so the build tool builds its code again", async () => {
  const s = await startedJob({ config: config(SEED), files: { ".gitignore": "/target\n" } });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  const wt = s.taskWt("t1-contract"), later = new Date(Date.now() + 60_000);
  // The job was built after the task's last edit: with the times of the job's build, Cargo would take it for a build of the task's code.
  writeFiles(s.jobWt, { ...BUILT, "target/debug/deps/x.d": "d" });
  symlinkSync("app", join(s.jobWt, "target/debug/link"));
  for (const f of ["target/debug/app", "target/debug/deps/x.d", "target/debug/deps"]) utimesSync(join(s.jobWt, f), later, later);
  // git writes .git before the files of a new worktree.
  assert.ok(lstatSync(join(wt, ".git")).mtimeMs <= Math.min(...["src/types.ts", ".gitignore"].map((f) => lstatSync(join(wt, f)).mtimeMs)));
  const made = Date.parse("2026-12-01T08:00:00.500Z");
  utimesSync(join(wt, ".git"), new Date(made), new Date(made));
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], copying(s.ctx())), 0);
  for (const f of ["", "app", "deps", "deps/x.d", "link"]) assert.equal(lstatSync(join(wt, "target/debug", f)).mtimeMs, made - 1500, f || "target/debug");
  assert.ok(statSync(join(s.jobWt, "target/debug/app")).mtimeMs > Date.now(), "the job's own build keeps its times");
});

test("seed: a copy whose times cannot be set is not used", async () => {
  const { from, to } = worktrees();
  const c = copying(fakeCtx({ cwd: from })), { run } = c;
  c.run = async (cmd, args, opts) => cmd === "find" ? { code: 1, stdout: "", stderr: "no" } : run(cmd, args, opts);
  assert.deepEqual((await seed(c, from, to, SEED.seed)).seeded, []);
  assert.deepEqual(readdirSync(join(to, "target")), []);
});

test("seed: a link, a file or a way out of the worktree is never followed, neither for the folder nor for the lock", async () => {
  /** @type {[string, (w: ReturnType<typeof worktrees> & {outside: string}) => object][]} */
  const cases = [
    ["a linked target", ({ to, outside }) => { symlinkSync(outside, join(to, "target")); return SEED.seed[0]; }],
    ["a linked source", ({ from, outside }) => { rmSync(join(from, "target"), { recursive: true }); writeFiles(outside, { "debug/app": "x" }); symlinkSync(outside, join(from, "target")); return { dir: "target/debug" }; }],
    ["a source that is a link itself", ({ from, outside }) => { rmSync(join(from, "target/debug"), { recursive: true }); symlinkSync(outside, join(from, "target/debug")); return { dir: "target/debug" }; }],
    ["a folder outside", () => ({ dir: "../outside/new", lock: "target/debug/.cargo-lock" })],
    ["a lock outside", () => ({ dir: "target/debug", lock: "../outside/lock" })],
    ["a linked lock", ({ from, outside }) => { rmSync(join(from, "target/debug/.cargo-lock")); symlinkSync(join(outside, "lock"), join(from, "target/debug/.cargo-lock")); return SEED.seed[0]; }]];
  for (const [name, change] of cases) {
    const w = worktrees(), outside = join(w.from, "../outside");
    mkdirSync(outside);
    const entry = /** @type {any} */ (change({ ...w, outside }));
    const before = readdirSync(outside, { recursive: true });
    const r = await seed(copying(fakeCtx({ cwd: w.from })), w.from, w.to, [entry]);
    assert.deepEqual(r, { seeded: [], skipped: [{ dir: entry.dir, why: "not a real folder of the worktree" }] }, name);
    assert.deepEqual(readdirSync(outside, { recursive: true }), before, name);
  }
});

test("a run does not wait long for a build in the job worktree: it says so and starts cold", async () => {
  const s = await startedJob({ config: config(SEED), files: { ".gitignore": "/target\n" } });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  writeFiles(s.jobWt, BUILT);
  const c = s.ctx(), { run } = c;
  c.run = async (cmd, args, opts) => {
    if (cmd !== "flock") return run(cmd, args, opts);
    assert.equal(args[args.indexOf("-w") + 1], "60");
    return { code: Number(args[args.indexOf("-E") + 1]), stdout: "", stderr: "" };
  };
  assert.equal(await main(["test", "001-export", "--task", "t1-contract", "--", "true"], c), 0);
  assert.match(c.errors.join("\n"), /copying target\/debug from the job worktree.*\n.*target\/debug not copied \(a build holds its lock\)/);
});

test("a check of a task without a worktree makes nothing and says what to run", async () => {
  const s = await startedJob({ config: config(SEED), files: { ".gitignore": "/target\n" } });
  writeFiles(s.jobWt, BUILT);
  const c = copying(s.ctx());
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], c), 3);
  assert.match(c.errors.join("\n"), /t1-contract: no worktree at .* – factory task start 001-export t1-contract/);
  assert.ok(!existsSync(s.taskWt("t1-contract")) && !existsSync(temp(s.home, "t1")));
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
});
