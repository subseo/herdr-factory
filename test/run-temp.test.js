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
import { startedJob } from "./helpers/job-setup.js";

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
