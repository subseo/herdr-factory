// Everything a command touches outside its own arguments, so tests can replace it.
import { execFile, execFileSync, spawn } from "node:child_process";
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { appendFile, readdir, readFile, statfs } from "node:fs/promises";
import { constants as osConstants, cpus, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as wait } from "node:timers/promises";
import { findHerdrRun } from "./herdr-run.js";

/** `timedOut`: `sh` ended the command at its `timeoutMs`; `code` is 124 then. A command of `sh` that a signal ended has 128 + its number.
 *  `tooMuch`: `sh` ended it because it printed more than its `maxBytes`; `code` is 125 then, as with `ended`: its `endWhen` came.
 *  @typedef {{code: number, stdout: string, stderr: string, timedOut?: true, tooMuch?: true, ended?: true}} RunResult */

/**
 * @typedef {object} Ctx
 * @property {string} cwd
 * @property {string} home
 * @property {Record<string, string|undefined>} env
 * @property {() => Date} now
 * @property {(cmd: string, args: string[], opts?: {cwd?: string, input?: string}) => Promise<RunResult>} run
 *   Runs a program with an argv (no shell). Never throws on a non-zero exit. `input` is written to its stdin.
 * @property {(command: string, opts: {cwd: string, logFile?: string, group?: boolean, env?: Record<string, string>, timeoutMs?: number, maxBytes?: number,
 *   endWhen?: Promise<unknown>}) => Promise<RunResult>} sh
 *   Runs a project command with `sh -c`; appends its output to logFile when given. `env` is added on top of
 *   the inherited environment (without it, the environment is the inherited one). With `group`, the
 *   command gets its own process group; when `sh` ends, whatever it left running is ended (SIGTERM, after 10 s SIGKILL).
 *   A SIGINT, SIGTERM or SIGHUP to this process ends the group the same way, then this process by that signal: `sh`
 *   never resolves then. The group ends also when this process is killed meanwhile.
 *   `timeoutMs` implies `group` and ends the command after that time: `code` 124, `timedOut`.
 *   Of a long output only the last MB of each stream is returned; logFile has all of it. A command with a group that prints more than
 *   `maxBytes` (200 MB when not set) is ended: `code` 125, `tooMuch`; one whose `endWhen` resolves while it runs too: `code` 125, `ended`.
 * @property {(cmd: string, args: string[], opts: {cwd: string, env?: Record<string, string>}) => Promise<number>} interactive
 *   Runs a program on this terminal (its stdin, stdout, stderr) until it exits, `env` on top of the inherited
 *   environment; the exit code (127: it did not start). Only `factory manager start`.
 * @property {(text: string) => void} out
 * @property {(text: string) => void} err
 * @property {((question: string) => Promise<string|null>) | null} ask
 *   Asks one line in a terminal. null when stdin or stdout is not a TTY. Resolves null on
 *   end of input (Ctrl-D) or Ctrl-C, without writing anything.
 * @property {(ms: number) => Promise<void>} sleep  waits; tests replace it so they never wait
 * @property {(ms: number, fn: () => unknown) => () => void} every  calls `fn` again and again until the returned function is called; it keeps no command alive
 * @property {() => Promise<number|null>} freeGb  the memory programs can still take on this machine, in GB; null when it is not known
 * @property {() => {cores: number, memoryGb: number, cpu: string, kvm: boolean}} machine  what this machine has; `cpu`: the name of
 *   its processor; `kvm`: can this user start VMs (only Linux can say no)
 * @property {(path: string) => Promise<number|null>} freeDiskGb  what is free on the disk that holds the path, without what is promised to files that are written just now; null: not known
 * @property {() => Promise<{path: string, type: string, options: string[], sizeGb: number, freeGb: number}|null>} ramDir  /dev/shm: the file system
 *   there, how it is mounted, how big it is and what is free; null: this machine has none (src/ram-temp.js decides whether it can be used)
 * @property {(...paths: string[]) => () => void} removeAtExit  these go, in this order, when the process ends before the returned function was
 *   called, also by a signal, after the commands of `sh` have ended. What is mounted in them stays, and when one cannot go, those after it stay
 *   too. Not after SIGKILL
 * @property {() => Promise<{pid: number, run: string, command: string, temp?: string}[]>} factoryProcesses  this user's processes with FACTORY_RUN in their
 *   environment, but for this one; `run`: what it says; `command`: the words of its command line, as it wrote them; `temp`: its
 *   TMPDIR. [] without /proc
 * @property {(address: string) => Promise<string[]|null>} claudeArgs  the arguments of the Claude that runs in this terminal; null: not known
 * @property {() => Promise<import("./herdr-run.js").HerdrRun|null>} herdrRun  the herdr process all terminals hang on; null: not known
 */

/** The exit code a shell gives: 128 + the number of the signal that ended the program. @param {number|null} code @param {NodeJS.Signals|null} signal */
const exitCode = (code, signal) => code ?? 128 + (signal ? osConstants.signals[signal] ?? 0 : 0);

/** @type {Ctx["run"]} */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 127) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : "")) });
    });
    // A child that exits before it read its input must not crash the CLI with EPIPE: its exit code still arrives.
    if (opts.input !== undefined) child.stdin?.on("error", () => {}).end(opts.input);
  });
}

/** How long a process group has to end after SIGTERM, before SIGKILL. */
const END_MS = 10_000;
/** How long the output of a group that has ended may stay open: a process that left the group can hold it. */
const PIPES_MS = 2_000;
/** The longest wait setTimeout knows, about 24 days; it takes a longer one for 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** @param {number} pid @param {NodeJS.Signals | 0} signal  0 only asks @returns {boolean} false: no process of it is left */
const signalGroup = (pid, signal) => { try { process.kill(-pid, signal); return true; } catch { return false; } };

/** Every process of the machine; none without /proc. */
function allPids() {
  try { return readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch { return []; }
}

/**
 * Only zombies left in the group: they answer signal 0 until their parent asks for their exit code, and one that
 * left the group may never do that. Looks at every process of the machine (about 15 ms); false without /proc.
 * @param {number} pid
 */
function onlyZombies(pid) {
  const states = allPids().flatMap((p) => {
    try {
      // "pid (name) state ppid pgrp …": the name can have spaces and brackets.
      const stat = readFileSync(`/proc/${p}/stat`, "utf8");
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(pgrp) === pid ? [state] : [];
    } catch { return []; } // it ended meanwhile
  });
  return states.length > 0 && states.every((state) => state === "Z");
}

/** SIGTERM to the process group, SIGKILL if it is still there after 10 s. @param {number} pid */
async function killGroup(pid) {
  if (!signalGroup(pid, "SIGTERM")) return;
  const until = performance.now() + END_MS;
  for (let i = 1; performance.now() < until; i++) {
    await wait(100);
    if (!signalGroup(pid, 0) || (i % 10 === 0 && onlyZombies(pid))) return;
  }
  signalGroup(pid, "SIGKILL");
}

/**
 * Sends SIGKILL to a group that is still there after 10 s, also when this process is gone by then: whoever sent the signal can
 * kill it at any time (`hc kill` does so after 1.5 s), and the group, in a session of its own, would run on for good.
 * A small process in its own session does it. It looks once a second and ends as soon as the group is gone.
 * @param {number} pid
 */
function killLater(pid) {
  // `kill -s`: dash (sh on Ubuntu) takes no `--` after `kill -0` or `kill -KILL`.
  const script = 'i=0; while kill -s 0 -- "-$1"; do if [ $i -ge "$2" ]; then kill -s KILL -- "-$1"; exit; fi; sleep 1; i=$((i+1)); done';
  spawn("sh", ["-c", script, "sh", String(pid), String(END_MS / 1000)], { detached: true, stdio: "ignore" })
    .on("error", () => {}) // it did not start: this process still ends the group itself
    .unref();
}

/**
 * The process groups that run now, each with the function that ends it: every call gives the same ending, so its 10 s start once.
 * @type {Map<number, () => Promise<void>>}
 */
const groups = new Map();
/**
 * The groups' results, each until its output is read and in the log. Not in `groups`: here an id can already be gone,
 * and `exit` must not signal one that is.
 * @type {Set<Promise<void>>}
 */
const results = new Set();
/** What goes when this process ends. @type {Set<string[]>} */
const leaving = new Set();
/** With rm, not rmSync: that one also deletes what is mounted below (seen with sshfs). What cannot go, or what a process that left its command's
 *  group still has as TMPDIR, stays for the next sweep. */
function removeLeaving() {
  const used = leaving.size ? runsNow().map((p) => p.temp ?? "") : [];
  for (const paths of leaving) if (!used.some((temp) => paths.some((p) => `${temp}/`.startsWith(`${p}/`)))) try { for (const p of paths) execFileSync("rm", ["-rf", "--one-file-system", "--", p], { stdio: "ignore" }); } catch { /* stays */ }
  leaving.clear();
}
/** @type {Ctx["removeAtExit"]} */
function removeAtExit(...paths) {
  leaving.add(paths);
  guardGroups();
  return () => { leaving.delete(paths); };
}
/** The programs that have this terminal now: SIGINT is theirs. @type {Set<import("node:child_process").ChildProcess>} */
const interactives = new Set();
/** A signal arrived: this process ends as soon as its groups have. */
let signalled = false;
let guarded = false;

/**
 * Ends all groups, then this process by the same signal, so its parent sees it. A second signal changes nothing.
 * @param {NodeJS.Signals} signal
 */
async function onSignal(signal) {
  if (signalled || (signal === "SIGINT" && interactives.size)) return;
  signalled = true;
  for (const pid of groups.keys()) killLater(pid);
  await Promise.all([...groups.values()].map((end) => end()));
  // Their last output says why a step hung. Bounded: a process that SIGKILL does not end has no result.
  await Promise.race([Promise.allSettled(results), wait(END_MS)]);
  removeLeaving();
  process.off(signal, onSignal);
  process.kill(process.pid, signal);
}

/**
 * Groups do not get this process's signals: it passes them on. One set of handlers for all groups; it stays after
 * the last one, because a signal that arrives while handlers are removed is lost.
 */
function guardGroups() {
  if (guarded) return;
  guarded = true;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, onSignal);
  // The last resort (an error nobody caught): no time to wait here.
  process.on("exit", () => {
    for (const pid of groups.keys()) signalGroup(pid, "SIGKILL");
    removeLeaving();
  });
}

/** So much of a stream `sh` returns: its callers show the end of it, and a step may print for hours. */
const KEPT = 1_000_000;
/** @param {string} text */
const lastOf = (text) => text.length > KEPT ? text.slice(-KEPT) : text;
/** So much a command may print, in bytes: a step that prints for ever must not fill the disk. */
export const MAX_OUTPUT = 200_000_000;
/** @param {number} [bytes] */
export const tooMuchText = (bytes = MAX_OUTPUT) => `more than ${bytes / 1_000_000} MB of output`;

/** @type {Ctx["sh"]} */
function sh(command, { cwd, logFile, group, env, timeoutMs, maxBytes = MAX_OUTPUT, endWhen }) {
  const ownGroup = group || timeoutMs !== undefined;
  return new Promise((resolve) => {
    if (ownGroup) {
      if (signalled) return; // this process is about to end: start nothing that would outlive it
      guardGroups(); // before the start: the command can already run while `spawn` returns
    }
    const child = spawn("sh", ["-c", command], {
      cwd, stdio: ["ignore", "pipe", "pipe"], detached: ownGroup, env: env ? { ...process.env, ...env } : undefined,
    });
    let stdout = "", stderr = "", bytes = 0, tooMuch = false;
    /** Set for a command with a group: only that one can be ended with all it started. @type {(() => void) | undefined} */
    let stop;
    /** @type {Promise<void>} */
    let written = Promise.resolve();
    const log = (/** @type {string} */ chunk) => {
      if (logFile) written = written.then(() => appendFile(logFile, chunk));
    };
    /** The text of a chunk for the caller; null: over the limit, nothing more is kept. @param {Buffer} d */
    const take = (d) => {
      if (tooMuch) return null;
      log(String(d));
      bytes += d.length;
      if (stop && bytes > maxBytes) {
        tooMuch = true;
        log(`\n# ${tooMuchText(maxBytes)}: stopped\n`);
        stop();
      }
      return String(d);
    };
    // Cut only at twice the size: cutting at every chunk would copy the whole text each time.
    const kept = (/** @type {string} */ text) => text.length > 2 * KEPT ? lastOf(text) : text;
    child.stdout.on("data", (d) => { stdout = kept(stdout + (take(d) ?? "")); });
    child.stderr.on("data", (d) => { stderr = kept(stderr + (take(d) ?? "")); });
    const output = () => ({ stdout: lastOf(stdout), stderr: lastOf(stderr) });
    child.on("error", (e) => { stderr += e.message; });
    if (!ownGroup) {
      child.on("close", async (code, signal) => { await written; resolve({ code: exitCode(code, signal), ...output() }); });
      return;
    }
    const { pid } = child;
    if (pid === undefined) { // it did not start
      child.on("error", (e) => {
        const { errno } = /** @type {NodeJS.ErrnoException} */ (e);
        resolve({ code: typeof errno === "number" ? errno : 1, stdout, stderr });
      });
      return;
    }
    /** @type {Promise<void> | undefined} */
    let ending;
    const end = () => ending ??= killGroup(pid).finally(() => { groups.delete(pid); });
    groups.set(pid, end);
    stop = () => { void end(); };
    let timedOut = false, ended = false, over = false;
    void endWhen?.then(() => {
      if (over || timedOut) return;
      ended = true;
      void end();
    });
    const limit = timeoutMs === undefined ? undefined
      : setTimeout(() => { timedOut = true; void end(); }, Math.min(timeoutMs, MAX_TIMER_MS));
    const closed = new Promise((done) => { child.once("close", done); });
    /** @type {Promise<number>} */
    const exited = new Promise((done) => { child.once("exit", (code, signal) => done(exitCode(code, signal))); });
    // Not on `close`: a process the command left behind keeps the pipes open. `exit` comes before the pipes are read
    // to their end, so end the group first and then wait for `close`.
    const finish = async () => {
      const code = await exited;
      over = true;
      clearTimeout(limit);
      await end();
      // setImmediate: this process may have been too busy to read, so it reads once more before it lets go.
      const letGo = setTimeout(() => setImmediate(() => { child.stdout.destroy(); child.stderr.destroy(); }), PIPES_MS);
      await closed;
      clearTimeout(letGo);
      await written;
      results.delete(result);
      if (signalled) return; // the signal cut the command off: this is no result, and nothing after `sh` may run on
      resolve(tooMuch ? { code: 125, tooMuch, ...output() } : ended ? { code: 125, ended, ...output() } : timedOut ? { code: 124, timedOut, ...output() } : { code, ...output() });
    };
    const result = finish();
    results.add(result);
  });
}

/** @type {Ctx["interactive"]} */
function interactive(cmd, args, { cwd, env = {} }) {
  return new Promise((resolve) => {
    // Ctrl-C goes to the whole foreground group: the program handles it, this process must not die
    // under it and leave the program without its parent.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    const child = spawn(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
    interactives.add(child);
    const done = (/** @type {number} */ code) => { process.off("SIGINT", ignore); interactives.delete(child); resolve(code); };
    child.on("error", () => done(127));
    child.on("exit", (code, signal) => done(exitCode(code, signal)));
  });
}

/** @type {NonNullable<Ctx["ask"]>} */
async function ask(question) {
  // One interface per question, so nothing keeps stdin open after the command.
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  /** @type {Promise<null>} */
  const ended = new Promise((resolve) => {
    rl.on("close", () => resolve(null));
    rl.on("SIGINT", () => rl.close());
  });
  /** @type {string|null} */
  let answer = null;
  try {
    answer = await Promise.race([rl.question(question), ended]);
  } catch {
    // question() rejects when the interface closes first: end of input
  } finally {
    rl.close();
  }
  if (answer === null) process.stdout.write("\n"); // Ctrl-D and Ctrl-C leave the cursor on the question line
  return answer;
}

/** MemAvailable of /proc/meminfo (in kB there); systems without it give null. @type {Ctx["freeGb"]} */
async function freeGb() {
  const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(await readFile("/proc/meminfo", "utf8").catch(() => ""));
  return kb && Number(kb[1]) / 1024 / 1024;
}

function hasKvm() {
  if (process.platform !== "linux") return true;
  try { accessSync("/dev/kvm", constants.R_OK | constants.W_OK); return true; } catch { return false; }
}
/** @type {Ctx["machine"]} */
const machine = () => ({ cores: cpus().length, memoryGb: totalmem() / 1024 ** 3, cpu: cpus()[0]?.model.trim() ?? "unknown", kvm: hasKvm() });

/** statfs's name for btrfs. */
const BTRFS = 0x9123683e;
/** What btrfs has promised to files and does not count as taken yet, in bytes, of every btrfs of this machine: which one a path is on is not worth finding out. @param {string} root */
async function promisedByBtrfs(root) {
  const names = await readdir(root).catch(() => /** @type {string[]} */ ([]));
  const all = await Promise.all(names.flatMap((name) => ["bytes_may_use", "bytes_reserved"].map((key) => readFile(join(root, name, "allocation/data", key), "utf8").then(Number, () => 0))));
  return all.reduce((n, bytes) => n + (Number.isFinite(bytes) ? bytes : 0), 0);
}

/**
 * btrfs counts a file late: while 8 GB were written in 6 s, statfs showed 3 of them, and 4 after 30 s. With what it has promised it is right to 0.1 GB in
 * every second (measured 2027-01-01). Other file systems take that off themselves.
 * @param {string} path @param {{stat?: (path: string) => Promise<{type: number, bavail: number, bsize: number}>, root?: string}} [from] @returns {Promise<number|null>}
 */
export async function freeOnDisk(path, { stat = statfs, root = "/sys/fs/btrfs" } = {}) {
  const disk = await stat(path).catch(() => null);
  return disk && Math.max(0, disk.bavail * disk.bsize - (disk.type === BTRFS ? await promisedByBtrfs(root) : 0)) / 1024 ** 3;
}

/**
 * How a folder is mounted, from the text of /proc/self/mounts; null: nothing is mounted there. A later line hides an earlier one.
 * @param {string} mounts @param {string} path @returns {{type: string, options: string[]}|null}
 */
export function mountOf(mounts, path) {
  const [, , type, options] = mounts.split("\n").map((l) => l.split(" ")).findLast(([, at]) => at === path) ?? [];
  return type ? { type, options: options.split(",") } : null;
}

const RAM_DIR = "/dev/shm";
/** @type {Ctx["ramDir"]} */
async function ramDir() {
  try {
    const mount = mountOf(await readFile("/proc/self/mounts", "utf8"), RAM_DIR), { blocks, bavail, bsize } = await statfs(RAM_DIR);
    return mount && { path: RAM_DIR, ...mount, sizeGb: blocks * bsize / 1024 ** 3, freeGb: bavail * bsize / 1024 ** 3 };
  } catch { return null; }
}

/**
 * Its environment names the terminal, as that of all it starts does (a `claude -p` too): so the oldest one is meant.
 * @type {Ctx["claudeArgs"]}
 */
async function claudeArgs(address) {
  const found = allPids().flatMap((p) => {
    try {
      if (statSync(`/proc/${p}`).uid !== process.getuid?.()) return [];
      const args = readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").slice(0, -1);
      // The installed program, or npm's script.
      if (readFileSync(`/proc/${p}/comm`, "utf8").trim() !== "claude" && !/(^|\/)(claude|@anthropic-ai\/claude-code\/cli\.js)$/.test(args[1] ?? "")) return [];
      if (!readFileSync(`/proc/${p}/environ`, "utf8").split("\0").includes(`HC_TERMINAL_ID=${address}`)) return [];
      const stat = readFileSync(`/proc/${p}/stat`, "utf8");
      return [{ args: args.slice(1), start: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) }];
    } catch { return []; } // it ended meanwhile, or nobody may read it
  });
  return found.sort((a, b) => a.start - b.start)[0]?.args ?? null;
}

/** Reads /proc in one go, as onlyZombies does: about 20 ms for a thousand processes. @returns {Awaited<ReturnType<Ctx["factoryProcesses"]>>} */
function runsNow() {
  return allPids().flatMap((p) => {
    try {
      if (Number(p) === process.pid || statSync(`/proc/${p}`).uid !== process.getuid?.()) return [];
      const env = readFileSync(`/proc/${p}/environ`, "utf8").split("\0");
      const [run, temp] = ["FACTORY_RUN=", "TMPDIR="].map((name) => env.find((v) => v.startsWith(name))?.slice(name.length));
      return run ? [{ pid: Number(p), run, ...(temp ? { temp } : {}), command: readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").join(" ").trim() }] : [];
    } catch { return []; } // it ended meanwhile, or nobody may read it
  });
}

/** @param {Partial<Ctx>} [overrides] @returns {Ctx} */
export function createCtx(overrides = {}) {
  return {
    cwd: process.cwd(),
    home: homedir(),
    env: process.env,
    now: () => new Date(),
    run,
    sh,
    interactive,
    out: (text) => { process.stdout.write(text + "\n"); },
    err: (text) => { process.stderr.write(text + "\n"); },
    ask: process.stdin.isTTY && process.stdout.isTTY ? ask : null,
    sleep: async (ms) => { await wait(ms); },
    every: (ms, fn) => {
      const timer = setInterval(fn, ms).unref();
      return () => clearInterval(timer);
    },
    freeGb,
    machine,
    freeDiskGb: (path) => freeOnDisk(path),
    ramDir,
    removeAtExit,
    factoryProcesses: async () => runsNow(),
    claudeArgs,
    herdrRun: () => findHerdrRun(),
    ...overrides,
  };
}
