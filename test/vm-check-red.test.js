// factory check in microVMs when something is red, over its limit or missing, and what goes with a task.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { layersOf } from "../src/vm-layers.js";
import { commit, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, startedJob, patchJob } from "./helpers/job-setup.js";
import { VM, assertClean, core, msb, starts, step, vmJob } from "./helpers/vm-job.js";
import { E2E, PLAYWRIGHT, UI_FILES } from "./helpers/ui-specs.js";

test("AC1 a green, a red and a check over its limit leave no VM, no folder and no room", async () => {
  const s = await vmJob(core({ test: "[ ! -e src/slow.ts ] || sleep 30; [ ! -e src/red.ts ] || exit 3" }));
  await s.check();
  assertClean(s);
  commit(s.jobWt, { "src/red.ts": "r\n" });
  const red = await s.check([], 1);
  assert.deepEqual([step(red.r, "test").code, step(red.r, "test").retried], [3, true]);
  assertClean(s);
  commit(s.jobWt, { "src/slow.ts": "r\n" });
  const slow = await s.check([], 1);
  assert.equal(step(slow.r, "test").timedOut, true);
  assertClean(s);
});

test("AC10 a red step runs again in a new VM: green then is flaky, and with rerun only what failed", async () => {
  const count = `${msb.state}/runs`;
  const s = await vmJob(core({ test: `test ! -e mark.log; echo m > mark.log; echo r >> ${count}; echo one > "$FACTORY_RERUN_DIR/list"; [ $(wc -l < ${count}) -gt 1 ]`, rerun: { test: "test ! -e mark.log && grep one \"$FACTORY_RERUN_DIR/list\" && echo again" } }));
  const { r, log } = await s.check();
  assert.deepEqual([step(r, "test").flaky, step(r, "test").whole, r.flaky.length], [{ code: 1 }, false, 1]);
  assert.match(log(), /only what failed.*\n[^]*one\nagain\n/);
  assertClean(s);
});

test("AC15b a step that changes tracked files is red and says which; no layer is kept", async () => {
  const s = await vmJob(core({ gate: ["echo formatted > src/types.ts"], test: "cat src/types.ts" }));
  const { r, log } = await s.check([], 1);
  assert.deepEqual([step(r, "gate").changed, step(r, "gate").code !== 0, step(r, "test").code], [["src/types.ts"], true, 0]);
  assert.match(log(), /\[core test\]\nb\n/, "the tests see the worktree's code");
  assert.match(await s.text([], 1), /changed src\/types\.ts/);
  commit(s.jobWt, { "src/types.ts": "x\n" });
  assert.equal(step((await s.check([], 1)).r, "gate").layer, "base");
});

test("AC15b red setup or build: the tests of that component did not run, those of another did", async () => {
  const config = (/** @type {object} */ bad) => ({ ...CONFIG, vm: VM, components: { a: { paths: ["src/**"], ...bad, test: "echo never" }, b: { paths: ["src/**"], test: "echo b-ran" } } });
  for (const bad of [{ setup: "exit 4" }, { build: "exit 4" }]) {
    const s = await vmJob(config(bad)), { r, log } = await s.check([], 1);
    assert.deepEqual(r.notRun.map((/** @type {any} */ x) => [x.component, x.kind]), [["a", "test"]]);
    assert.deepEqual([r.ok, r.steps.some((/** @type {any} */ x) => x.component === "a" && x.kind === "test")], [false, false]);
    assert.ok(log().includes("b-ran") && !/^never$/m.test(log()));
    assert.match(await s.text([], 1), /not run: a test/);
    assertClean(s);
  }
});

test("AC11 screenshots of a UI test reach the reviewers' folder", async () => {
  const s = await vmJob({ ...core({ e2e: "mkdir -p results/one && echo png > results/one/a.png && ln -s /etc/passwd results/one/l.png" }), screenshots: "results/**/*.png" }, { files: { ".gitignore": "results/\n*.log\n" } });
  const { r } = await s.check();
  assert.equal(r.screenshots, 1);
  assert.equal(readFileSync(join(s.jobDir, "screenshots/one/a.png"), "utf8"), "png\n");
  assertClean(s);
});

test("AC13 without msb the check stops with what to do, and without `vm` nothing asks for it", async () => {
  const s = await vmJob(core({}));
  msb.fail("--version");
  const c = s.ctx();
  assert.equal(await main(["check", "001-export"], c), 3);
  assert.match(c.errors.join("\n"), /install/);
  msb.fail("");
  const from = msb.calls().length, plain = await startedJob();
  commit(plain.jobWt, { "src/types.ts": "b\n" });
  assert.equal(await main(["check", "001-export"], plain.ctx()), 0);
  assert.deepEqual(starts(from), []);
  assert.equal(msb.calls().length, from);
});

test("AC15c two checks whose VMs do not fit together both end", async () => {
  const s = await vmJob(core({ gate: ["sleep 0.2"], test: "sleep 0.2" }), { machine: { cores: 4, memoryGb: 8 } });
  const [a, b] = [s.ctx(), s.ctx()];
  assert.deepEqual(await Promise.all([a, b].map((c) => main(["check", "001-export", "--json"], c))), [0, 0]);
  assertClean(s);
});

test("AC16 the layers of a task go with its merge, those of a job with the job", async () => {
  const s = await vmJob(core({ gate: ["true"] }), { plan: "## Tasks\n- t1-contract | core | after: - | src/types.ts\n- t2-api | core | after: - | src/api/*\n" });
  const layers = () => msb.layers().length, start = layers();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "t\n" });
  await s.check(["--task", "t1-contract"]);
  assert.equal(layers() - start, 2);
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  assert.equal(layers() - start, 1);
  assert.equal(step((await s.check()).r, "test").reused, "check-t1-contract-1", "the task's own check counts for the job");
  commit(s.jobWt, { "src/types.ts": "job\n" });
  await s.check();
  assert.equal(layers() - start, 2);
  const { file } = layersOf(s.ctx(), s.repo), state = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(state.items.find((/** @type {any} */ i) => i.kind === "job"), { kind: "task", task: "t1-contract" });
  writeFileSync(file, JSON.stringify(state));
  assert.equal(await main(["cleanup", "--old"], s.ctx()), 0);
  assert.equal(layers() - start, 1, "one a check saved while its task was merged goes too");
  commit(s.jobWt, { "src/types.ts": "job 2\n" });
  await s.check();
  assert.equal(layers() - start, 2);
  patchJob(s, (j) => { j.stage = "merged"; });
  assert.equal(await main(["cleanup", "--old"], s.ctx()), 0);
  assert.equal(layers() - start, 1, "the base stays");
});

test("AC15b a test that writes tracked files is red too, so no merge takes its check; new files are named", async () => {
  const s = await vmJob(core({ test: "echo generated > src/types.ts; echo n > src/new.snap" }));
  const { r } = await s.check(["--full"], 1);
  assert.deepEqual([step(r, "test").changed, r.ok, r.stray.map((/** @type {any} */ x) => x.files)], [["src/types.ts"], false, [["src/new.snap"]]]);
  const text = await s.text(["--full"], 1);
  assert.match(text, /changed src\/types\.ts/);
  assert.match(text, /new files src\/new\.snap: .*commit them in the worktree/);
  assertClean(s);
});

test("a red check names the ignored files the VM did not have", async () => {
  const s = await vmJob(core({ test: "grep -q KEY .env || grep -q c src/types.ts" }), { files: { ".gitignore": "*.log\n.env\nout/\n" } });
  writeFiles(s.jobWt, { ".env": "KEY=1\n", "out/big.bin": "x\n", "run.log": "x\n" });
  assert.match(await s.text([], 1), /the VM did not have \.env: git ignores it\. .*vm\.env/);
  commit(s.jobWt, { "src/types.ts": "c\n" });
  assert.doesNotMatch(await s.text(), /did not have/);
});

test("a setup whose files git does not ignore says so and runs again, until .gitignore names them", async () => {
  const count = `${msb.state}/setups`, config = core({ setup: `echo s >> ${count}; mkdir -p gen && echo g > gen/x`, test: "cat gen/x" }), s = await vmJob(config);
  assert.match(await s.text([], 1), /new files gen\/: .*the tests did not have them . add them to \.gitignore/);
  const runs = () => readFileSync(count, "utf8").length, before = runs();
  await s.check([], 1);
  assert.ok(runs() > before, "it is not taken for done");
  commit(s.jobWt, { ".gitignore": "*.log\nbuilt/\ngen/\n" });
  assert.equal(step((await s.check()).r, "test").code, 0);
});

test("a red step on a full disk says which setting to raise", async () => {
  const s = await vmJob(core({ test: `echo 10 > ${msb.state}/df-free; exit 1` }));
  try { assert.match(await s.text([], 1), /disk full: .* \[core test\]: raise `vm\.diskGb`/); } finally { msb.free(9_000_000); }
});

test("AC15b --full runs every setup, and a check also one whose own script has changed: none is green for what it no longer makes", async () => {
  const s = await vmJob(core({ paths: ["src/**", "schema.txt"], setup: "sh src/setup.sh", test: "! grep -q broken built/client.txt" }),
    { files: { "src/setup.sh": "mkdir -p built; cp schema.txt built/client.txt\n", "schema.txt": "fine\n" } });
  assert.equal(step((await s.check()).r, "setup").reused, "the layer");
  commit(s.jobWt, { "schema.txt": "broken\n" });
  const full = (await s.check(["--full"], 1)).r;
  assert.deepEqual([step(full, "setup").reused, step(full, "setup").code, step(full, "test").code], [undefined, 0, 1]);
  commit(s.jobWt, { "schema.txt": "fine\n", "src/setup.sh": "exit 9\n" });
  assert.equal(step((await s.check([], 1)).r, "setup").code, 9);
});

test("AC4 the lockfile of every package manager the base knows starts the setup again", async () => {
  for (const lock of ["Gemfile.lock", "composer.lock"]) {
    const s = await vmJob(core({ paths: ["src/**", lock], setup: `mkdir -p built; cat *.lock > built/gems`, test: "! grep -q 2.0 built/gems" }), { files: { [lock]: "1.0\n" } });
    commit(s.jobWt, { [lock]: "2.0\n" });
    assert.equal(step((await s.check([], 1)).r, "test").code, 1, lock);
  }
});

test("AC15b --full takes no green of a check that did not run every setup", async () => {
  const s = await vmJob(core({ paths: ["src/**", "schema.txt"], setup: "mkdir -p built; cat schema* > built/client.txt", test: "! grep -q broken built/client.txt" }), { files: { "schema.txt": "fine\n" } });
  commit(s.jobWt, { "schema.txt": "broken\n" });
  assert.equal(step((await s.check()).r, "test").layer, "base");
  assert.equal(step((await s.check(["--full"], 1)).r, "test").code, 1);
  commit(s.jobWt, { "schema.txt": "fine again\n" });
  const whole = (await s.check(["--full"])).r;
  assert.equal(step((await s.check()).r, "test").reused, `check-${whole.n}`, "a smaller check takes what the whole one found");
});

test("AC15b a second --full runs every setup again while anything still runs: another component may read what it makes", async () => {
  const web = { paths: ["web/**"], test: "! grep -q broken built/client.txt" };
  const config = core({ paths: ["src/**"], setup: "mkdir -p built; cp schema.txt built/client.txt" }), all = { ...config, components: { ...config.components, web } };
  const s = await vmJob(all, { files: { "schema.txt": "fine\n", "web/a.js": "a\n" } });
  commit(s.jobWt, { "schema.txt": "broken\n" });
  const reds = (/** @type {any} */ r) => r.steps.filter((/** @type {any} */ st) => st.code !== 0).map((/** @type {any} */ st) => `${st.component} ${st.kind}`);
  assert.deepEqual(reds((await s.check(["--full"], 1)).r), ["web test"]);
  const { r } = await s.check(["--full"], 1);
  assert.deepEqual([reds(r), r.steps.find((/** @type {any} */ st) => st.component === "core" && st.kind === "test").reused], [["web test"], "check-1"]);
});

test("AC4 a setup script without a dot in its name counts too", async () => {
  const s = await vmJob(core({ setup: "sh bin/setup" }), { files: { "bin/setup": "true\n" } });
  commit(s.jobWt, { "bin/setup": "exit 9\n" });
  assert.equal(step((await s.check([], 1)).r, "setup").code, 9);
});

test("a setup whose files git does not ignore is not done after --full either", async () => {
  const s = await vmJob(core({ setup: "cp src/*.txt . 2>/dev/null || true" }));
  commit(s.jobWt, { "src/new.txt": "x\n" });
  assert.deepEqual((await s.check(["--full"])).r.stray.map((/** @type {any} */ x) => x.files), [["new.txt"]]);
  commit(s.jobWt, { "src/more.txt": "x\n" });
  assert.equal(step((await s.check()).r, "setup").reused, undefined);
});

test("AC1 a VM that msb does not remove at the end of a check keeps its room, and the next command that waits tries again", async () => {
  const s = await vmJob(core({}));
  msb.fail("^rm");
  const { c } = await s.check();
  assert.match(c.errors.join("\n"), /VM fx-\S+ could not be removed.*msb rm -f fx-/);
  const pool = () => JSON.parse(readFileSync(join(s.home, ".cache/factory/vm/pool.json"), "utf8")).holders.length;
  assert.equal(pool(), msb.vms().length);
  assert.ok(pool() > 0);
  msb.fail("");
  commit(s.jobWt, { "src/b.ts": "b\n" });
  await s.check();
  assertClean(s);
});

test("AC7 a run ends when the disk of this machine gets full: that is no red step", async () => {
  const s = await vmJob(core({ test: "touch $HOME/began; sleep 20" })), c = s.ctx();
  let free = 100;
  c.freeDiskGb = async () => free;
  c.every = (_, fn) => { const t = setInterval(() => { if (msb.vms().some((name) => existsSync(msb.file("vms", name, "fx/home/began")))) free = 4; void fn(); }, 20); return () => clearInterval(t); };
  assert.equal(await main(["check", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).error, /only 4 GB are free .*the run in the VM was ended, its output is in/);
  assertClean(s);
});

test("a run ends at half of the disk that is to stay free; one that fails on a disk that is full by then is no red step either", async () => {
  const s = await vmJob(core({ test: "[ ! -e src/fails.ts ] || { echo Input/output error; exit 1; }" }));
  mkdirSync(join(s.home, ".config/factory"), { recursive: true });
  writeFileSync(join(s.home, ".config/factory/settings.json"), JSON.stringify({ vm: { minFreeDiskGb: 40 } }));
  const ask = async (/** @type {number} */ free, /** @type {number} */ code) => {
    const c = s.ctx();
    // Enough at the start; nobody looks before the run is over.
    let hasRun = false;
    const { sh } = c;
    c.sh = async (command, opts) => {
      const r = await sh(command, opts);
      hasRun ||= command.includes("Input/output error");
      return r;
    };
    c.freeDiskGb = async () => hasRun ? free : 100;
    c.every = () => () => {};
    assert.equal(await main(["check", "001-export"], c), code, c.output.join("\n"));
    return [...c.errors, ...c.output].join("\n");
  };
  commit(s.jobWt, { "src/fails.ts": "x\n" });
  const said = await ask(19, 3), [, log] = /only 19 GB are free on this machine's disk .*failed \(exit 1\), and that may be why, its output is in (.+\.log)\. Make room/.exec(said) ?? [];
  assert.match(readFileSync(String(log), "utf8"), /Input\/output error/, said);
  assert.doesNotMatch(await ask(21, 1), /GB are free/);
});

test("count AC9 a UI step in a VM says how many tests it has, also when a later check reuses it", async () => {
  const s = await vmJob({ version: 1, vm: VM, components: { ui: { paths: ["ui/**"], e2e: E2E,
    setup: "cd ui && mkdir -p node_modules/.bin state && cp pw.cjs node_modules/.bin/playwright && chmod +x node_modules/.bin/playwright && touch state/ran" } } }, { files: { ...UI_FILES, "ui/pw.cjs": PLAYWRIGHT } });
  commit(s.jobWt, { "ui/src/a.ts": "a2\n" });
  const first = (await s.check()).r, again = (await s.check()).r;
  assert.deepEqual([first, again].map((r) => [step(r, "e2e").code, step(r, "e2e").reused, step(r, "e2e").tests]), [[0, undefined, 5], [0, "check-1", 5]]);
});
