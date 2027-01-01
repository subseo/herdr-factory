// A Ctx for tests: git, flock, cp, rm and sh run for real; hc, herdr-app, pi, claude, codex, gh, notify-send and timeout (podman) answer from
// `responses[cmd][subcommand]` (a RunResult or a function of the argv) and are recorded.
// `answers` stand for what a person types at `ctx.ask`; without them there is no TTY.
// `gitVersion` fakes the output of `git --version` (src/git-version.js), recorded like every
// run; every other git call stays real. `sleep` records the wait in `slept` and returns at once
// (it does not move `now`). `freeGb` is the machine's free memory (a number or a function; null, not known, without it),
// `processes` are those with FACTORY_RUN (none without it), `herdrRun` is the herdr process above this one (null, not known, without it),
// `claudeArgs` the arguments of the Claude in a terminal, by its address (null, not known, without it), `ramDir` what /dev/shm is (none without it),
// `machine` its cores and memory (24 and 62 GB without it), `diskGb` what is free on every disk (100 GB without it).
import { createCtx } from "../../src/ctx.js";

/** @typedef {import("../../src/ctx.js").RunResult} RunResult */
/** @typedef {RunResult | number | ((args: string[]) => RunResult)} Response  a number: the exit code of an interactive run */

const FAKED = new Set(["hc", "herdr-app", "pi", "claude", "codex", "notify-send", "timeout", "gh"]);

/**
 * @param {{cwd: string, home?: string, env?: Record<string, string|undefined>,
 *   responses?: Record<string, Record<string, Response>>, now?: () => Date, answers?: (string|null)[],
 *   gitVersion?: string, freeGb?: number | null | (() => number | null), processes?: Awaited<ReturnType<import("../../src/ctx.js").Ctx["factoryProcesses"]>>,
 *   herdrRun?: import("../../src/herdr-run.js").HerdrRun|null, claudeArgs?: Record<string, string[]>,
 *   machine?: Partial<ReturnType<import("../../src/ctx.js").Ctx["machine"]>>, diskGb?: () => number|null,
 *   ramDir?: () => Awaited<ReturnType<import("../../src/ctx.js").Ctx["ramDir"]>>}} opts
 */
export function fakeCtx({ cwd, home = cwd, env = {}, responses = {}, now, answers, gitVersion, freeGb = null, processes = [], herdrRun = null, claudeArgs = {}, ramDir = () => null,
  machine, diskGb = () => 100 }) {
  /** @type {{cmd: string, args: string[], cwd?: string, interactive?: true, env?: Record<string, string>}[]} */
  const calls = [];
  /** @type {string[]} */
  const output = [];
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const asked = [];
  /** @type {number[]} */
  const slept = [];
  const left = answers ? [...answers] : [];
  const real = createCtx({ cwd, home, env });
  const ctx = createCtx({
    cwd, home, env,
    now: now ?? (() => new Date("2026-12-10T12:00:00Z")),
    sleep: async (ms) => { slept.push(ms); },
    // Nobody looks again unless a test says so.
    every: () => () => {},
    // Never the real /proc/meminfo: a test must not depend on the machine's memory.
    freeGb: async () => typeof freeGb === "function" ? freeGb() : freeGb,
    // Never the real machine: what a check chooses depends on it.
    machine: () => ({ cores: 24, memoryGb: 62, cpu: "Test CPU", kvm: true, ...machine }),
    freeDiskGb: async () => diskGb(),
    // Never the real /dev/shm: nothing a test makes may stay there.
    ramDir: async () => ramDir(),
    // Never the real /proc: a check may run on this machine now.
    factoryProcesses: async () => processes,
    // Never the real one: the tests may run in a herdr terminal.
    herdrRun: async () => herdrRun,
    // Never the real /proc: a Claude may run on this machine now.
    claudeArgs: async (address) => claudeArgs[address] ?? null,
    out: (text) => { output.push(text); },
    err: (text) => { errors.push(text); },
    // Set explicitly: a test run in a terminal must not inherit its TTY.
    ask: answers ? async (question) => { asked.push(question); return left.length ? left.shift() ?? null : null; } : null,
    // factory manager start hands the terminal to claude or codex: recorded, answered from responses[cmd].interactive.
    interactive: async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd, interactive: true, ...(opts.env ? { env: opts.env } : {}) });
      const answer = responses[cmd]?.interactive;
      return typeof answer === "number" ? answer : 0;
    },
    run: async (cmd, args, opts = {}) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      if (gitVersion !== undefined && cmd === "git" && args.length === 1 && args[0] === "--version")
        return { code: 0, stdout: gitVersion + "\n", stderr: "" };
      // Never the real one of this machine: only the fake that vm-setup.js puts first on PATH.
      if (cmd === "msb" && !process.env.FAKE_MSB) return { code: 127, stdout: "", stderr: "msb: not found" };
      if (!FAKED.has(cmd)) return real.run(cmd, args, opts);
      const answer = responses[cmd]?.[args[0]];
      if (typeof answer === "function") return answer(args);
      if (typeof answer === "number") return { code: answer, stdout: "", stderr: "" };
      return answer ?? { code: 0, stdout: "{}", stderr: "" };
    },
  });
  return Object.assign(ctx, { calls, output, errors, asked, slept });
}
