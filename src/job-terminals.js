// Which live terminals are a job's: for factory cleanup, which ends them, and for the deletion of old data, which waits for them.
import { hcList, ownTerminal } from "./herdr.js";
import { isJobTerminal, jobNames } from "./names.js";
import { jobDirs, worktreeBase } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/**
 * The job's names in both forms: a job started before the project codes keeps the old ones, and its agents may still run a test terminal under
 * one. hc names are machine-wide, so a name of either form counts only in this job's folders (ownTerminal).
 * @param {Ctx} ctx @param {string} repo @param {{id: string, lead?: string|null}} job
 * @param {{withLead: boolean, live?: import("./herdr.js").HcTerminal[]}} opts `live`: what hc ls said, when the caller asked already
 */
export async function jobTerminals(ctx, repo, job, { withLead, live }) {
  const forms = [jobNames({ id: job.id, lead: null }), ...(jobNames(job).code ? [jobNames(job)] : [])];
  const dirs = await jobDirs(ctx, repo, await worktreeBase(ctx, repo), job.id);
  return (live ?? await hcList(ctx)).filter((t) => {
    const { name } = t;
    return !!name && forms.some((f) => isJobTerminal(f, name, withLead)) && ownTerminal(t, name, dirs);
  });
}
