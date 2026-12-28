// factory prepare: install the dependencies of components in REPO or a job worktree, with the
// setup commands of main's factory/project.json. For the manager: agents install nothing outside
// their worktree, so a missing install in REPO (a design render, an app run) comes here.
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { exists } from "../files.js";
import { assertManager } from "../manager.js";
import { failureText, runSetups, settlePendingSetups, withSetup } from "../prepare.js";
import { irregularJobDir, jobPaths, repoRoot, worktreeBase } from "../repo.js";
import { NOT_A_FOLDER } from "../design.js";

const USAGE = "usage: factory prepare [<job>] [--component <name>]…";

register("prepare", {
  summary: "Run the setup of components (main's project.json) in REPO, or in a job worktree: installs their dependencies",
  usage: "factory prepare [<job>] [--component <name>]…",
  options: { component: { type: "string", multiple: true } },
  async run(ctx, { positionals, values }) {
    if (positionals.length > 1) throw new FactoryError(USAGE, 2);
    const [id] = positionals;
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory prepare");
    // Always main's config: a setup only a job branch has was approved by no one.
    const config = await loadConfig(repo);
    const asked = /** @type {string[]|undefined} */ (values.component);
    const unknown = (asked ?? []).filter((c) => !config.components[c]);
    if (unknown.length) throw new FactoryError(`unknown component ${unknown.join(", ")}: factory/project.json has ${Object.keys(config.components).join(", ")}\n${USAGE}`, 2);
    let dir = repo, log = join(repo, "factory/log/prepare.log");
    if (id) {
      findJob(await readBoard(repo), id);
      const folder = await irregularJobDir(repo, id);
      if (folder) throw new FactoryError(`${folder} ${NOT_A_FOLDER}: replace it with a real folder, then run factory prepare ${id} again`, 3);
      const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
      if (!(await exists(jp.worktree))) throw new FactoryError(`the job worktree is missing: ${jp.worktree} – factory job start ${id} first`, 3);
      dir = jp.worktree;
      log = join(jp.dir, "prepare.log");
    }
    const names = asked ?? withSetup(config);
    const r = await runSetups(ctx, config, dir, names, log);
    // A setup a merge left for the human (pendingSetups) is done once it ran in REPO.
    if (!id) await settlePendingSetups(repo, r.prepared);
    const data = { dir, ...r, log };
    if (r.failed.length) throw new FactoryError(`${r.failed.map(failureText).join("\n")}\nfix it and run factory prepare again (log: ${log})`, 3, data);
    const without = names.filter((c) => !config.components[c].setup);
    const text = [...(r.prepared.length ? [`prepared ${r.prepared.join(", ")} in ${dir}`] : []),
      ...(without.length ? [`nothing to prepare: ${without.join(", ")} ${without.length === 1 ? "has" : "have"} no setup`] : []),
      ...(!names.length ? ["nothing to prepare: no component has a setup"] : [])];
    return { data, text: text.join("\n") };
  },
});
