// src/vm-code.js: the code of a worktree, exactly as it is, in a VM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { installMsb } from "./helpers/vm-setup.js";
import { createVm, newVmName, runInVm } from "../src/vm.js";
import { bringIn, changedInVm, snapshotCode } from "../src/vm-code.js";

const msb = installMsb();
/** A repo with a branch `job` checked out, and a VM with an empty /fx/work. */
async function setup() {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const repo = await makeRepo("my repo", { "a.txt": "a\n", "same.txt": "same\n", "old name.txt": "a file that moves\n", "gone.txt": "x\n", ".gitignore": "*.log\n.env\n" });
  git(repo, "checkout", "-q", "-b", "job");
  const ctx = fakeCtx({ cwd: repo, home });
  const snapshot = (/** @type {object} */ more = {}) => snapshotCode(ctx, repo, { branch: "job", mainBranch: "main", ...more });
  /** @param {Awaited<ReturnType<typeof snapshotCode>>} code */
  const start = async (code) => {
    const name = newVmName("abcd1234");
    await createVm(ctx, { name, from: { image: "x", diskGb: 10 }, cores: 1, memoryGb: 1, minutes: 5, network: "off", src: code.src, objects: code.objects });
    await runInVm(ctx, name, "mkdir -p /fx/work /fx/home /fx/out && git config --global safe.directory '*'", { cwd: "/fx/" });
    return { name, at: (/** @type {string} */ path) => msb.file("vms", name, `fx/work/${path}`), run: async (/** @type {string} */ c) => (await runInVm(ctx, name, c)).stdout };
  };
  return { home, repo, ctx, snapshot, start };
}
const objects = (/** @type {string} */ repo) => git(repo, "count-objects", "-v");

test("AC2 code: changed, new, deleted, moved, executable and linked files arrive, ignored ones do not", async () => {
  const s = await setup();
  writeFiles(s.repo, { "a.txt": "changed\n", "dir/new file.txt": "new\n", "-rf": "a dash\n", "quo'te \"x\" $HOME.txt": "odd\n", "line\nbreak.txt": "two\n", ".env": "SECRET=1\n", "x.log": "log\n", "run.sh": "#!/bin/sh\n" });
  chmodSync(join(s.repo, "run.sh"), 0o755);
  rmSync(join(s.repo, "gone.txt"));
  renameSync(join(s.repo, "old name.txt"), join(s.repo, "new name.txt"));
  symlinkSync("a.txt", join(s.repo, "link"));
  const before = { status: git(s.repo, "status", "--porcelain", "-uall"), index: readFileSync(join(s.repo, ".git/index")), objects: objects(s.repo) };
  const code = await s.snapshot(), vm = await s.start(code);
  await bringIn(s.ctx, vm.name, code);

  for (const f of ["a.txt", "same.txt", "dir/new file.txt", "-rf", "quo'te \"x\" $HOME.txt", "line\nbreak.txt", "new name.txt", "run.sh"])
    assert.equal(readFileSync(vm.at(f), "utf8"), readFileSync(join(s.repo, f), "utf8"), f);
  for (const f of [".env", "x.log", "gone.txt", "old name.txt"]) assert.equal(existsSync(vm.at(f)), false, f);
  assert.equal(statSync(vm.at("run.sh")).mode & 0o111, 0o111);
  assert.equal(readlinkSync(vm.at("link")), "a.txt");
  assert.deepEqual({ status: git(s.repo, "status", "--porcelain", "-uall"), index: readFileSync(join(s.repo, ".git/index")), objects: objects(s.repo) }, before, "the worktree and its repo are as they were");
  const lines = (/** @type {string} */ t) => t.trim().split("\n").map((l) => l.trim()).sort();
  assert.deepEqual(lines(await vm.run("git status --porcelain -uall")), lines(before.status), "what is uncommitted there is uncommitted here");
  assert.equal((await vm.run("git rev-parse HEAD main job; git symbolic-ref --short HEAD")).trim(), [git(s.repo, "rev-parse", "HEAD", "main", "job").trim(), "job"].join("\n"));
  await code.dispose();
  assert.deepEqual(readdirSync(join(s.home, ".cache/factory/vm/code")), []);
});

test("AC2 code: the next state changes only what differs, and takes away what is gone, also what was never committed", async () => {
  const s = await setup();
  writeFiles(s.repo, { "a.txt": "one\n", "extra.txt": "never committed\n" });
  const one = await s.snapshot(), vm = await s.start(one);
  await bringIn(s.ctx, vm.name, one);
  await vm.run("mkdir -p out && echo built > out/built.log && echo report > report.txt && echo changed > same.txt");
  utimesSync(vm.at("a.txt"), 1000, 1000);
  const old = lstatSync(vm.at("a.txt")).mtimeMs;
  rmSync(join(s.repo, "extra.txt"));
  writeFiles(s.repo, { "b.txt": "b\n" });
  const two = await s.snapshot();
  rmSync(msb.file("vms", vm.name, "fx/src"), { recursive: true });
  const again = newVmName("abcd1234");
  await createVm(s.ctx, { name: again, from: { image: "x", diskGb: 10 }, cores: 1, memoryGb: 1, minutes: 5, network: "off", src: two.src, objects: two.objects });
  renameSync(msb.file("vms", again, "fx/src"), msb.file("vms", vm.name, "fx/src"));
  await bringIn(s.ctx, vm.name, two);
  assert.deepEqual(["extra.txt", "report.txt"].filter((f) => existsSync(vm.at(f))), [], "gone in the worktree, or never there");
  assert.equal(readFileSync(vm.at("same.txt"), "utf8"), "same\n");
  assert.equal(readFileSync(vm.at("out/built.log"), "utf8"), "built\n", "what git ignores stays: the build");
  assert.equal(lstatSync(vm.at("a.txt")).mtimeMs, old, "a build tool sees no new time");
  assert.equal(readFileSync(vm.at("b.txt"), "utf8"), "b\n");
});

test("AC2 code: an edit after the snapshot changes nothing about it", async () => {
  const s = await setup();
  const code = await s.snapshot();
  writeFiles(s.repo, { "a.txt": "later\n" });
  git(s.repo, "commit", "-qam", "later");
  const vm = await s.start(code);
  await bringIn(s.ctx, vm.name, code);
  assert.equal(readFileSync(vm.at("a.txt"), "utf8"), "a\n");
  assert.notEqual((await s.snapshot()).tree, code.tree);
  assert.equal((await code.files()).get("a.txt"), git(s.repo, "rev-parse", "HEAD~1:a.txt").trim());
});

test("code: a commit instead of the worktree", async () => {
  const s = await setup();
  writeFiles(s.repo, { "a.txt": "uncommitted\n" });
  const main = git(s.repo, "rev-parse", "main").trim(), code = await s.snapshot({ commit: main, branch: "main" }), vm = await s.start(code);
  await bringIn(s.ctx, vm.name, code);
  assert.equal(readFileSync(vm.at("a.txt"), "utf8"), "a\n");
  assert.equal(await vm.run("git status --porcelain; git symbolic-ref --short HEAD"), "main\n");
  assert.deepEqual([code.head, code.state, code.clean], [main, main, true]);
});

test("AC15b code: the tracked files a step changed are named, new and ignored ones are not", async () => {
  const s = await setup();
  writeFiles(s.repo, { "new.txt": "uncommitted\n" });
  const code = await s.snapshot(), vm = await s.start(code);
  await bringIn(s.ctx, vm.name, code);
  assert.deepEqual(await changedInVm(s.ctx, vm.name), { changed: [], stray: [] });
  await vm.run("touch same.txt; echo x > a.log; echo report > report.txt");
  assert.deepEqual(await changedInVm(s.ctx, vm.name), { changed: [], stray: ["report.txt"] }, "written again with the same content is no change");
  await vm.run("echo x >> a.txt; echo x >> new.txt; rm 'old name.txt'; git add -A; git commit -qm x");
  assert.deepEqual((await changedInVm(s.ctx, vm.name)).changed, ["a.txt", "new.txt", "old name.txt"]);
});

test("code: a linked worktree works, a repo that lacks objects of its own says what to do", async () => {
  const s = await setup(), wt = join(s.home, "wt x");
  git(s.repo, "worktree", "add", "-q", "-b", "task", wt);
  writeFiles(wt, { "a.txt": "in the task\n" });
  const code = await snapshotCode(s.ctx, wt, { branch: "task", mainBranch: "main" }), vm = await s.start(code);
  await bringIn(s.ctx, vm.name, code);
  assert.equal(readFileSync(vm.at("a.txt"), "utf8"), "in the task\n");
  writeFileSync(join(s.repo, ".git/objects/info/alternates"), "/elsewhere\n");
  await assert.rejects(s.snapshot(), (/** @type {any} */ e) => e.code === 3 && /git repack -a -d/.test(e.message));
});

test("code: an edit in the second of git's last look is not missed", async () => {
  const s = await setup(), now = Math.floor(Date.now() / 1000), at = join(s.repo, "a.txt");
  // The same size and the same time as git knows: only the time of the index says that it must read the file.
  utimesSync(at, now, now);
  git(s.repo, "update-index", "--refresh");
  writeFileSync(at, "b\n");
  utimesSync(at, now, now);
  utimesSync(join(s.repo, ".git/index"), now, now);
  const code = await s.snapshot();
  assert.equal(code.clean, false);
  assert.equal(git(s.repo, "--git-dir", code.src, "show", `${code.state}:a.txt`), "b");
});
