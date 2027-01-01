// factory test, the design render and, when the human turned it on, factory live in microVMs (test/helpers/fake-msb.mjs plays them).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, patchJob } from "./helpers/job-setup.js";
import { VM, assertClean, core, msb, starts, vmJob } from "./helpers/vm-job.js";

/** @param {Awaited<ReturnType<typeof vmJob>>} s @param {string[]} args @param {number} [code] */
async function run(s, args, code = 0) {
  const c = s.ctx(), at = args.indexOf("--"), cut = at < 0 ? args.length : at;
  assert.equal(await main([...args.slice(0, cut), "--json", ...args.slice(cut)], c), code, [...c.output, ...c.errors].join("\n"));
  const r = lastJson(c);
  return { c, r, log: r.log ? readFileSync(r.log, "utf8") : "" };
}

test("AC12 factory test: first the build, which stays as the layer; then the command, in a VM", async () => {
  const s = await vmJob(core({ build: "echo b >> built.log" })), args = ["test", "001-export", "--", "wc -l < built.log; cat src/types.ts; echo left > left.log"];
  const first = await run(s, args);
  assert.deepEqual([first.r.place, first.r.ok, first.r.layer], ["vm", true, "base"]);
  assert.match(first.log, /\n2\nb\n/, "once in the base, once for this code");
  const from = msb.calls().length, second = await run(s, args);
  assert.match(second.log, /\n2\nb\n/, "the same code is not built again, and nothing of the last run is there");
  assert.deepEqual([second.r.layer, starts(from)], ["job", ["layer"]]);
  assertClean(s);
});

test("AC12 factory test: every run has a VM of its own; a red one ends it, or not with --keep-going", async () => {
  const s = await vmJob(core({})), red = `test ! -e was.log; r=$?; echo x > was.log; echo r >> ${msb.state}/n; [ $r = 0 ] && [ $(wc -l < ${msb.state}/n) -ne 2 ]`;
  assert.deepEqual((await run(s, ["test", "001-export", "--repeat", "3", "--", red], 1)).r.runs.map((/** @type {any} */ x) => x.code), [0, 1]);
  rmSync(`${msb.state}/n`);
  const all = await run(s, ["test", "001-export", "--repeat", "3", "--keep-going", "--", red], 1);
  assert.deepEqual([all.r.runs.map((/** @type {any} */ x) => x.code), all.r.red], [[0, 1, 0], 1]);
  assertClean(s);
});

test("AC12 factory test --size and the time limit", async () => {
  const s = await vmJob(core({}));
  assert.deepEqual([(await run(s, ["test", "001-export", "--size", "large", "--", "true"])).r.size, (await run(s, ["test", "001-export", "--", "true"])).r.size], ["large", "medium"]);
  const c = s.ctx();
  assert.equal(await main(["test", "001-export", "--size", "huge", "--", "true"], c), 2);
  const slow = await run(s, ["test", "001-export", "--", "sleep 30"], 1);
  assert.deepEqual([slow.r.timedOut, slow.r.ok], [true, false]);
  assertClean(s);
});

test("AC12 --bring copies the named files back, also over old ones, with their mode", async () => {
  const s = await vmJob(core({}), { files: { "src/run.sh": "old\n", "src/gen/a.txt": "a\n" } });
  git(s.jobWt, "update-index", "--chmod=+x", "src/run.sh");
  commit(s.jobWt, { "src/types.ts": "x\n" });
  git(s.jobWt, "checkout", "-q", "--", ".");
  const { r, c } = await run(s, ["test", "001-export", "--bring", "src/gen/", "--bring", "src/run.sh", "--bring", "gone.txt", "--",
    "echo new > src/run.sh; echo b > src/gen/b.txt; mkdir -p src/gen/deep; echo d > src/gen/deep/d.txt; ln -s /etc/passwd src/gen/link; echo no > src/other.txt"]);
  assert.deepEqual(r.brought, ["src/gen/a.txt", "src/gen/b.txt", "src/gen/deep/d.txt", "src/run.sh"]);
  assert.equal(readFileSync(join(s.jobWt, "src/run.sh"), "utf8"), "new\n");
  assert.equal(existsSync(join(s.jobWt, "src/gen/link")) || existsSync(join(s.jobWt, "src/other.txt")), false);
  assert.equal(git(s.jobWt, "status", "--porcelain", "-uall").trim().split("\n").length, 3);
  assert.match(c.errors.join("\n"), /gone\.txt/);
});

test("AC12 --bring refuses what is outside the worktree, and never writes through a link", async () => {
  const s = await vmJob(core({}));
  for (const path of ["../x", "/etc/x", "src/../../x", "", ".", ".git/config", "./.git/hooks"]) {
    const from = msb.calls().length;
    assert.equal(await main(["test", "001-export", "--bring", path, "--", "true"], s.ctx()), 2, path);
    assert.deepEqual(starts(from), []);
  }
  const outside = join(s.home, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "f.txt"), "mine\n");
  symlinkSync(outside, join(s.jobWt, "linked"));
  symlinkSync(join(outside, "f.txt"), join(s.jobWt, "f.txt"));
  const { r, c } = await run(s, ["test", "001-export", "--bring", "linked", "--bring", "f.txt", "--", "rm -f linked f.txt; mkdir linked; echo x > linked/f.txt; echo y > f.txt"]);
  assert.deepEqual(r.brought, ["f.txt"]);
  assert.equal(readFileSync(join(outside, "f.txt"), "utf8"), "mine\n");
  assert.equal(lstatSync(join(s.jobWt, "f.txt")).isFile(), true);
  assert.match(c.errors.join("\n"), /linked/);
});

test("AC12 a red build says so and leaves no layer; the command still runs", async () => {
  const s = await vmJob(core({ build: "[ ! -e src/bad.ts ] || exit 5" }));
  commit(s.jobWt, { "src/bad.ts": "x\n" });
  const { r, log } = await run(s, ["test", "001-export", "--", "echo ran"]);
  assert.match(log, /exit 5[^]*\nran\n/);
  assert.equal((await run(s, ["test", "001-export", "--", "true"])).r.layer, "base");
  assert.equal(r.ok, true);
  assertClean(s);
});

test("factory live stays on this machine, unless the human turned it on in main's project.json", async () => {
  const s = await vmJob(core({}));
  const from = msb.calls().length;
  assert.equal((await run(s, ["live", "001-export", "--", "cat src/types.ts > here.log"])).r.ok, true);
  assert.deepEqual(starts(from), []);
  assert.equal(existsSync(join(s.jobWt, "here.log")), true);
  rmSync(join(s.jobWt, "here.log"));
  writeFiles(s.repo, { "factory/project.json": JSON.stringify({ ...core({}), live: { vm: true } }) });
  const there = await run(s, ["live", "001-export", "--", "cat src/types.ts | tee here.log"]);
  assert.deepEqual([there.r.ok, there.r.clean, there.r.place, there.r.left], [true, true, "vm", []]);
  assertClean(s);
});

test("the design render runs in a VM of the base and brings its pictures", async () => {
  const s = await vmJob({ ...core({}), design: { render: "test -e src/types.ts && grep -q page {html} && echo {width}x{height} > {png} && echo x > stray.log" } });
  writeFiles(s.repo, { "factory/jobs/001-export/design/A.html": "<html>page</html>\n", "factory/jobs/001-export/design/A.md": "# A · One\n\nViewport: 390x844\n" });
  const { r } = await run(s, ["design", "render", "001-export"]);
  assert.deepEqual([r.artboards.A.ok, r.failed], [true, []]);
  assert.match(readFileSync(join(s.repo, "factory/jobs/001-export/design/A.png"), "utf8"), /^\d+x\d+\n$/);
  assert.equal(existsSync(join(s.repo, "stray.log")), false);
  assertClean(s);
});

test("--bring takes nothing of a git repo below the folder: its config can name commands", async () => {
  const s = await vmJob(core({}));
  const { r, c } = await run(s, ["test", "001-export", "--bring", "gen", "--", "mkdir -p gen/sub/.git gen/.GIT; echo x > gen/sub/.git/config; echo x > gen/.GIT/config; echo ok > gen/ok.txt"]);
  assert.deepEqual([r.brought, existsSync(join(s.jobWt, "gen/sub"))], [["gen/ok.txt"], false]);
  assert.match(c.errors.join("\n"), /2 files in a \.git folder stayed in the VM/);
});

test("--dir runs on a throwaway worktree, with the job's build and without changing it", async () => {
  const s = await vmJob(core({ build: "echo b >> built.log" })), chk = join(dirname(s.jobWt), ".check-1");
  await run(s, ["test", "001-export", "--", "true"]);
  git(s.jobWt, "worktree", "add", "-q", "--detach", chk, "HEAD");
  writeFiles(chk, { "src/types.ts": "broken\n" });
  const { r, log } = await run(s, ["test", "001-export", "--dir", chk, "--", "cat src/types.ts"]);
  assert.match(log, /\nbroken\n/);
  assert.equal(r.layer, "job");
  assert.match((await run(s, ["test", "001-export", "--", "cat src/types.ts; wc -l < built.log"])).log, /\nb\n2\n/, "the job's layer is as it was");
  for (const dir of [s.repo, s.jobWt, "/tmp", "nope"]) assert.equal(await main(["test", "001-export", "--dir", dir, "--", "true"], s.ctx()), 2, dir);
});

test("a worktree that turns vm off runs nothing on this machine; a branch older than main's vm does, and says so", async () => {
  const s = await vmJob(core({})), off = JSON.stringify({ ...core({}), vm: { on: false, image: "debian:trixie" } });
  writeFiles(s.jobWt, { "factory/project.json": off });
  for (const args of [["check", "001-export"], ["test", "001-export", "--", "touch ran.log"]]) assert.match((await run(s, args, 3)).r.error, /has turned `vm` off/);
  assert.equal(existsSync(join(s.jobWt, "ran.log")), false);
  patchJob(s, (/** @type {any} */ j) => { j.approvedCheckChanges = ["vm removed"]; });
  await run(s, ["test", "001-export", "--", "true"]);

  const { vm: _, ...plain } = core({}), old = await vmJob(/** @type {any} */ (plain));
  commit(old.repo, { "factory/project.json": JSON.stringify(core({})) });
  const { r, c } = await run(old, ["test", "001-export", "--", "true"]);
  assert.notEqual(r.place, "vm");
  assert.match(c.errors.join("\n"), /older than the main branch's `vm`/);
});

test("the design render does not pass with the picture of the last one", async () => {
  const s = await vmJob({ ...core({}), design: { render: "grep -q none {html} || echo new > {png}" } }), html = "factory/jobs/001-export/design/A.html";
  writeFiles(s.repo, { [html]: "<html>page</html>\n", "factory/jobs/001-export/design/A.md": "# A · One\n\nViewport: 390x844\n" });
  await run(s, ["design", "render", "001-export"]);
  writeFiles(s.repo, { [html]: "<html>none</html>\n" });
  const c = s.ctx();
  await main(["design", "render", "001-export", "--json"], c);
  assert.deepEqual(lastJson(c).failed.length, 1);
});

test("AC12 factory test: the CPU minutes are for all runs together", async () => {
  // 1 minute of 4 cores is 240 s. Every run takes 130 s: the second one goes over it.
  const s = await vmJob({ ...core({}), queues: { mid: { minutes: 1 } } }), c = s.ctx(), { sh } = c;
  let looks = 0, runs = 0;
  c.sh = async (command, opts) => !command.includes("/proc/stat") ? sh(command, opts)
    : { code: 0, stdout: `cpu ${13_000 * Math.min(++looks, 4)} 0 0 0 0 0 0 0\nMemTotal: 100 kB\nMemAvailable: 50 kB\noom_kill 0\n`, stderr: "" };
  c.every = (_, fn) => { const t = runs++ ? setInterval(fn, 20).unref() : undefined; return () => clearInterval(t); };
  const again = `[ $(echo r >> ${msb.state}/k; wc -l < ${msb.state}/k) -eq 1 ] || sleep 30`;
  assert.equal(await main(["test", "001-export", "--repeat", "3", "--json", "--", again], c), 1, c.errors.join("\n"));
  const r = lastJson(c);
  assert.deepEqual([r.runs.length, r.timedOut], [2, true]);
  assert.match(readFileSync(r.log, "utf8"), /# time limit: ended after all runs together had used 1 min of 4 cores/);
});

test("a job folder that is a link gets nothing of a check", async () => {
  const s = await vmJob(core({})), real = join(s.home, "elsewhere");
  renameSync(s.jobDir, real);
  symlinkSync(real, s.jobDir);
  assert.equal(await main(["check", "001-export"], s.ctx()), 3);
  assert.equal(existsSync(join(real, "check-1.log")), false);
});

test("AC3 main turns vm off: a job that had it from there runs on this machine and says so, one that turns it on itself stays in VMs", async () => {
  const off = (/** @type {object} */ vm = {}) => JSON.stringify({ ...core({}), vm: { on: false, ...VM, ...vm } }), s = await vmJob(core({}));
  commit(s.repo, { "factory/project.json": off() });
  for (const args of [["check", "001-export"], ["test", "001-export", "--", "true"]]) {
    const { r, c } = await run(s, args);
    assert.notEqual(r.place, "vm");
    assert.match(c.errors.join("\n"), /main branch has turned `vm` off/);
  }
  const own = await vmJob(/** @type {any} */ (JSON.parse(off({ network: "off", env: ["TOKEN"] }))));
  commit(own.jobWt, { "factory/project.json": JSON.stringify(core({})) });
  const from = msb.calls().length;
  assert.equal((await run(own, ["check", "001-export"])).r.place, "vm");
  const nets = msb.calls().slice(from).filter((a) => a[0] === "create").map((a) => a[a.indexOf("--net") + 1]);
  assert.equal(nets.at(-1), "none", "main's network, also while it is off");
});

test("a tag that is called as the main branch changes nothing for a job that turned vm off", async () => {
  const s = await vmJob(core({}));
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ ...core({}), vm: undefined }) });
  git(s.repo, "tag", "main", git(s.repo, "commit-tree", "-m", "x", git(s.repo, "write-tree").trim()).trim());
  assert.match((await run(s, ["check", "001-export"], 3)).r.error, /has turned `vm` off/);
});

test("main turns vm off: a whole check on this machine does not take the green one of the VMs", async () => {
  const s = await vmJob(core({}));
  await run(s, ["check", "001-export", "--full"]);
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...core({}), vm: { on: false, ...VM } }) });
  const { r } = await run(s, ["check", "001-export", "--full"]);
  assert.deepEqual([r.skipped, r.place, r.steps.length > 0], [undefined, undefined, true]);
});
