// factory later <job>: the follow-ups in factory/later.md that wait for the files of the job's plan. Reads only; factory merge writes the
// file, and factory triage later (next.js) moves a backlog line there.
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { oneLine, readPlainText } from "../files.js";
import { LATER, laterFor, laterLine, parseLater, trackedFiles } from "../later.js";
import { parsePlanTasks } from "../plan.js";
import { jobPaths, repoRoot, worktreeBase } from "../repo.js";

register("later", {
  summary: "The follow-ups that wait for a job to change the files of this job's plan",
  usage: "factory later <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory later <job>", 2);
    const repo = await repoRoot(ctx);
    findJob(await readBoard(repo), id);
    const { dir } = jobPaths(repo, await worktreeBase(ctx, repo), id);
    const tasks = parsePlanTasks((await readPlainText(join(dir, "plan.md"))) ?? "");
    if (!tasks.length) throw new FactoryError(`${id}: plan.md has no task line yet: write its ## Tasks first`, 3);
    const waiting = parseLater((await readPlainText(join(repo, LATER))) ?? "");
    const items = laterFor(waiting, tasks.flatMap((t) => t.files), await trackedFiles(ctx, repo));
    return { data: { job: id, items }, text: items.length
      ? [`${items.length} follow-up${items.length === 1 ? " waits" : "s wait"} for a job that changes these files. Take at most 3, only small ones that fit into a task `
        + "you have anyway, each whole or not at all; most jobs take none. Copy a line you take word for word under ## Taken along in plan.md and end it with → <task id>:",
        ...items.map((i) => oneLine(laterLine(i)))].join("\n")
      : "no follow-up waits for the files of this plan" };
  },
});
