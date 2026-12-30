// Starts a job's lead in its terminal: a new one, or after a restart the same session once more. Herdr brings a session back without the
// models of its subagents (its report holds 2 KB, they are about 33 KB), so the reviewers would run on the models of their files.
import { agentCommand, namesSubagents } from "./harness.js";
import { endTerminal, hcList, hcRun, herdrRename, herdrSpaces, isBusy, isShell, newId, ownTerminal, whereIs } from "./herdr.js";
import { leadTitle, spaceName } from "./job-label.js";
import { sourceLines } from "./job-meta.js";
import { jobNames } from "./names.js";
import { CODEX_BLOCK_ROLES, codexRole, startedPreset } from "./presets.js";
import { jobDirs, jobPaths, worktreeBase } from "./repo.js";
import { JOB_PART, useTemp } from "./temp-folder.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./board.js").Board} Board */

/**
 * The lead's terminal, in the job's worktree. A shell of that name is ended first.
 * @param {Ctx} ctx @param {string} repo @param {Board} board @param {Job} job
 * @param {{lead: string, preset: import("./presets.js").Preset, resumed: boolean, told?: string|null, session?: string|null, space?: string|null, replace?: boolean}} opts
 *   told: what it hears after a restart; session: goes on with this one, and gets only `told`; space: the job's, else a new one; replace: the lead that lives there ends
 * @returns {Promise<{address: string, space: string, warnings: string[]}>}
 */
export async function openLead(ctx, repo, board, job, { lead, preset, resumed, told = null, session = null, space = null, replace = false }) {
  const wtBase = await worktreeBase(ctx, repo), p = jobPaths(repo, wtBase, job.id);
  const manager = ctx.env.HC_TERMINAL_ID ?? board.managerAddress ?? "unknown";
  const reviewLine = job.review?.length ? `Review: ${job.review.join(", ")}.` : "";
  const bugLine = job.diagnose ? `Diagnosis: ${job.diagnose === "only" ? "only (the human asked for nothing else)" : "first"} ("Bug job" in your agent file).` : "";
  // Only the roles; what the lead does with them is in its agent file.
  const codexLine = preset.codex
    ? `Codex roles: ${CODEX_BLOCK_ROLES.filter((r) => codexRole(preset, r)).join(", ")} ("Codex roles" in your agent file).` : "";
  const message = session && told ? told
    : [`Job ${job.id}. REPO=${repo}. JOB=${p.dir}. Manager=${manager}. Test terminal: ${jobNames({ id: job.id, lead }).tests}.`, ...sourceLines(repo, job), reviewLine, bugLine, codexLine,
      resumed ? "Resume this job from its files." : "", told?.replace(/\.?$/, ".") ?? "", "Read factory/README.md, then run the feature loop."].filter(Boolean).join(" ");
  const temp = await useTemp(ctx, repo, { id: job.id, lead }, JOB_PART);
  // Before the old terminal ends: when this fails, nothing is lost.
  const argv = await agentCommand(ctx, preset, "lead", p.worktree, message, { repo, wtBase, temp, ...(session ? { resume: session } : {}) });
  await endTerminal(ctx, lead, await jobDirs(ctx, repo, wtBase, job.id), replace);
  const at = space ?? newId("sp"), tab = newId("tb");
  const { address } = await hcRun(ctx, { name: lead, cwd: p.worktree, space: at, tab, outliveParent: true, keep: true, argv });
  const name = leadTitle({ ...job, lead });
  const renamed = [await herdrRename(ctx, "space.rename", { id: at, name: spaceName(job) }), await herdrRename(ctx, "tab.rename", { id: tab, name })];
  const place = whereIs((await herdrSpaces(ctx)) ?? [], address);
  if (place) renamed.push(await herdrRename(ctx, "pane.rename", { pane: place.pane, name }));
  const warnings = renamed.filter((w) => w !== null);
  return { address, space: at, warnings };
}

/** A session id from Claude's own arguments: a plain word, never something it could read as a flag. */
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** @param {string[]|null} args @returns {string|null} */
const sessionOf = (args) => {
  const id = args?.[args.lastIndexOf("--resume") + 1] ?? "";
  return args?.includes("--resume") && SESSION.test(id) ? id : null;
};

/**
 * Before a lead hears that its job goes on after a restart: when it came back without the models its preset names for subagents, it is
 * started again with them, in the same session when that can be read, and hears `told` this way. A lead that works is never ended.
 * @param {Ctx} ctx @param {string} repo @param {Board} board @param {Job} job @param {string} told
 * @returns {Promise<{opened: {address: string, space: string}|null, warnings: string[]}>} opened null: send `told` as ever.
 *   Throws when it did not start again.
 */
export async function reopenLead(ctx, repo, board, job, told) {
  const as = { opened: null, warnings: /** @type {string[]} */ ([]) };
  const preset = await startedPreset(ctx, job), { lead } = jobNames(job);
  if (!namesSubagents(preset)) return as;
  const dirs = await jobDirs(ctx, repo, await worktreeBase(ctx, repo), job.id);
  const own = (await hcList(ctx)).find((t) => ownTerminal(t, lead, dirs) && !isShell(t));
  if (!own) return as;
  const args = await ctx.claudeArgs(own.address);
  if (args?.includes("--agents")) return as;
  // A dialog is a turn too: what it asks would be lost.
  if (isBusy(own)) return { ...as, warnings: [`${lead} ${own.status === "blocked" ? "shows a dialog" : "works right now"}, so its subagents keep other models than preset "${preset.name}" names: `
    + `when it is idle, end its terminal (hc kill ${own.address}), then run factory job start ${job.id}`] };
  const { warnings, ...opened } = await openLead(ctx, repo, board, job, { lead, preset, resumed: true, told, session: sessionOf(args), space: job.space, replace: true });
  return { opened, warnings };
}
