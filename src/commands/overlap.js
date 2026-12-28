// factory overlap: must this job wait for another before it builds? Only where git can't merge
// well: hotspot files (project.json `hotspots`), files both jobs change in their contract task, and
// migrations in the same folder (same number, other name). Shared ordinary files are fine – the
// rebase before the merge brings them together.
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { readText } from "../files.js";
import { matchesAny, same } from "../glob.js";
import { goesBefore } from "../night.js";
import { parsePlanTasks } from "../plan.js";
import { repoRoot } from "../repo.js";
import { isActive } from "./job.js";

/** @typedef {import("../plan.js").PlanTask} PlanTask */

const isContract = (/** @type {PlanTask} */ t) => /contract/.test(t.id);

/** The path up to and including the last `migrations/`, null when the file is in no such folder. @param {string} file */
const migrationDir = (file) => /^(?:.*\/)?migrations\//.exec(`${file}/`)?.[0] ?? null;

/** @param {PlanTask[]} tasks */
const migrationDirs = (tasks) => [...new Set(tasks.flatMap((t) => t.files).map(migrationDir).filter((d) => d !== null))];

/** @param {string} repo @param {string} id @returns {Promise<PlanTask[]>} */
const planOf = async (repo, id) => parsePlanTasks((await readText(join(repo, "factory/jobs", id, "plan.md"))) ?? "");

/**
 * The jobs `id` may have to wait for: active, got "go" (past spec, not waiting themselves).
 * @param {import("../board.js").Board} board @param {string} id
 */
export const blockers = (board, id) => {
  const me = board.jobs.find((j) => j.id === id);
  // A job of a night run never waits for one that only fills a slot of that run: the fill job takes the conflict.
  return board.jobs.filter((j) => !goesBefore(me, j) && j.id !== id && isActive(j.stage) && !["spec", "needs-human"].includes(j.stage)
    // One that builds on another job has code in its branch, also while it waits for that job. The base never waits for it.
    && (!j.waitingFor || j.basedOn) && j.basedOn?.job !== id);
};

/**
 * Must `id` wait for another active job? Only jobs that got "go" (board stage past spec, not
 * waiting themselves) block: two jobs at plan ready that share a hotspot would otherwise wait
 * for each other forever.
 * @param {string} repo @param {import("../config.js").ProjectConfig} config @param {import("../board.js").Board} board @param {string} id
 * `base`: the job in the way is the only one and in review already, so this one can start on its built commit.
 * @returns {Promise<{wait: string|null, files: string[], ignored: string[], base?: import("../based-on.js").Base}>}
 */
export async function overlapFor(repo, config, board, id) {
  const me = findJob(board, id);
  const mine = await planOf(repo, id);
  if (!mine.length) throw new FactoryError(`no task lines in factory/jobs/${id}/plan.md`, 2);
  /** @type {Set<string>} */
  const ignored = new Set();
  /** @type {{other: import("../board.js").Job, files: Set<string>}[]} */
  const inTheWay = [];
  for (const other of blockers(board, id)) {
    /** @type {Set<string>} */
    const files = new Set();
    const others = await planOf(repo, other.id);
    const theirDirs = migrationDirs(others);
    const dirs = migrationDirs(mine).filter((d) => theirDirs.some((o) => same(d, o)));
    for (const d of dirs) files.add(`${d}**`);
    for (const t of others)
      for (const theirs of t.files)
        for (const m of mine) for (const file of m.files.filter((f) => same(f, theirs))) {
          if (dirs.some((d) => migrationDir(file) === d)) continue; // named by its folder
          if ((isContract(t) && isContract(m)) || matchesAny(file, config.hotspots) || matchesAny(theirs, config.hotspots)) files.add(file);
          else ignored.add(file);
        }
    if (files.size) inTheWay.push({ other, files });
  }
  // A branch builds on one other job: with two in the way it waits, first for one that is not built.
  // One that had a review round waits too: that round would count for code it never saw. And only one level.
  const mayBuildOn = !Object.keys(me.reviewerPicks ?? {}).some((k) => /^\d+$/.test(k));
  const first = inTheWay.find((x) => !x.other.built) ?? inTheWay[0];
  if (first) {
    const { other, files } = first;
    return { wait: other.id, files: [...files].sort(), ignored: [...ignored].filter((f) => !files.has(f)).sort(),
      ...(mayBuildOn && inTheWay.length === 1 && other.built && !other.basedOn ? { base: { job: other.id, sha: other.built } } : {}) };
  }
  return { wait: null, files: [], ignored: [...ignored].sort() };
}

register("overlap", {
  summary: "Should this job wait for another active job? Only for a shared hotspot, a file of both contract tasks, or migrations in the same folder",
  usage: "factory overlap <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory overlap <job>", 2);
    const repo = await repoRoot(ctx);
    const r = await overlapFor(repo, await loadConfig(repo), await readBoard(repo), id);
    return { data: r, text: r.base ? `no need to wait for the merge: factory go builds on ${r.wait}, which is in review (both change ${r.files.join(", ")})`
      : r.wait ? `wait for ${r.wait}: both change ${r.files.join(", ")}`
      : r.ignored.length ? `no need to wait (shared, but git merges them: ${r.ignored.join(", ")})` : "no overlap" };
  },
});
