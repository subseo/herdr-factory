import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createCtx, freeOnDisk, mountOf } from "../src/ctx.js";

const { sh } = createCtx();
/** No test may hang: on time out its `after` still ends what it started. */
const LIMIT = { timeout: 60_000 };

/** Is there a process (or with a negative pid: a process group)? @param {number} pid */
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The pid a command wrote to `file`, 0 as long as it did not. @param {string} file */
const pidIn = (file) => existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;

/** The processes that wait for the end of this group to send it SIGKILL: `sh -c <script> sh <group>`. None without /proc. @param {number} group */
const helpers = (group) => (existsSync("/proc/self/cmdline") ? readdirSync("/proc") : []).filter((p) => {
  try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0")[4] === `${group}`; } catch { return false; }
});

/** @param {string} what @param {() => unknown} cond */
async function until(what, cond) {
  for (const end = Date.now() + 40_000; !cond(); await wait(20))
    if (Date.now() > end) throw new Error(`waited 40 s for: ${what}`);
}

/** A folder for one test. Commands write a pid to its file `pid`: that process and its group end with the test, also a failed one. @param {import("node:test").TestContext} t */
function folder(t) {
  const cwd = mkdtempSync(join(tmpdir(), "fx-ctx-"));
  t.after(() => {
    const pid = pidIn(join(cwd, "pid"));
    if (pid > 1) for (const p of [pid, -pid]) try { process.kill(p, "SIGKILL"); } catch { /* gone */ }
  });
  return cwd;
}

/**
 * A process of its own that stands for the CLI: `script` runs in it with `sh` and `interactive` of a real ctx. A signal to this
 * process itself would end the test run.
 * @param {import("node:test").TestContext} t @param {string} cwd @param {string} script
 */
function cli(t, cwd, script) {
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { createCtx } from ${JSON.stringify(new URL("../src/ctx.js", import.meta.url).href)};\nconst { sh, interactive, removeAtExit } = createCtx(), cwd = process.cwd();\n${script}`],
    { cwd, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  /** @type {Promise<{code: number|null, signal: string|null, output: string}>} */
  const ended = new Promise((resolve) => { child.on("close", (code, signal) => resolve({ code, signal, output })); });
  /** Waits for a file its command writes. @param {string} name */
  const wrote = (name) => until(`the file ${name}; output: ${output}`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`ended before it wrote ${name}: ${output}`);
    return existsSync(join(cwd, name)) && readFileSync(join(cwd, name), "utf8");
  });
  return { child, ended, wrote };
}

/** A command that needs a moment to end: on SIGTERM it writes `term`, waits for the file `go`, then writes `bye`. */
const SLOW_END = "trap 'echo x > term; while [ ! -e go ]; do sleep 0.02; done; echo bye > bye; exit' TERM; echo $$ > pid; sleep 60 & wait";
const WENT_ON = "console.log('went on');";

test("timeoutMs: a command over its limit is ended with all it started", LIMIT, async (t) => {
  const cwd = folder(t);
  const r = await sh("echo before; sleep 60 & echo $! > pid; wait", { cwd, timeoutMs: 1000 });
  assert.deepEqual([r.code, r.timedOut, r.stdout], [124, true, "before\n"]);
  const pid = pidIn(join(cwd, "pid"));
  assert.ok(pid > 0);
  assert.equal(alive(pid), false);
});

test("timeoutMs: a command that ends in time keeps its code", LIMIT, async (t) => {
  const r = await sh("exit 3", { cwd: folder(t), timeoutMs: 5000 });
  assert.deepEqual(r, { code: 3, stdout: "", stderr: "" });
});

test("a command ended by a signal has the code a shell gives it: 128 plus the signal's number", LIMIT, async (t) => {
  const cwd = folder(t);
  for (const opts of [{}, { group: true }, { timeoutMs: 30_000 }]) {
    assert.deepEqual(await sh("echo half; kill -KILL $$", { cwd, ...opts }), { code: 137, stdout: "half\n", stderr: "" }, JSON.stringify(opts));
    assert.equal((await sh("kill -TERM $$", { cwd, ...opts })).code, 143, JSON.stringify(opts));
  }
});

test("timeoutMs: a limit longer than a timer can be is no limit", LIMIT, async (t) => {
  const r = await sh("sleep 0.1; echo done", { cwd: folder(t), timeoutMs: 2 ** 31 });
  assert.deepEqual(r, { code: 0, stdout: "done\n", stderr: "" });
});

test("timeoutMs: a command that leaves a process behind ends at once, and that process too", LIMIT, async (t) => {
  const cwd = folder(t);
  const t0 = Date.now();
  const r = await sh("sleep 60 & echo $! > pid; echo started", { cwd, timeoutMs: 5000 });
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(r, { code: 0, stdout: "started\n", stderr: "" });
  const pid = pidIn(join(cwd, "pid"));
  assert.ok(pid > 0);
  assert.equal(alive(pid), false);
});

for (const signal of /** @type {const} */ (["SIGHUP", "SIGTERM", "SIGINT"])) {
  test(`${signal} to the CLI: the command gets SIGTERM and ends, then the CLI ends by ${signal}`, LIMIT, async (t) => {
    const cwd = folder(t);
    const c = cli(t, cwd, `await sh("trap 'echo bye > bye; exit' TERM; echo $$ > pid; sleep 60 & wait", { group: true, cwd }); ${WENT_ON}`);
    await c.wrote("pid");
    c.child.kill(signal);
    assert.deepEqual(await c.ended, { code: null, signal, output: "" });
    assert.equal(readFileSync(join(cwd, "bye"), "utf8"), "bye\n");
    const pid = pidIn(join(cwd, "pid"));
    assert.equal(alive(-pid), false);
    const t0 = Date.now();
    await until("the end of the helper", () => !helpers(pid).length);
    assert.ok(Date.now() - t0 < 8000, "it does not wait its 10 s");
  });
}

test("a second signal does not cut the end of the command short, the CLI ends by the first", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `await sh(${JSON.stringify(SLOW_END)}, { group: true, cwd }); ${WENT_ON}`);
  await c.wrote("pid");
  c.child.kill("SIGHUP");
  await c.wrote("term");
  c.child.kill("SIGTERM");
  await sh("touch go", { cwd });
  assert.deepEqual(await c.ended, { code: null, signal: "SIGHUP", output: "" });
  assert.equal(readFileSync(join(cwd, "bye"), "utf8"), "bye\n");
  assert.equal(alive(-pidIn(join(cwd, "pid"))), false);
});

test("a signal while a command is ended after its limit: no result, the CLI ends by the signal", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `await sh(${JSON.stringify(SLOW_END)}, { timeoutMs: 1000, cwd }); ${WENT_ON}`);
  await c.wrote("term");
  assert.deepEqual(helpers(pidIn(join(cwd, "pid"))), [], "a time limit needs no helper");
  c.child.kill("SIGTERM");
  await sh("touch go", { cwd });
  assert.deepEqual(await c.ended, { code: null, signal: "SIGTERM", output: "" });
  assert.equal(readFileSync(join(cwd, "bye"), "utf8"), "bye\n");
  assert.equal(alive(-pidIn(join(cwd, "pid"))), false);
});

test("a signal while two commands run: the one that ends first gives no result", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `
    void sh("trap 'echo x > first; exit' TERM; sleep 60 & echo x > ready; wait", { group: true, cwd }).then(() => { ${WENT_ON} });
    await sh(${JSON.stringify(SLOW_END)}, { group: true, cwd });`);
  await c.wrote("ready");
  await c.wrote("pid");
  c.child.kill("SIGTERM");
  await c.wrote("term");
  await c.wrote("first");
  // Time for the first one to come to a result. That must not happen, so there is no condition to wait for; on a
  // slow machine this proves less, but it never turns the test red.
  await wait(300);
  await sh("touch go", { cwd });
  assert.deepEqual(await c.ended, { code: null, signal: "SIGTERM", output: "" });
});

test("after a signal no new command starts", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `
    process.prependListener("SIGTERM", () => setImmediate(() => {
      console.log("tried");
      sh("echo started > second", { group: true, cwd }).then(() => { ${WENT_ON} });
    }));
    await sh(${JSON.stringify(SLOW_END)}, { group: true, cwd });`);
  await c.wrote("pid");
  c.child.kill("SIGHUP");
  await c.wrote("term");
  c.child.kill("SIGTERM");
  await sh("touch go", { cwd });
  assert.deepEqual(await c.ended, { code: null, signal: "SIGHUP", output: "tried\n" });
  assert.equal(existsSync(join(cwd, "second")), false);
});

/** Its process group is only ended by SIGKILL. */
const IGNORES_TERM = "trap 'echo x > term' TERM; echo $$ > pid; while :; do sleep 0.1; done";
// Each takes 10 s, so both at the same time.
describe("a command that ignores SIGTERM", { concurrency: true }, () => {
  test("a command that ignores SIGTERM gets SIGKILL after 10 s, a signal to the CLI does not start them again", LIMIT, async (t) => {
    const cwd = folder(t);
    const c = cli(t, cwd, `await sh(${JSON.stringify(IGNORES_TERM)}, { timeoutMs: 1000, cwd }); ${WENT_ON}`);
    await c.wrote("term");
    const t0 = Date.now();
    c.child.kill("SIGTERM");
    assert.deepEqual(await c.ended, { code: null, signal: "SIGTERM", output: "" });
    assert.ok(Date.now() - t0 < 18_000, "one time 10 s, not two");
    await until("the end of the killed group", () => !alive(-pidIn(join(cwd, "pid"))));
  });

  test("the CLI is killed while it ends the command (hc kill): the group gets SIGKILL all the same, and no helper is left", { ...LIMIT, skip: !existsSync("/proc/self/cmdline") }, async (t) => {
    const cwd = folder(t);
    const c = cli(t, cwd, `await sh(${JSON.stringify(IGNORES_TERM)}, { timeoutMs: 60_000, cwd }); ${WENT_ON}`);
    await c.wrote("pid");
    const pid = pidIn(join(cwd, "pid"));
    c.child.kill("SIGHUP");
    await c.wrote("term");
    const t0 = Date.now(), waiting = helpers(pid);
    c.child.kill("SIGKILL");
    assert.deepEqual(await c.ended, { code: null, signal: "SIGKILL", output: "" });
    assert.equal(alive(-pid), true, "it ignores SIGTERM");
    await until("the end of the group", () => !alive(-pid));
    assert.ok(Date.now() - t0 < 18_000);
    assert.equal(waiting.length, 1);
    await until("the end of the helper", () => !helpers(pid).length);
  });
});

test("a signal: the last output of the commands is in their logs before the CLI ends", LIMIT, async (t) => {
  const cwd = folder(t);
  const names = Array.from({ length: 12 }, (_, i) => `${i}`);
  // Reading and writing 3 MB of each takes longer than their ends.
  const c = cli(t, cwd, `await Promise.all(${JSON.stringify(names)}.map((n) => sh("trap 'head -c 3000000 /dev/zero | tr \\\\0 x; echo; echo END; exit' TERM; echo x > ready" + n + "; sleep 60 & wait",
    { group: true, cwd, logFile: n + ".log" }))); ${WENT_ON}`);
  for (const n of names) await c.wrote(`ready${n}`);
  c.child.kill("SIGTERM");
  assert.deepEqual(await c.ended, { code: null, signal: "SIGTERM", output: "" });
  const logs = names.map((n) => existsSync(join(cwd, `${n}.log`)) ? readFileSync(join(cwd, `${n}.log`), "utf8") : "");
  assert.deepEqual(logs.map((l) => [l.length, l.slice(-5)]), names.map(() => [3_000_005, "\nEND\n"]));
});

test("a signal: a process that left the group and holds the output does not keep the CLI", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `await sh("setsid sh -c 'echo $$ > pid; exec sleep 60' & wait", { group: true, cwd }); ${WENT_ON}`);
  await c.wrote("pid");
  const t0 = Date.now();
  c.child.kill("SIGTERM");
  assert.deepEqual(await c.ended, { code: null, signal: "SIGTERM", output: "" });
  assert.ok(Date.now() - t0 < 8000);
});

test("Ctrl-C while an interactive program runs is the program's, also after a grouped command; SIGTERM still ends the CLI", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `
    const { writeFileSync } = await import("node:fs");
    await sh("true", { group: true, cwd });
    process.prependListener("SIGINT", () => setImmediate(() => writeFileSync("interrupted", "x")));
    await interactive("sh", ["-c", "echo $$ > pid; exec sleep 5 > /dev/null 2>&1"], { cwd }); ${WENT_ON}`);
  await c.wrote("pid");
  c.child.kill("SIGINT");
  await c.wrote("interrupted");
  c.child.kill("SIGTERM");
  assert.deepEqual(await c.ended, { code: null, signal: "SIGTERM", output: "" });
});

test("Ctrl-C after an interactive program ends the CLI again", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `
    const { writeFileSync } = await import("node:fs");
    await sh("true", { group: true, cwd });
    await interactive("true", [], { cwd });
    setInterval(() => {}, 1000);
    writeFileSync("ready", "x");`);
  await c.wrote("ready");
  c.child.kill("SIGINT");
  assert.deepEqual(await c.ended, { code: null, signal: "SIGINT", output: "" });
});

test("a CLI that exits by itself kills the running command", LIMIT, async (t) => {
  const cwd = folder(t);
  const c = cli(t, cwd, `
    const { existsSync } = await import("node:fs");
    void sh("trap '' TERM; echo $$ > pid; echo x > ready; sleep 60", { group: true, cwd });
    setInterval(() => { if (existsSync("ready")) process.exit(7); }, 20);`);
  assert.deepEqual(await c.ended, { code: 7, signal: null, output: "" });
  await until("the end of the killed group", () => !alive(-pidIn(join(cwd, "pid"))));
});

test("group: the whole output arrives in the log, its last MB in the result, also with twelve commands at once", LIMIT, async (t) => {
  const cwd = folder(t);
  /** @type {string[]} */ const warnings = [];
  const onWarning = (/** @type {Error} */ w) => { warnings.push(w.message); };
  process.on("warning", onWarning);
  t.after(() => { process.off("warning", onWarning); });
  const size = 3_000_000 + "\nEND\n".length;
  for (let round = 0; round < 6; round++) {
    await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const logFile = join(cwd, `${round}-${i}.log`);
      const r = await sh("head -c 3000000 /dev/zero | tr '\\0' x; echo; echo END", { cwd, group: true, logFile });
      const log = readFileSync(logFile, "utf8");
      rmSync(logFile);
      assert.deepEqual([r.code, r.stdout.length, r.stdout.slice(-5), log.length, log.slice(-5)], [0, 1_000_000, "\nEND\n", size, "\nEND\n"]);
    }));
  }
  assert.deepEqual(warnings, []);
});

test("group: a process that left the group and holds the output is not waited for", LIMIT, async (t) => {
  const cwd = folder(t);
  const t0 = Date.now();
  // The command ends only once the process has left the group: else it would be ended with it.
  const r = await sh("setsid sh -c 'echo $$ > pid; exec sleep 60' & while [ ! -s pid ]; do sleep 0.02; done; echo started", { cwd, group: true });
  assert.ok(Date.now() - t0 < 5000);
  assert.deepEqual(r, { code: 0, stdout: "started\n", stderr: "" });
  assert.equal(alive(pidIn(join(cwd, "pid"))), true, "it left the group, so it is not ended");
});

// A zombie still answers kill(pid, 0). Here its parent left the group and never asks for its exit code.
test("group: a zombie is not waited for", { ...LIMIT, skip: !existsSync("/proc/self/stat") }, async (t) => {
  const cwd = folder(t);
  const t0 = Date.now();
  const r = await sh(`(true & exec setsid sleep 60) > /dev/null 2>&1 & echo $! > pid; until grep -q sleep /proc/$!/comm; do sleep 0.02; done`, { cwd, group: true });
  assert.ok(Date.now() - t0 < 8000);
  assert.equal(r.code, 0);
});

const PROC = { ...LIMIT, skip: !existsSync("/proc/self/environ") };

test("factoryProcesses: a process that left its command's group is found by its run, not by its folder (AC 22)", PROC, async (t) => {
  // The suite itself may run in a factory check.
  const own = process.env.FACTORY_RUN;
  delete process.env.FACTORY_RUN;
  t.after(() => { if (own !== undefined) process.env.FACTORY_RUN = own; });
  const { factoryProcesses } = createCtx(), cwd = folder(t), other = folder(t);
  const run = "/r/factory/jobs/001-a/check-1", command = "sleep 300";
  // Both write a file `pid`, so `folder` ends both. The command ends only once the process has left its group: else it would be ended with it.
  const start = (/** @type {string} */ file) => `setsid sh -c 'echo $$ > "${file}"; exec ${command}' > /dev/null 2>&1 & while [ ! -s "${file}" ]; do sleep 0.02; done`;
  assert.equal((await sh(start(join(cwd, "pid")), { cwd, group: true, env: { FACTORY_RUN: run } })).code, 0);
  assert.equal((await sh(start(join(other, "pid")), { cwd, group: true })).code, 0);
  const pid = pidIn(join(cwd, "pid")), without = pidIn(join(other, "pid"));
  const name = (/** @type {number} */ p) => readFileSync(`/proc/${p}/cmdline`, "utf8");
  await until("both are sleep, not the shell before it", () => [pid, without].every((p) => name(p).startsWith("sleep")));
  const found = (await factoryProcesses()).filter((p) => p.pid === pid || p.pid === without);
  assert.deepEqual(found, [{ pid, run, command, temp: process.env.TMPDIR }]);
  assert.equal(alive(without), true);
});

test("factoryProcesses: the calling process is none, its other processes are", PROC, async (t) => {
  const cwd = folder(t);
  // The process beside it writes its pid to the file `pid`: the test ends it, also when this script fails.
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { createCtx } from ${JSON.stringify(new URL("../src/ctx.js", import.meta.url).href)};
    const other = spawn("sleep", ["300"], { stdio: "ignore" });
    writeFileSync("pid", String(other.pid));
    other.unref();
    other.once("spawn", async () => {
      const found = await createCtx().factoryProcesses();
      console.log(JSON.stringify([found.some((p) => p.pid === other.pid), found.some((p) => p.pid === process.pid)]));
    });`],
    { cwd, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, FACTORY_RUN: "/r/factory/jobs/001-a/live-1" } });
  t.after(() => { child.kill("SIGKILL"); });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  await new Promise((resolve) => { child.on("close", resolve); });
  assert.deepEqual(JSON.parse(output), [true, false]);
});

test("AC1 claudeArgs: the arguments of the Claude of a terminal, not of one that it started", PROC, async (t) => {
  const cwd = folder(t), address = `t-${process.pid}`;
  symlinkSync("/bin/sh", join(cwd, "claude"));
  // sh under that name: `inner` stands for a `claude -p` that the agent runs. The outer one writes its pid, so `folder` ends it with its group.
  const inner = `"${cwd}/claude" -c "echo > inner; sleep 300; :" x --inner`;
  const child = spawn(join(cwd, "claude"), ["-c", `echo $$ > pid; ${inner} & wait; :`, "x", "--resume", "abc", ""],
    { cwd, stdio: "ignore", detached: true, env: { ...process.env, HC_TERMINAL_ID: address } });
  t.after(() => { if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* it ended */ } });
  await until("both run", () => existsSync(join(cwd, "inner")));
  assert.deepEqual((await createCtx().claudeArgs(address))?.slice(3), ["--resume", "abc", ""]);
  assert.equal(await createCtx().claudeArgs(`${address}-none`), null);
});

/** Prints without end; whoever uses it cuts it off with `head`, so that a test that fails fills no disk. */
const YES = "yes 0123456789012345678901234567890123456789012345678901234567890123456789";

test("AC13 maxBytes: a command that prints for ever is ended with all it started, the log stays near the limit", LIMIT, async (t) => {
  const cwd = folder(t), logFile = join(cwd, "x.log");
  const r = await sh(`echo $$ > pid; ${YES} | head -c 6000000; sleep 5`, { cwd, group: true, logFile, maxBytes: 3_000_000 });
  assert.deepEqual([r.code, r.tooMuch, r.timedOut], [125, true, undefined]);
  assert.equal(alive(pidIn(join(cwd, "pid"))), false);
  const { size } = statSync(logFile);
  assert.ok(size >= 3_000_000 && size < 3_300_000, `${size}`);
  assert.match(readFileSync(logFile, "utf8").slice(-60), /\n# more than 3 MB of output: stopped\n$/);
});

test("AC13 of a long output only the last MB stays in memory; the log has all of it", LIMIT, async (t) => {
  const cwd = folder(t), logFile = join(cwd, "x.log");
  for (const opts of [{}, { group: true }]) {
    rmSync(logFile, { force: true });
    const r = await sh(`${YES} | head -c 5000000; echo last; echo err >&2`, { cwd, logFile, ...opts });
    assert.equal(r.code, 0);
    assert.ok(r.stdout.length <= 1_000_000 && r.stdout.length > 900_000, `${r.stdout.length}`);
    assert.ok(r.stdout.endsWith("last\n"));
    assert.equal(r.stderr, "err\n");
    assert.equal(statSync(logFile).size, 5_000_009);
  }
});

test("a signal: the folders to remove go after the command has ended; one that was taken back stays", LIMIT, async (t) => {
  const cwd = folder(t);
  await sh("mkdir gone kept; touch gone/x kept/x", { cwd });
  const c = cli(t, cwd, `removeAtExit(cwd + "/gone/x", cwd + "/gone"); removeAtExit(cwd + "/kept")();
    await sh("trap 'ls gone > seen; exit' TERM; echo x > ready; sleep 60 & wait", { group: true, cwd }); ${WENT_ON}`);
  await c.wrote("ready");
  c.child.kill("SIGTERM");
  assert.deepEqual(await c.ended, { code: null, signal: "SIGTERM", output: "" });
  assert.equal(readFileSync(join(cwd, "seen"), "utf8"), "x\n");
  assert.deepEqual([existsSync(join(cwd, "gone")), existsSync(join(cwd, "kept"))], [false, true]);
});

test("a CLI that ends by itself removes them too, also without a command", LIMIT, async (t) => {
  const cwd = folder(t);
  await sh("mkdir gone", { cwd });
  const c = cli(t, cwd, `removeAtExit(cwd + "/gone"); process.exit(3);`);
  assert.equal((await c.ended).code, 3);
  assert.equal(existsSync(join(cwd, "gone")), false);
});

test("mountOf: the last mount of a folder counts; without one, null", () => {
  const mounts = "proc /proc proc rw 0 0\ntmpfs /dev/shm tmpfs rw,nosuid,noexec 0 0\ntmpfs /dev/shm/x ext4 rw 0 0\ntmpfs /dev/shm tmpfs rw,nosuid 0 0\n";
  assert.deepEqual(mountOf(mounts, "/dev/shm"), { type: "tmpfs", options: ["rw", "nosuid"] });
  assert.equal(mountOf(mounts, "/dev"), null);
  assert.equal(mountOf("", "/dev/shm"), null);
});

test("removeAtExit: when one cannot go, those after it stay", LIMIT, async (t) => {
  if (process.getuid?.() === 0) return t.skip("root may delete everything");
  const cwd = folder(t);
  await sh("mkdir -p a/locked/in b; chmod 500 a/locked", { cwd });
  const c = cli(t, cwd, `removeAtExit(cwd + "/a", cwd + "/b"); process.exit(3);`);
  assert.equal((await c.ended).code, 3);
  assert.equal(existsSync(join(cwd, "b")), true);
  await sh("chmod 700 a/locked", { cwd });
});

test("endWhen: ends a command with all it started, code 125; one that is done before keeps its code", LIMIT, async (t) => {
  const cwd = folder(t), t0 = Date.now();
  const r = await sh("echo $$ > pid; sleep 60 & wait", { group: true, cwd, endWhen: wait(300) });
  assert.deepEqual([r.code, r.ended], [125, true]);
  assert.ok(Date.now() - t0 < 20_000);
  assert.equal(alive(-pidIn(join(cwd, "pid"))), false);
  const green = await sh("true", { group: true, cwd, endWhen: new Promise(() => {}) });
  assert.deepEqual([green.code, "ended" in green], [0, false]);
});

test("endWhen after the time limit: it stays a time limit, so nobody repeats a step that hangs", LIMIT, async (t) => {
  const cwd = folder(t);
  const r = await sh("trap 'sleep 1; exit' TERM; echo $$ > pid; sleep 60 & wait", { cwd, timeoutMs: 300, endWhen: wait(600) });
  assert.deepEqual([r.code, r.timedOut, r.ended], [124, true, undefined]);
});

test("a signal: a folder that a process outside the group has as TMPDIR stays", PROC, async (t) => {
  const cwd = folder(t);
  await sh("mkdir -p used/t free/t", { cwd });
  const c = cli(t, cwd, `removeAtExit(cwd + "/used/t", cwd + "/used"); removeAtExit(cwd + "/free/t", cwd + "/free");
    await sh("setsid sh -c 'echo $$ > pid; exec sleep 60' & wait", { group: true, cwd, env: { FACTORY_RUN: "/r/x", TMPDIR: cwd + "/used/t" } });`);
  await c.wrote("pid");
  c.child.kill("SIGTERM");
  await c.ended;
  assert.deepEqual([existsSync(join(cwd, "used/t")), existsSync(join(cwd, "free"))], [true, false]);
});

test("free disk: what btrfs has promised to files is taken already; other file systems count it themselves", async () => {
  const root = mkdtempSync(join(tmpdir(), "fx-btrfs-")), GB = 1024 ** 3;
  for (const [id, may, reserved] of /** @type {const} */ ([["a-1", 3, 1], ["b-2", 2, 0]])) {
    mkdirSync(join(root, id, "allocation/data"), { recursive: true });
    writeFileSync(join(root, id, "allocation/data/bytes_may_use"), `${may * GB}\n`);
    writeFileSync(join(root, id, "allocation/data/bytes_reserved"), `${reserved * GB}\n`);
  }
  mkdirSync(join(root, "features"));
  const free = (/** @type {number} */ type, /** @type {number} */ gb, at = root) => freeOnDisk("/x", { root: at, stat: async () => ({ type, bavail: gb * GB / 4096, bsize: 4096 }) });
  assert.deepEqual([await free(0x9123683e, 20), await free(0x9123683e, 2), await free(0xef53, 20), await free(0x9123683e, 20, join(root, "none"))], [14, 0, 20, 20]);
  assert.equal(await freeOnDisk(join(root, "not/there")), null);
});
