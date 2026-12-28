// factory codex-off: the human switches Codex off for one job whose preset runs roles on Codex beside
// Claude (login gone, limit reached). Sets codexOff on the board, which every reader of the job's preset
// respects (startedPreset), and tells the lead. Never done by an agent: a silent switch would drop the
// second opinion without anyone deciding it. There is no way back for the job.
import { register } from "../cli.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { assertManager } from "../manager.js";
import { jobNames } from "../names.js";
import { newJobPreset, startedPreset } from "../presets.js";
import { jobDirs, repoRoot, worktreeBase } from "../repo.js";
import { assertNotPaused, tellLead } from "../restart.js";
import { readUserSettings } from "../user-settings.js";
import { isActive } from "./job.js";
import { REV_ROLES } from "../config.js";
import { hcList, ownTerminal } from "../herdr.js";

const USAGE = "factory codex-off <job>";

register("codex-off", {
  summary: "The human switches Codex off for one job of a mixed preset: Claude reviews it, developers write the AC tests",
  usage: USAGE,
  async run(ctx, { positionals }) {
    const [id] = positionals;
    if (!id || positionals.length > 1) throw new FactoryError(`usage: ${USAGE}`, 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory codex-off");
    const board = await readBoard(repo), job = findJob(board, id);
    await assertNotPaused(ctx, repo, job);
    if (job.codexOff === true) return { data: { job: id, already: true }, text: `${id}: codex is off already` };
    const queued = job.stage === "queued";
    if (!queued && !isActive(job.stage)) throw new FactoryError(`${id} is ${job.stage}: nothing to switch off`, 3);
    const preset = await startedPreset(ctx, job, job.preset ?? (queued ? newJobPreset(board, await readUserSettings(ctx)).name : undefined));
    if (!preset.codex) throw new FactoryError(`${id}: preset "${preset.name}" runs no role on Codex beside Claude: nothing to switch off`, 3);
    await updateBoard(repo, (b) => { findJob(b, id).codexOff = true; });
    // A codex reviewer that still writes would replace the review of the Claude subagent that takes over.
    if (!queued) {
      const names = jobNames(job), dirs = await jobDirs(ctx, repo, await worktreeBase(ctx, repo), id);
      const live = await hcList(ctx);
      for (const name of Object.keys(REV_ROLES).map(names.rev)) if (live.some((t) => ownTerminal(t, name, dirs))) {
        await ctx.run("hc", ["kill", name]);
        await ctx.run("hc", ["rm", name]);
      }
    }
    // A queued job has no lead yet: its first message no longer names codex roles.
    const warning = queued ? null
      : await tellLead(ctx, repo, id, "codex off – Claude reviews this job, developers write the AC tests");
    return { data: { job: id, already: false, ...(warning ? { warning } : {}) },
      text: [`${id}: codex off – Claude reviews this job, developers write the AC tests`, ...(warning ? [`warning: ${warning}`] : [])].join("\n") };
  },
});
