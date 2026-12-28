// factory log on|off: whether the hooks write every agent event of this repo (see the hook
// script .claude/hooks/factory-log.mjs). The switch is factory/log.on; the hooks stay installed.
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { register } from "../cli.js";
import { readBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { exists, readJson, writeJsonAtomic } from "../files.js";
import { hasLogHooks } from "../kit/settings.js";
import { jobPaths, repoRoot, worktreeBase } from "../repo.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */

const SWITCH = "factory/log.on";
/** Paths the logs and the hook's dot files (caches, mappings) live at: all must be git-ignored before logging starts. */
const MUST_IGNORE = [SWITCH, "factory/log/manager/x.jsonl", "factory/jobs/x/log/x.jsonl",
  "factory/log/manager/.x.json", "factory/jobs/x/log/.x.json"];
const HOOK = ".claude/hooks/factory-log.mjs";

/** @param {string} path @returns {Promise<number>} */
async function size(path) {
  const s = await stat(path).catch(() => null);
  if (!s) return 0;
  if (!s.isDirectory()) return s.size;
  let sum = 0;
  for (const name of await readdir(path)) sum += await size(join(path, name));
  return sum;
}

/** @param {number} n */
const human = (n) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;

/** @param {Ctx} ctx @param {string} repo @returns {Promise<string[]>} */
async function warnings(ctx, repo) {
  const out = [];
  if (!hasLogHooks(await readJson(join(repo, ".claude/settings.json"), {})))
    out.push("the hooks are not in .claude/settings.json: run factory update");
  const board = await readBoard(repo);
  const wtBase = await worktreeBase(ctx, repo);
  for (const job of board.jobs.filter((j) => j.stage !== "merged")) {
    const wt = jobPaths(repo, wtBase, job.id).worktree;
    if (!(await exists(wt))) continue;
    if (!(await exists(join(wt, HOOK))) || !hasLogHooks(await readJson(join(wt, ".claude/settings.json"), {})))
      out.push(`${job.id}: started before the update, not logged until main is merged into it`);
  }
  return out;
}

/**
 * Switch logging on (init calls it too when it is on already). A problem (logs not git-ignored) leaves it off.
 * @param {Ctx} ctx @param {string} repo
 * @returns {Promise<{on: boolean, problem: string|null, notIgnored: string[], since: string|null, warnings: string[]}>}
 */
export async function turnLogOn(ctx, repo) {
  const notIgnored = [];
  for (const p of MUST_IGNORE)
    if ((await ctx.run("git", ["check-ignore", "-q", "--no-index", p], { cwd: repo })).code !== 0) notIgnored.push(p);
  if (notIgnored.length)
    return { on: false, notIgnored, since: null, warnings: [], problem: `not git-ignored: ${notIgnored.join(", ")} – the logs hold everything agents read and print. `
      + "Add log/ and log.on to factory/.gitignore (factory update; merge a factory/.gitignore.kit-new), then try again" };
  const old = await readJson(join(repo, SWITCH), null);
  const since = typeof old?.since === "string" ? old.since : ctx.now().toISOString();
  await writeJsonAtomic(join(repo, SWITCH), { since });
  return { on: true, problem: null, notIgnored, since, warnings: await warnings(ctx, repo) };
}

register("log on", {
  summary: "Log every agent event of this repo (messages, tool calls, transcripts) into factory/log and JOB/log",
  usage: "factory log on",
  async run(ctx) {
    const repo = await repoRoot(ctx);
    const r = await turnLogOn(ctx, repo);
    if (r.problem) throw new FactoryError(r.problem, 3, { notIgnored: r.notIgnored });
    return { data: { on: true, since: r.since, warnings: r.warnings },
      text: [`log: on since ${r.since}`, ...r.warnings.map((w) => `warning: ${w}`)].join("\n") };
  },
});

register("log off", {
  summary: "Stop logging agent events; the logs stay where they are",
  usage: "factory log off",
  async run(ctx) {
    const repo = await repoRoot(ctx);
    await rm(join(repo, SWITCH), { force: true });
    return { data: { on: false }, text: "log: off (the logs stay in factory/log and factory/jobs/*/log)" };
  },
});

register("log", {
  summary: "Whether agent events are logged, since when, and how big the logs are",
  usage: "factory log [on|off]",
  async run(ctx, { positionals }) {
    if (positionals.length) throw new FactoryError("usage: factory log [on|off]", 2);
    const repo = await repoRoot(ctx);
    const sw = await readJson(join(repo, SWITCH), null);
    /** @type {Record<string, number>} */
    const bytes = {};
    for (const job of await readdir(join(repo, "factory/jobs")).catch(() => [])) {
      const n = await size(join(repo, "factory/jobs", job, "log"));
      if (n) bytes[job] = n;
    }
    const manager = await size(join(repo, "factory/log/manager"));
    if (manager) bytes.manager = manager;
    // The hook only checks that the file exists: so does this.
    const on = await exists(join(repo, SWITCH));
    const since = typeof sw?.since === "string" ? sw.since : null;
    const text = [`log: ${on ? `on since ${since}` : "off"}`,
      ...Object.entries(bytes).map(([k, n]) => `  ${k}  ${human(n)}`)].join("\n");
    return { data: { on, since, bytes }, text };
  },
});
