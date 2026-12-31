// What goes with a merged task and with an ended job, and above all what stays.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { cleanedLine, cleanTask, keptLines, pathLines } from "../src/old-data.js";
import { ownId } from "../src/process-id.js";
import { ramRoot } from "../src/ram-temp.js";
import { remove } from "../src/remove.js";
import { takeSlot } from "../src/slots.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, startedJob } from "./helpers/job-setup.js";

const SEEDS = { ...CONFIG, seed: [{ dir: "target/debug" }, { dir: "app/target/debug" }, { dir: "cache/x" }] };
const PLAN = "## Tasks\n- t1-contract | core | after: - | src/types.ts\n- t2-api | core | after: - | src/api/*\n";
const BUILT = { "target/debug/app": "x", "target/tmp/y": "y", "app/target/debug/z": "z", "cache/x/a": "a", "cache/other": "o" };
const SESSION = "claude-1000/-home-x/5d1";

/** Two started tasks with build folders; t1 has a commit to merge. @param {{ignore?: string}} [opts] */
async function twoTasks({ ignore = "target/\ncache/\n" } = {}) {
  const s = await startedJob({ config: SEEDS, plan: PLAN, files: { ".gitignore": ignore } });
  for (const t of ["t1-contract", "t2-api"]) assert.equal(await main(["task", "start", "001-export", t], s.ctx()), 0);
  const [t1, t2] = ["t1-contract", "t2-api"].map(s.taskWt);
  commit(t1, { "src/types.ts": "b\n" });
  for (const wt of [t1, t2, s.jobWt]) writeFiles(wt, BUILT);
  const temp = join(s.home, ".cache/factory/tmp/mr001");
  for (const part of ["t1", "t2", "job"])
    writeFiles(join(temp, part), { "vite/cache": "c", [`${SESSION}/scratchpad/target/debug/big`]: "b", [`${SESSION}/tasks/1.output`]: "o", "claude-1000/other/file": "f" });
  return { ...s, t1, t2, temp };
}
/** @param {{terminals?: object[], [key: string]: any}} [over] */
const live = ({ terminals = [], ...over } = {}) => ({ ...over, responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals }), stderr: "" } } } });
/** Merges t1. @param {Awaited<ReturnType<typeof twoTasks>>} s @param {Record<string, any>} [over] */
async function merge(s, over = live()) {
  const c = s.ctx(over);
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0, c.output.join());
  return { c, r: lastJson(c) };
}
const below = (/** @type {string} */ dir) => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : null;

test("a merged task: its temp files and build folders go, the folders its session writes to stay", async () => {
  const s = await twoTasks();
  const { r } = await merge(s);
  assert.deepEqual(below(join(s.temp, "t1")), ["claude-1000", "claude-1000/-home-x", SESSION, `${SESSION}/scratchpad`, `${SESSION}/tasks`]);
  for (const gone of ["target", "app/target", "cache/x"]) assert.ok(!existsSync(join(s.t1, gone)), gone);
  assert.ok(existsSync(join(s.t1, "cache/other")), "only the entry itself");
  assert.equal(git(s.t1, "status", "--porcelain"), "");
  assert.deepEqual(r.cleaned.map((/** @type {any} */ x) => [x.kind, x.name]),
    [["temp", "mr001/t1"], ["build", "target of t1"], ["build", "app/target of t1"], ["build", "cache/x of t1"]]);
  assert.ok(!r.kept);
  // The other task and the job go on.
  for (const part of ["t2", "job"]) assert.ok(existsSync(join(s.temp, part, "vite/cache")), part);
  for (const wt of [s.t2, s.jobWt]) assert.ok(existsSync(join(wt, "target/debug/app")));
});

test("merged again after a fix, it is cleaned again; the text says so in one line", async () => {
  const s = await twoTasks();
  await merge(s);
  commit(s.t1, { "src/types.ts": "c\n" });
  writeFiles(s.t1, BUILT);
  writeFiles(join(s.temp, "t1"), { "again": "x" });
  const c = s.ctx(live());
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], c), 0);
  assert.match(c.output.join("\n"), /^cleaned: up to \d+ MB \(temp folder mr001\/t1, target of t1, app\/target of t1, cache\/x of t1\)$/m);
  assert.ok(!existsSync(join(s.t1, "target")) && !existsSync(join(s.temp, "t1/again")));
});

test("a small job's task merge deletes nothing: the job works on in the same folders", async () => {
  const s = await startedJob({ config: SEEDS, plan: "## Tasks\n- t1-contract | core | after: - | src/types.ts\n", files: { ".gitignore": "target/\ncache/\n" } });
  assert.equal(await main(["status", "set", "001-export", "lead", "size=S"], s.ctx()), 0);
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFiles(s.jobWt, BUILT);
  const file = join(s.home, ".cache/factory/tmp/mr001/job/x");
  writeFileSync(file, "");
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx(live())), 0);
  assert.ok(existsSync(file) && existsSync(join(s.jobWt, "target/debug/app")));
});

/** Nothing of t1 went, and the merge says why. @param {Awaited<ReturnType<typeof twoTasks>>} s @param {any} r @param {RegExp} why */
function allStays(s, r, why) {
  assert.ok(existsSync(join(s.temp, "t1/vite/cache")) && existsSync(join(s.t1, "target/debug/app")));
  assert.ok(!r.cleaned);
  assert.match(r.kept.map((/** @type {any} */ k) => k.why).join("\n"), why);
}

test("in use: a check that waits for its slot, a run without one, a developer at work", async (t) => {
  const s = await twoTasks();
  const project = realpathSync(s.repo), run = (/** @type {string} */ name) => join(s.jobDir, name);
  const held = await takeSlot(s.home, "check-mid", 1, { job: "001-export", task: "t1-contract", project,
    work: { run: run("check-t1-contract-1"), step: { component: "core", kind: "test", command: "true" }, minutes: 5 } });
  t.after(() => held.release());
  allStays(s, (await merge(s)).r, /a run of the factory uses it/);
  await held.release();
  commit(s.t1, { "src/types.ts": "c\n" });
  allStays(s, (await merge(s, live({ processes: [{ pid: 1, run: run("live-t1-contract-3"), command: "vite" }] }))).r, /a run of the factory uses it/);
  commit(s.t1, { "src/types.ts": "d\n" });
  allStays(s, (await merge(s, live({ terminals: [{ address: "t9", name: "dev-mr001-t1-contract", state: "live", status: "working", cwd: s.t1 }] }))).r, /its developer is working/);
  commit(s.t1, { "src/types.ts": "e\n" });
  // Another task's run, another repo's, and a developer who waits keep nothing.
  const { r } = await merge(s, live({ terminals: [{ address: "t9", name: "dev-mr001-t1-contract", state: "live", status: "idle", cwd: s.t1 }],
    processes: [{ pid: 1, run: run("live-t2-api-3"), command: "vite" }, { pid: 2, run: "/other/factory/jobs/001-export/check-t1-contract-1", command: "x" }] }));
  assert.equal(r.cleaned.length, 4);
});

/** hc ls says for `turns` looks that t1's developer works. @param {Awaited<ReturnType<typeof twoTasks>>} s @param {number} turns */
const worksFor = (s, turns) => () => ({ code: 0, stderr: "", stdout: JSON.stringify({ terminals: [
  { address: "t9", name: "dev-mr001-t1-contract", state: "live", status: turns-- > 0 ? "working" : "done", cwd: s.t1 }] }) });

test("a developer whose turn is just ending: the merge waits a moment, then cleans", async () => {
  const s = await twoTasks();
  const { c, r } = await merge(s, { responses: { hc: { ls: worksFor(s, 3) } } });
  assert.equal(r.cleaned.length, 4);
  assert.ok(!r.kept && !existsSync(join(s.t1, "target")));
  assert.deepEqual(c.slept, [2000, 2000, 2000]);
});

test("a developer who works on: the wait ends after 30 seconds; a run of the factory is not waited for", async () => {
  const s = await twoTasks();
  const works = await merge(s, { responses: { hc: { ls: worksFor(s, 1000) } } });
  allStays(s, works.r, /its developer is working/);
  assert.equal(works.c.slept.reduce((sum, ms) => sum + ms, 0), 30_000);
  commit(s.t1, { "src/types.ts": "c\n" });
  const runs = await merge(s, live({ processes: [{ pid: 1, run: join(s.jobDir, "live-t1-contract-3"), command: "vite" }] }));
  allStays(s, runs.r, /a run of the factory uses it/);
  assert.deepEqual(runs.c.slept, []);
});

test("a run that starts while the merge waits for the developer keeps everything", async () => {
  const s = await twoTasks();
  /** @type {{pid: number, run: string, command: string}[]} */
  const processes = [];
  const c = s.ctx({ processes, responses: { hc: { ls: worksFor(s, 1) } } });
  const { sleep } = c;
  c.sleep = (ms) => { processes.push({ pid: 1, run: join(s.jobDir, "live-t1-contract-3"), command: "vite" }); return sleep(ms); };
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0);
  allStays(s, lastJson(c), /a run of the factory uses it/);
});

test("when hc does not answer, the task is merged, and everything stays", async () => {
  const s = await twoTasks();
  const c = s.ctx({ responses: { hc: { ls: { code: 1, stdout: "", stderr: "no core" } } } });
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0);
  assert.match(lastJson(c).warning, /not cleaned: hc ls failed: no core/);
  assert.ok(existsSync(join(s.temp, "t1/vite/cache")) && existsSync(join(s.t1, "target/debug/app")));
});

test("build folders that are a link, tracked or not ignored stay, each with its reason", async () => {
  const s = await twoTasks({ ignore: "target\ncache/x/a\n" });
  const outside = join(s.home, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "precious"), "");
  rmSync(join(s.t1, "target"), { recursive: true });
  symlinkSync(outside, join(s.t1, "target"));
  git(s.t1, "add", "-f", "app/target/debug/z");
  git(s.t1, "commit", "-q", "-m", "tracked");
  // The merge refuses a file that is not the task's: so the plan names it.
  writeFiles(s.jobDir, { "plan.md": PLAN.replace("src/types.ts", "src/types.ts, app/target/debug/z") });
  const { r } = await merge(s);
  assert.deepEqual(r.kept.map((/** @type {any} */ k) => [k.path, k.why]), [[join(s.t1, "target"), "a symlink or a file, not a real folder"],
    [join(s.t1, "app/target"), "git tracks files in it"], [join(s.t1, "cache/x"), "git does not ignore it"]]);
  assert.ok(existsSync(join(outside, "precious")) && existsSync(join(s.t1, "app/target/debug/z")) && existsSync(join(s.t1, "cache/x/a")));
});

test("a seed entry that leads out of the worktree deletes nothing there", async () => {
  const s = await twoTasks();
  const config = JSON.stringify({ ...SEEDS, seed: [{ dir: "../factory-001-export/target/debug" }, { dir: ".." }, { dir: "." }] });
  writeFiles(s.jobWt, { "factory/project.json": config });
  const { r } = await merge(s);
  assert.deepEqual(r.cleaned.map((/** @type {any} */ x) => x.kind), ["temp"]);
  assert.ok(!r.kept, "it is not even looked at");
  assert.ok(existsSync(join(s.jobWt, "target/debug/app")) && existsSync(join(s.t1, "target/debug/app")));
});

test("links in the temp folder go, what they point to stays; a folder nobody may write to goes too", async (t) => {
  const s = await twoTasks();
  const outside = join(s.home, "outside"), t1 = join(s.temp, "t1");
  mkdirSync(outside);
  writeFileSync(join(outside, "precious"), "", { mode: 0o444 });
  symlinkSync(outside, join(t1, "link"));
  mkdirSync(join(t1, "locked/in/side"), { recursive: true });
  symlinkSync(outside, join(t1, "locked/in/link"));
  linkSync(join(outside, "precious"), join(t1, "locked/in/hard-link"));
  chmodSync(outside, 0o555);
  // Else scripts/test.mjs cannot remove its folder.
  t.after(() => chmodSync(outside, 0o755));
  for (const dir of ["locked/in/side", "locked/in", "locked"]) chmodSync(join(t1, dir), 0o500);
  const { r } = await merge(s);
  assert.ok(!r.kept, JSON.stringify(r.kept));
  assert.ok(!existsSync(join(t1, "link")) && !existsSync(join(t1, "locked")));
  assert.deepEqual([statSync(outside).mode & 0o777, statSync(join(outside, "precious")).mode & 0o777], [0o555, 0o444]);
});

test("a temp folder that is a link or somebody else's stays", async () => {
  for (const change of [
    (/** @type {any} */ s) => { writeFiles(s.temp, { "owner.json": JSON.stringify({ repo: "/other", job: "001-export" }) }); return /belongs to job 001-export of \/other/; },
    (/** @type {any} */ s) => { renameSync(s.temp, `${s.temp}-elsewhere`); symlinkSync(`${s.temp}-elsewhere`, s.temp); return /a symlink/; },
    (/** @type {any} */ s) => { rmSync(join(s.temp, "owner.json")); return /does not say whose/; },
    (/** @type {any} */ s) => { rmSync(join(s.temp, "t1"), { recursive: true }); symlinkSync(join(s.temp, "t2"), join(s.temp, "t1")); return /a symlink/; }]) {
    const s = await twoTasks();
    const why = change(s);
    const { r } = await merge(s);
    assert.match(r.kept[0].why, why);
    for (const part of ["t1", "t2"]) assert.ok(existsSync(join(s.temp, part, "vite/cache")), `${part} ${why}`);
  }
});

test("cleanup --all deletes the job's folder after its agents ended, plain cleanup does not", async () => {
  const s = await twoTasks();
  const LEAD = { address: "t40", name: "lead-mr001", state: "live", status: "idle", cwd: s.jobWt };
  const plain = s.ctx(live({ terminals: [LEAD] }));
  assert.equal(await main(["cleanup", "001-export", "--json"], plain), 0);
  assert.ok(existsSync(join(s.temp, "job/vite/cache")));
  assert.deepEqual(lastJson(plain).cleaned, []);
  const all = s.ctx(live({ terminals: [LEAD] }));
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], all), 0);
  assert.ok(all.calls.some((x) => x.cmd === "hc" && x.args.join(" ") === "kill lead-mr001"));
  assert.deepEqual(lastJson(all).cleaned.map((/** @type {any} */ x) => x.name), ["mr001"]);
  assert.ok(!existsSync(s.temp));
  // Nothing is left to clean: no error, no line.
  const again = s.ctx(live());
  assert.equal(await main(["cleanup", "001-export", "--all"], again), 0);
  assert.ok(!again.output.join("\n").includes("cleaned"));
});

test("cleanup --all waits a moment for the runs of the agents it ended, then keeps the folder", async () => {
  const s = await twoTasks();
  const processes = [{ pid: 7, run: join(s.jobDir, "check-4"), command: "cargo" }];
  const c = s.ctx({ ...live(), processes });
  let looks = 0;
  c.factoryProcesses = async () => ++looks < 3 ? processes : [];
  assert.equal(await main(["cleanup", "001-export", "--all"], c), 0);
  assert.ok(!existsSync(s.temp) && c.slept.length === 2);
  const stuck = await twoTasks();
  const d = stuck.ctx({ ...live(), processes: [{ pid: 7, run: join(stuck.jobDir, "check-4"), command: "cargo" }] });
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], d), 0);
  assert.ok(existsSync(join(stuck.temp, "job/vite/cache")));
  assert.ok(lastJson(d).kept.some((/** @type {any} */ k) => k.path === stuck.temp && /a run of the factory uses it/.test(k.why)));
});

test("the line: sizes and at most three names of a kind", () => {
  const entry = (/** @type {any} */ kind, /** @type {string} */ name, /** @type {number} */ kb) => ({ kind, name, kb, path: "/" });
  assert.deepEqual(cleanedLine([]), []);
  assert.deepEqual(cleanedLine([entry("temp", "dv1", 3)]), ["cleaned: up to 1 MB (temp folder dv1)"]);
  assert.deepEqual(cleanedLine([entry("temp", "dv1", 1024 ** 2), ...["a", "b", "c", "d"].map((n) => entry("screenshots", n, 1024 ** 2 / 2))], "would clean"),
    ["would clean: up to 3.0 GB (temp folder dv1, screenshots of 4 jobs)"]);
  assert.deepEqual(cleanedLine(["1", "2", "3", "4"].map((n) => entry("temp", n, 12 * 1024 ** 2))), ["cleaned: up to 48 GB (temp folders 1, 2, 3 and 1 more)"]);
});

/** A ctx in which chmod is of no use, as for the files of another user. @param {ReturnType<Awaited<ReturnType<typeof twoTasks>>["ctx"]>} c */
function noRights(c) {
  const { run } = c;
  c.run = async (cmd, args, opts) => cmd === "find" ? { code: 1, stdout: "", stderr: "" } : run(cmd, args, opts);
  return c;
}

test("a folder that cannot be deleted whole keeps its owner, is named, and goes the next time", async (t) => {
  const s = await twoTasks();
  const locked = join(s.temp, "job/locked");
  writeFiles(locked, { x: "x" });
  chmodSync(locked, 0o500);
  t.after(() => { if (existsSync(locked)) chmodSync(locked, 0o700); });
  const c = noRights(s.ctx(live()));
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.deepEqual(readdirSync(s.temp).sort(), ["job", "owner.json"]);
  assert.ok(lastJson(c).kept.some((/** @type {any} */ k) => k.path === s.temp && /it cannot be deleted \(EACCES\)/.test(k.why)));
  assert.equal(await main(["cleanup", "001-export", "--all"], s.ctx(live())), 0);
  assert.ok(!existsSync(s.temp));
});

/** podman's rm: it may delete what a container's user owns. @param {string[]} asked */
const podman = (asked) => ({ timeout: { 600: (/** @type {string[]} */ args) => {
  asked.push(args.slice(1).join(" "));
  const path = /** @type {string} */ (args.at(-1));
  for (const d of ["", ...readdirSync(path, { recursive: true }).map(String)].map((n) => join(path, n)).filter((d) => statSync(d).isDirectory())) chmodSync(d, 0o700);
  rmSync(path, { recursive: true });
  return { code: 0, stdout: "", stderr: "" };
} } });

test("files of a container's user: podman deletes them, in a build folder and in the temp folder", async () => {
  const s = await twoTasks();
  for (const dir of [join(s.t1, "target/box"), join(s.temp, "t1/box")]) { writeFiles(dir, { x: "x" }); chmodSync(dir, 0o500); }
  /** @type {string[]} */
  const asked = [];
  const over = live();
  const c = noRights(s.ctx({ responses: { ...over.responses, ...podman(asked) } }));
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0);
  assert.deepEqual(asked, [join(s.temp, "t1/box"), join(s.t1, "target")].map((p) => `podman unshare rm -rf --one-file-system -- ${p}`));
  assert.ok(!lastJson(c).kept && !existsSync(join(s.t1, "target")) && !existsSync(join(s.temp, "t1/box")));
});

test("podman is asked whatever the error is, and not again once it hung", async (t) => {
  const s = await twoTasks(), dir = join(s.temp, "t1");
  const error = "ENOTDIR"; // what node says of a sticky folder of a container's user
  const rm = t.mock.method(fs, "rm", async () => { throw Object.assign(new Error(error), { code: error }); });
  syncBuiltinESMExports();
  t.after(() => { rm.mock.restore(); syncBuiltinESMExports(); });
  /** @type {string[]} */
  const asked = [];
  assert.equal(await remove(s.ctx({ responses: podman(asked) }), join(dir, "vite")), null);
  assert.ok(asked.length === 1 && !existsSync(join(dir, "vite")));
  const c = s.ctx({ responses: { timeout: { 600: 124 } } });
  for (const name of ["claude-1000", "claude-1000/other"]) assert.equal(await remove(c, join(dir, name)), "ENOTDIR");
  assert.equal(c.calls.filter((x) => x.cmd === "timeout").length, 1);
});

test("another user's folder stays", async (t) => {
  const s = await twoTasks();
  const c = s.ctx(live());
  t.mock.method(/** @type {{getuid: () => number}} */ (process), "getuid", () => 4242);
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], c), 0);
  assert.ok(existsSync(join(s.temp, "job/vite/cache")));
  assert.ok(lastJson(c).kept.some((/** @type {any} */ k) => k.path === s.temp && k.why === "another user's"));
});

test("the folder goes after the terminals ended, and stays when one of them did not", async () => {
  const s = await twoTasks();
  const LEAD = { address: "t40", name: "lead-mr001", state: "live", status: "idle", cwd: s.jobWt };
  const stuck = s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [LEAD] }), stderr: "" }, kill: { code: 1, stdout: "", stderr: "no" } } } });
  assert.equal(await main(["cleanup", "001-export", "--all", "--json"], stuck), 0);
  assert.ok(existsSync(join(s.temp, "job/vite/cache")));
  assert.ok(lastJson(stuck).kept.some((/** @type {any} */ k) => k.path === s.temp && /lead-mr001 is still open/.test(k.why)));
  const s2 = await twoTasks();
  /** @type {boolean[]} */
  const there = [];
  const c = s2.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [{ ...LEAD, cwd: s2.jobWt }] }), stderr: "" },
    kill: () => { there.push(existsSync(join(s2.temp, "job/vite/cache"))); return { code: 0, stdout: "", stderr: "" }; } } } });
  assert.equal(await main(["cleanup", "001-export", "--all"], c), 0);
  assert.deepEqual([there, existsSync(s2.temp)], [[true], false]);
});

test("factory split deletes the job's folder", async () => {
  const s = await twoTasks();
  const c = s.ctx(live());
  assert.equal(await main(["split", "001-export"], c), 0, c.errors.join());
  assert.ok(!existsSync(s.temp));
});

test("a check that begins while the temp files go keeps the build folders", async () => {
  const s = await twoTasks();
  const c = s.ctx(live());
  let looks = 0;
  c.factoryProcesses = async () => ++looks > 1 ? [{ pid: 7, run: join(s.jobDir, "check-t1-contract-4"), command: "cargo" }] : [];
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0);
  assert.ok(existsSync(join(s.t1, "target/debug/app")));
  assert.match(lastJson(c).kept[0].why, /a run of the factory uses it/);
});

test("a task worktree that is a link keeps the build folders it points to", async () => {
  const s = await twoTasks();
  const job = { id: "001-export", lead: "lead-mr001" }, elsewhere = join(s.home, "elsewhere");
  symlinkSync(s.t1, elsewhere);
  for (const worktree of [elsewhere, s.home]) {
    const r = await cleanTask(s.ctx(live()), s.repo, /** @type {any} */ (job), "t1-contract", { worktree, seed: SEEDS.seed });
    assert.deepEqual(r.kept, [{ path: worktree, why: "no worktree of 001-export" }]);
  }
  assert.ok(existsSync(join(s.t1, "target/debug/app")));
});

test("names from files stay on their line", () => {
  assert.deepEqual(keptLines([{ path: "/a\nwarning: x", why: "b\nrun factory approve" }]), ["kept /a warning: x: b run factory approve"]);
  assert.equal(cleanedLine([{ kind: "build", name: "a\nb", path: "/", kb: 1 }]).join().includes("\n"), false);
  assert.equal(pathLines([{ kind: "temp", name: "a", path: "/a\nb", kb: 1 }]).join().includes("\n"), false);
});

test("AC5 the sweep takes the folders in RAM of dead checks, and nothing else there", async () => {
  const s = await startedJob(), shm = join(s.home, "shm"), root = ramRoot(shm), other = join(s.home, "other");
  const DEAD = { pid: 1, boot: "another boot", ns: null, start: null };
  const make = (/** @type {string} */ name, /** @type {object} */ owner) => writeFiles(join(root, name), { "owner.json": JSON.stringify(owner), "t/x": "x" });
  make("mr001-t1-dead", { process: DEAD });
  make("mr001-t2-works", { process: ownId() });
  make("mr001-t3-left", { process: DEAD });
  make("mr001-t4-none", {});
  make("mr001-t5-nobody", { process: { pid: "x" } });
  writeFiles(other, { "owner.json": JSON.stringify({ process: DEAD }) });
  symlinkSync(other, join(root, "mr001-t6-link"));
  const all = readdirSync(root).sort();
  const c = () => s.ctx({ ramDir: () => ({ path: shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: 30 }), processes: [{ pid: 77, run: "/r/check-3", command: "x", temp: join(root, "mr001-t3-left/t") }] });
  const dry = c();
  assert.equal(await main(["cleanup", "--old", "--dry-run"], dry), 0);
  assert.match(dry.output.join("\n"), /would clean: .*mr001-t1-dead in RAM/);
  assert.deepEqual(readdirSync(root).sort(), all);
  const real = c();
  assert.equal(await main(["cleanup", "--old"], real), 0);
  assert.deepEqual(readdirSync(root).sort(), all.filter((n) => n !== "mr001-t1-dead"));
  assert.ok(existsSync(join(other, "owner.json")));
  assert.match(real.output.join("\n"), /kept .*t3-left: process 77 still works in it/);
  assert.match(real.output.join("\n"), /kept .*t4-none: its owner\.json does not say whose it is/);
  assert.match(real.output.join("\n"), /kept .*t5-nobody: nobody can tell from here whether its check still runs/);
  assert.doesNotMatch(real.output.join("\n"), /t2-works/);
});

test("AC5 a link in the place of the folder in RAM: nothing behind it goes", async () => {
  const s = await startedJob(), shm = join(s.home, "shm"), other = join(s.home, "other");
  writeFiles(other, { "x/owner.json": JSON.stringify({ process: { pid: 1, boot: "another boot" }}) });
  mkdirSync(shm);
  symlinkSync(other, ramRoot(shm));
  assert.equal(await main(["cleanup", "--old"], s.ctx({ ramDir: () => ({ path: shm, type: "tmpfs", options: ["rw"], sizeGb: 30, freeGb: 30 }) })), 0);
  assert.ok(existsSync(join(other, "x/owner.json")));
});
