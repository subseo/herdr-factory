import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { chmodSync, utimesSync, writeFileSync } from "node:fs";
import { main } from "../src/cli.js";
import { slotHolders, takeSlot } from "../src/slots.js";
import { CLEAN_TREE, fingerprint, treeId } from "../src/code-state.js";
import { slowLines, SLOW_STEP_SECONDS } from "../src/commands/check.js";
import { createCtx } from "../src/ctx.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson, setPicks } from "./helpers/job-setup.js";
import { AGAIN_ARGS, installPlaywright, ONLY_ARGS, PLAY_FILES, PLAY_ONLY, played } from "./helpers/playwright.js";

const SHOTS = "mkdir -p test-results/a && touch test-results/a/shot.png test-results/a/test-failed-1.png";
/** @param {Record<string, any>} [ui] */
const config = (ui = {}) => ({
  version: 1, gate: ["echo gate >> ran.txt"], screenshots: "test-results/**/*.png",
  components: {
    core: { paths: ["src/**"], setup: "echo core-setup >> ran.txt", gate: ["echo core-gate >> ran.txt"], test: "echo core-test >> ran.txt" },
    ui: { paths: ["ui/**"], test: "echo ui-test >> ran.txt", e2e: `${SHOTS} && echo ui-e2e >> ran.txt`, ...ui },
  },
});
const ran = (/** @type {string} */ dir) => readFileSync(join(dir, "ran.txt"), "utf8").trim().split("\n");

test("a ui change runs the repo gate and only the ui steps; log, result and screenshots", async () => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx({ cwd: s.jobWt });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "ui-test", "ui-e2e"]);
  const r = lastJson(c);
  assert.deepEqual([r.n, r.full, r.ok, r.components], [1, false, true, ["ui"]]);
  assert.deepEqual(r.steps.map((/** @type {any} */ x) => [x.component, x.kind, x.code, x.queue, x.waitedMs]),
    [[null, "gate", 0, "short", 0], ["ui", "test", 0, "long", 0], ["ui", "e2e", 0, "long", 0]]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8")).ok, true);
  assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"), /\$ echo ui-test >> ran\.txt  \[ui test\][\s\S]*→ exit 0/);
  assert.ok(existsSync(join(s.jobDir, "screenshots/a/shot.png")));
  assert.equal(existsSync(join(s.jobDir, "screenshots/a/test-failed-1.png")), false);
});

test("--full runs every component", async () => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "ui/app.css": "x" });
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "core-test", "ui-test", "ui-e2e"]);
});

test("a failing step: exit 1, the other steps still run", async () => {
  const s = await startedJob({ config: config({ test: "echo ui-test >> ran.txt && false" }) });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 1);
  assert.deepEqual(ran(s.jobWt), ["gate", "ui-test", "ui-test", "ui-e2e"]);
  assert.equal(lastJson(c).ok, false);
});

test("a second --full on the same commit is skipped", async () => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "ui/app.css": "x" });
  await main(["check", "001-export", "--full"], s.ctx());
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], c), 0);
  assert.match(lastJson(c).skipped, /^already checked at [0-9a-f]{7}/);
  assert.equal(ran(s.jobWt).length, 6);
});

test("--task checks the task worktree against the job branch, with its own file names", async () => {
  const s = await startedJob({ config: config() });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  const c = s.ctx({ cwd: s.taskWt("t1-contract") });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract", "--json"], c), 0);
  assert.deepEqual(ran(s.taskWt("t1-contract")), ["gate", "core-setup", "core-gate", "core-test"]);
  assert.ok(existsSync(join(s.jobDir, "check-t1-contract-1.json")));
  assert.ok(existsSync(join(s.jobDir, "check-t1-contract-1.log")));
});

test("uncommitted and untracked changes count: a fix made after a merge is checked before it is committed", async () => {
  const s = await startedJob({ config: config() });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  await main(["task", "merge", "001-export", "t1-contract"], s.ctx());
  (await import("node:fs")).writeFileSync(join(s.taskWt("t1-contract"), "src/new.ts"), "untracked");
  const c = s.ctx({ cwd: s.taskWt("t1-contract") });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract", "--json"], c), 0);
  assert.deepEqual(lastJson(c).components, ["core"]);
});

test("AC5 a file moved to another component: the check runs the steps of both", async () => {
  const s = await startedJob({ config: config(), files: { "src/auth.ts": "one\ntwo\nthree\n" } });
  mkdirSync(join(s.jobWt, "ui"), { recursive: true });
  git(s.jobWt, "mv", "src/auth.ts", "ui/auth.ts");
  git(s.jobWt, "commit", "-qm", "move");
  const c = s.ctx({ cwd: s.jobWt });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).components, ["core", "ui"]);
  assert.ok(ran(s.jobWt).includes("core-test") && ran(s.jobWt).includes("ui-test"));
});

test("nothing changed at all: every component runs instead of a green check with no tests", async () => {
  const s = await startedJob({ config: config() });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).components, ["core", "ui"]);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "core-test", "ui-test", "ui-e2e"]);
});

test("check uses the components from the checked worktree's project.json", async () => {
  const s = await startedJob({ config: { version: 1, components: { core: { paths: ["src/**"], test: "false" } } } });
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1,
    components: { core: { paths: ["src/**"], test: "echo from-worktree >> ran.txt" } } }) });
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  assert.deepEqual(ran(s.jobWt), ["from-worktree"]);
});

test("check with no steps exits 3 with a hint and writes no result", async () => {
  const s = await startedJob({ config: { version: 1, components: {} } });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).error, /nothing to run/);
  assert.equal(existsSync(join(s.jobDir, "check-1.json")), false);
});

const IGNORE = { ".gitignore": "ran.txt\ntest-results\n" };
/** @param {any} s */
const small = (s) => writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "S" }) });

test("S job: the job check reuses the task check", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  small(s);
  commit(s.jobWt, { "src/types.ts": "b" });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], s.ctx()), 0);
  const before = ran(s.jobWt);
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt), before);
  const r = lastJson(c);
  assert.equal(r.ok, true);
  assert.ok(r.steps.length > 0);
  for (const st of r.steps) assert.deepEqual([st.reused, st.code, st.seconds, st.queue, st.waitedMs], ["check-t1-contract-1", 0, 0, undefined, undefined]);
  assert.match(r.treeId, /^[0-9a-f]{64}$/);
});

test("M job: the job check after task merge reuses the task check, but setup runs in the job worktree", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], s.ctx()), 0);
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  // setup installs dependencies into its own folder: the job worktree needs its own run.
  assert.deepEqual(ran(s.jobWt), ["core-setup"]);
  const r = lastJson(c);
  assert.equal(r.ok, true);
  assert.ok(r.steps.length > 1);
  for (const st of r.steps) assert.equal(st.reused, st.kind === "setup" ? undefined : "check-t1-contract-1", `${st.component} ${st.kind}`);
});

test("a task check on uncommitted changes is not reused by the job check", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  writeFiles(s.taskWt("t1-contract"), { "src/extra.ts": "x" });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], s.ctx()), 0);
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.ok(ran(s.jobWt).includes("core-test"));
});

test("--full after an affected check runs only what is missing", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  await main(["check", "001-export"], s.ctx());
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt).slice(3), ["core-setup", "core-gate", "core-test"]);
  assert.deepEqual(lastJson(c).steps.filter((/** @type {any} */ x) => x.reused).map((/** @type {any} */ x) => `${x.component}:${x.kind}`),
    ["null:gate", "ui:test", "ui:e2e"]);
});

test("an uncommitted edit makes every step run again", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  await main(["check", "001-export"], s.ctx());
  writeFileSync(join(s.jobWt, "ui/app.css"), "edited");
  await main(["check", "001-export"], s.ctx());
  assert.deepEqual(ran(s.jobWt), ["gate", "ui-test", "ui-e2e", "gate", "ui-test", "ui-e2e"]);
});

test("a red step is never reused", async () => {
  const flag = join(tmpdir(), `fx-flag-${process.pid}-${Date.now()}`);
  const s = await startedJob({ files: IGNORE, config: config({ test: `echo ui-test >> ran.txt && test -f ${flag}` }) });
  commit(s.jobWt, { "ui/app.css": "x" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 1);
  writeFileSync(flag, "");
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "ui-test", "ui-test", "ui-e2e", "ui-test"]);
});

test("setup runs when one step of its component runs", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b" });
  const c0 = s.ctx();
  const id = await treeId(c0, s.jobWt);
  writeFileSync(join(s.jobDir, "check-9.json"), JSON.stringify({ n: 9, ok: true, dir: s.jobWt, treeId: id, shots: null,
    steps: [{ component: "core", kind: "test", command: "echo core-test >> ran.txt", code: 0, seconds: 1 },
      { component: "core", kind: "gate", command: "echo other-gate", code: 0, seconds: 1 }] }));
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "ui-test", "ui-e2e"]);
  assert.equal(lastJson(c).steps.find((/** @type {any} */ x) => x.kind === "test" && x.component === "core").reused, "check-9");
});

test("a reused e2e copies its screenshots", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  small(s);
  commit(s.jobWt, { "ui/app.css": "x" });
  await main(["check", "001-export", "--task", "t1-contract"], s.ctx());
  assert.ok(existsSync(join(s.jobDir, "screenshots/tasks/t1-contract/a/shot.png")));
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.ok(existsSync(join(s.jobDir, "screenshots/a/shot.png")));
  assert.ok(existsSync(join(s.jobDir, "screenshots/tasks/t1-contract/a/shot.png")));
  assert.equal(lastJson(c).shots, join(s.jobDir, "screenshots"));
});

test("a test that fails once is rerun and counts green", async () => {
  const s = await startedJob({ files: IGNORE, config: config({ test: "test -f once && echo ok || (touch once; false)" }) });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export"], c), 0);
  const r = JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8"));
  const st = r.steps.find((/** @type {any} */ x) => x.kind === "test");
  assert.deepEqual([st.code, st.flaky], [0, { code: 1 }]);
  assert.deepEqual(r.flaky, [st.command]);
  assert.match(c.output.join("\n"), /flaky: .* passed on rerun/);
  assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"), /# rerun after exit 1/);
});

/** Runs `fn` with CI unset in this process, so a test of CI=true holds when the suite itself runs
 *  under CI (as it does in `factory check`). @param {() => Promise<void>} fn */
async function withoutCI(fn) {
  const before = process.env.CI;
  delete process.env.CI;
  try { await fn(); } finally { if (before !== undefined) process.env.CI = before; }
}

test("every step runs with CI=true, the rerun too (AC5)", () => withoutCI(async () => {
  const s = await startedJob({ files: IGNORE, config: { ...config({ e2e: null,
    test: 'echo "test CI=$CI" >> ran.txt && test -f once || (touch once; false)' }), gate: ['echo "gate CI=$CI" >> ran.txt'] } });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx({ cwd: s.jobWt });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt), ["gate CI=true", "test CI=true", "test CI=true"]);
  assert.deepEqual(lastJson(c).flaky, ['echo "test CI=$CI" >> ran.txt && test -f once || (touch once; false)']);
}));

test("--task steps run with CI=true too (AC5)", () => withoutCI(async () => {
  const s = await startedJob({ config: { ...config(), gate: ['echo "gate CI=$CI" >> ran.txt'] } });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  const c = s.ctx({ cwd: s.taskWt("t1-contract") });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract", "--json"], c), 0);
  assert.equal(ran(s.taskWt("t1-contract"))[0], "gate CI=true");
}));

test("ctx.sh adds env on top of the inherited environment (AC6)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "fx-sh-"));
  const sh = createCtx().sh;
  assert.equal((await sh('echo "$CI|$HOME"', { cwd, env: { CI: "true" } })).stdout, `true|${process.env.HOME}\n`);
  assert.equal((await sh('echo "$HOME"', { cwd, env: { HOME: "/x" } })).stdout, "/x\n");
  assert.equal((await sh('echo "$HOME"', { cwd })).stdout, `${process.env.HOME}\n`);
});

test("a test that fails twice stays red", async () => {
  const s = await startedJob({ files: IGNORE, config: config({ test: "false" }) });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 1);
  const st = lastJson(c).steps.find((/** @type {any} */ x) => x.kind === "test");
  assert.deepEqual([st.code, st.retried, st.flaky], [1, true, undefined]);
});

test("gate and setup failures are not rerun", async () => {
  const s = await startedJob({ files: IGNORE, config: { ...config(), gate: ["echo g >> ran.txt && false"] } });
  commit(s.jobWt, { "ui/app.css": "x" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 1);
  assert.deepEqual(ran(s.jobWt).filter((l) => l === "g"), ["g"]);
});

const FAST = { HC_TERMINAL_ID: "t2y" };

/** No test may hang: on time out its `after` still frees the slots its check waits for. */
const LIMIT = { timeout: 60_000 };
const slotsOf = (/** @type {string} */ home) => join(home, ".cache/factory/slots");

/**
 * A check that runs beside the test. `until` waits for a condition, `says` for a line on stderr; both fail when the
 * check ends before. `ctx`: a prepared one instead of a new one with `over`.
 * @param {any} s @param {string[]} [args] @param {Record<string, any>} [over]
 */
function start(s, args = [], { ctx, ...over } = {}) {
  const c = ctx ?? s.ctx({ env: FAST, ...over });
  let ended = false;
  /** @type {Promise<number>} */
  const done = main(["check", "001-export", ...args, "--json"], c).finally(() => { ended = true; });
  const until = async (/** @type {string} */ what, /** @type {() => unknown} */ cond) => {
    while (!cond()) {
      if (ended) throw new Error(`the check ended before ${what}: ${c.output.concat(c.errors).join("\n")}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const says = (/** @type {RegExp} */ line) => until(`it said ${line}`, () => c.errors.some((/** @type {string} */ e) => line.test(e)));
  return { c, done, until, says };
}

/** Holds `n` slots of a pool until `release`, at the latest until the test ends: no waiting check outlives it.
 *  @param {import("node:test").TestContext} t @param {any} s @param {string} pool @param {number} n */
async function hold(t, s, pool, n) {
  /** @type {(() => Promise<void>)[]} */
  const held = [];
  for (let i = 0; i < n; i++) held.push((await takeSlot(s.home, pool, n, { job: `09${i}-busy` })).release);
  const release = async () => { await Promise.all(held.map((r) => r())); };
  t.after(release);
  return { release, one: held[0] };
}

/** The entry of the one waiter in a pool's line. @param {any} s @param {string} pool */
function waitEntry(s, pool) {
  const waits = join(slotsOf(s.home), pool, ".wait");
  const names = readdirSync(waits).filter((f) => /^[0-9a-f]/.test(f));
  assert.equal(names.length, 1, names.join(", "));
  return JSON.parse(readFileSync(join(waits, names[0]), "utf8"));
}

/** A holder no `takeSlot` of this process made. Gone with `free`, at the latest when the test ends.
 *  @param {import("node:test").TestContext} t @param {any} s @param {string} slot e.g. "check/0" @param {object} owner */
function foreignHolder(t, s, slot, owner) {
  const dir = join(slotsOf(s.home), slot);
  writeFiles(dir, { "owner.json": JSON.stringify(owner) });
  const free = () => { rmSync(dir, { recursive: true, force: true }); };
  t.after(free);
  return { free };
}

test("a check waits while all slots are held", LIMIT, async (t) => {
  const s = await startedJob({ config: { ...config({ e2e: null }), maxChecks: 1 } });
  commit(s.jobWt, { "ui/app.css": "x" });
  const held = await takeSlot(s.home, "check", 1, { job: "051-x", task: "t4", project: "/somewhere/demo-vault" });
  t.after(held.release);
  const first = start(s);
  await first.says(/^waiting for a long slot \(busy: demo-vault 051-x\/t4\)$/);
  const second = start(s);
  await second.says(/^waiting for a long slot/);
  // A line per step and cause, not per poll.
  const polls = first.c.slept.length;
  await first.until("it asked again", () => first.c.slept.length > polls + 2);
  assert.equal(first.c.errors.length, 1, first.c.errors.join("\n"));
  await held.release();
  assert.deepEqual([await first.done, await second.done], [0, 0]);
  const r = lastJson(first.c);
  assert.deepEqual([r.n, lastJson(second.c).n], [1, 2], "the number is picked at the start");
  assert.ok(r.waitedMs > 0, `waitedMs ${r.waitedMs}`);
  assert.deepEqual(r.steps.map((/** @type {any} */ x) => [x.kind, x.queue, x.waitedMs]), [["gate", "short", 0], ["test", "long", r.waitedMs]]);
  const log = readFileSync(join(s.jobDir, "check-1.log"), "utf8");
  assert.match(log, /\n# short slot 0 taken\n\n\$ echo gate/);
  assert.match(log, /\n# long slot 0 taken after \d+ ms\n\n# temp: .*\n\n\$ echo ui-test/);
});

test("with both long slots held the gates run at once, only the test waits (AC 2)", LIMIT, async (t) => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "src/types.ts": "b" });
  const held = await hold(t, s, "check", 2);
  const check = start(s);
  await check.says(/^waiting for a long slot \(busy: 090-busy, 091-busy\)$/);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate"]);
  await held.release();
  assert.equal(await check.done, 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "core-test"]);
});

test("the repo gate waits for a short slot, not for a long one", LIMIT, async (t) => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "README.md": "x" });
  await hold(t, s, "check", 2);
  const gate = start(s);
  assert.equal(await gate.done, 0);
  assert.deepEqual([lastJson(gate.c).waitedMs, gate.c.errors], [0, []]);
  const short = await hold(t, s, "check-short", 4);
  commit(s.jobWt, { "README.md": "y" });
  const again = start(s);
  await again.says(/^waiting for a short slot/);
  assert.deepEqual(ran(s.jobWt), ["gate"]);
  await short.one();
  assert.equal(await again.done, 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "gate"]);
  assert.ok(lastJson(again.c).waitedMs > 0);
});

test("a check holds one slot while a step runs, in that step's queue, and none for setup (AC 3)", async () => {
  const s = await startedJob({ config: { ...config(), components: { core: { paths: ["src/**"], queue: { e2e: "mid" } } } } });
  const slots = (/** @type {string} */ step) =>
    `echo "${step}: $(cd ${slotsOf(s.home)} && grep -Ho '"job":"[^"]*"' check*/[0-9]*/owner.json | tr '\\n' ' ')" >> ran.txt`;
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1, gate: [slots("repo gate")],
    components: { core: { paths: ["src/**"], setup: slots("setup"), gate: [slots("gate")], test: slots("test"), e2e: slots("e2e") } } }) });
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 0);
  const mine = '/0/owner.json:"job":"001-export"';
  assert.deepEqual(ran(s.jobWt).map((l) => l.trim()), [`repo gate: check-short${mine}`, "setup:", `gate: check-short${mine}`, `test: check${mine}`, `e2e: check-mid${mine}`]);
  for (const pool of ["check", "check-mid", "check-short"]) assert.deepEqual(await slotHolders(s.home, pool), []);
});

test("a step's slot says which step of which run it is for, and every step knows its run, setup too", async () => {
  const s = await startedJob({ config: config() });
  const seen = join(s.home, "owner.json"), runs = join(s.home, "runs");
  const TEST = `cp ${slotsOf(s.home)}/check/0/owner.json ${seen}; echo "$FACTORY_RUN" >> ${runs}`;
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1,
    components: { core: { paths: ["src/**"], setup: `echo "$FACTORY_RUN" >> ${runs}`, test: TEST, rerun: { test: "true" } } } }) });
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 0);
  const owner = JSON.parse(readFileSync(seen, "utf8"));
  assert.deepEqual(owner.work, { run: join(s.jobDir, "check-1"), step: { component: "core", kind: "test", command: TEST }, minutes: 30 });
  assert.equal(owner.runSince, owner.since);
  assert.deepEqual(readFileSync(runs, "utf8").trim().split("\n"), [join(s.jobDir, "check-1"), join(s.jobDir, "check-1")]);
});

test("a step that runs twice: the start of its run in the slot is that of the second one, the slot is held since the first", async () => {
  const s = await startedJob({ config: config() });
  const seen = join(s.home, "seen");
  mkdirSync(seen);
  // Red the first time: then there is no copy yet.
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1, components: { core: { paths: ["src/**"],
    test: `n=$(ls ${seen} | wc -l); cp ${slotsOf(s.home)}/check/0/owner.json ${seen}/$n.json; [ $n -gt 0 ]` } } }) });
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 0);
  assert.deepEqual(readdirSync(seen).sort(), ["0.json", "1.json"]);
  const [first, second] = [0, 1].map((n) => JSON.parse(readFileSync(join(seen, `${n}.json`), "utf8")));
  assert.equal(first.runSince, first.since);
  assert.ok(second.runSince > first.runSince, `${second.runSince}, first ${first.runSince}`);
  assert.deepEqual({ ...second, runSince: first.runSince }, first);
  assert.deepEqual(await slotHolders(s.home, "check"), []);
});

test("the check that started first goes first at its third step, also when the other one waits longer for the slot (AC 4)", LIMIT, async (t) => {
  const s = await startedJob({ config: { version: 1, queues: { long: { slots: 1 } }, components: {} }, files: { ".gitignore": "block\ngo\n" } });
  const order = join(s.home, "order");
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1, components: { core: { paths: ["src/**"],
    gate: ["true", "[ ! -e block ] || while [ ! -e go ]; do sleep 0.02; done"], test: `basename "$PWD" >> ${order}` } } }) });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  writeFileSync(join(s.jobWt, "block"), "");
  t.after(() => { writeFileSync(join(s.jobWt, "go"), ""); });
  const held = await hold(t, s, "check", 1);
  const first = start(s);
  await first.until("its log", () => existsSync(join(s.jobDir, "check-1.log")));
  const second = start(s, ["--task", "t1-contract"]);
  await second.says(/^waiting for a long slot/);
  writeFileSync(join(s.jobWt, "go"), "");
  await first.says(/^waiting for a long slot/);
  await held.release();
  assert.deepEqual([await first.done, await second.done], [0, 0]);
  assert.deepEqual(readFileSync(order, "utf8").trim().split("\n"), ["factory-001-export", "factory-001-export-t1-contract"]);
});

test("every step waits with the start of the check and with what its steps waited before", LIMIT, async (t) => {
  const s = await startedJob({ config: config({ e2e: null }), files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  const short = await hold(t, s, "check-short", 4), long = await hold(t, s, "check", 2);
  const check = start(s);
  await check.says(/^waiting for a short slot/);
  const one = waitEntry(s, "check-short");
  await short.release();
  await check.says(/^waiting for a long slot/);
  const two = waitEntry(s, "check");
  await long.release();
  assert.equal(await check.done, 0);
  const r = lastJson(check.c);
  const [gate, ui] = r.steps.map((/** @type {any} */ x) => x.waitedMs);
  assert.ok(gate > 0 && ui > 0, `${gate}, ${ui}`);
  assert.deepEqual([one.waited, two.waited, two.since, r.waitedMs], [0, gate, one.since, gate + ui]);
});

test("a check of an older CLI counts as a holder of a long slot (AC 5)", LIMIT, async (t) => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "ui/app.css": "x" });
  const old = [0, 1].map((i) => foreignHolder(t, s, `check/${i}`, { pid: process.pid, job: `08${i}-old`, since: "2026-12-10T11:00:00.000Z" }));
  const check = start(s);
  await check.says(/^waiting for a long slot \(busy: 080-old, 081-old\)$/);
  old[1].free();
  assert.equal(await check.done, 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "ui-test", "ui-e2e"]);
});

test("queue, slots, time limit and free memory come from REPO's project.json, not from the worktree's (AC 6)", LIMIT, async (t) => {
  const s = await startedJob({ config: { ...config({ e2e: null }), queues: { long: { minutes: 7 } }, minFreeGb: 0 }, files: IGNORE });
  const changed = { ...config({ e2e: null, queue: { test: "mid" } }), minFreeGb: 8,
    queues: { mid: { slots: 1, minutes: 5 }, long: { slots: 9, minutes: 3 } } };
  commit(s.jobWt, { "factory/project.json": JSON.stringify(changed) });
  commit(s.jobWt, { "ui/app.css": "x" });
  // Another process that runs a mid step, and little memory: only minFreeGb decides whether a check waits for it.
  const other = foreignHolder(t, s, "check-mid/1", { pid: process.ppid, job: "002-other", task: null, project: "/p", since: "2026-12-10T11:00:00.000Z" });
  /** A check that notes the time limit its ui test gets, in minutes. */
  const startLimited = () => {
    const c = s.ctx({ env: FAST, freeGb: 5 });
    /** @type {number[]} */
    const minutes = [];
    const sh = c.sh;
    c.sh = (command, opts) => {
      if (/ui-test/.test(command)) minutes.push(Number(opts.timeoutMs) / 60_000);
      return sh(command, opts);
    };
    return { ...start(s, [], { ctx: c }), minutes };
  };
  /** @param {ReturnType<typeof startLimited>} check */
  const uiQueue = (check) => lastJson(check.c).steps.find((/** @type {any} */ x) => x.component === "ui" && x.kind === "test").queue;
  const long = await hold(t, s, "check", 2);
  const mid = await hold(t, s, "check-mid", 1);
  const inBranch = startLimited();
  await inBranch.says(/^waiting for a long slot/);
  await long.release();
  assert.equal(await inBranch.done, 0);
  assert.deepEqual([uiQueue(inBranch), inBranch.minutes, inBranch.c.errors.length], ["long", [7], 1]);
  writeFiles(s.repo, { "factory/project.json": JSON.stringify(changed) });
  commit(s.jobWt, { "ui/app.css": "y" });
  const inRepo = startLimited();
  await inRepo.says(/^waiting for a mid slot \(busy: 090-busy, p 002-other\)$/);
  assert.equal(inRepo.c.errors.length, 1);
  await mid.release();
  await inRepo.says(/^waiting for free memory \(5 GB of 8 GB\)$/);
  other.free();
  assert.equal(await inRepo.done, 0);
  assert.deepEqual([uiQueue(inRepo), inRepo.minutes], ["mid", [5]]);
});

test("every step has the time limit of its queue; one over it is red, does not run again, and the next step runs (AC 7)", async () => {
  const s = await startedJob({ config: config({ test: "echo ui-test >> ran.txt; sleep 60" }) });
  const c = s.ctx({ env: FAST });
  /** @type {Record<string, number|undefined>} */
  const limits = {};
  const sh = c.sh;
  c.sh = (command, opts) => {
    limits[/** @type {string[]} */ (/(core-\w+|ui-\w+|gate)/.exec(command))[0]] = opts.timeoutMs;
    return sh(command, { ...opts, timeoutMs: /sleep 60/.test(command) ? 1000 : opts.timeoutMs });
  };
  assert.equal(await main(["check", "001-export", "--full"], c), 1);
  const min = 60_000;
  assert.deepEqual(limits, { gate: 10 * min, "core-setup": 20 * min, "core-gate": 10 * min, "core-test": 30 * min, "ui-test": 30 * min, "ui-e2e": 30 * min });
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "core-test", "ui-test", "ui-e2e"]);
  const r = JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8"));
  const st = r.steps.find((/** @type {any} */ x) => x.component === "ui" && x.kind === "test");
  assert.deepEqual([r.ok, st.code, st.timedOut, st.retried, st.runs], [false, 124, true, undefined, undefined]);
  assert.deepEqual(r.steps.filter((/** @type {any} */ x) => x.timedOut).length, 1);
  const text = c.output.join("\n");
  assert.match(text, /^ {2}time limit: echo ui-test >> ran\.txt; sleep 60 \[ui test\] stopped after 30 min: find out what hangs, do not just run it again$/m);
  assert.doesNotMatch(text, /failed:/);
});

test("a rerun has the full time limit again; one over it is retried and timed out", async () => {
  const s = await startedJob({ config: { ...config({ test: "echo ui-test >> ran.txt; [ ! -e once ] || sleep 60; touch once; false" }),
    queues: { long: { minutes: 1 } } } });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx({ env: FAST });
  /** @type {(number|undefined)[]} */
  const limits = [];
  const sh = c.sh;
  c.sh = (command, opts) => {
    if (!/sleep 60/.test(command)) return sh(command, opts);
    limits.push(opts.timeoutMs);
    return sh(command, { ...opts, timeoutMs: limits.length === 2 ? 1000 : opts.timeoutMs });
  };
  assert.equal(await main(["check", "001-export"], c), 1);
  assert.deepEqual(limits, [60_000, 60_000]);
  const st = JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8")).steps.find((/** @type {any} */ x) => x.kind === "test");
  assert.deepEqual([st.code, st.retried, st.timedOut, st.flaky, st.runs.length, st.firstCode], [124, true, true, undefined, 2, 1]);
  assert.match(c.output.join("\n"), /time limit: .* \[ui test\] stopped after 1 min: find out what hangs, do not just run it again \(the first run failed with exit 1\)$/m);
  assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"), /→ exit 1 \([\d.]+s\)\n\n# rerun after exit 1\n→ time limit, exit 124 \([\d.]+s\)\n/);
});

test("little free memory: a long step waits while a mid one runs elsewhere, a short one does not (AC 11)", LIMIT, async (t) => {
  const s = await startedJob({ config: config({ e2e: null }) });
  commit(s.jobWt, { "ui/app.css": "x" });
  // Another process that runs: a slot of this one does not count.
  const other = foreignHolder(t, s, "check-mid/0", { pid: process.ppid, job: "002-other", task: null, project: "/p", since: "2026-12-10T11:00:00.000Z" });
  const check = start(s, [], { freeGb: 5 });
  await check.says(/^waiting for free memory \(5 GB of 8 GB\)$/);
  assert.deepEqual(ran(s.jobWt), ["gate"]);
  // The next one waits for it: there is no holder to name.
  const behind = start(s, [], { freeGb: 5 });
  await behind.says(/^waiting for a long slot$/);
  const polls = check.c.slept.length;
  await check.until("it asked again", () => check.c.slept.length > polls + 2);
  assert.equal(check.c.errors.length, 1, check.c.errors.join("\n"));
  other.free();
  assert.deepEqual([await check.done, await behind.done], [0, 0]);
  assert.ok(lastJson(check.c).waitedMs > 0);
});

test("REPO's project.json cannot be read: a warning, and the default queues", async () => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "ui/app.css": "x" });
  writeFiles(s.repo, { "factory/project.json": "{" });
  const c = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.equal(c.errors.length, 1, c.errors.join("\n"));
  assert.match(c.errors[0], /^factory\/project\.json in the main checkout cannot be read \(.*not valid JSON.*\): this check uses the default queues$/);
  assert.deepEqual(lastJson(c).steps.map((/** @type {any} */ x) => x.queue), ["short", "long", "long"]);
});

test("a slot that cannot be given back does not make the check an error", { skip: process.getuid?.() === 0 && "chmod does not stop root" }, async (t) => {
  const s = await startedJob({ config: config() });
  const pool = join(slotsOf(s.home), "check-short");
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1, components: { core: { paths: ["src/**"], gate: [`chmod 500 ${pool}`], test: "true" } } }) });
  t.after(() => { chmodSync(pool, 0o700); });
  const c = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).steps.length, 2);
  assert.equal((await slotHolders(s.home, "check-short")).length, 1, "it was not given back");
  assert.equal(c.slept.length, 2, "three tries");
  assert.equal(c.errors.length, 1, c.errors.join("\n"));
  assert.match(c.errors[0], /^the short slot could not be given back \(EACCES: .*\): it stays taken until this command ends$/);
});

test("a slot that can be given back at the second try is free again, without a word", { skip: process.getuid?.() === 0 && "chmod does not stop root" }, async (t) => {
  const s = await startedJob({ config: config() });
  const pool = join(slotsOf(s.home), "check-short");
  commit(s.jobWt, { "factory/project.json": JSON.stringify({ version: 1, components: { core: { paths: ["src/**"], gate: [`chmod 500 ${pool}`] } } }) });
  const c = s.ctx({ env: FAST });
  const open = () => { chmodSync(pool, 0o700); };
  t.after(open);
  c.sleep = async () => { open(); };
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual([await slotHolders(s.home, "check-short"), c.errors], [[], []]);
});

test("a waiting check registers its job's rank", LIMIT, async (t) => {
  const s = await startedJob({ config: { ...config(), maxChecks: 1 } });
  const night = { run: "n", cap: null, titles: [], decide: false, jobs: ["001-export"], started: "2026-12-10T10:00:00Z", until: null, ended: null, why: null,
    autoBefore: { on: false, left: null }, linesBefore: [], accepted: null, decisions: [], reported: false };
  const cases = /** @type {const} */ ([[{ stage: "merging" }, night, 1], [{ stage: "build" }, night, 2], [{ stage: "build", fill: true, night: "n" }, night, 3],
    [{ stage: "build", fill: true, night: "n" }, { ...night, ended: "2026-12-10T11:00:00Z" }, 2]]);
  for (const [i, [fields, n, rank]] of cases.entries()) {
    const b = s.board();
    Object.assign(b.jobs[0], { fill: undefined, night: undefined }, fields);
    b.night = n;
    writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
    commit(s.jobWt, { "ui/app.css": `x${i}` });
    const held = await hold(t, s, "check", 1);
    const check = start(s);
    await check.says(/^waiting for a long slot/);
    assert.equal(waitEntry(s, "check").rank, rank, JSON.stringify(fields));
    await held.release();
    assert.equal(await check.done, 0);
  }
});

test("two checks of one job at the same time get two numbers and two logs", LIMIT, async (t) => {
  const s = await startedJob({ config: { ...config(), maxChecks: 1, gate: ["echo gate >> ran.txt; while [ -e hold ]; do sleep 0.02; done"] },
    files: { ".gitignore": "ran.txt\nhold\n" } });
  commit(s.jobWt, { "README.md": "x" });
  writeFileSync(join(s.jobWt, "hold"), "");
  // Also when the test fails: the gate commands wait for it.
  const letGo = () => rmSync(join(s.jobWt, "hold"), { force: true });
  t.after(letGo);
  const full = start(s, ["--full"]);
  await full.until("it had its log", () => existsSync(join(s.jobDir, "check-1.log")));
  const gate = start(s);
  await gate.until("it waited or its gate ran too", () => gate.c.errors.length || (existsSync(join(s.jobWt, "ran.txt")) && ran(s.jobWt).length === 2));
  letGo();
  await Promise.all([full.done, gate.done]);
  assert.deepEqual([lastJson(full.c).n, lastJson(gate.c).n], [1, 2]);
  assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"), /^# factory check 001-export --full at/);
  assert.match(readFileSync(join(s.jobDir, "check-2.log"), "utf8"), /^# factory check 001-export at/);
});

test("a check with every step reused takes no slot", async () => {
  const s = await startedJob({ config: { ...config(), maxChecks: 1 }, files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 0);
  const held = await takeSlot(s.home, "check", 1, { job: "002-other" });
  try {
    const c = s.ctx({ env: FAST });
    assert.equal(await main(["check", "001-export", "--json"], c), 0);
    assert.equal(lastJson(c).waitedMs, 0);
    assert.ok(lastJson(c).steps.every((/** @type {any} */ x) => x.reused));
  } finally { await held.release(); }
});

test("only setup to run: no slot", async () => {
  const s = await startedJob({ config: { ...config(), maxChecks: 2 }, files: IGNORE });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  assert.equal(await main(["check", "001-export", "--task", "t1-contract"], s.ctx()), 0);
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  // Both slots held by live checks of another project: the job check only has to install.
  for (const i of [0, 1]) {
    mkdirSync(join(s.home, ".cache/factory/slots/check", String(i)), { recursive: true });
    writeFileSync(join(s.home, ".cache/factory/slots/check", String(i), "owner.json"),
      JSON.stringify({ pid: process.pid, job: `00${i}-busy`, task: null, project: "/elsewhere/other", since: new Date().toISOString() }));
  }
  const c = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt), ["core-setup"]);
  assert.equal(lastJson(c).waitedMs, 0);
  assert.deepEqual(c.errors, []);
});

test("only ignored files changed: only the repo gate runs", async () => {
  const s = await startedJob({ config: config() });
  commit(s.jobWt, { "README.md": "x" });
  const c = s.ctx({ cwd: s.jobWt });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt), ["gate"]);
  const r = lastJson(c);
  assert.deepEqual([r.components, r.ok], [[], true]);
});

test("only ignored files changed and no repo gate: green with no steps", async () => {
  const s = await startedJob({ config: { ...config(), gate: [] } });
  commit(s.jobWt, { "README.md": "x" });
  const c = s.ctx({ cwd: s.jobWt });
  assert.equal(await main(["check", "001-export"], c), 0);
  assert.match(c.output.join("\n"), /only ignored files changed: nothing to run/);
  const saved = JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8"));
  assert.deepEqual([saved.ok, saved.steps, saved.components], [true, [], []]);
});

/** Checks once after committing core and ui files, then again after `second` is committed; returns the second result. */
/** @param {Record<string, string>} second @param {string[]} [flags] */
async function twoChecks(second, flags = []) {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b", "ui/app.css": "x" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  commit(s.jobWt, second);
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", ...flags, "--json"], c), 0);
  return { s, r: lastJson(c) };
}

test("an affected check reuses a component whose files did not change", async () => {
  const { s, r } = await twoChecks({ "ui/app.css": "y" });
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "core-test", "ui-test", "ui-e2e", "gate", "ui-test", "ui-e2e"]);
  assert.deepEqual(r.steps.map((/** @type {any} */ x) => [x.component, x.kind, x.reused ?? null]),
    [[null, "gate", null], ["core", "setup", "check-1"], ["core", "gate", "check-1"], ["core", "test", "check-1"],
      ["ui", "test", null], ["ui", "e2e", null]]);
  assert.match(r.componentKeys.core, /^[0-9a-f]{64}$/);
});

test("a changed file in no component runs every component again", async () => {
  const { s } = await twoChecks({ "other.txt": "o" });
  const second = ran(s.jobWt).slice(6);
  assert.ok(second.includes("core-test") && second.includes("ui-test"), second.join(","));
});

test("--full reuses only the same tree", async () => {
  const { s } = await twoChecks({ "ui/app.css": "y" }, ["--full"]);
  assert.deepEqual(ran(s.jobWt).filter((l) => l === "core-test"), ["core-test", "core-test"]);
});

test("checks from 0.6.0 without componentKeys give no component reuse", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  writeFileSync(join(s.jobDir, "check-9.json"), JSON.stringify({ n: 9, ok: true, dir: s.jobWt, treeId: "x", shots: null,
    steps: [{ component: "core", kind: "test", command: "echo core-test >> ran.txt", code: 0, seconds: 1 }] }));
  commit(s.jobWt, { "src/types.ts": "b" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.ok(ran(s.jobWt).includes("core-test"));
});

test("--full never counts a step that was only reused by component key, also when reused again by tree", async () => {
  // ui's test reads core's file: ui depends on core without ui's key knowing it.
  const s = await startedJob({ config: config({ test: "grep -q good src/types.ts" }), files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "good", "ui/app.css": "x" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  commit(s.jobWt, { "src/types.ts": "bad" });
  const c2 = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c2), 0);
  const uiTest = (/** @type {any} */ r) => r.steps.find((/** @type {any} */ x) => x.component === "ui" && x.kind === "test");
  assert.deepEqual([uiTest(lastJson(c2)).reused, uiTest(lastJson(c2)).byKey], ["check-1", true]);
  // Same tree: reused by treeId from a step that came in by key stays "by key".
  const c3 = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c3), 0);
  assert.equal(uiTest(lastJson(c3)).byKey, true);
  const full = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], full), 1);
  const st = uiTest(lastJson(full));
  assert.deepEqual([st.reused, st.byKey, st.code], [undefined, undefined, 1]);
});

test("a step that ran on this tree wins over one reused by key", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b", "ui/app.css": "x" });
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  commit(s.jobWt, { "src/types.ts": "c" });
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  for (const st of lastJson(c).steps) assert.deepEqual([st.reused, st.byKey], ["check-2", undefined], `${st.component} ${st.kind}`);
});

test("--full computes the component keys only for its results: none before the first step", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx();
  const count = () => c.calls.filter((x) => x.cmd === "git" && x.args[0] === "ls-tree").length;
  /** @type {number[]} */
  const before = [];
  const sh = c.sh;
  c.sh = (command, opts) => { before.push(count()); return sh(command, opts); };
  assert.equal(await main(["check", "001-export", "--full", "--json"], c), 0);
  // Once per step for the partial file, once for the final result.
  assert.deepEqual([before, count()], [[0, 1, 2, 3, 4, 5], 7]);
  assert.match(lastJson(c).componentKeys.core, /^[0-9a-f]{64}$/);
});

test("setup is reused only from a check in the same folder", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b" });
  const id = await treeId(s.ctx(), s.jobWt);
  writeFileSync(join(s.jobDir, "check-9.json"), JSON.stringify({ n: 9, ok: true, dir: "/elsewhere", treeId: id, shots: null,
    steps: ["setup", "gate", "test"].map((kind) => ({ component: "core", kind, command: `echo core-${kind} >> ran.txt`, code: 0, seconds: 1 })) }));
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup"]);
});

test("an untracked file git cannot read: the check still runs and writes its result", { skip: process.getuid?.() === 0 && "root reads every file" }, async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b" });
  writeFileSync(join(s.jobWt, "src/secret.txt"), "s");
  chmodSync(join(s.jobWt, "src/secret.txt"), 0o000);
  try {
    assert.equal(await main(["check", "001-export"], s.ctx()), 0);
    assert.ok(existsSync(join(s.jobDir, "check-1.json")));
    assert.ok(ran(s.jobWt).includes("core-test"));
  } finally { chmodSync(join(s.jobWt, "src/secret.txt"), 0o644); }
});

test("a check records the untracked files its steps leave; the next check counts them as output, not changes", async () => {
  const config = { version: 1, components: { core: { paths: ["src/**"], test: "echo ok > test-out.txt" } } };
  const s = await startedJob({ config });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await main(["check", "001-export"], s.ctx());
  const first = JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8"));
  assert.equal(first.clean, true);
  assert.deepEqual(first.left, ["test-out.txt"]);
  await main(["check", "001-export", "--full"], s.ctx());
  const second = JSON.parse(readFileSync(join(s.jobDir, "check-2.json"), "utf8"));
  assert.equal(second.clean, true);
  assert.deepEqual(second.left, []);
  writeFileSync(join(s.jobWt, "src/new.ts"), "not committed\n");
  await main(["check", "001-export", "--full"], s.ctx());
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "check-3.json"), "utf8")).clean, false);
});

test("the files a task check left count only in that task's worktree", async () => {
  const config = { version: 1, components: { core: { paths: ["src/**"], test: "echo ok > test-out.txt" } } };
  const s = await startedJob({ config });
  writeFileSync(join(s.jobDir, "check-t9-1.json"), JSON.stringify({ n: 1, dir: "/elsewhere", left: ["test-out.txt"] }));
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFileSync(join(s.jobWt, "test-out.txt"), "from before\n");
  await main(["check", "001-export", "--full"], s.ctx());
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8")).clean, false);
});

test("a file that was there before the check and that its steps write again is recorded as left; an untouched one is not", async () => {
  const config = { version: 1, components: { core: { paths: ["src/**"], test: "echo ok > test-out.txt" } } };
  const s = await startedJob({ config });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFileSync(join(s.jobWt, "test-out.txt"), "from a manual npm test\n");
  writeFileSync(join(s.jobWt, "notes.txt"), "the developer's file\n");
  const old = new Date(Date.now() - 60_000);
  for (const f of ["test-out.txt", "notes.txt"]) utimesSync(join(s.jobWt, f), old, old);
  await main(["check", "001-export"], s.ctx());
  assert.deepEqual(JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8")).left, ["test-out.txt"]);
});

test("a retried step stores both runs", async () => {
  const s = await startedJob({ files: IGNORE, config: config({ test: "sleep 0.2; false" }) });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 1);
  const st = lastJson(c).steps.find((/** @type {any} */ x) => x.kind === "test");
  assert.equal(st.runs.length, 2);
  assert.equal(st.retried, true);
  assert.equal("firstCode" in st, false, "only for a rerun over the time limit");
  assert.ok(Math.abs(st.seconds - (st.runs[0] + st.runs[1])) < 0.1 + 1e-9);
  assert.ok(st.runs[0] >= 0.2 && st.runs[1] >= 0.2);
});

test("a flaky step stores both runs and the first exit code", async () => {
  const s = await startedJob({ files: IGNORE, config: config({ test: "sleep 0.2; test -f once || (touch once; false)" }) });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  const st = lastJson(c).steps.find((/** @type {any} */ x) => x.kind === "test");
  assert.equal(st.runs.length, 2);
  assert.deepEqual(st.flaky, { code: 1 });
  assert.ok(Math.abs(st.seconds - (st.runs[0] + st.runs[1])) < 0.1 + 1e-9);
});

test("a full check copies screenshots only for a component the job changed", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], c), 0);
  assert.ok(lastJson(c).steps.some((/** @type {any} */ x) => x.kind === "e2e" && !x.reused));
  assert.equal(existsSync(join(s.jobDir, "screenshots/a/shot.png")), false);
  assert.equal(lastJson(c).screenshots, 0);
});

test("check names slow steps and points at Fast checks", () => {
  const lines = slowLines([
    { component: "core", kind: "test", command: "cargo test", seconds: SLOW_STEP_SECONDS + 1, code: 0 },
    { component: "ui", kind: "test", command: "pnpm test", seconds: 10, code: 0 },
    { component: "ui", kind: "e2e", command: "pw", seconds: 1000, code: 0, reused: "check-1" },
    // Its own line already says so.
    { component: "ui", kind: "test", command: "hangs", seconds: 1800, code: 124, timedOut: true },
  ]);
  assert.equal(lines.filter((l) => /slow: core test/.test(l)).length, 1);
  assert.equal(lines.some((l) => /slow: ui/.test(l)), false);
  assert.ok(lines.some((l) => /Fast checks/.test(l)));
  assert.deepEqual(slowLines([{ component: "ui", kind: "test", command: "x", seconds: 5, code: 0 }]), []);
});

test("a full check of a job that changed only an ignored file copies no screenshots", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "notes.md": "x" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], c), 0);
  assert.equal(existsSync(join(s.jobDir, "screenshots/a/shot.png")), false);
  assert.equal(lastJson(c).screenshots, 0);
});

const partialsOf = (/** @type {any} */ s) => readdirSync(s.jobDir).filter((f) => f.startsWith("partial-")).sort();
const readJob = (/** @type {any} */ s, /** @type {string} */ name) => JSON.parse(readFileSync(join(s.jobDir, name), "utf8"));
const commands = (/** @type {any} */ r) => r.steps.map((/** @type {any} */ x) => x.command);

/** Its third step writes its pid and hangs as long as the file `block` is there. Not in RAM: the real CLI would use the machine's /dev/shm. */
const HANGS = { version: 1, tempInRam: false, components: { core: { paths: ["src/**"], gate: ["echo gate >> ran.txt"], test: "echo test >> ran.txt",
  e2e: "echo $$ > pid; [ ! -e block ] || sleep 60; echo e2e >> ran.txt" } } };

/**
 * A job whose check, the real CLI in a process of its own, was ended by `signal` in its third step.
 * @param {import("node:test").TestContext} t @param {NodeJS.Signals} signal
 */
async function endedCheck(t, signal) {
  const s = await startedJob({ config: HANGS, files: { ".gitignore": "ran.txt\npid\nblock\n" } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFileSync(join(s.jobWt, "block"), "");
  const child = spawn(process.execPath, [join(import.meta.dirname, "../bin/factory.js"), "check", "001-export"],
    { cwd: s.repo, env: { PATH: process.env.PATH, HOME: s.home }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => { output += d; });
  const ended = new Promise((resolve) => { child.on("close", (code, by) => resolve([code, by])); });
  const pid = () => { try { return Number(readFileSync(join(s.jobWt, "pid"), "utf8")); } catch { return 0; } };
  let over = false;
  t.after(() => {
    if (over) return;
    child.kill("SIGKILL");
    if (pid() > 1) try { process.kill(-pid(), "SIGKILL"); } catch { /* gone */ }
  });
  while (!pid()) {
    if (child.exitCode !== null) throw new Error(`the check ended before its third step: ${output}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  child.kill(signal);
  assert.deepEqual(await ended, [null, signal], output);
  assert.throws(() => process.kill(-pid(), 0), { code: "ESRCH" }, "its step is still there");
  over = true;
  rmSync(join(s.jobWt, "block"));
  return s;
}

for (const signal of /** @type {const} */ (["SIGTERM", "SIGHUP"]))
  test(`a check ended by ${signal} in its third step: no process is left, the next check runs only that step (AC 8, 9)`, LIMIT, async (t) => {
    const s = await endedCheck(t, signal);
    assert.equal(existsSync(join(s.jobDir, "check-1.json")), false);
    const partial = readJob(s, "partial-check-1.json");
    assert.deepEqual([Object.keys(partial), partial.n, partial.dir, partial.left], [["n", "dir", "left", "steps"], 1, s.jobWt, []]);
    assert.deepEqual(partial.steps.map((/** @type {any} */ x) => [x.kind, x.code, x.queue, x.shots]), [["gate", 0, "short", null], ["test", 0, "long", null]]);
    for (const st of partial.steps) assert.match(`${st.treeId} ${st.componentKeys.core}`, /^[0-9a-f]{64} [0-9a-f]{64}$/);
    const c = s.ctx({ env: FAST });
    assert.equal(await main(["check", "001-export", "--json"], c), 0);
    assert.deepEqual(ran(s.jobWt), ["gate", "test", "e2e"]);
    const r = lastJson(c);
    assert.deepEqual([r.n, r.ok, r.clean], [2, true, true]);
    assert.deepEqual(r.steps.map((/** @type {any} */ x) => [x.kind, x.reused, x.byKey]),
      [["gate", "partial-check-1", undefined], ["test", "partial-check-1", undefined], ["e2e", undefined, undefined]]);
    assert.ok(r.steps.every((/** @type {any} */ x) => !("treeId" in x) && !("componentKeys" in x) && !("shots" in x)), "the final steps keep their fields");
  });

test("an ended check: after an edit in the component's files none of its steps is reused (AC 9)", LIMIT, async (t) => {
  const s = await endedCheck(t, "SIGTERM");
  writeFiles(s.jobWt, { "src/types.ts": "c\n" });
  const c = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "test", "gate", "test", "e2e"]);
  assert.ok(lastJson(c).steps.every((/** @type {any} */ x) => !x.reused));
});

/** The step `echo two` commits as long as the file `move` is there: an empty commit, so the files stay the same. */
const MOVES = { version: 1, gate: ["echo one >> ran.txt; echo x > out.txt", "echo two >> ran.txt; [ ! -e move ] || git commit -q --allow-empty -m moved"],
  components: { core: { paths: ["src/**"], test: "echo test >> ran.txt" } } };

test("a commit during a step stops the check: exit 3, no result, that step is not kept (AC 10)", async () => {
  const s = await startedJob({ config: MOVES, files: { ".gitignore": "ran.txt\nmove\n" } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFileSync(join(s.jobWt, "move"), "");
  const c = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--full", "--json"], c), 3);
  assert.equal(lastJson(c).error, "the code changed while the check ran: run factory check 001-export --full again");
  assert.deepEqual(ran(s.jobWt), ["one", "two"]);
  assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"), /\n# the code changed: check stopped\n$/);
  assert.equal(existsSync(join(s.jobDir, "check-1.json")), false);
  const partial = readJob(s, "partial-check-1.json");
  assert.deepEqual([commands(partial), partial.left], [[MOVES.gate[0]], ["out.txt"]]);
  assert.deepEqual(await slotHolders(s.home, "check-short"), []);
  // The next one: the same files, so the kept step counts; the file it left is no uncommitted change.
  rmSync(join(s.jobWt, "move"));
  const next = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--full", "--json"], next), 0);
  const r = lastJson(next);
  assert.deepEqual(r.steps.map((/** @type {any} */ x) => x.reused), ["partial-check-1", undefined, undefined]);
  assert.deepEqual([r.clean, r.head], [true, git(s.jobWt, "rev-parse", "HEAD")]);
});

test("a commit during an e2e step: its screenshots do not replace the ones that are there", async () => {
  const s = await startedJob({ config: config({ test: null, e2e: `${SHOTS} && git commit -q --allow-empty -m moved` }), files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  writeFiles(s.jobDir, { "screenshots/old.png": "" });
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 3);
  assert.deepEqual(readdirSync(join(s.jobDir, "screenshots")), ["old.png"]);
  assert.deepEqual(commands(readJob(s, "partial-check-1.json")), ["echo gate >> ran.txt"]);
});

test("an edit of a tracked file while the check waits for a slot stops it, and the slot is free again (AC 10)", LIMIT, async (t) => {
  const s = await startedJob({ config: config(), files: IGNORE });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  const wt = s.taskWt("t1-contract");
  commit(wt, { "src/types.ts": "b\n" });
  const held = await hold(t, s, "check", 2);
  const check = start(s, ["--task", "t1-contract"]);
  await check.says(/^waiting for a long slot/);
  writeFiles(wt, { "src/types.ts": "c\n" });
  await held.release();
  assert.equal(await check.done, 3);
  assert.equal(lastJson(check.c).error, "the code changed while the check ran: run factory check 001-export --task t1-contract again");
  assert.deepEqual(ran(wt), ["gate", "core-setup", "core-gate"]);
  assert.deepEqual(await slotHolders(s.home, "check"), []);
  assert.equal(existsSync(join(s.jobDir, "check-t1-contract-1.json")), false);
  const partial = readJob(s, "partial-check-t1-contract-1.json");
  assert.deepEqual([partial.dir, partial.steps.map((/** @type {any} */ x) => x.kind)], [wt, ["gate", "setup", "gate"]]);
  writeFiles(wt, { "src/types.ts": "b\n" });
  assert.equal(partial.steps[2].treeId, await treeId(s.ctx(), wt), "the code before the edit");
});

test("code that changes between two looks of the check: it stops, and nothing green names the new code", async () => {
  // What git is asked for when the code changes, which time (1: before the step; 2: after it; 3: for the final result), how, and the steps kept.
  const cases = /** @type {const} */ ([["merge-base", 1, "commit", 0], ["HEAD^{tree}", 1, "commit", 0], ["HEAD^{tree}", 1, "edit", 0],
    ["HEAD^{tree}", 2, "commit", 0], ["HEAD^{tree}", 2, "edit", 0], ["HEAD^{tree}", 3, "commit", 1], ["HEAD^{tree}", 3, "edit", 1]]);
  for (const [arg, nth, how, kept] of cases) {
    const s = await startedJob({ config: { version: 1, components: { core: { paths: ["src/**"], test: "echo test >> ran.txt" } } }, files: IGNORE });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    const old = await treeId(s.ctx(), s.jobWt);
    const c = s.ctx({ env: FAST });
    const run = c.run;
    let seen = 0;
    c.run = (cmd, args, opts) => {
      if (args.includes(arg) && ++seen === nth) (how === "edit" ? writeFiles : commit)(s.jobWt, { "src/types.ts": "new\n" });
      return run(cmd, args, opts);
    };
    const what = `${how} at ${arg} ${nth}`;
    assert.equal(await main(["check", "001-export", "--json"], c), 3, what);
    assert.match(lastJson(c).error, /^the code changed while the check ran/, what);
    assert.equal(existsSync(join(s.jobDir, "check-1.json")), false, what);
    assert.equal(existsSync(join(s.jobWt, "ran.txt")), nth > 1, `${what}: the step ran`);
    assert.deepEqual(partialsOf(s), kept ? ["partial-check-1.json"] : [], what);
    if (kept) assert.deepEqual(readJob(s, "partial-check-1.json").steps.map((/** @type {any} */ x) => x.treeId), [old], what);
  }
});

test("a step that rewrites a tracked file does not stop the check (Review Focus 4)", async () => {
  const s = await startedJob({ config: { version: 1, gate: ["echo formatted > src/types.ts"], components: { core: { paths: ["src/**"], test: "grep -q formatted src/types.ts" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const c = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual([lastJson(c).steps.length, lastJson(c).clean], [2, false], "but its steps did not run on HEAD");
  git(s.jobWt, "checkout", "-q", "src/types.ts");
  assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/);
});

test("a finished check, green or red, leaves no partial file", async () => {
  const s = await startedJob({ config: config({ test: "[ ! -e red ]" }), files: { ".gitignore": "ran.txt\ntest-results\nred\n" } });
  commit(s.jobWt, { "ui/app.css": "x" });
  writeFileSync(join(s.jobWt, "red"), "");
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 1);
  assert.deepEqual([existsSync(join(s.jobDir, "check-1.json")), partialsOf(s)], [true, []]);
  rmSync(join(s.jobWt, "red"));
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 0);
  assert.deepEqual([existsSync(join(s.jobDir, "check-2.json")), partialsOf(s)], [true, []]);
});

test("an error at a later step ends the check without a result; the partial file keeps what was done", async () => {
  const s = await startedJob({ config: config(), files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  // No folder for the long queue's slots.
  writeFiles(slotsOf(s.home), { check: "" });
  await assert.rejects(main(["check", "001-export", "--json"], s.ctx({ env: FAST })), { code: "ENOTDIR" });
  assert.equal(existsSync(join(s.jobDir, "check-1.json")), false);
  assert.deepEqual(commands(readJob(s, "partial-check-1.json")), ["echo gate >> ran.txt"]);
});

test("steps from a partial file: a flaky one stays flaky, an e2e one has its screenshots (AC 9)", async () => {
  const flaky = "test -e once || { touch once; false; }";
  const s = await startedJob({ config: { version: 1, screenshots: "test-results/**/*.png", components: {
    core: { paths: ["src/**"], test: flaky, e2e: SHOTS }, ui: { paths: ["ui/**"], test: "[ ! -e move ] || git commit -q --allow-empty -m moved" } } },
    files: { ".gitignore": "once\nmove\ntest-results\n" } });
  commit(s.jobWt, { "src/types.ts": "b\n", "ui/app.css": "x" });
  writeFileSync(join(s.jobWt, "move"), "");
  assert.equal(await main(["check", "001-export"], s.ctx({ env: FAST })), 3);
  const shots = join(s.jobDir, "screenshots");
  assert.ok(existsSync(join(shots, "a/shot.png")), "copied right after the e2e step");
  assert.deepEqual(readJob(s, "partial-check-1.json").steps.map((/** @type {any} */ x) => [x.kind, x.flaky, x.shots]),
    [["test", { code: 1 }, null], ["e2e", undefined, shots]]);
  rmSync(join(s.jobWt, "move"));
  rmSync(join(s.jobWt, "test-results"), { recursive: true });
  const c = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  const r = lastJson(c);
  assert.deepEqual(r.steps.map((/** @type {any} */ x) => [x.kind, x.reused, x.flaky]),
    [["test", "partial-check-1", { code: 1 }], ["e2e", "partial-check-1", undefined], ["test", undefined, undefined]]);
  assert.deepEqual([r.flaky, r.screenshots, r.shots], [[flaky], 1, shots]);
  // The result has the mark now: a third check does not tell it again.
  const third = s.ctx({ env: FAST });
  assert.equal(await main(["check", "001-export", "--json"], third), 0);
  assert.deepEqual([lastJson(third).flaky, lastJson(third).steps[0].reused, lastJson(third).screenshots], [[], "partial-check-1", 1]);
});

test("treeId: the content of untracked files counts; without one it is what an older CLI wrote", async () => {
  const s = await startedJob({ files: IGNORE });
  const id = () => treeId(s.ctx(), s.jobWt);
  const tree = git(s.jobWt, "rev-parse", "HEAD^{tree}");
  const clean = await id();
  assert.equal(clean, createHash("sha256").update(tree).update("\0").update(CLEAN_TREE).digest("hex"));
  const seen = [clean];
  const isNew = async (/** @type {string} */ what) => {
    const now = await id();
    assert.equal(await id(), now, `${what}: the same twice`);
    assert.ok(!seen.includes(now), what);
    seen.push(now);
  };
  writeFiles(s.jobWt, { "src/new.ts": "a\n" });
  await isNew("an untracked file");
  writeFiles(s.jobWt, { "src/new.ts": "b\n" });
  await isNew("edited");
  symlinkSync("new.ts", join(s.jobWt, "src/link"));
  await isNew("a link");
  rmSync(join(s.jobWt, "src/link"));
  symlinkSync("types.ts", join(s.jobWt, "src/link"));
  await isNew("the link's target");
  rmSync(join(s.jobWt, "src/link"));
  rmSync(join(s.jobWt, "src/new.ts"));
  assert.equal(await id(), clean);
});

/** `test` is red as soon as a file in src says BROKEN. */
const NEEDS_SRC = { version: 1, components: { core: { paths: ["src/**"], test: "echo test >> ran.txt; ! grep -rq BROKEN src", e2e: "echo e2e >> ran.txt", queue: { e2e: "mid" } } } };
/** Its first step leaves a file git does not ignore. */
const REPORTS = { version: 1, gate: ["echo x > report.txt"], components: { core: { paths: ["src/**"], test: "echo test >> ran.txt" } } };
/** The commands that match `re` end the check, as an error there would. @param {any} c @param {RegExp} re */
function endsAt(c, re) {
  const sh = c.sh;
  c.sh = (/** @type {string} */ command, /** @type {any} */ opts) => {
    if (re.test(command)) throw new Error("ended here");
    return sh(command, opts);
  };
  return c;
}
/** `happens` while the commands that match `re` run. @param {any} c @param {RegExp} re @param {() => void} happens */
function during(c, re, happens) {
  const sh = c.sh;
  c.sh = (/** @type {string} */ command, /** @type {any} */ opts) => {
    const running = sh(command, opts);
    if (re.test(command)) happens();
    return running;
  };
  return c;
}
/** Runs a check; its exit code and result. @param {any} s @param {...string} args */
async function check(s, ...args) {
  const c = s.ctx({ env: FAST });
  const code = await main(["check", "001-export", ...args, "--json"], c);
  return { code, r: lastJson(c), c };
}
/** Every step with its exit code and where it came from. @param {any} r */
const sources = (r) => r.steps.map((/** @type {any} */ x) => [x.kind, x.code, x.reused]);

for (const [what, ended] of /** @type {const} */ ([["an ended", true], ["a finished", false]]))
  test(`${what} check: after an edit of an untracked file its steps run again, and HEAD is red with it (AC 9)`, async () => {
    const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    writeFiles(s.jobWt, { "src/new.ts": "fine\n" });
    if (ended) await assert.rejects(main(["check", "001-export"], endsAt(s.ctx({ env: FAST }), /e2e/)), /ended here/);
    else assert.equal((await check(s)).code, 0);
    assert.deepEqual((await check(s)).r.steps[0].reused, ended ? "partial-check-1" : "check-1", "unchanged, it counts");
    writeFiles(s.jobWt, { "src/new.ts": "BROKEN\n" });
    const edited = await check(s);
    assert.deepEqual([edited.code, sources(edited.r)], [1, [["test", 1, undefined], ["e2e", 0, undefined]]]);
    commit(s.jobWt, { "src/new.ts": "BROKEN\n" });
    const atHead = await check(s);
    assert.deepEqual([atHead.code, atHead.r.clean, sources(atHead.r)[0]], [1, true, ["test", 1, undefined]]);
  });

/**
 * A check during which something happens between two steps: while it waits for a slot of a queue.
 * @param {import("node:test").TestContext} t @param {any} s @param {string[]} args @param {Partial<Record<"long" | "mid", () => void>>} happens
 */
async function checkWhile(t, s, args, happens) {
  const held = { long: happens.long && await hold(t, s, "check", 2), mid: happens.mid && await hold(t, s, "check-mid", 2) };
  const c = s.ctx({ env: FAST });
  c.sleep = async () => {
    const queue = /** @type {"long" | "mid"} */ (/^waiting for a (long|mid) slot/.exec(c.errors.at(-1))?.[1]);
    happens[queue]?.();
    await held[queue]?.release();
  };
  const code = await main(["check", "001-export", ...args], c);
  return { code, r: readJob(s, "check-1.json"), text: c.output.join("\n") };
}
const gateProblems = async (/** @type {any} */ s) => {
  const c = s.ctx();
  assert.equal(await main(["gate", "001-export", "--json"], c), 3);
  return lastJson(c).problems.join("\n");
};

test("HEAD needs a file nobody committed and somebody writes it between two steps: the full check is not clean, the gate names the file", LIMIT, async (t) => {
  const s = await startedJob({ config: { version: 1, gate: ["echo x > report.txt"], components: { core: { paths: ["src/**"], test: "[ -e src/new.ts ]" } } } });
  commit(s.jobWt, { "src/types.ts": "import './new'\n" });
  const { code, r, text } = await checkWhile(t, s, ["--full"], { long: () => writeFiles(s.jobWt, { "src/new.ts": "x\n" }) });
  assert.deepEqual([code, r.ok, r.clean, r.left], [0, true, false, ["report.txt"]]);
  assert.deepEqual(["treeId" in r, "componentKeys" in r, "tree" in r], [false, false, true]);
  assert.match(text, /^ {2}uncommitted changes in the worktree \(src\/new\.ts\): factory merge does not take this check, no later check reuses its steps – commit them, then run factory check 001-export --full again$/m);
  assert.match(await gateProblems(s), /uncommitted changes: src\/new\.ts$/m);
  const again = await check(s, "--full");
  assert.deepEqual([again.r.skipped, again.r.steps.some((/** @type {any} */ x) => x.reused)], [undefined, false]);
});

test("a file that breaks a step, written after that step was green: red at HEAD after its commit", LIMIT, async (t) => {
  const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const { code, r } = await checkWhile(t, s, [], { mid: () => writeFiles(s.jobWt, { "src/new.ts": "BROKEN\n" }) });
  assert.deepEqual([code, r.clean, r.left], [0, false, []]);
  commit(s.jobWt, { "src/new.ts": "BROKEN\n" });
  const atHead = await check(s);
  assert.deepEqual([atHead.code, sources(atHead.r)], [1, [["test", 1, undefined], ["e2e", 0, undefined]]]);
});

test("an untracked file that is edited, gone, or comes and goes between the steps: not clean, and the gate does not take the check", LIMIT, async (t) => {
  const file = "report.txt";
  /** @type {[string, (wt: string) => Partial<Record<"long" | "mid", () => void>>, string][]} */
  const cases = [
    ["edited", (wt) => ({ mid: () => writeFiles(wt, { [file]: "other\n" }) }), file],
    ["gone", (wt) => ({ mid: () => rmSync(join(wt, file)) }), `${file} (gone)`],
    ["comes and goes", (wt) => ({ long: () => writeFiles(wt, { "src/more.ts": "x\n" }), mid: () => rmSync(join(wt, "src/more.ts")) }), "src/more.ts (gone)"],
  ];
  for (const [what, happens, named] of cases) {
    const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    // Output of an earlier check: no change by itself.
    writeFiles(s.jobWt, { [file]: "x\n" });
    writeFiles(s.jobDir, { "live-1.json": JSON.stringify({ n: 1, dir: s.jobWt, left: [file] }) });
    const { code, r, text } = await checkWhile(t, s, ["--full"], happens(s.jobWt));
    assert.deepEqual([code, r.clean, r.left, "treeId" in r, "componentKeys" in r], [0, false, [], false, false], what);
    assert.ok(text.includes(`  uncommitted changes in the worktree (${named}): `), `${what}: ${text}`);
    assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/, what);
  }
});

test("untracked files that come between two steps: every check names up to five of them once and says that its steps are not reused", LIMIT, async (t) => {
  const files = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((f) => [`${f}.txt`, "x\n"]));
  for (const args of [[], ["--full"]]) {
    const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    const { code, text } = await checkWhile(t, s, args, { long: () => writeFiles(s.jobWt, files) });
    assert.equal(code, 0);
    const lines = text.split("\n").filter((/** @type {string} */ l) => /a\.txt|reuses/.test(l));
    assert.equal(lines.length, 1, text);
    assert.match(lines[0], /^ {2}.*\(a\.txt, b\.txt, c\.txt, d\.txt, e\.txt and 1 more\).* no later check reuses its steps/);
  }
});

test("a source file written during a step of an ended check: the full check of a commit without it is not clean, the gate names it", async () => {
  const s = await startedJob({ config: REPORTS, files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const c = during(s.ctx({ env: FAST }), /report/, () => writeFiles(s.jobWt, { "src/new.ts": "x\n" }));
  await assert.rejects(main(["check", "001-export"], endsAt(c, /echo test/)), /ended here/);
  assert.deepEqual(readJob(s, "partial-check-1.json").left, ["report.txt"]);
  writeFiles(s.jobWt, { "src/types.ts": "import './new'\n" });
  git(s.jobWt, "commit", "-qam", "new.ts is forgotten");
  const { r } = await check(s, "--full");
  assert.deepEqual([r.ok, r.clean], [true, false]);
  assert.match(await gateProblems(s), /uncommitted changes: src\/new\.ts$/m);
});

test("a report outside every component that an ended check left is no uncommitted change (AC 9)", async () => {
  const s = await startedJob({ config: REPORTS, files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await assert.rejects(main(["check", "001-export"], endsAt(s.ctx({ env: FAST }), /echo test/)), /ended here/);
  const { r } = await check(s, "--full");
  assert.deepEqual([r.ok, r.clean, r.left, r.steps[0].reused], [true, true, [], "partial-check-1"]);
});

test("an untracked file that comes between two looks of the check: no step names it as code it saw", async () => {
  // As above: before the first step, after the first step, for the final result.
  for (const [nth, kept] of /** @type {const} */ ([[1, true], [2, false], [4, true]])) {
    const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    const ctx = () => {
      const c = s.ctx({ env: FAST });
      const run = c.run;
      let seen = 0;
      c.run = (cmd, args, opts) => {
        if (args.includes("HEAD^{tree}") && ++seen === nth) writeFiles(s.jobWt, { "src/new.ts": "BROKEN\n".slice(nth === 1 ? 6 : 0) });
        return run(cmd, args, opts);
      };
      return c;
    };
    if (nth < 4) {
      await assert.rejects(main(["check", "001-export"], endsAt(ctx(), /e2e/)), /ended here/);
      const partial = readJob(s, "partial-check-1.json");
      assert.deepEqual([partial.left, partial.steps.map((/** @type {any} */ x) => [x.kind, "treeId" in x, "componentKeys" in x])], [[], [["test", kept, kept]]], `${nth}`);
      rmSync(join(s.jobWt, "src/new.ts"));
      rmSync(join(s.jobDir, "partial-check-1.json"));
      rmSync(join(s.jobDir, "check-1.log"));
    }
    assert.equal(await main(["check", "001-export"], ctx()), 0);
    const r = readJob(s, "check-1.json");
    assert.deepEqual([r.clean, r.left, "treeId" in r, "componentKeys" in r], [false, [], false, false], `${nth}`);
  }
});

test("a report two steps write one after the other is output: clean, and in left", async () => {
  const s = await startedJob({ config: { version: 1, gate: ["echo 1 > report.txt"], components: { core: { paths: ["src/**"], test: "echo 2 >> report.txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const { r } = await check(s, "--full");
  assert.deepEqual([r.ok, r.clean, r.left], [true, true, ["report.txt"]]);
  assert.match(`${r.treeId} ${r.componentKeys.core}`, /^[0-9a-f]{64} [0-9a-f]{64}$/);
});

test("a full check that is not clean names up to five of the files", async () => {
  const s = await startedJob({ files: { ".gitignore": "ran.txt\n" } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const text = async () => {
    const c = s.ctx({ env: FAST });
    await main(["check", "001-export", "--full"], c);
    return /uncommitted changes in the worktree(.*): factory merge/.exec(c.output.join("\n"))?.[1];
  };
  // Not named: what an earlier run left.
  writeFiles(s.jobDir, { "live-1.json": JSON.stringify({ n: 1, dir: s.jobWt, left: ["report.txt"] }) });
  writeFiles(s.jobWt, { "src/types.ts": "c\n", "report.txt": "x\n", "a.txt": "a\n" });
  assert.equal(await text(), " (src/types.ts, a.txt)");
  writeFiles(s.jobWt, Object.fromEntries(["b", "c", "d", "e", "f"].map((f) => [`${f}.txt`, ""])));
  assert.equal(await text(), " (src/types.ts, a.txt, b.txt, c.txt, d.txt and 2 more)");
});

test("fingerprint: the user's own diff program does not count", async () => {
  const s = await startedJob();
  writeFiles(s.jobWt, { "src/types.ts": "edited\n" });
  const before = await fingerprint(s.ctx(), s.jobWt);
  git(s.repo, "config", "diff.external", "echo");
  assert.equal(await fingerprint(s.ctx(), s.jobWt), before);
});

/** Writes src/new.ts, which breaks the test of core, while the commands that match `re` run. @param {any} s @param {RegExp} re */
const breaksDuring = (s, re) => during(s.ctx({ env: FAST }), re, () => writeFiles(s.jobWt, { "src/new.ts": "BROKEN\n" }));
/** Before and after the commit of src/new.ts the test of core runs again and is red. @param {any} s @param {string} what */
async function testRunsAgain(s, what) {
  for (const when of ["before", "after"]) {
    if (when === "after") commit(s.jobWt, { "src/new.ts": "BROKEN\n" });
    const { code, r } = await check(s);
    const st = r.steps.find((/** @type {any} */ x) => x.component === "core" && x.kind === "test");
    assert.deepEqual([code, st.code, st.reused], [1, 1, undefined], `${what}, ${when} the commit`);
  }
}

test("a source file written while a later step runs: the step before it does not count for that code (S2)", async () => {
  const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const old = await treeId(s.ctx(), s.jobWt);
  assert.equal(await main(["check", "001-export"], breaksDuring(s, /e2e/)), 0);
  const r = readJob(s, "check-1.json");
  assert.deepEqual([r.steps[0].treeId, keysOf(r.steps[0]), r.steps[1].treeId, keysOf(r.steps[1])], [old, ["core"], null, []]);
  assert.notEqual(r.steps[0].componentKeys.core, r.componentKeys.core);
  await testRunsAgain(s, "it ran in that check");
});

test("a reused step counts for the code it ran on, not for the code of the check that reused it", async () => {
  // Reused by treeId: the first check ended after the test.
  const byTree = await startedJob({ config: NEEDS_SRC, files: IGNORE });
  commit(byTree.jobWt, { "src/types.ts": "b\n" });
  const old = await treeId(byTree.ctx(), byTree.jobWt);
  await assert.rejects(main(["check", "001-export"], endsAt(byTree.ctx({ env: FAST }), /e2e/)), /ended here/);
  assert.equal(await main(["check", "001-export"], breaksDuring(byTree, /e2e/)), 0);
  const tree = readJob(byTree, "check-2.json").steps[0];
  assert.deepEqual([tree.reused, tree.byKey, tree.treeId], ["partial-check-1", undefined, old]);
  await testRunsAgain(byTree, "by treeId");

  // Reused by key: only ui changed. The third check has it only from the second, and the file comes while its test of ui runs.
  const byKey = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"], test: NEEDS_SRC.components.core.test }, ui: { paths: ["ui/**"], test: "echo ui-test >> ran.txt" } } } });
  commit(byKey.jobWt, { "src/types.ts": "b\n", "ui/app.css": "x" });
  const first = (await check(byKey)).r;
  commit(byKey.jobWt, { "ui/app.css": "y" });
  const second = (await check(byKey)).r;
  rmSync(join(byKey.jobDir, "check-1.json"));
  commit(byKey.jobWt, { "ui/app.css": "z" });
  assert.equal(await main(["check", "001-export"], breaksDuring(byKey, /ui-test/)), 0);
  const third = readJob(byKey, "check-3.json");
  for (const r of [second, third]) {
    const st = r.steps[0];
    assert.deepEqual([st.kind, st.reused, st.byKey, st.treeId, st.componentKeys], ["test", "check-1", true, first.treeId, first.componentKeys]);
  }
  rmSync(join(byKey.jobDir, "check-2.json"));
  await testRunsAgain(byKey, "by key");
});

test("a step that rewrites a tracked file: the next check on the same files runs it and the steps before it again, once it changes nothing it is reused", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, gate: ["echo lint >> ran.txt", "echo format >> ran.txt; echo formatted > src/types.ts"],
    components: { core: { paths: ["src/**"], test: "echo test >> ran.txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const old = await treeId(s.ctx(), s.jobWt);
  const from = async () => (await check(s)).r.steps.map((/** @type {any} */ x) => [x.reused, x.treeId]);
  assert.deepEqual(await from(), [[undefined, old], [undefined, null], [undefined, undefined]]);
  assert.deepEqual(await from(), [[undefined, undefined], [undefined, undefined], ["check-1", undefined]]);
  assert.deepEqual(await from(), [["check-2", undefined], ["check-2", undefined], ["check-1", undefined]]);
  assert.deepEqual(ran(s.jobWt), ["lint", "format", "test", "lint", "format"]);
});

const PROJECT = { ...IGNORE, "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" };
const NEW_CORE = { core: { ...config().components.core, test: "echo new-core-test >> ran.txt" } };
/** main commits other core commands (and `files`) while job 001-export is open; its own branch keeps the old ones. @param {any} s @param {Record<string, string>} [files] */
const changeMain = (s, components = /** @type {object} */ (NEW_CORE), files = {}) =>
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...config(), components: { ...config().components, ...components } }), ...files });
/** Runs a command with --json; only flags, or nothing: `factory check 001-export` with them. @param {any} s @param {...string} args */
async function runs(s, ...args) {
  const c = s.ctx();
  const code = await main([...!args.length || args[0].startsWith("--") ? ["check", "001-export", ...args] : args, "--json"], c);
  return { code, json: lastJson(c), error: lastJson(c).error };
}
/** What a check that stops before it starts must not leave: a result, a log or a partial file in JOB, a slot. @param {any} s */
const traces = (s) => [...readdirSync(s.jobDir).filter((f) => /check|partial/.test(f)), ...existsSync(slotsOf(s.home)) ? ["slots"] : []];

test("main changed a command this check would run: it stops before a log or a slot, and runs main's command after job rebase (AC 14)", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  commit(s.jobWt, { "src/types.ts": "b" });
  changeMain(s);
  const stopped = await runs(s);
  assert.equal(stopped.code, 3);
  assert.equal(stopped.error, "main changed the command of core test: run factory job rebase 001-export, then factory check 001-export");
  assert.deepEqual(stopped.json.outdated, [{ component: "core", kind: "test", command: "echo core-test >> ran.txt" }]);
  assert.deepEqual([traces(s), existsSync(join(s.jobWt, "ran.txt"))], [[], false]);
  assert.equal((await runs(s, "--full")).error,
    "main changed the command of core test: run factory job rebase 001-export, then factory check 001-export --full");
  assert.equal((await runs(s, "job", "rebase", "001-export")).code, 0);
  const after = await runs(s);
  assert.deepEqual([after.code, after.json.n], [0, 1], after.error);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "new-core-test"]);
});

test("a task check with an outdated command: the lead brings main into the job branch, the task merges that, and only the task's components run (AC 14)", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  assert.equal((await runs(s, "task", "start", "001-export", "t1-contract")).code, 0);
  const dir = s.taskWt("t1-contract");
  writeFiles(dir, { "src/types.ts": "b" });
  changeMain(s, NEW_CORE, { "ui/app.css": "main" });
  const first = await runs(s, "--task", "t1-contract");
  assert.deepEqual([first.code, first.error], [3, "main changed the command of core test: commit, tell your lead to run factory job rebase 001-export, wait for its answer, "
    + "then run git merge factory/001-export and factory check 001-export --task t1-contract"]);
  assert.equal((await runs(s, "job", "rebase", "001-export")).code, 0);
  const second = await runs(s, "--task", "t1-contract");
  assert.deepEqual([second.code, second.error], [3, "main changed the command of core test: commit, run git merge factory/001-export, "
    + "then factory check 001-export --task t1-contract"]);
  // Neither stop touched the uncommitted work.
  assert.deepEqual([git(dir, "status", "--porcelain"), readFileSync(join(dir, "src/types.ts"), "utf8"), traces(s)], ["M src/types.ts", "b", []]);
  commit(dir, { "src/types.ts": "b" });
  git(dir, "merge", "-q", "--no-edit", "factory/001-export");
  const last = await runs(s, "--task", "t1-contract");
  assert.deepEqual([last.code, last.json.components], [0, ["core"]], last.error);
  assert.deepEqual(ran(dir), ["gate", "core-setup", "core-gate", "new-core-test"]);
});

test("a task check with two outdated commands: the lead's rebase comes first while the job branch has one of them, or no valid project.json", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  assert.equal((await runs(s, "task", "start", "001-export", "t1-contract")).code, 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b" });
  changeMain(s, { core: { ...NEW_CORE.core, gate: ["echo new-core-gate >> ran.txt"] } });
  const ownGate = { ...config().components, core: { ...config().components.core, gate: ["echo my-core-gate >> ran.txt"] } };
  for (const onJob of [JSON.stringify({ ...config(), components: ownGate }), "{"]) {
    commit(s.jobWt, { "factory/project.json": onJob });
    const r = await runs(s, "--task", "t1-contract");
    assert.equal(r.code, 3, onJob);
    assert.match(r.error, /^main changed the command of core gate, core test: commit, tell your lead to run factory job rebase 001-export, wait for its answer, /, onJob);
  }
});

test("an outdated command in a small job's task check: the lead's rebase is enough, it works in the job worktree", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  small(s);
  commit(s.jobWt, { "src/types.ts": "b" });
  changeMain(s, { core: { ...NEW_CORE.core, gate: ["echo new-core-gate >> ran.txt"] } });
  const r = await runs(s, "--task", "t1-contract");
  assert.deepEqual([r.code, r.error], [3, "main changed the command of core gate, core test: commit, tell your lead to run factory job rebase 001-export, wait for its answer, "
    + "then factory check 001-export --task t1-contract"]);
});

test("an outdated repo gate and two outdated gate commands of a component: each is named once", async () => {
  const two = { core: { ...config().components.core, gate: ["echo a >> ran.txt", "echo b >> ran.txt"] } };
  const s = await startedJob({ config: { ...config(), components: { ...config().components, ...two } }, files: PROJECT });
  commit(s.jobWt, { "src/types.ts": "b" });
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...config(), gate: [] }) });
  const r = await runs(s);
  assert.deepEqual([r.code, r.error], [3, "main changed the command of repo gate, core gate: run factory job rebase 001-export, then factory check 001-export"]);
  assert.deepEqual(r.json.outdated.map((/** @type {any} */ st) => st.command), ["echo gate >> ran.txt", "echo a >> ran.txt", "echo b >> ran.txt"]);
});

test("a check that does not run the command main changed goes on; so does one whose job changed that command itself (AC 14)", async () => {
  const other = await startedJob({ config: config(), files: PROJECT });
  commit(other.jobWt, { "ui/app.css": "x" });
  changeMain(other);
  assert.equal((await runs(other)).code, 0);
  assert.deepEqual(ran(other.jobWt), ["gate", "ui-test", "ui-e2e"]);

  const own = await startedJob({ config: config(), files: PROJECT });
  const mine = { ...config().components, core: { ...config().components.core, test: "echo my-core-test >> ran.txt" } };
  commit(own.jobWt, { "src/types.ts": "b", "factory/project.json": JSON.stringify({ ...config(), components: mine }) });
  changeMain(own);
  assert.equal((await runs(own)).code, 0);
  assert.ok(ran(own.jobWt).includes("my-core-test"));
});

test("main changed only a rerun command: a check on a branch from before runs as it is", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  commit(s.jobWt, { "src/types.ts": "b" });
  const components = { ...config().components, core: { ...config().components.core, rerun: { test: "echo red >> ran.txt" } } };
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...config(), components }) });
  const r = await runs(s);
  assert.equal(r.code, 0, r.error);
  assert.deepEqual(ran(s.jobWt), ["gate", "core-setup", "core-gate", "core-test"]);
});

test("an outdated command whose step is reused stops nothing: it does not run", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  commit(s.jobWt, { "src/types.ts": "b" });
  assert.equal((await runs(s)).code, 0);
  changeMain(s);
  commit(s.jobWt, { "ui/app.css": "x" });
  const r = await runs(s);
  assert.equal(r.code, 0, r.error);
  assert.equal(r.json.steps.find((/** @type {any} */ x) => x.component === "core" && x.kind === "test").reused, "check-1");
  assert.deepEqual(ran(s.jobWt).slice(4), ["gate", "ui-test", "ui-e2e"]);
});

test("main without a valid project.json stops no check", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  commit(s.jobWt, { "src/types.ts": "b" });
  commit(s.repo, { "factory/project.json": "{" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export"], c), 0, c.errors.join("\n"));
  assert.ok(ran(s.jobWt).includes("core-test"));
});

test("main's commit has no valid project.json, the main checkout has a good one nobody committed: the check runs", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  commit(s.jobWt, { "src/types.ts": "b" });
  commit(s.repo, { "factory/project.json": "{" });
  writeFiles(s.repo, { "factory/project.json": withTest("mains") });
  const r = await check(s);
  assert.deepEqual([r.code, r.c.errors, ran(s.jobWt).at(-1)], [0, [], "core-test"], r.c.output.join("\n"));
});

/** project.json with `test` as core's test command. @param {string} test */
const withTest = (test) => JSON.stringify({ ...config(), components: { ...config().components, core: { ...config().components.core, test: `echo ${test} >> ran.txt` } } });
const PLAN_JSON = "## Tasks\n- t1-contract | core | after: - | src/types.ts, factory/project.json\n";
/**
 * Does what a stopped check of the task says, command by command, until the check runs. No step may send it in circles: each round must
 * bring a commit into the task. Returns that check and the commands of every round. @param {any} s
 */
async function follow(s) {
  const dir = s.taskWt("t1-contract");
  /** @type {string[][]} */
  const rounds = [];
  for (;;) {
    const r = await runs(s, "--task", "t1-contract");
    if (r.code !== 3) return { ...r, rounds };
    const before = git(dir, "rev-parse", "HEAD");
    const round = r.error.match(/factory job rebase 001-export|git merge factory\/001-export/g) ?? [];
    for (const command of [...round]) {
      if (command.startsWith("git")) { git(dir, ...command.split(" ").slice(1), "-q", "--no-edit"); continue; }
      const rebase = await runs(s, ...command.split(" ").slice(1));
      // main and the job branch changed the same line: job rebase itself names the next step, and it replaces the rest of this one.
      if (rebase.code === 0) continue;
      assert.match(rebase.error, /^conflict with main in factory\/project\.json: the owning developer runs git merge main in the task worktree/);
      git(dir, "merge", "-q", "--no-edit", "main");
      round.push("conflict: git merge main");
      break;
    }
    rounds.push(round);
    assert.notEqual(git(dir, "rev-parse", "HEAD"), before, `nothing changed: ${r.error}`);
  }
}

test("a task that took the job branch's command back to main's old one: merging the job branch again would change nothing, the lead's rebase ends it", async () => {
  const s = await startedJob({ config: config(), files: PROJECT, plan: PLAN_JSON });
  commit(s.jobWt, { "factory/project.json": withTest("mine") });
  assert.equal((await runs(s, "task", "start", "001-export", "t1-contract")).code, 0);
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b", "factory/project.json": withTest("core-test") });
  commit(s.repo, { "factory/project.json": withTest("mains") });
  const r = await follow(s);
  assert.deepEqual([r.code, r.rounds], [0, [["factory job rebase 001-export", "git merge factory/001-export", "conflict: git merge main"]]], r.error);
  assert.ok(ran(s.taskWt("t1-contract")).includes("mains"));
  // The task brings main's command into the job branch: the job's own check has it too.
  const merged = await runs(s, "task", "merge", "001-export", "t1-contract");
  assert.equal(merged.code, 0, merged.error);
  const own = await runs(s);
  assert.deepEqual([own.code, own.json.steps?.find((/** @type {any} */ x) => x.component === "core" && x.kind === "test").command],
    [0, "echo mains >> ran.txt"], own.error);
});

for (const ahead of [false, true])
  test(`a task that merged main itself, then main changes the command again${ahead ? "; the job branch has a commit the task does not have" : ""}: every step brings it further`, async () => {
    const s = await startedJob({ config: config(), files: PROJECT });
    assert.equal((await runs(s, "task", "start", "001-export", "t1-contract")).code, 0);
    const dir = s.taskWt("t1-contract");
    commit(s.repo, { "factory/project.json": withTest("mains") });
    git(dir, "merge", "-q", "--no-edit", "main");
    commit(dir, { "src/types.ts": "b" });
    commit(s.repo, { "factory/project.json": withTest("mains-second") });
    if (ahead) commit(s.jobWt, { "ui/app.css": "x" });
    const r = await follow(s);
    const overTheLead = ["factory job rebase 001-export", "git merge factory/001-export"];
    assert.deepEqual([r.code, r.rounds], [0, ahead ? [["git merge factory/001-export"], overTheLead] : [overTheLead]], r.error);
    assert.deepEqual(ran(dir), ["gate", "core-setup", "core-gate", "mains-second"]);
  });

test("the job's project.json names another mainBranch than REPO's: the stop looks at the branch factory job rebase merges", async () => {
  /** @param {string} test @param {object} [more] */
  const pretty = (test, more = {}) => JSON.stringify({ ...JSON.parse(withTest(test)), ...more }, null, 2);
  const s = await startedJob({ config: config(), files: { ...PROJECT, "factory/project.json": pretty("core-test") } });
  git(s.repo, "checkout", "-q", "-b", "develop");
  commit(s.repo, { "factory/project.json": pretty("develops") });
  git(s.repo, "checkout", "-q", "main");
  commit(s.jobWt, { "src/types.ts": "b", "factory/project.json": pretty("core-test", { mainBranch: "develop" }) });
  // Only develop has a new command: no rebase would bring it in.
  const first = await runs(s);
  assert.equal(first.code, 0, first.error);
  commit(s.jobWt, { "src/types.ts": "c" });
  commit(s.repo, { "factory/project.json": pretty("mains") });
  const stopped = await runs(s);
  assert.deepEqual([stopped.code, stopped.error],
    [3, "main changed the command of core test: run factory job rebase 001-export, then factory check 001-export"]);
  const rebase = await runs(s, "job", "rebase", "001-export");
  assert.deepEqual([rebase.code, rebase.json.changed], [0, true], rebase.error);
  const last = await runs(s);
  assert.equal(last.code, 0, last.error);
  assert.deepEqual(ran(s.jobWt).filter((l) => /core-test|mains|develops/.test(l)), ["core-test", "mains"]);
});

test("REPO's project.json cannot be read: no stop at an outdated command, factory job rebase could not run either", async () => {
  const s = await startedJob({ config: config(), files: PROJECT });
  commit(s.jobWt, { "src/types.ts": "b" });
  changeMain(s);
  writeFiles(s.repo, { "factory/project.json": "{" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.concat(c.errors).join("\n"));
  assert.equal(c.errors.length, 1, c.errors.join("\n"));
  assert.match(c.errors[0], /^factory\/project\.json in the main checkout cannot be read /);
  assert.ok(ran(s.jobWt).includes("core-test"));
  assert.notEqual((await runs(s, "job", "rebase", "001-export")).code, 0);
});

/** The first run says in its folder which test was red, `ONLY` runs what is named there. In these tests
 *  `${FACTORY_RERUN_DIR:?}` ends a command that searches or removes when there is no folder: it must never work on / instead. */
const LIST = 'echo all >> ran.txt; echo two > "$FACTORY_RERUN_DIR/failed"; exit 1';
const ONLY = 'echo "only $(cat "$FACTORY_RERUN_DIR/failed")" >> ran.txt';
const RERUN_ONLY = `# rerun after exit 1, only what failed: ${ONLY}`;
const RERUN_ALL = "# rerun after exit 1, the whole step: the first run left nothing in FACTORY_RERUN_DIR";
const rerunFolders = (/** @type {any} */ s) => readdirSync(s.jobDir).filter((f) => f.startsWith("rerun-"));
/** The lines about second runs in a check's log. @param {any} s @param {string} [name] */
const rerunLines = (s, name = "check-1") => readFileSync(join(s.jobDir, `${name}.log`), "utf8").split("\n").filter((l) => l.startsWith("# rerun"));
/** A job that changed the component ui, which has only the steps in `ui`. @param {Record<string, any>} ui @param {string} [ignored] more ignored files, a line each */
async function uiJob(ui, ignored = "") {
  const s = await startedJob({ config: config({ test: null, e2e: null, ...ui }), files: { ".gitignore": IGNORE[".gitignore"] + ignored } });
  commit(s.jobWt, { "ui/app.css": "x" });
  return s;
}

test("a red test with rerun: the second run is that command, with what the first run left, and the step is flaky (AC 15)", async () => {
  const s = await uiJob({ test: LIST, rerun: { test: ONLY } });
  const r = await runs(s);
  assert.equal(r.code, 0, r.error);
  assert.deepEqual(ran(s.jobWt), ["gate", "all", "only two"]);
  const st = r.json.steps[1];
  assert.deepEqual([st.code, st.flaky, st.runs.length, st.rerun], [0, { code: 1 }, 2, ONLY]);
  assert.deepEqual([st.command, r.json.flaky], [LIST, [LIST]]);
  assert.deepEqual(rerunFolders(s), []);
  assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"), /→ exit 1 \([\d.]+s\)\n\n# rerun after exit 1, only what failed: .*\n→ exit 0 /);
  assert.deepEqual(rerunLines(s), [RERUN_ONLY]);
});

test("a step with rerun: both runs have CI=true and the same folder in JOB, in a task check too; a green one runs once", () => withoutCI(async () => {
  const say = 'echo "$CI|$FACTORY_RERUN_DIR|$PLAYWRIGHT_LAST_RUN_OUTPUT_FILE" >> ran.txt';
  const s = await uiJob({ test: `${say}; touch "$FACTORY_RERUN_DIR/x"; [ -e green ]`, rerun: { test: say } }, "green\n");
  assert.equal((await runs(s)).code, 0);
  const [, first, second, ...more] = ran(s.jobWt);
  assert.deepEqual([second, more], [first, []]);
  const [ci, folder, file] = first.split("|");
  assert.equal(ci, "true");
  assert.ok(folder.startsWith(join(s.jobDir, "rerun-check-1-step1/")), folder);
  assert.equal(file, join(folder, "playwright-last-run.json"));
  small(s);
  commit(s.jobWt, { "ui/app.css": "y" });
  writeFileSync(join(s.jobWt, "green"), "");
  assert.equal((await runs(s, "--task", "t1-contract")).code, 0);
  const task = ran(s.jobWt).slice(4);
  assert.equal(task.length, 1, "a green step does not run again");
  assert.ok(task[0].startsWith(`true|${join(s.jobDir, "rerun-check-t1-contract-1-step1/")}`), task[0]);
  assert.deepEqual([rerunLines(s, "check-t1-contract-1"), rerunFolders(s)], [[], []]);
}));

test("rerun fails: the step is red with the code of the second run (AC 15)", async () => {
  const s = await uiJob({ test: LIST, rerun: { test: `${ONLY}; exit 3` } });
  const r = await runs(s);
  assert.equal(r.code, 1);
  assert.deepEqual(ran(s.jobWt), ["gate", "all", "only two"]);
  const st = r.json.steps[1];
  assert.deepEqual([r.json.ok, st.code, st.retried, st.flaky, st.firstCode, st.runs.length], [false, 3, true, undefined, undefined, 2]);
  assert.deepEqual(rerunFolders(s), []);
});

test("a time limit and rerun: a second run over it is red with the first code, a first run over it is not repeated", async () => {
  for (const [ui, steps, want] of /** @type {const} */ ([
    [{ test: LIST, rerun: { test: "sleep 60" } }, ["all"], [124, true, true, undefined, 1]],
    [{ test: `${LIST.replace("exit 1", "sleep 60")}`, rerun: { test: ONLY } }, ["all"], [124, undefined, true, undefined, undefined]],
  ])) {
    const s = await uiJob(ui);
    const c = s.ctx({ env: FAST });
    const sh = c.sh;
    c.sh = (command, opts) => {
      assert.ok(opts.timeoutMs, "every run has a limit");
      return sh(command, { ...opts, timeoutMs: /sleep 60/.test(command) ? 1000 : opts.timeoutMs });
    };
    assert.equal(await main(["check", "001-export", "--json"], c), 1);
    const st = lastJson(c).steps[1];
    assert.deepEqual([st.code, st.retried, st.timedOut, st.flaky, st.firstCode], want);
    assert.deepEqual([ran(s.jobWt), rerunFolders(s)], [["gate", ...steps], []]);
  }
});

test("the first run leaves nothing that says what failed: the whole step runs again, never an old list (Review Focus 1)", async () => {
  // An older list lies beside the worktree's files, as a test runner may keep it at a place of its own.
  const cases = {
    "nothing at all": "true",
    "only empty folders": 'mkdir -p "${FACTORY_RERUN_DIR:?}/a/b"',
    "the folder is gone": 'rm -r "${FACTORY_RERUN_DIR:?}"',
    "a link to an older list in its place": 'rmdir "${FACTORY_RERUN_DIR:?}"; ln -s "$PWD/old" "$FACTORY_RERUN_DIR"',
    "a link in place of the check's folder": 'd=$(dirname "${FACTORY_RERUN_DIR:?}") || exit 9; rm -r "$d"; mkdir -p "old/$(basename "$FACTORY_RERUN_DIR")"; '
      + 'touch "old/$(basename "$FACTORY_RERUN_DIR")/failed"; ln -s "$PWD/old" "$d"',
  };
  for (const [what, left] of Object.entries(cases)) {
    const all = `echo all >> ran.txt; ${left}; exit 1`;
    const s = await uiJob({ test: all, rerun: { test: "echo only >> ran.txt" } }, "old\n");
    writeFiles(s.jobWt, { "old/failed": "one" });
    const r = await runs(s);
    assert.equal(r.code, 1, what);
    assert.deepEqual(ran(s.jobWt), ["gate", "all", "all"], what);
    assert.deepEqual([r.json.steps[1].retried, rerunLines(s), rerunFolders(s)], [true, [RERUN_ALL], []], what);
    assert.equal(readFileSync(join(s.jobWt, "old/failed"), "utf8"), "one", `${what}: the older list is untouched`);
  }
});

test("the whole step runs again with an empty rerun folder: a tool that finds a list there would run only a part of it", async () => {
  // Its own test command goes by a list in the folder; the list of the first run was just called unusable.
  const all = (/** @type {string} */ more) => `n=$(find "\${FACTORY_RERUN_DIR:?}/" -mindepth 1 | wc -l); echo "all, $n there" >> ran.txt; echo two > "$FACTORY_RERUN_DIR/failed"; ${more}; exit 1`;
  const cases = {
    "a tracked file changed": "echo x >> ui/app.css",
    "a signal": "[ -e once ] || { touch once; kill -KILL $$; }",
    "a folder in it cannot be emptied": 'mkdir "$FACTORY_RERUN_DIR/x"; touch "$FACTORY_RERUN_DIR/x/f"; chmod 500 "$FACTORY_RERUN_DIR/x"; echo x >> ui/app.css',
    "a link to an older list in its place": 'rm -r "$FACTORY_RERUN_DIR"; ln -s "$PWD/old" "$FACTORY_RERUN_DIR"',
    "a link in place of the check's folder": 'd=$(dirname "$FACTORY_RERUN_DIR"); rm -r "$d"; ln -s "$PWD/old" "$d"',
  };
  for (const [what, more] of Object.entries(cases)) {
    const s = await uiJob({ test: all(more), rerun: { test: "echo only >> ran.txt" } }, "old\nonce\n");
    writeFiles(s.jobWt, { "old/failed": "one", "old/list/failed": "one" });
    const r = await runs(s);
    for (const folder of rerunFolders(s)) execFileSync("chmod", ["-R", "u+rwx", join(s.jobDir, folder)]);
    assert.deepEqual([r.code, ran(s.jobWt)], [1, ["gate", "all, 0 there", "all, 0 there"]], `${what}: ${r.error}`);
    assert.deepEqual([readdirSync(join(s.jobWt, "old")).sort(), readdirSync(join(s.jobWt, "old/list"))], [["failed", "list"], ["failed"]], what);
  }
});

test("a link in the rerun folder counts as left there, and what it points to stays", async () => {
  const s = await uiJob({ test: 'ln -s "$PWD/old" "${FACTORY_RERUN_DIR:?}/x"; exit 1', rerun: { test: "echo only >> ran.txt" } }, "old\n");
  writeFiles(s.jobWt, { "old/failed": "one" });
  assert.equal((await runs(s)).code, 0);
  assert.deepEqual([ran(s.jobWt), rerunFolders(s), readdirSync(join(s.jobWt, "old"))], [["gate", "only"], [], ["failed"]]);
});

test("every step starts with an empty rerun folder: the next one, the next check, and one that finds an older folder at its place", async () => {
  const count = ': "${FACTORY_RERUN_DIR:?}"; find "$FACTORY_RERUN_DIR/" -mindepth 1 | wc -l >> ran.txt; echo two > "$FACTORY_RERUN_DIR/failed"; exit 1';
  const s = await uiJob({ test: count, e2e: `true; ${count}`, rerun: { test: "false", e2e: "false" } }, "old\n");
  assert.equal((await runs(s)).code, 1);
  assert.equal((await runs(s)).code, 1);
  // Left by a check that was killed: the folders of number 3, then of number 4 links in their place.
  for (const inner of ["list", "failed", "a/b"]) writeFiles(s.jobDir, { [`rerun-check-3-step1/${inner}/failed`]: "one", [`rerun-check-3-step2/${inner}/failed`]: "one" });
  assert.equal((await runs(s)).code, 1);
  writeFiles(s.jobWt, { "old/failed": "one", "old/list/failed": "one" });
  for (const step of ["step1", "step2"]) symlinkSync(join(s.jobWt, "old"), join(s.jobDir, `rerun-check-4-${step}`));
  assert.equal((await runs(s)).code, 1);
  assert.deepEqual(ran(s.jobWt).filter((l) => l !== "gate").map((l) => l.trim()), Array(8).fill("0"));
  assert.deepEqual(rerunFolders(s), []);
  assert.deepEqual([readdirSync(join(s.jobWt, "old")).sort(), readdirSync(join(s.jobWt, "old/list"))], [["failed", "list"], ["failed"]]);
});

test("Playwright's own variable is enough: a first run that writes only that file gets rerun", async () => {
  const s = await uiJob({ e2e: 'echo all >> ran.txt; echo two > "$PLAYWRIGHT_LAST_RUN_OUTPUT_FILE"; exit 1',
    rerun: { e2e: 'echo "only $(cat "$PLAYWRIGHT_LAST_RUN_OUTPUT_FILE")" >> ran.txt' } });
  assert.equal((await runs(s)).code, 0);
  assert.deepEqual(ran(s.jobWt), ["gate", "all", "only two"]);
});

test("without rerun a step gets no folder and the log says what it said before", async () => {
  // Unset here: the suite itself may run in a step with rerun.
  const before = { FACTORY_RERUN_DIR: process.env.FACTORY_RERUN_DIR, PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE };
  for (const name of Object.keys(before)) delete process.env[name];
  try {
    // rerun is set for the other step only.
    const s = await uiJob({ test: 'echo "dir=$FACTORY_RERUN_DIR$PLAYWRIGHT_LAST_RUN_OUTPUT_FILE"; exit 1', e2e: "true", rerun: { e2e: "true" } });
    const r = await runs(s);
    assert.deepEqual([r.code, r.json.steps[1].retried, "rerun" in r.json.steps[1]], [1, true, false]);
    assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"),
      /\[ui test\]\ndir=\n→ exit 1 \([\d.]+s\)\n\n# rerun after exit 1\ndir=\n→ exit 1 \([\d.]+s\)\n/);
  } finally {
    for (const [name, value] of Object.entries(before)) if (value !== undefined) process.env[name] = value;
  }
});

/** A job that changed ui, whose e2e step is the stand-in for Playwright. @param {object} [ui] more of ui @param {string[]} [flags] @param {object} [components] more of them */
async function playJob(ui = {}, flags = [], components = {}) {
  const s = await startedJob({ config: { version: 1, components: { ui: { paths: ["ui/**"], e2e: "pnpm e2e", ...ui }, ...components } }, files: PLAY_FILES });
  commit(s.jobWt, { "ui/app.css": "x" });
  installPlaywright(s.jobWt, ...flags);
  return s;
}
const FULL_AGAIN = "# rerun after exit 1, the whole step: a --full check repeats everything";
/** Its last step as [code, rerun, whole, reused]. @param {any} r */
const lastStep = (r) => (({ code, rerun, whole, reused }) => [code, rerun, whole, reused])(r.steps.at(-1));

test("auto-rerun AC1 a red Playwright step during a job repeats only its red tests, with nothing in project.json", async () => {
  const s = await playJob();
  const { code, r } = await check(s);
  assert.deepEqual([code, played(s.jobWt)], [0, ["test", ONLY_ARGS]]);
  assert.deepEqual([lastStep(r), r.steps[0].flaky, r.flaky], [[0, PLAY_ONLY, false, undefined], { code: 1 }, ["pnpm e2e"]]);
  assert.deepEqual(rerunLines(s), [`# rerun after exit 1, only what failed: ${PLAY_ONLY}`]);
  assert.deepEqual(rerunFolders(s), []);
});

test("auto-rerun AC2 a --full check repeats the whole step, also with a rerun in project.json", async () => {
  const s = await playJob();
  const { code, r } = await check(s, "--full");
  assert.deepEqual([code, played(s.jobWt), lastStep(r)], [1, ["test", AGAIN_ARGS], [1, undefined, undefined, undefined]]);
  assert.deepEqual(rerunLines(s), [FULL_AGAIN]);
  // Its commands write their list into the folder, so they need it here too, empty for each run.
  const all = (/** @type {string} */ name) => `n=$(find "\${FACTORY_RERUN_DIR:?}/" -mindepth 1 | wc -l); echo "${name}, $n there" >> ran.txt; echo x > "$FACTORY_RERUN_DIR/failed"; exit 1`;
  const own = await uiJob({ test: all("test"), e2e: all("e2e"), rerun: { test: "echo only >> ran.txt", e2e: "echo only >> ran.txt" } });
  const red = await check(own, "--full");
  assert.deepEqual([red.code, lastStep(red.r)], [1, [1, "echo only >> ran.txt", true, undefined]]);
  assert.deepEqual(ran(own.jobWt).slice(-4), ["test, 0 there", "test, 0 there", "e2e, 0 there", "e2e, 0 there"]);
  assert.deepEqual([rerunLines(own), rerunFolders(own)], [[FULL_AGAIN, FULL_AGAIN], []]);
});

test("auto-rerun AC3 a --full check runs a step again that only single tests made green, and reuses one from a whole run", async () => {
  const s = await playJob();
  assert.equal((await check(s)).code, 0);
  played(s.jobWt);
  const full = await check(s, "--full");
  assert.deepEqual([full.code, played(s.jobWt), lastStep(full.r)], [1, ["test", AGAIN_ARGS], [1, undefined, undefined, undefined]]);
  // green: the first run. nolist: the second one, of the whole step, because the first left no list.
  for (const [flag, ranFirst] of /** @type {[string, string[]][]} */ ([["green", ["test"]], ["nolist", ["test", AGAIN_ARGS]]])) {
    const t = await playJob({}, [flag]);
    const first = await check(t);
    assert.deepEqual([first.code, played(t.jobWt), lastStep(first.r)], [0, ranFirst, [0, PLAY_ONLY, true, undefined]], flag);
    const again = await check(t, "--full");
    assert.deepEqual([again.code, played(t.jobWt), lastStep(again.r)], [0, [], [0, undefined, undefined, "check-1"]], flag);
  }
});

test("auto-rerun AC4 the next check during the job reuses it and says so, and a --full check does not take it from there either", async () => {
  const s = await playJob();
  assert.equal((await check(s)).code, 0);
  assert.deepEqual(lastStep((await check(s)).r), [0, PLAY_ONLY, false, "check-1"]);
  rmSync(join(s.jobDir, "check-1.json"));
  assert.deepEqual(lastStep((await check(s)).r), [0, PLAY_ONLY, false, "check-1"]);
  played(s.jobWt);
  assert.deepEqual([(await check(s, "--full")).code, played(s.jobWt)], [1, ["test", AGAIN_ARGS]]);
});

test("auto-rerun a check that ended early after such a step: the next one reuses it, a --full check does not", async () => {
  for (const [args, again, last] of /** @type {[string[], string[], any[]][]} */ ([[[], [], [0, PLAY_ONLY, false, "partial-check-1"]], [["--full"], ["test", AGAIN_ARGS], [1, undefined, undefined, undefined]]])) {
    const s = await playJob({}, ["move"], { web: { paths: ["web/**"], test: "[ ! -e move ] || git commit -q --allow-empty -m moved" } });
    commit(s.jobWt, { "web/a.css": "x" });
    assert.equal((await runs(s)).code, 3);
    rmSync(join(s.jobWt, "move"));
    played(s.jobWt);
    const { r } = await check(s, ...args);
    assert.deepEqual([played(s.jobWt), lastStep({ steps: r.steps.slice(0, 1) })], [again, last]);
  }
});

test("auto-rerun a result of 0.35.0 that does not say which run made a step with rerun green: a --full check runs it", async () => {
  const s = await playJob({}, ["green"]);
  assert.equal((await check(s)).code, 0);
  const old = readJob(s, "check-1.json");
  assert.equal(old.steps[0].whole, true);
  delete old.steps[0].whole;
  writeFiles(s.jobDir, { "check-1.json": JSON.stringify(old) });
  played(s.jobWt);
  assert.deepEqual(lastStep((await check(s)).r), [0, PLAY_ONLY, false, "check-1"]);
  assert.deepEqual([(await check(s, "--full")).code, played(s.jobWt)], [0, ["test"]]);
});

test("auto-rerun a first run that failed outside its tests: Playwright's list is empty, so the whole step runs again and counts as whole", async () => {
  const s = await playJob({}, ["crash"]);
  const { code, r } = await check(s);
  assert.deepEqual([code, played(s.jobWt), lastStep(r)], [0, ["test", AGAIN_ARGS], [0, PLAY_ONLY, true, undefined]]);
  assert.deepEqual(rerunLines(s), ["# rerun after exit 1, the whole step: the first run failed outside its tests"]);
});

test("auto-rerun the command comes from the files of the worktree that is checked: a job that changes them gets the whole step", async () => {
  for (const [files, why] of /** @type {[Record<string, string>, string][]} */ ([
    [{ "playwright.config.ts": "export default { globalTimeout: 1000 };\n" }, "playwright.config.ts has globalTimeout: a rerun could miss tests"],
    [{ "package.json": "{ broken" }, "package.json cannot be read"],
  ])) {
    const s = await playJob();
    commit(s.jobWt, files);
    assert.equal((await check(s)).code, 1);
    assert.deepEqual(rerunLines(s), [`# rerun after exit 1, the whole step: ${why}`]);
  }
});

test("auto-rerun AC6 turned off, or no command that fits: the whole step runs again, and the log says why", async () => {
  for (const [ui, line] of /** @type {[object, string][]} */ ([
    [{ rerun: { e2e: null } }, "# rerun after exit 1"],
    [{ e2e: "pnpm e2e --max-failures=1" }, "# rerun after exit 1, the whole step: with --max-failures a rerun could miss tests"],
  ])) {
    const s = await playJob(ui);
    const { code, r } = await check(s);
    assert.deepEqual([code, played(s.jobWt).length, lastStep(r), rerunLines(s)], [1, 2, [1, undefined, undefined, undefined], [line]]);
  }
});

/** An e2e step that writes screenshots of the tests a and b, then is red; its rerun clears them, as Playwright does, and runs only b. */
const SHOTS_LIST = 'mkdir -p test-results/a test-results/b; echo first > test-results/a/shot.png; echo first > test-results/b/shot.png; '
  + 'touch test-results/b/test-failed-1.png; echo b > "$FACTORY_RERUN_DIR/failed"; exit 1';
const SHOTS_ONLY = "rm -r test-results; mkdir -p test-results/b; echo second > test-results/b/shot.png";

test("rerun clears the screenshots of the tests that passed: the reviewers still get them all, the rerun's win (Review Focus 2)", async () => {
  for (const [args, below] of /** @type {const} */ ([[[], ""], [["--task", "t1-contract"], "tasks/t1-contract"]])) {
    const s = await uiJob({ e2e: SHOTS_LIST, rerun: { e2e: SHOTS_ONLY } });
    small(s);
    writeFiles(s.jobDir, { [join("screenshots", below, "old.png")]: "" });
    const r = await runs(s, ...args);
    assert.deepEqual([r.code, r.json.screenshots], [0, 2], r.error);
    const shots = join(s.jobDir, "screenshots", below);
    assert.equal(r.json.shots, shots);
    assert.deepEqual(readdirSync(shots).sort(), ["a", "b"]);
    assert.deepEqual([readdirSync(join(shots, "a")), readdirSync(join(shots, "b"))], [["shot.png"], ["shot.png"]]);
    assert.deepEqual(["a", "b"].map((t) => readFileSync(join(shots, t, "shot.png"), "utf8")), ["first\n", "second\n"]);
    assert.deepEqual(rerunFolders(s), []);
  }
});

test("two e2e steps, rerun only in the first: the second one keeps the screenshots only the first run of that had; without rerun it removes them, as before", async () => {
  for (const [rerun, want] of /** @type {const} */ ([[{ e2e: SHOTS_ONLY }, ["a", "b", "c"]], [null, ["c"]]])) {
    const c = "mkdir -p test-results/c; touch test-results/c/shot.png";
    const s = await startedJob({ files: IGNORE, config: { version: 1, screenshots: "test-results/**/*.png", components: {
      one: { paths: ["ui/**"], e2e: rerun ? SHOTS_LIST : SHOTS_ONLY.replace("rm -r test-results; ", ""), rerun },
      two: { paths: ["ui/**"], e2e: rerun ? c : `rm -r test-results; ${c}` } } } });
    commit(s.jobWt, { "ui/app.css": "x" });
    const r = await runs(s);
    assert.deepEqual([r.code, r.json.screenshots, readdirSync(join(s.jobDir, "screenshots")).sort()], [0, want.length, want], r.error);
  }
});

test("screenshots and rerun: a red second run keeps them all too, the whole step again counts only what is there after it", async () => {
  const red = await uiJob({ e2e: SHOTS_LIST, rerun: { e2e: `${SHOTS_ONLY}; exit 1` } });
  const r = await runs(red);
  assert.deepEqual([r.code, r.json.screenshots, readdirSync(join(red.jobDir, "screenshots")).sort()], [1, 2, ["a", "b"]]);
  const whole = await uiJob({ e2e: `if [ -e once ]; then ${SHOTS_ONLY}; else touch once; mkdir -p test-results/a; touch test-results/a/shot.png; false; fi`,
    rerun: { e2e: "true" } }, "once\n");
  const again = await runs(whole);
  assert.deepEqual([again.code, again.json.screenshots, readdirSync(join(whole.jobDir, "screenshots"))], [0, 1, ["b"]]);
});

test("a rerun that puts a link in place of the kept screenshots: nothing of what it points to is copied or removed", async () => {
  // The kept ones lie beside the folder of the list; what a link there points to is no screenshot of this check.
  const swap = 'd=$(dirname "${FACTORY_RERUN_DIR:?}") || exit 9; for f in "$d"/*; do [ "$f" = "$FACTORY_RERUN_DIR" ] || { rm -r "$f"; ln -s "$PWD/old" "$f"; }; done';
  const s = await uiJob({ e2e: SHOTS_LIST, rerun: { e2e: `${SHOTS_ONLY}; ${swap}` } }, "old\n");
  writeFiles(s.jobWt, { "old/secret.png": "secret" });
  const r = await runs(s);
  assert.deepEqual([r.code, r.json.screenshots, readdirSync(join(s.jobDir, "screenshots"))], [0, 1, ["b"]], r.error);
  assert.deepEqual([readdirSync(join(s.jobWt, "old")), rerunFolders(s)], [["secret.png"], []]);
});

test("a commit during rerun stops the check: exit 3, the screenshots that were there stay, the step is not kept", async () => {
  const s = await uiJob({ e2e: SHOTS_LIST, rerun: { e2e: `${SHOTS_ONLY}; git commit -q --allow-empty -m moved` } });
  writeFiles(s.jobDir, { "screenshots/old.png": "" });
  const r = await runs(s);
  assert.deepEqual([r.code, r.error], [3, "the code changed while the check ran: run factory check 001-export again"]);
  assert.deepEqual([readdirSync(join(s.jobDir, "screenshots")), rerunFolders(s)], [["old.png"], []]);
  assert.deepEqual(commands(readJob(s, "partial-check-1.json")), ["echo gate >> ran.txt"]);
});

test("a check that ends after a step with rerun was flaky: the next one reuses it, still flaky", async () => {
  const s = await startedJob({ config: { version: 1, components: { core: { paths: ["src/**"], test: LIST, rerun: { test: ONLY },
    e2e: "[ ! -e move ] || git commit -q --allow-empty -m moved" } } }, files: { ".gitignore": "ran.txt\nmove\n" } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFileSync(join(s.jobWt, "move"), "");
  assert.equal((await runs(s)).code, 3);
  rmSync(join(s.jobWt, "move"));
  const r = await runs(s);
  assert.equal(r.code, 0, r.error);
  assert.deepEqual(ran(s.jobWt), ["all", "only two"]);
  assert.deepEqual(r.json.steps.map((/** @type {any} */ x) => [x.kind, x.reused, x.flaky]), [["test", "partial-check-1", { code: 1 }], ["e2e", undefined, undefined]]);
  assert.deepEqual(r.json.flaky, [LIST]);
});

test("a rerun folder that cannot be removed: a warning at the end, the next step with rerun and the result are the same", { skip: process.getuid?.() === 0 && "chmod does not stop root" }, async (t) => {
  const stuck = 'mkdir "${FACTORY_RERUN_DIR:?}/x"; touch "$FACTORY_RERUN_DIR/x/f"; chmod 500 "$FACTORY_RERUN_DIR/x"; echo "$FACTORY_RERUN_DIR" >> ran.txt; exit 1';
  const s = await uiJob({ test: stuck, rerun: { test: "true", e2e: ONLY }, e2e: LIST });
  t.after(() => { for (const f of ran(s.jobWt)) if (existsSync(join(f, "x"))) chmodSync(join(f, "x"), 0o700); });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0);
  assert.deepEqual(ran(s.jobWt).slice(2), ["all", "only two"]);
  assert.equal(c.errors.length, 1, c.errors.join("\n"));
  assert.match(c.errors[0], /^the folder .*rerun-check-1-step1 could not be removed \(EACCES.*\): it stays until you remove it$/);
  assert.deepEqual(rerunFolders(s), ["rerun-check-1-step1"]);
});

/** Runs the tests a and b, each red while its file says BROKEN; b also until the file `once` is there. What is red it says in its folder. */
const AB = 'echo all >> ran.txt; red=; for t in a b; do ! grep -q BROKEN "src/$t.ts" || red="$red $t"; done; '
  + '[ -e once ] || { touch once; red="$red b"; }; echo $red > "${FACTORY_RERUN_DIR:?}/failed"; [ -z "$red" ]';
const AB_ONLY = 'echo "only $(cat "${FACTORY_RERUN_DIR:?}/failed")" >> ran.txt; for t in $(cat "$FACTORY_RERUN_DIR/failed"); do ! grep -q BROKEN "src/$t.ts" || exit 1; done';
/** @param {Record<string, string>} [files] of the job's branch, beside src/a.ts and src/b.ts */
async function abJob(files = {}) {
  const s = await startedJob({ files: { ".gitignore": "ran.txt\nonce\n" }, config: { version: 1, components: {
    core: { paths: ["src/**"], test: AB, rerun: { test: AB_ONLY }, e2e: "echo e2e >> ran.txt" } } } });
  commit(s.jobWt, { "src/a.ts": "fine\n", "src/b.ts": "fine\n", ...files });
  return s;
}
/** The first of `happens` right after the first run of a command that matches `re`, the second after the second run. @param {any} c @param {RegExp} re @param {...() => void} happens */
function afterFirst(c, re, ...happens) {
  const sh = c.sh;
  c.sh = async (/** @type {string} */ command, /** @type {any} */ opts) => {
    const r = await sh(command, opts);
    if (re.test(command)) happens.shift()?.();
    return r;
  };
  return c;
}

test("b is fixed and a is broken between the two runs: the whole step runs again and is red, the log names the files", async () => {
  const s = await abJob({ "src/b.ts": "BROKEN\n" });
  writeFileSync(join(s.jobWt, "once"), "");
  const c = afterFirst(s.ctx({ env: FAST }), /echo all/, () => writeFiles(s.jobWt, { "src/b.ts": "fine\n", "src/a.ts": "BROKEN\n" }));
  assert.equal(await main(["check", "001-export", "--json"], c), 1);
  assert.deepEqual(ran(s.jobWt), ["all", "all", "e2e"]);
  assert.deepEqual(rerunLines(s), ["# rerun after exit 1, the whole step: src/a.ts, src/b.ts changed during the first run"]);
});

test("a is broken while rerun runs only b: green, but the step counts for no code; after the commit it runs at HEAD and is red", async () => {
  for (const ended of [false, true]) {
    const s = await abJob();
    const c = during(s.ctx({ env: FAST }), /echo "only/, () => writeFiles(s.jobWt, { "src/a.ts": "BROKEN\n" }));
    if (ended) await assert.rejects(main(["check", "001-export"], endsAt(c, /e2e/)), /ended here/);
    else assert.equal(await main(["check", "001-export"], c), 0);
    const st = readJob(s, `${ended ? "partial-" : ""}check-1.json`).steps[0];
    assert.deepEqual([st.code, st.flaky, typeof st.treeId === "string"], [0, { code: 1 }, false]);
    for (const when of ["before", "after"]) {
      if (when === "after") commit(s.jobWt, { "src/a.ts": "BROKEN\n" });
      const { code, r } = await check(s);
      assert.deepEqual([code, r.clean, sources(r)[0]], [1, when === "after", ["test", 1, undefined]], `${when} the commit, ended ${ended}`);
    }
  }
});

test("what counts as changed between the two runs: tracked files and untracked ones of a component, up to three by name", async () => {
  /** @type {[string, (wt: string) => void, string|null][]} */
  const cases = [
    ["five files", (wt) => writeFiles(wt, Object.fromEntries(["a", "b", "c", "d", "e"].map((f) => [`src/${f}.ts`, "new\n"]))), "src/a.ts, src/b.ts, src/c.ts and 2 more"],
    ["one that was edited before, too", (wt) => writeFiles(wt, { "src/edited.ts": "again\n" }), "src/edited.ts"],
    ["an edit taken back", (wt) => git(wt, "checkout", "-q", "src/edited.ts"), "src/edited.ts"],
    ["a tracked file removed", (wt) => rmSync(join(wt, "src/a.ts")), "src/a.ts"],
    ["only its mode", (wt) => chmodSync(join(wt, "src/a.ts"), 0o755), "src/a.ts"],
    ["a tracked file in no component", (wt) => writeFiles(wt, { "notes ä.txt": "new\n" }), "notes ä.txt"],
    ["an untracked file of a component", (wt) => writeFiles(wt, { "src/new.ts": "x\n" }), "src/new.ts"],
    ["one that is gone", (wt) => rmSync(join(wt, "src/was.ts")), "src/was.ts"],
    ["an untracked file elsewhere", (wt) => writeFiles(wt, { "report.txt": "x\n" }), null],
    ["the same content again", (wt) => writeFiles(wt, { "src/edited.ts": "edited\n" }), null],
  ];
  for (const [what, happens, names] of cases) {
    const s = await abJob({ "src/edited.ts": "x\n", "notes ä.txt": "x\n" });
    writeFiles(s.jobWt, { "src/edited.ts": "edited\n", "src/was.ts": "x\n" });
    assert.equal(await main(["check", "001-export"], afterFirst(s.ctx({ env: FAST }), /echo all/, () => happens(s.jobWt))), 0, what);
    assert.deepEqual(rerunLines(s), [`# rerun after exit 1, ${names ? `the whole step: ${names} changed during the first run` : `only what failed: ${AB_ONLY}`}`], what);
  }
});

test("a commit between the two runs ends the check at once: exit 3, no second run", async () => {
  // Also when the whole step would run again: the first run left nothing, a signal ended it, or the step has no rerun.
  for (const more of ["", 'rm "$FACTORY_RERUN_DIR/failed"; ', "kill -KILL $$; ", null]) {
    const s = await uiJob(more === null ? { test: "echo all >> ran.txt; exit 1" } : { test: LIST.replace("exit 1", `${more}exit 1`), rerun: { test: ONLY } });
    const c = afterFirst(s.ctx({ env: FAST }), /echo all/, () => git(s.jobWt, "commit", "-q", "--allow-empty", "-m", "moved"));
    assert.equal(await main(["check", "001-export", "--json"], c), 3, `${more}`);
    assert.equal(lastJson(c).error, "the code changed while the check ran: run factory check 001-export again");
    assert.deepEqual([ran(s.jobWt), rerunLines(s), rerunFolders(s)], [["gate", "all"], [], []], `${more}`);
    assert.match(readFileSync(join(s.jobDir, "check-1.log"), "utf8"), /\n# the code changed: check stopped\n$/);
  }
});

test("a tracked file is edited while a step runs once: no later check reuses the step, from the final or the partial file", async () => {
  for (const ended of [false, true]) {
    const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    // The test has read the old file when the new one comes.
    const c = afterFirst(s.ctx({ env: FAST }), /echo test/, () => writeFiles(s.jobWt, { "src/types.ts": "BROKEN\n" }));
    if (ended) await assert.rejects(main(["check", "001-export"], endsAt(c, /e2e/)), /ended here/);
    else assert.equal(await main(["check", "001-export"], c), 0);
    for (const when of ["before", "after"]) {
      if (when === "after") commit(s.jobWt, { "src/types.ts": "BROKEN\n" });
      const { code, r } = await check(s);
      assert.deepEqual([code, sources(r)[0]], [1, ["test", 1, undefined]], `${when} the commit, ended ${ended}`);
    }
  }
});

test("a first run ended by a signal may have written half a list: the whole step runs again", async () => {
  for (const [signal, exit] of [["KILL", 137], ["TERM", 143]]) {
    const s = await uiJob({ test: `echo all >> ran.txt; echo two > "$FACTORY_RERUN_DIR/failed"; [ -e once ] || { touch once; kill -${signal} $$; }`, rerun: { test: ONLY } }, "once\n");
    const r = await runs(s);
    assert.deepEqual([r.code, r.json.steps[1].flaky], [0, { code: exit }], r.error);
    assert.deepEqual(ran(s.jobWt), ["gate", "all", "all"]);
    assert.deepEqual(rerunLines(s), [`# rerun after exit ${exit}, the whole step: the first run was ended by a signal`]);
  }
});

/** An e2e step whose first run makes these screenshots and is red; its rerun clears them and makes the others. @param {string[]} first @param {string[]} second */
const shotsOf = (first, second) => {
  const make = (/** @type {string[]} */ names, /** @type {string} */ text) => names.map((f) => `mkdir -p "$(dirname "test-results/${f}")"; echo ${text} > "test-results/${f}"; `).join("");
  return { e2e: `${make(first, "first")}echo b > "\${FACTORY_RERUN_DIR:?}/failed"; exit 1`, rerun: { e2e: `rm -r test-results; ${make(second, "second")}true` } };
};
/** What is in JOB/screenshots, with its text. @param {any} s */
const shotsIn = (s) => Object.fromEntries(readdirSync(join(s.jobDir, "screenshots"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name)).sort().map((f) => [relative(join(s.jobDir, "screenshots"), f), readFileSync(f, "utf8").trim()]));

test("a screenshot is a file in one run and a folder in the other: the second run's wins, nothing is said", async () => {
  for (const [first, second] of [[["x.png", "a/1.png"], ["x.png/1.png"]], [["x.png/1.png", "x.png/y/2.png", "a/1.png"], ["x.png"]]]) {
    const s = await uiJob(shotsOf(first, second));
    const c = s.ctx();
    assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
    assert.deepEqual([shotsIn(s), c.errors], [{ "a/1.png": "first", [second[0]]: "second" }, []]);
    assert.equal(lastJson(c).screenshots, 2);
  }
});

test("two e2e steps: the second one's screenshot wins over one only the first run of the other had, also as a folder", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, screenshots: "test-results/**/*.png", components: {
    one: { paths: ["ui/**"], ...shotsOf(["x.png", "y.png", "z.png"], ["b.png"]) },
    two: { paths: ["ui/**"], e2e: "mkdir -p test-results/x.png; echo two > test-results/x.png/1.png; echo two > test-results/y.png" } } } });
  commit(s.jobWt, { "ui/app.css": "x" });
  const r = await runs(s);
  assert.deepEqual([r.code, r.json.screenshots], [0, 4], r.error);
  assert.deepEqual(shotsIn(s), { "b.png": "second", "x.png/1.png": "two", "y.png": "two", "z.png": "first" });
});

test("two e2e steps with rerun had a picture of the same name only in their first runs: the later step's is the newer one", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, screenshots: "test-results/**/*.png", components: Object.fromEntries(["one", "two"].map((name) => {
    const { e2e, rerun } = shotsOf(["x.png", `only-${name}.png`], [`${name}.png`]);
    return [name, { paths: ["ui/**"], e2e: e2e.replaceAll("first", name), rerun }];
  })) } });
  commit(s.jobWt, { "ui/app.css": "x" });
  const r = await runs(s);
  assert.deepEqual([r.code, r.json.screenshots], [0, 5], r.error);
  assert.deepEqual(shotsIn(s), { "one.png": "second", "only-one.png": "one", "only-two.png": "two", "two.png": "second", "x.png": "two" });
});

const NOT_ROOT = { skip: process.getuid?.() === 0 && "chmod does not stop root" };

test("the first run's screenshots cannot be set aside: the whole step runs again, the log says so, and the check goes on", NOT_ROOT, async () => {
  // The file nobody can read stays in the worktree: it is no reason to end the check after the second run either.
  const s = await uiJob({ e2e: `${SHOTS}; touch test-results/a/locked.png; chmod 000 test-results/a/locked.png; echo all >> ran.txt; echo x > "$FACTORY_RERUN_DIR/failed"; [ -e once ] || { touch once; exit 1; }`,
    rerun: { e2e: "echo only >> ran.txt" } }, "once\n");
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
  assert.deepEqual(ran(s.jobWt), ["gate", "all", "all"]);
  const lines = rerunLines(s);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^# rerun after exit 1, the whole step: the screenshots of the first run could not be set aside \(EACCES.*locked\.png.*\)$/);
  assert.deepEqual([Object.keys(shotsIn(s)), lastJson(c).screenshots, rerunFolders(s)], [["a/shot.png"], 1, []]);
  assert.equal(c.errors.length, 1, c.errors.join("\n"));
  assert.match(c.errors[0], /^a screenshot could not be copied \(EACCES.*locked\.png.*\): the reviewers do not get it$/);
});

test("a link among the screenshots is left out with a warning, whatever it points to, and is no reason to repeat the whole step; a hard link is a picture", async () => {
  const links = 'echo secret > "../secret.txt"; ln -sfn "$PWD/../secret.txt" test-results/a/link.png; ln -sfn nowhere test-results/a/gone.png; ln -f test-results/a/shot.png test-results/a/twin.png';
  for (const rerun of [undefined, { e2e: "echo only >> ran.txt" }]) {
    const s = await uiJob({ e2e: `${SHOTS}; ${links}; echo all >> ran.txt${rerun ? '; echo x > "$FACTORY_RERUN_DIR/failed"; exit 1' : ""}`, ...(rerun ? { rerun } : {}) });
    const c = s.ctx();
    assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
    assert.deepEqual([ran(s.jobWt).slice(1), rerunLines(s).length], [rerun ? ["all", "only"] : ["all"], rerun ? 1 : 0]);
    assert.deepEqual([shotsIn(s), lastJson(c).screenshots], [{ "a/shot.png": "", "a/twin.png": "" }, 2]);
    assert.equal(c.errors.length, 1, c.errors.join("\n"));
    assert.match(c.errors[0], /^2 screenshots could not be copied \(.*test-results\/a\/(link|gone)\.png is a link or no file\): the reviewers do not get them$/);
  }
});

test("the first run's screenshots cannot be put into JOB/screenshots: a warning, the check goes on with the others", async () => {
  const s = await uiJob(shotsOf(["tasks/1.png", "tasks/2.png", "a/1.png"], ["b/1.png"]));
  // The tasks' own folder is left alone: here it is a file, so nothing can lie in it.
  writeFiles(s.jobDir, { "screenshots/tasks": "" });
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
  assert.deepEqual(shotsIn(s), { "a/1.png": "first", "b/1.png": "second", tasks: "" });
  assert.equal(lastJson(c).screenshots, 2);
  assert.equal(c.errors.length, 1, c.errors.join("\n"));
  assert.match(c.errors[0], /^2 screenshots could not be copied \(.*\/screenshots\/tasks is not a real folder \(a symlink, file or FIFO\)\): the reviewers do not get them$/);
});

/** A folder outside the job with files nobody may touch. @param {any} s */
function precious(s) {
  const dir = join(s.home, "precious");
  writeFiles(dir, { "mine.txt": "mine", "tasks/mine.txt": "mine", "tasks/t1-contract/mine.txt": "mine", "t1-contract/mine.txt": "mine" });
  const all = () => readdirSync(dir, { recursive: true }).sort();
  const before = all();
  return { dir, untouched: () => assert.deepEqual(all(), before) };
}
/** The one line about the reviewers' folder. @param {string} path */
const noFolderLine = (path) => `${path} is not a real folder (a symlink, file or FIFO): the reviewers get no screenshots from this check. Make it a real folder`;
const TASK = ["--task", "t1-contract"];

for (const [place, args] of /** @type {const} */ ([["screenshots", []], ["screenshots", TASK], ["screenshots/tasks", TASK], ["screenshots/tasks/t1-contract", TASK]]))
  test(`JOB/${place} is a link or a file: nothing is removed or copied there, one warning, and the check goes on, with and without rerun ${args}`, async () => {
    const two = { one: { paths: ["ui/**"], ...shotsOf(["x.png", "a/1.png"], ["b/1.png"]) }, two: { paths: ["ui/**"], e2e: SHOTS } };
    for (const kind of ["link", "dangling link", "file"]) for (const components of [two, { two: two.two }]) {
      const s = await startedJob({ files: IGNORE, config: { version: 1, screenshots: "test-results/**/*.png", components } });
      small(s);
      commit(s.jobWt, { "ui/app.css": "x" });
      const out = precious(s), at = join(s.jobDir, place);
      mkdirSync(join(at, ".."), { recursive: true });
      if (kind === "file") writeFileSync(at, "mine");
      else symlinkSync(kind === "link" ? out.dir : join(s.home, "nowhere"), at);
      const c = s.ctx();
      assert.equal(await main(["check", "001-export", ...args, "--json"], c), 0, c.output.join("\n"));
      const r = lastJson(c);
      assert.deepEqual([r.ok, r.shots, r.screenshots, c.errors], [true, null, 0, [noFolderLine(at)]], kind);
      out.untouched();
      assert.equal(existsSync(join(s.home, "nowhere")), false);
      if (kind === "file") assert.equal(readFileSync(at, "utf8"), "mine");
    }
  });

test("a reused e2e step and a link in place of a screenshots folder: nothing is removed or copied there, a warning, and the check goes on", async () => {
  /** @type {[string, boolean][]} the folder that becomes a link; does a job check run before that? */
  const cases = [["screenshots", false], ["screenshots/tasks", false], ["screenshots", true]];
  for (const [place, before] of cases) {
    const s = await uiJob({ e2e: SHOTS });
    small(s);
    assert.equal((await runs(s, ...TASK)).code, 0);
    if (before) {
      assert.equal((await runs(s)).json.screenshots, 1);
      rmSync(join(s.jobDir, "check-t1-contract-1.json"));
    }
    const out = precious(s), at = join(s.jobDir, place);
    writeFiles(out.dir, { "tasks/t1-contract/a/shot.png": "mine", "t1-contract/a/shot.png": "mine", "a/shot.png": "mine" });
    const names = readdirSync(out.dir, { recursive: true }).sort();
    rmSync(at, { recursive: true });
    symlinkSync(out.dir, at);
    const c = s.ctx();
    assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
    const r = lastJson(c), what = `${place}, a job check before: ${before}`;
    assert.ok(r.steps.at(-1).reused, what);
    assert.deepEqual([r.shots, r.screenshots, c.errors], [null, 0, [noFolderLine(at)]], what);
    assert.deepEqual(readdirSync(out.dir, { recursive: true }).sort(), names, what);
  }
});

test("a reused e2e step: a link among the screenshots of the earlier check is left out with a warning, the tasks' folders are no pictures of the job", async () => {
  const s = await uiJob({ e2e: SHOTS });
  small(s);
  assert.equal((await runs(s, ...TASK)).code, 0);
  symlinkSync(join(s.repo, "src/types.ts"), join(s.jobDir, "screenshots/tasks/t1-contract/a/link.png"));
  for (const warnings of [1, 0]) {
    const c = s.ctx();
    assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
    assert.deepEqual([lastJson(c).screenshots, readdirSync(join(s.jobDir, "screenshots/a")), c.errors.length], [1, ["shot.png"], warnings], c.errors.join("\n"));
  }
});

test("a picture named like the tasks' folder is not written through a link there", async () => {
  const s = await uiJob({ e2e: "mkdir -p test-results/tasks test-results/a; touch test-results/tasks/1.png test-results/a/1.png" });
  const out = precious(s);
  mkdirSync(join(s.jobDir, "screenshots"));
  symlinkSync(out.dir, join(s.jobDir, "screenshots/tasks"));
  const c = s.ctx();
  assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
  assert.equal(lastJson(c).screenshots, 1);
  assert.match(c.errors.join("\n"), /^a screenshot could not be copied \(.*\/screenshots\/tasks is not a real folder .*\): the reviewers do not get it$/);
  out.untouched();
});

test("a folder in JOB/screenshots that cannot be removed: a warning, with and without rerun, and the new screenshots come beside it", NOT_ROOT, async (t) => {
  for (const rerun of [{ e2e: "exit 1" }, undefined]) {
    const s = await uiJob({ e2e: SHOTS, ...(rerun ? { rerun } : {}) });
    writeFiles(s.jobDir, { "screenshots/old/1.png": "old", "screenshots/z.png": "old" });
    const old = join(s.jobDir, "screenshots/old");
    chmodSync(old, 0o555);
    t.after(() => chmodSync(old, 0o755));
    const c = s.ctx();
    assert.equal(await main(["check", "001-export", "--json"], c), 0, c.output.join("\n"));
    assert.deepEqual([shotsIn(s), lastJson(c).screenshots], [{ "a/shot.png": "", "old/1.png": "old" }, 1]);
    assert.equal(c.errors.length, 1, c.errors.join("\n"));
    assert.match(c.errors[0], /^the folder of the screenshots could not be made or emptied \(EACCES.*old.*\): what was there before stays$/);
  }
});

/** Round 1's reviews, all PASS, and no follow-ups: only the check can still stop factory gate. @param {any} s */
const reviewed = (s) => {
  const lanes = ["security", "ux", "ui", "code", "architecture"];
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n", ...Object.fromEntries(lanes.map((k) => [`round-1/review-${k}.md`, `VERDICT: PASS\n${k === "code" ? "\n## Spot check\n- AC1: ok\n" : ""}`])) });
  setPicks(s.repo, "001-export", 1, lanes);
};

test("a step only the job's own rerun turned green: once that command is gone it runs again, and the gate names the red check", async () => {
  // factory/ counts for no component, or only for one of its own: core's key does not know that its rerun changed.
  for (const more of [{ ignore: ["**/*.md", "factory/**"] }, { components: { root: { paths: ["factory/**"], gate: ["true"] } } }]) {
    const conf = (/** @type {object} */ core) => ({ version: 1, ...more, components: { ...more.components, core: { paths: ["src/**"], test: LIST, ...core } } });
    const s = await startedJob({ config: conf({}), files: PROJECT });
    commit(s.jobWt, { "src/types.ts": "b\n", "factory/project.json": JSON.stringify(conf({ rerun: { test: "true" } })) });
    assert.deepEqual((({ code, r }) => [code, r.flaky.length])(await check(s)), [0, 1]);
    commit(s.jobWt, { "factory/project.json": JSON.stringify(conf({})) });
    reviewed(s);
    const again = await check(s);
    assert.deepEqual([again.code, again.r.steps.at(-1).reused, again.r.steps.at(-1).code], [1, undefined, 1]);
    assert.match(await gateProblems(s), /^check-2 is red/m);
  }
});

for (const args of [["--full"], []])
  test(`an uncommitted rerun is taken back while the gate runs: core's test turns green through it on HEAD's own tree, and no later check takes that, the next one is ${args[0] ?? "during the job"}`, async () => {
    // The check has read its commands before the edit was gone, so the tree the step ran on does not have this rerun.
    const conf = (/** @type {object} */ core) => ({ version: 1, gate: ["echo gate >> ran.txt"], components: { core: { paths: ["src/**"], test: LIST, ...core } } });
    const s = await startedJob({ config: conf({}), files: PROJECT });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    const atHead = await treeId(s.ctx(), s.jobWt);
    writeFiles(s.jobWt, { "factory/project.json": JSON.stringify(conf({ rerun: { test: "true" } })) });
    assert.equal(await main(["check", "001-export"], afterFirst(s.ctx({ env: FAST }), /echo gate/, takeBack(s))), 0);
    const st = readJob(s, "check-1.json").steps[1];
    assert.deepEqual([st.code, st.flaky, st.rerun, st.treeId], [0, { code: 1 }, "true", atHead]);
    reviewed(s);
    for (const next of [args, args.length ? [] : ["--full"]]) {
      const { code, r } = await check(s, ...next);
      assert.deepEqual([code, r.clean, r.steps[1].reused, r.steps[1].code], [1, true, undefined, 1], `the next check ${next}`);
      assert.match(await gateProblems(s), /^check-\d is red/m);
    }
  });

test("a step with rerun is reused while that command stays the same: by component key, and on the same tree too", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"], test: LIST, rerun: { test: ONLY } }, ui: { paths: ["ui/**"], test: "echo ui >> ran.txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n", "ui/app.css": "x" });
  assert.equal((await check(s)).code, 0);
  assert.deepEqual(sources((await check(s)).r), [["test", 0, "check-1"], ["test", 0, "check-1"]]);
  commit(s.jobWt, { "ui/app.css": "y" });
  const byKey = (await check(s)).r.steps[0];
  assert.deepEqual([byKey.reused, byKey.byKey, byKey.rerun], ["check-1", true, ONLY]);
});

test("a result of 0.32.0, which knows no rerun: its green came from whole runs, so the step that has one now is reused too", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"], test: LIST, rerun: { test: ONLY }, e2e: "echo e2e >> ran.txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  assert.equal((await check(s)).code, 0);
  const old = readJob(s, "check-1.json");
  assert.equal(old.steps[0].rerun, ONLY);
  delete old.steps[0].rerun;
  delete old.steps[0].whole;
  writeFiles(s.jobDir, { "check-1.json": JSON.stringify(old) });
  const { r } = await check(s);
  assert.deepEqual([sources(r), r.steps[0].whole], [[["test", 0, "check-1"], ["e2e", 0, "check-1"]], true]);
});

/** Which components have a key of their own in a step's entry. @param {any} st */
const keysOf = (st) => Object.keys(st.componentKeys ?? {});

for (const [file, keeps] of /** @type {const} */ ([["ui/app.css", ["core"]], ["docs/x.md", ["core", "ui"]], ["src/a.ts", ["ui"]], ["other.txt", []]]))
  test(`${file} is edited while core's test runs: an affected check ${keeps.some((c) => c === "core") ? "still reuses that test" : "runs it again"}, a full one always runs it again`, async () => {
    for (const [how, ...args] of [["committed"], ["committed", "--full"], ["back during the next step"], ["the check ends early"]]) {
      const s = await startedJob({ files: { ...IGNORE, "docs/x.md": "x\n", "ui/app.css": "x\n", "src/a.ts": "x\n", "other.txt": "x\n" }, config: { version: 1, ignore: ["**/*.md"], gate: ["echo gate >> ran.txt"],
        components: { core: { paths: ["src/**"], test: "echo core >> ran.txt", e2e: "echo e2e >> ran.txt" }, ui: { paths: ["ui/**"], test: "echo ui >> ran.txt" } } } });
      commit(s.jobWt, { "src/types.ts": "b\n" });
      const edited = during(s.ctx({ env: FAST }), /echo core/, write(s, { [file]: "edited\n" }));
      const ended = how === "the check ends early", name = ended ? "partial-check-1" : "check-1";
      if (ended) await assert.rejects(main(["check", "001-export"], endsAt(edited, /echo e2e/)), /ended here/);
      else assert.equal(await main(["check", "001-export"], how === "committed" ? edited : during(edited, /echo e2e/, takeBack(s))), 0);
      if (how !== "back during the next step") commit(s.jobWt, { [file]: "edited\n" });
      const { r } = await check(s, ...args);
      const st = r.steps.find((/** @type {any} */ x) => x.component === "core" && x.kind === "test");
      const again = args.length || !keeps.some((c) => c === "core");
      assert.deepEqual([r.ok, r.clean, st.reused, st.byKey], [true, true, ...again ? [undefined, undefined] : [name, true]], `${how} ${args}`);
      const first = readJob(s, `${name}.json`).steps[1];
      assert.deepEqual([first.kind, first.treeId, keysOf(first)], ["test", null, keeps], how);
    }
  });

test("a file is edited between the two runs of core's test and back before it ends: the test keeps the keys of the other components only", async () => {
  for (const [file, keeps] of /** @type {const} */ ([["ui/app.css", ["core"]], ["src/a.ts", ["ui"]]])) {
    const s = await startedJob({ files: { ".gitignore": "ran.txt\nonce\n", "ui/app.css": "x\n", "src/a.ts": "x\n" }, config: { version: 1, components: {
      core: { paths: ["src/**"], test: "echo core >> ran.txt; [ -e once ] || { touch once; exit 1; }" }, ui: { paths: ["ui/**"], test: "echo ui >> ran.txt" } } } });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    assert.equal(await main(["check", "001-export"], afterFirst(s.ctx({ env: FAST }), /echo core/, write(s, { [file]: "edited\n" }), takeBack(s))), 0);
    const st = readJob(s, "check-1.json").steps[0];
    assert.deepEqual([st.code, st.flaky, st.treeId, keysOf(st)], [0, { code: 1 }, null, keeps], file);
    assert.deepEqual(sources((await check(s)).r), [["test", 0, keeps.some((c) => c === "core") ? "check-1" : undefined]], file);
  }
});

for (const edit of [true, false])
  test(`somebody's untracked file came before core's test and went during it, ${edit ? "with an" : "without any"} edit elsewhere: the test counts for nothing`, LIMIT, async (t) => {
    // The keys before and after it are the same, and without an edit also the tree is HEAD's, but the test may have been green only with that file.
    const s = await startedJob({ config: { ...NEEDS_SRC, ignore: ["**/*.md"] }, files: { ...IGNORE, "docs/x.md": "x\n" } });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    const held = await hold(t, s, "check", 2);
    const c = during(endsAt(s.ctx({ env: FAST }), /echo e2e/), /echo test/, () => {
      rmSync(join(s.jobWt, "src/new.ts"));
      if (edit) writeFiles(s.jobWt, { "docs/x.md": "edited\n" });
    });
    c.sleep = async () => {
      writeFiles(s.jobWt, { "src/new.ts": "x\n" });
      await held.release();
    };
    await assert.rejects(main(["check", "001-export"], c), /ended here/);
    const [st] = readJob(s, "partial-check-1.json").steps;
    assert.deepEqual([st.kind, st.code, "treeId" in st, keysOf(st)], ["test", 0, false, []]);
    assert.equal((await check(s)).r.steps[0].reused, undefined);
  });

/** HEAD is red: the test of core needs "fixed" in src/types.ts. @param {Record<string, string>} [files] of the job's branch */
async function redJob(files = {}) {
  const s = await startedJob({ files: IGNORE, config: { version: 1, gate: ["echo lint >> ran.txt", "echo gate >> ran.txt"], components: {
    core: { paths: ["src/**"], test: "echo test >> ran.txt; grep -q fixed src/types.ts" }, ui: { paths: ["ui/**"], test: "echo ui >> ran.txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n", "ui/app.css": "x\n", ...files });
  return s;
}
/** Writes files in the job worktree, there where a check of it is. @param {any} s @param {Record<string, string>} files */
const write = (s, files) => () => writeFiles(s.jobWt, files);
/** Takes back every edit of a tracked file. @param {any} s */
const takeBack = (s) => () => { git(s.jobWt, "checkout", "-q", "."); };
/**
 * A check of a redJob in which something happens while a step runs: by the word it echoes. Without `happens`, src/types.ts is
 * fixed during the second gate command and set back during the last step.
 * @param {any} s @param {string[]} [args] @param {Record<string, () => void>} [happens]
 */
async function checkOf(s, args = [], happens = { gate: write(s, { "src/types.ts": "fixed\n" }), ui: takeBack(s) }) {
  const c = s.ctx({ env: FAST });
  for (const [word, fn] of Object.entries(happens)) during(c, new RegExp(`^echo ${word} `), fn);
  const code = await main(["check", "001-export", ...args], c);
  const name = `${c.output[0].split(":")[0]}.json`;
  // The line under the first one, when it is not the last one yet: what the check says about the code.
  return { code, r: readJob(s, name), says: c.output.join("\n").split("\n").slice(1, -1) };
}
/** Does this git call read which tracked files differ from HEAD? @param {string[]} args */
const asksNames = (args) => args[0] === "diff" && args[1] === "HEAD" && args.includes("--name-only") && args.includes("--no-renames");
const NOT_FOR_HEAD = "this check does not count for HEAD – run factory check 001-export again";
const NOT_FOR_MERGE = "factory merge does not take this check – run factory check 001-export --full again";

for (const args of [[], ["--full"]])
  test(`HEAD is red, a file is fixed during one step and set back during a later one: green but not clean, no check takes it for HEAD ${args}`, async () => {
    const s = await redJob();
    const atHead = await treeId(s.ctx(), s.jobWt);
    const { code, r, says } = await checkOf(s, args);
    assert.deepEqual([code, r.ok, r.clean, "treeId" in r, "componentKeys" in r], [0, true, false, false, false]);
    assert.deepEqual(says, [`  src/types.ts changed while the check ran and is back: ${args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD}`]);
    const ids = r.steps.map((/** @type {any} */ x) => x.treeId);
    assert.deepEqual([ids[0], ids[1], typeof ids[2], ids[3]], [atHead, null, "string", null], "each step names the code it ran on");
    assert.notEqual(ids[2], atHead);
    assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/);
    const second = await check(s, ...args);
    assert.deepEqual([second.code, second.r.clean, sources(second.r)],
      // The files of ui were the same all the time while its test ran.
      [1, true, [["gate", 0, "check-1"], ["gate", 0, undefined], ["test", 1, undefined], ["test", 0, args.length ? undefined : "check-1"]]]);
    commit(s.jobWt, { "src/types.ts": "fixed\n" });
    const third = await check(s, ...args);
    // The test of core ran on the fixed file: now that counts, only not for a --full check.
    assert.deepEqual([third.code, third.r.clean, third.r.steps[2].reused], [0, true, args.length ? undefined : "check-1"]);
  });

for (const how of ["", "--full", "the check ends early"])
  test(`HEAD is red, a file is fixed between the two runs of a step with rerun and set back before the step ends: no check takes it for HEAD ${how}`, async () => {
    const s = await abJob({ "src/a.ts": "BROKEN\n" });
    const args = how === "--full" ? [how] : [], ended = how === "the check ends early";
    const c = afterFirst(s.ctx({ env: FAST }), /echo all/, write(s, { "src/a.ts": "fine\n" }), takeBack(s));
    if (ended) await assert.rejects(main(["check", "001-export"], endsAt(c, /e2e/)), /ended here/);
    else {
      assert.equal(await main(["check", "001-export", ...args], c), 0);
      const r = readJob(s, "check-1.json");
      assert.deepEqual([r.ok, r.clean, r.flaky.length, "treeId" in r, r.steps[0].treeId, typeof r.steps[1].treeId], [true, false, 1, false, null, "string"]);
      assert.ok(c.output[0].includes(`\n  src/a.ts changed while the check ran and is back: ${args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD}\n`), c.output[0]);
      assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/);
    }
    assert.deepEqual(rerunLines(s), [how === "--full" ? FULL_AGAIN : "# rerun after exit 1, the whole step: src/a.ts changed during the first run"]);
    const second = await check(s, ...args);
    assert.deepEqual([second.code, second.r.clean, sources(second.r)], [1, true, [["test", 1, undefined], ["e2e", 0, ended ? undefined : "check-1"]]]);
    commit(s.jobWt, { "src/a.ts": "fine\n" });
    const third = await check(s, ...args);
    assert.deepEqual([third.code, third.r.clean, sources(third.r)[0]], [0, true, ["test", 0, undefined]]);
  });

for (const how of ["", "--full", "the check ends early"])
  test(`HEAD is red, a file is fixed between the two runs of a step without rerun and set back before the step ends: no check takes it for HEAD ${how}`, async () => {
    const s = await redJob();
    const atHead = await treeId(s.ctx(), s.jobWt);
    const args = how === "--full" ? [how] : [], ended = how === "the check ends early";
    const c = afterFirst(s.ctx({ env: FAST }), /^echo test/, write(s, { "src/types.ts": "fixed\n" }), takeBack(s));
    if (ended) await assert.rejects(main(["check", "001-export"], endsAt(c, /echo ui/)), /ended here/);
    else {
      assert.equal(await main(["check", "001-export", ...args], c), 0);
      const r = readJob(s, "check-1.json");
      assert.deepEqual([r.ok, r.clean, r.flaky.length, "treeId" in r, r.steps.map((/** @type {any} */ x) => x.treeId)], [true, false, 1, false, [atHead, atHead, null, atHead]]);
      assert.ok(c.output[0].includes(`\n  src/types.ts changed while the check ran and is back: ${args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD}\n`), c.output[0]);
      assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/);
    }
    assert.deepEqual(rerunLines(s), ["# rerun after exit 1"]);
    const second = await check(s, ...args), from = ended ? "partial-check-1" : "check-1";
    assert.deepEqual([second.code, second.r.clean, sources(second.r)],
      [1, true, [["gate", 0, from], ["gate", 0, from], ["test", 1, undefined], ["test", 0, ended ? undefined : from]]]);
    commit(s.jobWt, { "src/types.ts": "fixed\n" });
    const third = await check(s, ...args);
    assert.deepEqual([third.code, third.r.clean, sources(third.r)[2]], [0, true, ["test", 0, undefined]]);
  });

test("a flaky step without rerun and no edit: clean and reused, and the check has asked neither for names nor for more keys", async () => {
  for (const args of [["--full"], []]) {
    const s = await uiJob({ test: "echo all >> ran.txt; [ -e once ] || { touch once; exit 1; }" }, "once\n");
    const { code, r, c } = await check(s, ...args);
    assert.deepEqual([code, r.clean, r.flaky.length, c.calls.some((/** @type {any} */ x) => asksNames(x.args))], [0, true, 1, false]);
    // The keys: before the first step (not with --full), after each step, for the result.
    assert.equal(c.calls.filter((/** @type {any} */ x) => x.args[0] === "ls-tree").length, args.length ? r.steps.length + 1 : 4);
    assert.equal((await check(s)).r.steps.at(-1).reused, "check-1");
  }
});

test("files that changed during a check and are back: up to five by name, whatever the change was and whenever it was seen", async () => {
  const five = ["a", "b", "c", "d", "e"].map((f) => `src/${f}.ts`);
  /** @type {[string, (s: any) => Record<string, () => void>, string][]} */
  const cases = [
    ["six files", (s) => ({ gate: write(s, Object.fromEntries([...five, "src/types.ts"].map((f) => [f, "fixed\n"]))) }), `${five.join(", ")} and 1 more`],
    ["a file removed, the mode of another one", (s) => ({ gate: () => {
      write(s, { "src/types.ts": "fixed\n" })();
      rmSync(join(s.jobWt, "src/a.ts"));
      chmodSync(join(s.jobWt, "src/b.ts"), 0o755);
    } }), "src/a.ts, src/b.ts, src/types.ts"],
    ["one after the other", (s) => ({ lint: write(s, { "src/a.ts": "new\n" }), gate: () => { takeBack(s)(); write(s, { "src/types.ts": "fixed\n" })(); } }), "src/a.ts, src/types.ts"],
  ];
  for (const [what, happens, named] of cases) {
    const s = await redJob(Object.fromEntries(five.map((f) => [f, "x\n"])));
    const { code, r, says } = await checkOf(s, [], { ...happens(s), ui: takeBack(s) });
    assert.deepEqual([code, r.clean, says], [0, false, [`  ${named} changed while the check ran and are back: ${NOT_FOR_HEAD}`]], what);
  }
});

test("a file that is back before the check has read its name: not clean all the same", async () => {
  const s = await abJob();
  const c = afterFirst(s.ctx({ env: FAST }), /echo all/, write(s, { "src/a.ts": "other\n" }));
  const { run } = c;
  // After the stamp the check asks which files these are.
  c.run = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {any} */ opts) => {
    if (asksNames(args)) takeBack(s)();
    return run(cmd, args, opts);
  };
  assert.equal(await main(["check", "001-export"], c), 0);
  assert.equal(readJob(s, "check-1.json").clean, false);
  assert.ok(c.output[0].includes(`\n  tracked files changed while the check ran and are back: ${NOT_FOR_HEAD}\n`), c.output[0]);
});

test("a file that is back, and uncommitted changes from before the check: one line, with --full the one that says to commit", async () => {
  for (const full of [false, true]) {
    const s = await redJob({ "src/a.ts": "x\n" });
    write(s, { "src/a.ts": "mine\n" })();
    const { r, says } = await checkOf(s, full ? ["--full"] : [], { gate: write(s, { "src/types.ts": "fixed\n" }), ui: write(s, { "src/types.ts": "b\n" }) });
    assert.deepEqual([r.ok, r.clean, "treeId" in r], [true, false, false]);
    assert.deepEqual(says, [full ? "  uncommitted changes in the worktree (src/a.ts): factory merge does not take this check – commit them, then run factory check 001-export --full again"
      : `  src/types.ts changed while the check ran and is back: ${NOT_FOR_HEAD}`]);
  }
});

test("an uncommitted edit from before the check, taken back during one step and made again during a later one, counts like any other", async () => {
  const s = await redJob({ "src/types.ts": "fixed\n", "src/a.ts": "x\n" });
  const mine = write(s, { "src/a.ts": "mine\n" });
  mine();
  const { code, r, says } = await checkOf(s, [], { gate: takeBack(s), ui: mine });
  assert.deepEqual([code, "treeId" in r, says], [0, false, [`  src/a.ts changed while the check ran and is back: ${NOT_FOR_HEAD}`]]);
});

for (const args of [[], ["--full"]])
  test(`HEAD is red and has an uncommitted fix, which somebody drops during the last step: green, but no check takes it for HEAD ${args}`, async () => {
    const s = await redJob();
    write(s, { "src/types.ts": "fixed\n" })();
    const fixed = await treeId(s.ctx(), s.jobWt);
    const { code, r, says } = await checkOf(s, args, { ui: takeBack(s) });
    assert.deepEqual([code, r.ok, r.clean, "treeId" in r, "componentKeys" in r], [0, true, false, false, false]);
    assert.deepEqual(r.steps.map((/** @type {any} */ x) => x.treeId), [fixed, fixed, fixed, null]);
    assert.deepEqual(says, [`  src/types.ts lost its uncommitted changes while the check ran: ${args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD}`]);
    assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/);
    const second = await check(s, ...args);
    assert.deepEqual([second.code, second.r.clean, sources(second.r)[2]], [1, true, ["test", 1, undefined]]);
  });

test("uncommitted changes dropped early in a check: the steps after that ran on HEAD and count for it", async () => {
  const s = await redJob({ "src/types.ts": "fixed\n", "src/a.ts": "x\n" });
  const atHead = await treeId(s.ctx(), s.jobWt);
  write(s, { "src/a.ts": "mine\n" })();
  const { r } = await checkOf(s, ["--full"], { lint: takeBack(s) });
  assert.deepEqual([r.clean, "treeId" in r, r.steps.map((/** @type {any} */ x) => x.treeId)], [false, false, [null, atHead, atHead, atHead]]);
  const second = await check(s, "--full");
  assert.deepEqual([second.code, second.r.clean, second.r.steps.map((/** @type {any} */ x) => x.reused)], [0, true, [undefined, "check-1", "check-1", "check-1"]]);
});

test("dropped changes: one line with every file that had some at a look, not with an untracked file, which is still there", async () => {
  for (const args of [[], ["--full"]]) {
    const s = await redJob({ "src/a.ts": "x\n", "src/b.ts": "x\n" });
    write(s, { "src/a.ts": "mine\n", "src/b.ts": "mine\n", "src/new.ts": "x\n" })();
    const { r, says } = await checkOf(s, args, { gate: write(s, { "src/types.ts": "fixed\n" }), ui: takeBack(s) });
    assert.deepEqual([r.ok, r.clean, "treeId" in r], [true, false, false]);
    assert.deepEqual(says, [`  src/a.ts, src/b.ts, src/types.ts lost their uncommitted changes while the check ran: ${args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD}`]);
  }
});

/** `happens` as soon as a command that matches `re` has ended, before the check looks at the code. @param {any} c @param {RegExp} re @param {() => void} happens */
function rightAfter(c, re, happens) {
  const sh = c.sh;
  c.sh = async (/** @type {string} */ command, /** @type {any} */ opts) => {
    const res = await sh(command, opts);
    if (re.test(command)) happens();
    return res;
  };
  return c;
}
/** HEAD is red: the test of core needs src/new.ts, which is there and which nobody committed. */
async function forgottenJob() {
  const s = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"], test: "echo test >> ran.txt; [ -e src/new.ts ]" } } } });
  commit(s.jobWt, { "src/types.ts": "import './new'\n" });
  write(s, { "src/new.ts": "x\n" })();
  return s;
}
/** A check of a forgottenJob in which something happens right after its test. @param {any} s @param {string[]} args @param {() => void} happens */
async function checkForgotten(s, args, happens) {
  const c = rightAfter(s.ctx({ env: FAST }), /^echo test /, happens);
  const code = await main(["check", "001-export", ...args], c);
  return { code, r: readJob(s, "check-1.json"), says: c.output.join("\n").split("\n").slice(1, -1) };
}

for (const args of [[], ["--full"]])
  test(`HEAD needs an untracked file, which goes during the step (git stash -u): green, but no check and no gate takes it for HEAD ${args}`, async () => {
    const s = await forgottenJob();
    const { code, r, says } = await checkForgotten(s, args, () => { git(s.jobWt, "stash", "-u", "-q"); });
    assert.deepEqual([code, r.ok, r.clean, "treeId" in r, "componentKeys" in r], [0, true, false, false, false]);
    assert.deepEqual([r.steps[0].treeId, keysOf(r.steps[0])], [null, []]);
    assert.deepEqual(says, [`  src/new.ts lost its uncommitted changes while the check ran: ${args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD}`]);
    assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/);
    const second = await check(s, ...args);
    assert.deepEqual([second.code, second.r.clean, sources(second.r)], [1, true, [["test", 1, undefined]]]);
  });

test("an untracked file that somebody adds to git or that goes beside an edit that stays: the uncommitted changes are named, and it is not HEAD's step", async () => {
  /** @type {[(wt: string) => void, string][]} */
  const cases = [
    [(wt) => { git(wt, "add", "src/new.ts"); }, "src/new.ts"],
    [(wt) => { rmSync(join(wt, "src/new.ts")); writeFiles(wt, { "src/types.ts": "edited\n" }); }, "src/new.ts (gone), src/types.ts"],
  ];
  for (const [happens, names] of cases) {
    const s = await forgottenJob();
    const { r, says } = await checkForgotten(s, ["--full"], () => happens(s.jobWt));
    assert.deepEqual([r.ok, r.clean, r.steps[0].treeId, says], [true, false, null,
      [`  uncommitted changes in the worktree (${names}): factory merge does not take this check – commit them, then run factory check 001-export --full again`]]);
    git(s.jobWt, "reset", "-q", "--hard");
    assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/, names);
    assert.equal((await check(s, "--full")).code, 1, names);
  }
});

test("an untracked file goes during a step, and something is still not committed at the end: a full check says to commit it", async () => {
  const commitThem = (/** @type {string} */ names) => `  uncommitted changes in the worktree (${names}): factory merge does not take this check – commit them, then run factory check 001-export --full again`;
  for (const [args, back, stays] of /** @type {const} */ ([
    // Written again while a step ran: git cannot tell a file that came back from a report.
    [["--full"], commitThem("src/new.ts").replace("commit them, then", "commit them, or add what a step writes to .gitignore, then"), commitThem("src/a.ts, src/new.ts (gone)")],
    [[], `  src/new.ts changed while the check ran and is back: ${NOT_FOR_HEAD}`, `  src/new.ts lost its uncommitted changes while the check ran: ${NOT_FOR_HEAD}`],
  ])) {
    const popped = await redJob({ "src/types.ts": "fixed\n" });
    write(popped, { "src/new.ts": "x\n" })();
    const first = await checkOf(popped, [...args], { gate: () => { git(popped.jobWt, "stash", "-u", "-q"); }, ui: () => { git(popped.jobWt, "stash", "pop", "-q"); } });
    assert.deepEqual([first.r.ok, first.r.clean, "treeId" in first.r, first.says], [true, false, false, [back]]);

    const s = await redJob({ "src/types.ts": "fixed\n", "src/a.ts": "x\n" });
    write(s, { "src/a.ts": "mine\n", "src/new.ts": "x\n" })();
    const { r, says } = await checkOf(s, [...args], { gate: () => rmSync(join(s.jobWt, "src/new.ts")) });
    assert.deepEqual([r.ok, r.clean, "treeId" in r, says], [true, false, false, [stays]]);
  }
});

test("a file somebody added to git before the check, takes out again during one step and removes during the next: that step does not count for HEAD", async () => {
  const s = await redJob({ "src/types.ts": "fixed\n" });
  write(s, { "src/new.ts": "x\n" })();
  git(s.jobWt, "add", "src/new.ts");
  const { r } = await checkOf(s, ["--full"], { gate: () => { git(s.jobWt, "reset", "-q"); }, test: () => rmSync(join(s.jobWt, "src/new.ts")) });
  assert.deepEqual([r.ok, r.clean, "treeId" in r, r.steps[2].kind, r.steps[2].treeId], [true, false, false, "test", null]);
  assert.equal((await check(s, "--full")).r.steps[2].reused, undefined);
});

const COMMIT_OR_IGNORE = "commit them, or add what a step writes to .gitignore, then run factory check 001-export --full again";
/** HEAD is red: the test of core needs src/new.ts, which somebody writes while the gate step runs. @param {string[]} args */
async function writtenDuring(args) {
  const s = await startedJob({ files: IGNORE, config: { version: 1, gate: ["echo gate >> ran.txt"], components: { core: { paths: ["src/**"], test: "echo test >> ran.txt; [ -e src/new.ts ]" } } } });
  commit(s.jobWt, { "src/types.ts": "import './new'\n" });
  return { s, ...await checkOf(s, args, { gate: write(s, { "src/new.ts": "x\n" }) }) };
}

test("HEAD needs a new file in a component's paths that was written while a step ran: no output, the full check is not clean until it is committed", async () => {
  const { s, code, r, says } = await writtenDuring(["--full"]);
  assert.deepEqual([code, r.ok, r.clean, r.left, r.steps[0].treeId], [0, true, false, [], null]);
  assert.deepEqual(says, [`  uncommitted changes in the worktree (src/new.ts): factory merge does not take this check – ${COMMIT_OR_IGNORE}`]);
  assert.match(await gateProblems(s), /uncommitted changes: src\/new\.ts$/m);
  assert.equal((await check(s, "--full")).r.clean, false, "still there");
  commit(s.jobWt, { "src/new.ts": "x\n" });
  const { r: atHead } = await check(s, "--full");
  assert.deepEqual([atHead.ok, atHead.clean], [true, true]);
});

test("a new file in a component's paths that was written while core's test ran: an affected check says so, and after its commit the test runs again", async () => {
  const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const { r, says } = await checkForgotten(s, [], write(s, { "src/new.ts": "BROKEN\n" }));
  assert.deepEqual([r.ok, r.clean, r.left, r.steps[0].treeId, keysOf(r.steps[0])], [true, false, [], null, []]);
  assert.deepEqual(says, ["  src/new.ts came while the steps ran: commit it, or add what a step writes to .gitignore"]);
  commit(s.jobWt, { "src/new.ts": "BROKEN\n" });
  const atHead = await check(s);
  assert.deepEqual([atHead.code, sources(atHead.r)[0]], [1, ["test", 1, undefined]]);
});

for (const args of [[], ["--full"]])
  test(`a file in a component's paths that one step writes and a later one removes: the steps between saw it, so not clean until git ignores it ${args}`, async () => {
    const s = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"], test: "echo x > src/tmp.json", e2e: "rm src/tmp.json" } } } });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    const { r, says } = await checkOf(s, args, {});
    assert.deepEqual([r.ok, r.clean, r.left, "treeId" in r], [true, false, [], false]);
    assert.deepEqual(says, [`  src/tmp.json came and went while the check ran: ${args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD}`.replace("run factory", "add what a step writes to .gitignore, then run factory")]);
    assert.match(await gateProblems(s), /check-1 ran on uncommitted changes that are not in HEAD/);
    commit(s.jobWt, { ".gitignore": "ran.txt\nsrc/tmp.json\n" });
    const { r: ignored } = await check(s, ...args);
    assert.deepEqual([ignored.ok, ignored.clean, "treeId" in ignored], [true, true, true]);
  });

test("a new file in a component's paths beside something else that happened: every check names it and says what to do with it", async () => {
  const CAME = "  src/n.ts came while the steps ran: commit it, or add what a step writes to .gitignore";
  const named = (/** @type {string} */ names) => `  uncommitted changes in the worktree (${names}): factory merge does not take this check – ${COMMIT_OR_IGNORE}`;
  for (const args of [[], ["--full"]]) {
    const not = args.length ? NOT_FOR_MERGE : NOT_FOR_HEAD;
    const isBack = await redJob();
    const a = await checkOf(isBack, args, { gate: write(isBack, { "src/types.ts": "fixed\n", "src/n.ts": "x\n" }), ui: takeBack(isBack) });
    assert.deepEqual([a.r.clean, a.says], [false, args.length ? [named("src/n.ts")] : [CAME, `  src/types.ts changed while the check ran and is back: ${not}`]]);

    const dropped = await redJob({ "src/types.ts": "fixed\n", "src/a.ts": "x\n" });
    write(dropped, { "src/a.ts": "mine\n" })();
    const b = await checkOf(dropped, args, { gate: write(dropped, { "src/n.ts": "x\n" }), ui: takeBack(dropped) });
    assert.deepEqual([b.r.clean, b.says], [false, [CAME, `  src/a.ts lost its uncommitted changes while the check ran: ${not}`]]);

    const passes = await redJob({ "src/types.ts": "fixed\n" });
    const c = await checkOf(passes, args, { gate: write(passes, { "src/n.ts": "x\n", "src/p.ts": "x\n" }), ui: () => rmSync(join(passes.jobWt, "src/p.ts")) });
    assert.deepEqual([c.r.clean, c.says], [false, args.length ? [named("src/n.ts, src/p.ts (gone)")]
      : [CAME, `  src/p.ts came and went while the check ran: ${not}`.replace("run factory", "add what a step writes to .gitignore, then run factory")]]);
  }
});

test("an older result that calls a file in a component's paths output: the next full check is not clean with it", async () => {
  const s = await startedJob({ config: NEEDS_SRC, files: IGNORE });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  writeFiles(s.jobWt, { "src/new.ts": "x\n", "report.txt": "x\n" });
  writeFiles(s.jobDir, { "live-1.json": JSON.stringify({ n: 1, dir: s.jobWt, left: ["src/new.ts", "report.txt"] }) });
  const { r, says } = await checkOf(s, ["--full"], {});
  assert.deepEqual([r.ok, r.clean], [true, false]);
  assert.deepEqual(says, ["  uncommitted changes in the worktree (src/new.ts): factory merge does not take this check – commit them, then run factory check 001-export --full again"]);
});

test("a step that removes what an earlier step of the check wrote: output, so the check is clean", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"], test: "echo x > report.txt", e2e: "rm report.txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const { r } = await check(s, "--full");
  assert.deepEqual([r.ok, r.clean, "treeId" in r, r.left], [true, true, true, []]);
});

test("a step that removes the report of an earlier check: output, so the check is clean and a full check reuses the step", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"],
    test: "echo test >> ran.txt; rm -f report*.txt; echo x > report$(grep -c test ran.txt).txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  assert.deepEqual((await check(s)).r.left, ["report1.txt"]);
  writeFiles(s.jobWt, { "src/types.ts": "c\n" });
  git(s.jobWt, "commit", "-qam", "without the report");
  const { r } = await check(s);
  assert.deepEqual([r.ok, r.clean, "treeId" in r, r.left], [true, true, true, ["report2.txt"]]);
  assert.deepEqual(sources((await check(s, "--full")).r), [["test", 0, "check-2"]]);
});

test("uncommitted changes that stay, all or one of them: result, text and reuse as before, in a task check too", async () => {
  const s = await redJob({ "src/a.ts": "x\n" });
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  writeFiles(s.taskWt("t1-contract"), { "src/types.ts": "fixed\n" });
  const task = await checkOf(s, ["--task", "t1-contract"], {});
  assert.deepEqual([task.code, task.r.clean, task.r.treeId, task.says], [0, false, await treeId(s.ctx(), s.taskWt("t1-contract")), []]);
  assert.ok((await check(s, "--task", "t1-contract")).r.steps.every((/** @type {any} */ x) => x.reused === "check-t1-contract-1"));

  write(s, { "src/a.ts": "mine\n", "src/types.ts": "fixed\n" })();
  const { r, says } = await checkOf(s, [], { ui: () => { git(s.jobWt, "checkout", "-q", "src/types.ts"); } });
  assert.deepEqual([r.ok, r.clean, r.treeId, says], [true, false, await treeId(s.ctx(), s.jobWt), []]);
  assert.match(await gateProblems(s), /uncommitted changes: src\/a\.ts$/m);
});

test("a file that is back, and an untracked one that came between two steps: one line, and no later check reuses a step", LIMIT, async (t) => {
  for (const args of [[], ["--full"]]) {
    const s = await startedJob({ files: IGNORE, config: { version: 1, gate: ["echo fixed > src/types.ts"], components: { core: { paths: ["src/**"],
      test: "echo test >> ran.txt", e2e: "git checkout -q src/types.ts", queue: { e2e: "mid" } } } } });
    commit(s.jobWt, { "src/types.ts": "b\n" });
    const { code, r, text } = await checkWhile(t, s, args, { long: write(s, { "src/new.ts": "x\n" }) });
    assert.deepEqual([code, r.clean, [r, ...r.steps].some((/** @type {any} */ x) => "treeId" in x)], [0, false, false]);
    assert.deepEqual(text.split("\n").slice(1, -1), [args.length ? "  uncommitted changes in the worktree (src/new.ts): factory merge does not take this check, no later check reuses its steps – commit them, then run factory check 001-export --full again"
      : `  src/types.ts changed while the check ran and is back: ${NOT_FOR_HEAD}`]);
    assert.ok((await check(s, ...args)).r.steps.every((/** @type {any} */ x) => !x.reused));
  }
});

test("a file a step changes and leaves (a formatter): result and text as before, also when another one is back", async () => {
  for (const args of [[], ["--full"]]) {
    const s = await redJob({ "src/a.ts": "x\n" });
    const { code, r, says } = await checkOf(s, args, { gate: write(s, { "src/a.ts": "formatted\n", "src/types.ts": "fixed\n" }), ui: write(s, { "src/types.ts": "b\n" }) });
    assert.deepEqual([code, r.clean, r.treeId, Object.keys(r.componentKeys)], [0, false, await treeId(s.ctx(), s.jobWt), ["core", "ui"]]);
    assert.deepEqual(says, args.length ? ["  uncommitted changes in the worktree (src/a.ts): factory merge does not take this check – commit them, then run factory check 001-export --full again"] : []);
  }
});

test("a step that changes a tracked file and sets it back in one run: clean and reused, and the check has not asked for any names", async () => {
  const s = await startedJob({ files: IGNORE, config: { version: 1, components: { core: { paths: ["src/**"],
    test: 'echo test >> ran.txt; old=$(cat src/types.ts); echo other > src/types.ts; echo "$old" > src/types.ts' } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const { code, r, c } = await check(s, "--full");
  assert.deepEqual([code, r.clean, c.calls.some((/** @type {any} */ x) => asksNames(x.args))], [0, true, false]);
  assert.match((await check(s, "--full")).r.skipped, /^already checked/);
  assert.deepEqual(sources((await check(s)).r), [["test", 0, "check-1"]]);
  assert.deepEqual(ran(s.jobWt), ["test"]);
});

test("a file that is back in a task check: the line names the task check's own command", async () => {
  const s = await redJob();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], s.ctx()), 0);
  const wt = s.taskWt("t1-contract");
  commit(wt, { "src/a.ts": "x\n" });
  const c = during(during(s.ctx({ env: FAST }), /^echo gate/, () => writeFiles(wt, { "src/types.ts": "fixed\n" })), /^echo ui/, () => writeFiles(wt, { "src/types.ts": "b\n" }));
  assert.equal(await main(["check", "001-export", "--task", "t1-contract", "--full"], c), 0);
  assert.ok(c.output[0].includes("\n  src/types.ts changed while the check ran and is back: factory merge does not take this check – run factory check 001-export --task t1-contract --full again\n"), c.output[0]);
});

test("AC13 a step that prints too much is red, says so and does not run again", LIMIT, async () => {
  const s = await startedJob({ config: config({ test: "echo ui-test >> ran.txt; yes 0123456789 | head -c 2000000; sleep 2", e2e: null }), files: IGNORE });
  commit(s.jobWt, { "ui/app.css": "x" });
  const c = s.ctx({ env: FAST }), sh = c.sh;
  c.sh = (command, opts) => sh(command, { ...opts, ...(/yes/.test(command) ? { maxBytes: 100_000 } : {}) });
  assert.equal(await main(["check", "001-export"], c), 1);
  assert.equal(ran(s.jobWt).filter((x) => x === "ui-test").length, 1);
  const text = c.output.join("\n");
  assert.match(text, /^ {2}too much output: .*sleep 2 \[ui test\] stopped after more than 200 MB of output: find out what prints so much$/m);
  assert.doesNotMatch(text, /failed: /);
  const st = JSON.parse(readFileSync(join(s.jobDir, "check-1.json"), "utf8")).steps.find((/** @type {any} */ x) => x.kind === "test");
  assert.deepEqual([st.code, st.tooMuch], [125, true]);
});
