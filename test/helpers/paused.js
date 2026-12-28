// A job that a restart paused: started in another herdr run than the one of now.
import { main } from "../../src/cli.js";
import "../../src/commands/index.js";
import { hcRunOutput } from "./fixtures.js";
import { writeFiles } from "./git-repo.js";
import { patchJob, startedJob } from "./job-setup.js";
import { writePresets } from "./presets.js";

export const OLD = { id: "old", at: Date.parse("2026-12-10T08:00:00Z") };
export const RUN = { id: "now", at: Date.parse("2026-12-10T11:00:00Z") };
export const LINE = "restart: all terminals ended. First run factory job state 001-export and follow it.";
export const ok = (stdout = "{}") => ({ code: 0, stdout, stderr: "" });

const agentFile = (/** @type {string} */ role) => `---\nname: factory-${role}\ndescription: d\nmodel: sonnet\n---\nBody of ${role}.\n`;
/** The arguments of a lead that herdr brought back: no `--agents`. */
export const BACK = ["--permission-mode", "auto", "--agent", "factory-lead", "--effort", "high", "--resume", "2cdeaabb-db62-470c-a339-7f4ae58a060b"];

/** A paused job whose lead lives and whose preset puts the code reviewer on Opus. @param {Omit<NonNullable<Parameters<typeof pausedJob>[0]>, "job">} [o] */
export async function pausedOpus(o = {}) {
  const s = await pausedJob({ agent: "claude-code", claudeArgs: { tl: BACK }, ...o,
    job: { files: { ".claude/agents/factory-lead.md": agentFile("lead"), ".claude/agents/factory-code-reviewer.md": agentFile("code-reviewer") } } });
  writePresets(s.home, { presets: { Review: { harness: "claude", models: { "code-reviewer": "opus" } } } });
  patchJob(s, (j) => { j.preset = "Review"; });
  return s;
}

/** A job that was started in another herdr run. `live`: the terminals now; hc kill takes one away. @param {{agent?: string, send?: object, claudeArgs?: Record<string, string[]>, job?: Parameters<typeof startedJob>[0]}} [o] `agent`: of the lead's terminal; missing: it is gone */
export async function pausedJob({ agent, send = { started: true }, claudeArgs = {}, job = {} } = {}) {
  const s = await startedJob(job);
  /** @type {any[]} */
  const live = agent ? [{ address: "tl", name: "lead-mr001", cwd: s.jobWt, agent, state: "live", status: "idle", turn: 1 }] : [];
  const edit = (/** @type {(b: any) => void} */ fn) => { const b = s.board(); fn(b); writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) }); };
  edit((b) => { b.jobs[0].herdrRun = OLD.id; b.jobs[0].stage = "build"; });
  const ctx = (/** @type {object} */ over = {}) => s.ctx({ herdrRun: RUN, claudeArgs, responses: { hc: {
    ls: () => ok(JSON.stringify({ terminals: live })), send: () => ok(JSON.stringify(send)),
    kill: (/** @type {string[]} */ args) => { live.splice(live.findIndex((t) => t.address === args[1]), 1); return ok(); },
    run: (/** @type {string[]} */ args) => ok(hcRunOutput(args[args.indexOf("--name") + 1])) } }, ...over });
  const calls = (/** @type {any} */ c, /** @type {string} */ sub) => c.calls.filter((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === sub).map((/** @type {any} */ x) => x.args);
  /** @param {string[]} args @param {object} [over] */
  const run = async (args, over) => { const c = ctx(over); return { code: await main(args, c), c, out: c.output.join("\n"), err: c.errors.join("\n") }; };
  return { ...s, run, live, edit, ctx, calls, job: () => s.board().jobs[0] };
}
