// factory test, the design render and, when the human turned it on, factory live in microVMs (test/helpers/fake-msb.mjs plays them).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { assertClean, core, msb, starts, vmJob } from "./helpers/vm-job.js";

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
  const { r, c } = await run(s, ["test", "001-export", "--bring", "src/gen", "--bring", "src/run.sh", "--bring", "gone.txt", "--",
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
