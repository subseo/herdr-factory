// factory check in a project with `vm`: every step runs in a microVM (test/helpers/fake-msb.mjs plays them), nothing on this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG } from "./helpers/job-setup.js";
import { layersOf } from "../src/vm-layers.js";
import { VM, assertClean, core, msb, step, vmJob } from "./helpers/vm-job.js";

const LOCK = "package-lock.json";

test("AC1 AC2 a check in VMs: the steps see the worktree as it is, and leave nothing here", async () => {
  const look = "cat src/new.ts src/types.ts && test ! -e src/gone.ts && test ! -e ignored.log && git status --porcelain && git log -1 --format=%s && git rev-parse main && echo x > left.txt && echo y > src/types2.log";
  const s = await vmJob({ ...core({ test: look, gate: ["echo gate"], build: "mkdir -p built && echo b > built/x" }), gate: ["echo repo"] }, { files: { "src/gone.ts": "g\n" } });
  writeFiles(s.jobWt, { "src/new.ts": "new\n", "src/types.ts": "edited\n", "ignored.log": "i\n" });
  git(s.jobWt, "rm", "-q", "src/gone.ts");
  const before = git(s.repo, "count-objects");
  const { r, log } = await s.check();
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps.map((/** @type {any} */ x) => [x.kind, x.code, x.place, x.layer]), [["gate", 0, "vm", "base"], ["gate", 0, "vm", "base"], ["build", 0, "vm", "base"], ["test", 0, "vm", "base"]]);
  assert.match(log(), /new\nedited\n/);
  assert.match(log(), /M src\/types.ts/);
  assert.ok(log().includes(git(s.repo, "rev-parse", "main").trim()));
  assert.deepEqual([r.clean, r.head], [false, git(s.jobWt, "rev-parse", "HEAD").trim()]);
  assert.equal(git(s.repo, "count-objects"), before, "no object in the repo");
  assert.equal(existsSync(join(s.jobWt, "left.txt")), false);
  assert.equal(existsSync(join(s.jobWt, "ignored.log")), true);
});

test("AC3 AC15b --full runs from the base; no test finds what another one left, and --full takes no result from a job's layer", async () => {
  const s = await vmJob(core({ gate: ["test ! -e was.log && echo g > was.log"], test: "test ! -e t.log && test ! -e /fx/out/x && echo t > t.log && echo x > /fx/out/x", build: "echo b >> built.log" }));
  assert.equal(step((await s.check()).r, "test").layer, "base");
  commit(s.jobWt, { "src/types.ts": "c\n" });
  const own = await s.check([], 1);
  assert.deepEqual([step(own.r, "gate").layer, step(own.r, "gate").code, step(own.r, "test").code], ["job", 1, 0], "the job's layer has what its build VM left");
  const full = await s.check(["--full"]);
  assert.deepEqual(full.r.steps.map((/** @type {any} */ x) => [x.kind, x.layer, x.reused]), [["gate", "base", undefined], ["build", "base", undefined], ["test", "base", undefined]]);
  commit(s.jobWt, { "README.md": "x\n" });
});

test("AC15b a green step from the base counts again on the same code, for --full one of another --full; one of the host never", async () => {
  const s = await vmJob(core({}));
  const first = (await s.check(["--full"])).r;
  git(s.jobWt, "commit", "-q", "--allow-empty", "-m", "the same code");
  const again = (await s.check(["--full"])).r;
  assert.deepEqual([step(again, "test").reused, again.clean], [`check-${first.n}`, true]);
  assert.match(await s.text(["--full"]), /already checked/);
  const file = join(s.jobDir, `check-${first.n}.json`), was = JSON.parse(readFileSync(file, "utf8"));
  for (const n of [first.n, again.n]) {
    delete was.steps[0].place;
    writeFileSync(join(s.jobDir, `check-${n}.json`), JSON.stringify({ ...was, n }));
  }
  assert.equal(step((await s.check(["--full"])).r, "test").reused, undefined);
});

test("AC7 test steps run side by side when there is room, else one after the other: the same result and log", async () => {
  const wait = (/** @type {string} */ me) => `echo ${me}-begins; echo ${me}-ends`;
  const config = { ...CONFIG, vm: VM, components: { a: { paths: ["src/**"], test: wait("a"), e2e: "echo e-begins; echo e-ends" }, b: { paths: ["src/**"], test: wait("b") } } };
  /** @type {any[]} */
  const seen = [];
  for (const machine of [{ cores: 24, memoryGb: 62 }, { cores: 2, memoryGb: 4 }]) {
    const s = await vmJob(config, { machine }), { r, log } = await s.check();
    seen.push([r.steps.map((/** @type {any} */ x) => [x.component, x.kind, x.code]), log().replace(/\d+(\.\d+)?s/g, "Ns").replace(/^# factory check.*$/m, "").match(/^\S+-(begins|ends)$/gm)]);
  }
  assert.deepEqual(seen[0], seen[1]);
  assert.deepEqual(seen[0], [[["a", "test", 0], ["a", "e2e", 0], ["b", "test", 0]], ["a-begins", "a-ends", "e-begins", "e-ends", "b-begins", "b-ends"]]);
});

test("AC7 two test VMs are there at the same time", async () => {
  // Each waits for the other's VM.
  const both = `i=0; while [ "$(ls ${msb.state}/vms | wc -l)" -lt 2 ]; do i=$((i+1)); [ $i -lt 200 ] || exit 9; sleep 0.05; done; sleep 0.3`;
  const s = await vmJob({ ...CONFIG, vm: VM, components: { a: { paths: ["src/**"], test: both }, b: { paths: ["src/**"], test: `${both} ` } } });
  assert.equal((await s.check()).r.ok, true);
});

/** A disk on which every VM and every layer takes 48 GB. @param {Awaited<ReturnType<typeof vmJob>>} s @param {number} total @param {string[]} args @param {number} code */
async function onFullCopies(s, total, args, code) {
  const c = s.ctx();
  c.freeDiskGb = async () => total - 48 * (msb.vms().length + msb.layers().length);
  msb.fileSystem("ext2/ext3");
  msb.onDisk(48 * 2 ** 20);
  try { assert.equal(await main(["check", "001-export", ...args, "--json"], c), code, [...c.output, ...c.errors].join("\n")); } finally { msb.fileSystem("btrfs"); }
  return [...c.errors, ...c.output].join("\n");
}

test("test VMs side by side never fill a disk that copies in full: the third waits for the end of one, and the check is green", async () => {
  const count = `ls ${msb.state}/vms | wc -l >> ${msb.state}/at-once; sleep 0.3`, test = (/** @type {string} */ name) => ({ paths: ["src/**"], test: `${count}; : ${name}` });
  const s = await vmJob({ ...CONFIG, vm: VM, components: { a: test("a"), b: test("b"), c: test("c") } }), others = msb.layers().length;
  await s.check();
  commit(s.jobWt, { "src/types.ts": "c\n" });
  writeFileSync(join(msb.state, "at-once"), "");
  await onFullCopies(s, 120 + 48 * (others + 1), [], 0);
  const atOnce = readFileSync(join(msb.state, "at-once"), "utf8").trim().split("\n").map(Number);
  assert.deepEqual([atOnce.length, Math.max(...atOnce)], [3, 2]);
});

test("a check that could not save its state for want of room does not begin: nothing is built for nothing", async () => {
  const s = await vmJob(core({ build: "echo built >> built.log" })), others = msb.layers().length;
  await s.check();
  commit(s.jobWt, { "src/types.ts": "c\n" });
  const from = msb.calls().length, here = msb.layers().length - others;
  assert.match(await onFullCopies(s, 90 + 48 * others, [], 3), /only \d+ GB are free on the disk, and checks in VMs need 112/);
  assert.equal(msb.calls().slice(from).filter((a) => a[0] === "create").length, 0);
  assert.ok(here >= 1);
});

test("AC4 setup runs only when its lockfile changed, and is in the layer after that", async () => {
  const s = await vmJob({ ...CONFIG, vm: VM, components: { core: { paths: ["src/**", LOCK], setup: `cat ${LOCK} >> installed.log`, test: "cat installed.log" } } }, { files: { [LOCK]: "one\n" } });
  assert.equal(step((await s.check()).r, "setup").reused, "the layer");
  commit(s.jobWt, { [LOCK]: "two\n" });
  const second = await s.check();
  assert.deepEqual([step(second.r, "setup").reused, step(second.r, "setup").code], [undefined, 0]);
  assert.match(second.log(), /one\ntwo\n/);
  commit(s.jobWt, { "src/types.ts": "d\n" });
  const third = await s.check();
  assert.deepEqual([step(third.r, "setup").reused, step(third.r, "test").layer], ["the layer", "job"]);
});

test("AC2 edits during the check change nothing about it", async () => {
  const s = await vmJob(core({ test: "cat src/types.ts" }));
  commit(s.jobWt, { "factory/project.json": JSON.stringify(core({ gate: [`echo later > '${join(s.jobWt, "src/types.ts")}'`], test: "cat src/types.ts" })) });
  const { r, log } = await s.check();
  assert.deepEqual([r.ok, r.clean], [true, true]);
  assert.match(log(), /\[core test\]\nb\n/);
  assert.equal(readFileSync(join(s.jobWt, "src/types.ts"), "utf8"), "later\n");
});

test("with staging a job's check in VMs goes by its level too, and says what it left out", async () => {
  const s = await vmJob({ ...CONFIG, vm: VM, mainBranch: "staging", releaseBranch: "main", critical: [], components: { core: { paths: ["src/**"], test: "true" }, app: { paths: ["app/**", "src/**"], shared: ["src/**"], test: "echo slow" } } },
    { files: { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" } });
  const first = (await s.check(["--full"])).r;
  first.steps.find((/** @type {any} */ x) => x.component === "app").seconds = 8400;
  for (let n = 1; n <= 9; n++) writeFiles(s.repo, { [`factory/jobs/000-old/check-${n}.json`]: JSON.stringify(first) });
  commit(s.jobWt, { "src/types.ts": "c\n" });
  const { r } = await s.check(["--merge"]);
  assert.deepEqual([r.steps.map((/** @type {any} */ x) => x.component), r.later.map((/** @type {any} */ x) => [x.component, x.of]), r.level, r.merge], [["core"], [["app", "staging"]], "smoke", true]);
  assert.match(await s.text(["--merge"]), /already checked/);
  // Not enough any more: the same commit is checked again, and what is green there counts.
  const file = join(s.repo, "factory/board.json"), board = JSON.parse(readFileSync(file, "utf8"));
  board.jobs[0].fullCheck = true;
  writeFileSync(file, JSON.stringify(board));
  const full = (await s.check(["--merge"])).r;
  assert.deepEqual([full.full, full.steps.map((/** @type {any} */ x) => x.component)], [true, ["core", "app"]]);
});

test("a layer that msb no longer has, removed by hand or on a disk that is gone, leaves the list: a check makes its base anew", async () => {
  const s = await vmJob(core({}));
  await s.check();
  const { file } = layersOf(s.ctx(), s.repo), names = () => JSON.parse(readFileSync(file, "utf8")).items.map((/** @type {any} */ i) => i.name).sort();
  for (const name of msb.layers()) rmSync(join(msb.state, "layers", name), { recursive: true });
  commit(s.jobWt, { "src/more.ts": "m\n" });
  await s.check();
  assert.deepEqual(names(), msb.layers());
  assertClean(s);
});
