// factory app: starts the app of a job for the human's manual check (main's app.start, run in the
// job worktree in a herdr terminal with a new empty data folder). Manager only: the start command
// is the human's, so it comes from main's factory/project.json, never from the job branch.
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { hcRun, newId } from "../herdr.js";
import { assertManager } from "../manager.js";
import { jobPaths, repoRoot, worktreeBase } from "../repo.js";

register("app", {
  summary: "Start the app of a job for a manual check: main's app.start in the job worktree, in a new terminal (manager only)",
  usage: "factory app <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory app <job>", 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory app");
    const job = findJob(await readBoard(repo), id);
    const start = (await loadConfig(repo)).app?.start;
    if (!start) throw new FactoryError('factory/project.json has no app.start: add {"app": {"start": "<command>"}} (use {dataDir} for the data folder)', 3);
    const worktree = jobPaths(repo, await worktreeBase(ctx, repo), id).worktree;
    if (!(await stat(worktree).catch(() => null))?.isDirectory())
      throw new FactoryError(`${id}: no worktree at ${worktree} – factory job start ${id}`, 3);
    const dataDir = await mkdtemp(join(tmpdir(), "fx-app-"));
    // The folder is a value in the environment, never text in the command (CLAUDE.md: placeholders).
    const text = start.replaceAll("{dataDir}", "${FACTORY_DATA_DIR}");
    const argv = ["env", `FACTORY_DATA_DIR=${dataDir}`, "sh", "-c", text];
    const { address } = await hcRun(ctx, { name: `app-${id}`, cwd: worktree, space: job.space ?? newId("sp"), tab: newId("tb"), argv });
    return { data: { job: id, terminal: address, dataDir, command: start },
      text: `started the app of ${id} (${address}) in ${worktree}\ndata folder: ${dataDir}` };
  },
});
