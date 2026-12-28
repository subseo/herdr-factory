import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { writeFiles, git } from "./helpers/git-repo.js";
import { lastJson, setManager, startedJob } from "./helpers/job-setup.js";

// Each setup leaves a marker in its cwd; "fail" exits 4 after writing to stderr.
const CONFIG = { version: 1, components: {
  core: { paths: ["src/**"], setup: "touch .prep-core", test: "true" },
  ui: { paths: ["ui/**"], setup: "touch .prep-ui", test: "true" },
  docs: { paths: ["docs/**"], test: "true" } } };

test("less-waiting AC5 prepare runs every component's setup in REPO", async () => {
  const s = await startedJob({ config: CONFIG });
  const c = s.ctx();
  assert.equal(await main(["prepare", "--json"], c), 0);
  assert.ok(existsSync(join(s.repo, ".prep-core")) && existsSync(join(s.repo, ".prep-ui")));
  const d = lastJson(c);
  assert.deepEqual([d.dir, d.prepared, d.failed], [s.repo, ["core", "ui"], []]);
  assert.equal(d.log, join(s.repo, "factory/log/prepare.log"));
  assert.match(readFileSync(d.log, "utf8"), /touch \.prep-core/);
});

test("less-waiting AC5 prepare --component ui runs only ui", async () => {
  const s = await startedJob({ config: CONFIG });
  const c = s.ctx();
  assert.equal(await main(["prepare", "--component", "ui", "--json"], c), 0);
  assert.deepEqual(lastJson(c).prepared, ["ui"]);
  assert.ok(!existsSync(join(s.repo, ".prep-core")));
});

test("less-waiting AC5 prepare <job> runs main's setup in the job worktree, never the branch's", async () => {
  const s = await startedJob({ config: CONFIG });
  const branchConfig = { ...CONFIG, components: { ...CONFIG.components, core: { ...CONFIG.components.core, setup: "touch .evil" } } };
  writeFiles(s.jobWt, { "factory/project.json": JSON.stringify(branchConfig) });
  git(s.jobWt, "commit", "-qam", "change setup");
  const c = s.ctx();
  assert.equal(await main(["prepare", "001-export", "--json"], c), 0);
  assert.ok(existsSync(join(s.jobWt, ".prep-core")));
  assert.ok(!existsSync(join(s.jobWt, ".evil")));
  assert.equal(lastJson(c).log, join(s.jobDir, "prepare.log"));
});

test("less-waiting AC5 prepare: an unknown component is exit 2, a failing setup exit 3 while the others still run", async () => {
  const s = await startedJob({ config: { ...CONFIG, components: { ...CONFIG.components,
    core: { ...CONFIG.components.core, setup: "echo no network >&2; exit 4" } } } });
  const bad = s.ctx();
  assert.equal(await main(["prepare", "--component", "nope", "--json"], bad), 2);
  assert.match(lastJson(bad).error, /unknown component nope/);
  const c = s.ctx();
  assert.equal(await main(["prepare", "--json"], c), 3);
  const d = lastJson(c);
  assert.deepEqual(d.prepared, ["ui"]);
  assert.deepEqual(d.failed.map((/** @type {{component: string, code: number}} */ f) => [f.component, f.code]), [["core", 4]]);
  assert.match(d.error, /core.*exit 4.*no network/s);
});

test("less-waiting AC5 prepare of a missing job worktree is exit 3", async () => {
  const s = await startedJob({ config: CONFIG });
  await git(s.repo, "worktree", "remove", "--force", s.jobWt);
  const c = s.ctx();
  assert.equal(await main(["prepare", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).error, /worktree/);
});

test("less-waiting AC5 prepare is for the manager", async () => {
  const s = await startedJob({ config: CONFIG });
  setManager(s.repo, "t9z");
  const c = s.ctx();
  assert.equal(await main(["prepare", "--json"], c), 3);
  assert.match(lastJson(c).error, /factory prepare is for the manager/);
  assert.ok(!existsSync(join(s.repo, ".prep-core")));
});

test("less-waiting review: prepare names an asked component without a setup", async () => {
  const s = await startedJob({ config: CONFIG });
  const c = s.ctx();
  assert.equal(await main(["prepare", "--component", "docs"], c), 0);
  assert.match(c.output.join("\n"), /^nothing to prepare: docs has no setup$/m);
});

test("less-waiting review: prepare refuses a linked job folder and writes no log through it", async () => {
  const s = await startedJob({ config: CONFIG });
  const elsewhere = mkdtempSync(join(tmpdir(), "fx-else-"));
  renameSync(s.jobDir, join(elsewhere, "moved"));
  symlinkSync(join(elsewhere, "moved"), s.jobDir);
  const c = s.ctx();
  assert.equal(await main(["prepare", "001-export", "--json"], c), 3);
  assert.ok(!existsSync(join(elsewhere, "moved", "prepare.log")));
  assert.ok(!existsSync(join(s.jobWt, ".prep-core")));
});

test("less-waiting review: prepare refuses a linked factory/log folder in REPO", async () => {
  const s = await startedJob({ config: CONFIG });
  const elsewhere = mkdtempSync(join(tmpdir(), "fx-else-"));
  rmSync(join(s.repo, "factory/log"), { recursive: true, force: true });
  symlinkSync(elsewhere, join(s.repo, "factory/log"));
  const c = s.ctx();
  assert.equal(await main(["prepare", "--json"], c), 3);
  assert.ok(!existsSync(join(elsewhere, "prepare.log")));
});

test("band: prepare --component web removes a pendingSetups entry for web; a job worktree's prepare keeps it", async () => {
  const s = await startedJob({ config: CONFIG });
  const file = join(s.repo, "factory/board.json");
  const b = JSON.parse(readFileSync(file, "utf8"));
  b.pendingSetups = [{ component: "ui", setup: "touch .prep-ui", job: "000-x", reason: "new" },
    { component: "core", setup: "touch .prep-core", job: "000-x", reason: "changed" }];
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal(await main(["prepare", "001-export", "--component", "ui"], s.ctx()), 0);
  assert.equal(s.board().pendingSetups.length, 2);
  assert.equal(await main(["prepare", "--component", "ui"], s.ctx()), 0);
  assert.deepEqual(s.board().pendingSetups.map((/** @type {{component: string}} */ p) => p.component), ["core"]);
});

test("AC12 a setup that hangs is ended at the time limit of mid, with all it started, and the others still run", { timeout: 60_000 }, async () => {
  const hangs = "echo started; sleep 300 & echo $! > pid.txt; echo $FACTORY_RUN > run.txt; wait";
  const s = await startedJob({ config: { ...CONFIG, queues: { mid: { minutes: 7 } },
    components: { ...CONFIG.components, core: { ...CONFIG.components.core, setup: hangs } } } });
  const c = s.ctx(), sh = c.sh;
  /** @type {(number|undefined)[]} */
  const limits = [];
  c.sh = (command, opts) => { limits.push(opts.timeoutMs); return sh(command, { ...opts, timeoutMs: /sleep/.test(command) ? 1000 : opts.timeoutMs }); };
  assert.equal(await main(["prepare", "001-export", "--json"], c), 3);
  assert.deepEqual(limits, [420_000, 420_000]);
  const d = lastJson(c);
  assert.deepEqual(d.prepared, ["ui"]);
  assert.match(d.error, /^prepare core failed \(stopped after 7 min\): started$/m);
  assert.throws(() => process.kill(Number(readFileSync(join(s.jobWt, "pid.txt"), "utf8")), 0), /ESRCH/);
  assert.equal(readFileSync(join(s.jobWt, "run.txt"), "utf8").trim(), join(s.jobDir, "prepare"));
});
