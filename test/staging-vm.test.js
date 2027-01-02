// The checks without a job and --merge in microVMs (the fake msb of test/helpers/fake-msb.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { allLayers, layersOf } from "../src/vm-layers.js";
import { checkCommit } from "../src/commit-check.js";
import { commit, git } from "./helpers/git-repo.js";
import { assertClean, core, msb, starts, step, vmJob } from "./helpers/vm-job.js";
import { IGNORED } from "./helpers/staging-setup.js";

const ON = { mainBranch: "staging", releaseBranch: "main" };
/** @param {any} s @param {object} more */
const at = (s, more) => checkCommit(s.ctx(), { repo: s.repo, name: "staging", folder: "factory/staging", sha: git(s.repo, "rev-parse", "HEAD"), command: "factory staging check", ...more });

test("a commit of staging is checked in VMs from the base, with every setup, and nothing of an earlier check counts", async () => {
  const s = await vmJob({ ...core({ setup: "echo s > built.log", build: "mkdir -p built && echo b > built/x", test: "cat src/types.ts && test -e built/x" }), ...ON, releaseBranch: "main" }, { files: IGNORED });
  const first = /** @type {any} */ (await at(s, {}));
  assert.deepEqual([first.ok, first.clean, first.place, first.steps.map((/** @type {any} */ st) => [st.kind, st.layer, st.reused])], [true, true, "vm", [["setup", "base", undefined], ["build", "base", undefined], ["test", "base", undefined]]]);
  assert.match(readFileSync(first.log, "utf8"), /^a$/m, "the commit of staging, not the job's");
  const again = /** @type {any} */ (await at(s, {}));
  assert.ok(again.n === 2 && again.steps.every((/** @type {any} */ st) => !st.reused));
  assertClean(s);
  assert.equal((await allLayers(s.ctx(), s.repo)).some((l) => l.job === "staging"), false);
});

test("a release builds a base of its own at its commit; nobody else starts from it, and it goes with the release", async () => {
  const s = await vmJob({ ...core({ build: "mkdir -p built && echo b > built/x" }), ...ON }, { files: IGNORED });
  await s.check(["--full"]);
  const before = (await allLayers(s.ctx(), s.repo)).map((l) => l.name), from = msb.calls().length;
  const ctx = s.ctx(), { err } = ctx;
  /** @type {any[]} */
  const during = [];
  ctx.err = (text) => { during.push(text); err(text); };
  const r = /** @type {any} */ (await checkCommit(ctx, { repo: s.repo, name: "release-1.0.0", folder: "factory/release/1.0.0", sha: git(s.repo, "rev-parse", "HEAD"), command: "factory release 1.0.0", fresh: true,
    steps: [{ component: null, kind: "test", command: 'echo "v=$FACTORY_RELEASE_VERSION"', name: "vars", env: { FACTORY_RELEASE_VERSION: "1.0.0" } }] }));
  assert.equal(r.ok, true);
  assert.equal(starts(from)[0], "image", "from nothing, though there is a base of the same settings");
  assert.match(readFileSync(r.log, "utf8"), /^v=1\.0\.0$/m);
  assert.deepEqual((await allLayers(s.ctx(), s.repo)).map((l) => l.name).sort(), before.sort(), "its own base is gone, the others are there");
  assert.deepEqual(readdirSync(s.wt).filter((f) => f.startsWith("factory-release")), []);
  commit(s.jobWt, { "src/types.ts": "d\n" });
  const now = msb.calls().length;
  await s.check(["--merge"]);
  assert.deepEqual([...new Set(starts(now))], ["layer"]);
});

test("--merge starts from the base with every setup, and runs the touched components only", async () => {
  const two = { ...core({ build: "echo b >> built.log", test: "true" }), ...ON };
  const s = await vmJob({ ...two, components: { ...two.components, ui: { paths: ["ui/**"], test: "true" } } }, { files: IGNORED });
  await s.check();
  commit(s.jobWt, { "src/types.ts": "c\n" });
  const r = (await s.check(["--merge"])).r;
  assert.deepEqual([r.merge, r.full, r.steps.map((/** @type {any} */ st) => [st.component, st.kind, st.layer])], [true, false, [["core", "build", "base"], ["core", "test", "base"]]]);
  assert.equal(step(r, "test").byKey, undefined);
});

test("factory doctor says how much each VM copies on a disk that cannot copy without cost", async () => {
  const s = await vmJob({ ...core({}), ...ON }, { files: IGNORED });
  const hint = async () => {
    const c = s.ctx(), real = c.run;
    c.run = async (cmd, args, opts) => cmd === "stat" && args[0] === "-f" ? { code: 0, stdout: "ext2/ext3\n", stderr: "" } : real(cmd, args, opts);
    await main(["doctor"], c);
    return c.output.join("\n").split("\n").find((l) => /cannot copy a disk/.test(l)) ?? "";
  };
  assert.match(await hint(), /longer and more space$/, "no base yet");
  await s.check();
  const { file } = layersOf(s.ctx(), s.repo), state = JSON.parse(readFileSync(file, "utf8"));
  for (const i of state.items) if (i.kind === "base") i.diskKb = 46 * 1024 ** 2;
  writeFileSync(file, JSON.stringify(state));
  assert.match(await hint(), /longer and more space: the base it copies has 46 GB$/);
  const c = s.ctx(), real = c.run;
  c.run = async (cmd, args, opts) => cmd === "stat" && args[0] === "-f" ? { code: 0, stdout: "ext2/ext3\n", stderr: "" } : real(cmd, args, opts);
  c.freeDiskGb = async () => 107;
  await main(["doctor"], c);
  assert.match(c.output.join("\n"), /only 107 GB are free on the disk: checks in VMs stop below 108 /, "as a check asks for it");
});
