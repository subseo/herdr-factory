// Which steps of a check need not run again: the green steps of the job's earlier checks that count for this code.
import { stepKey } from "./affected.js";
import { greenSteps } from "./check-partial.js";

/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./check-partial.js").Code} Code */
/** The earlier check a step is reused from. `byKey`: it never ran on this exact code, only on the same component files. `whole`: the run
 *  that made it green was the whole step.
 *  @typedef {{name: string, code: Code, shots: string|null, byKey: boolean, whole: boolean, flaky?: {code: number}}} Source */

/**
 * Green steps of an earlier check of this job, also one that ended early, in any of its worktrees: by stepKey.
 * Exactly this code (equal treeId), or, in an affected check, a component whose files are unchanged.
 * A step whose green came from running only what had failed counts for no --full check: a test may be green only alone. In other checks it
 * counts with the `rerun` it would have now, because only the old command turned it green. The code says nothing about that: the key need
 * not cover project.json, and a check reads its commands at its start, so a later step can run on a tree that has others. A step with
 * `rerun` that does not say `whole` (0.33 to 0.35 wrote those) may be such a step.
 * A step that came in by key (also one reused by treeId from such a step) never ran on this exact
 * code: it stays marked byKey, and --full and the repo gate never take it. A step keeps the code it
 * really ran on, however often it is reused: what later steps write is not code it saw. Steps that ran on this
 * tree win. setup installs into its own folder: it is reused only from a check in the same dir.
 * @param {string} jobDir @param {{steps: Step[], full: boolean, dir: string, treeId: string, keys: Record<string, string>}} check
 * @returns {Promise<(step: Step) => Source|undefined>} the earlier check a step is reused from; undefined: it runs
 */
export async function reusableSteps(jobDir, check) {
  const { steps, full, dir, keys } = check;
  const rerunNow = new Map(steps.map((st) => [stepKey(st), st.rerun]));
  /** @type {Map<string, Source>} */
  const green = new Map();
  for (const { name, step: st, dir: ranIn, shots, ...code } of await greenSteps(jobDir)) {
    const whole = st.rerun === undefined || st.whole === true;
    if ((st.kind === "setup" && ranIn !== dir) || (!whole && (full || st.rerun !== rerunNow.get(stepKey(st))))) continue;
    const byKey = code.treeId !== check.treeId || !!st.byKey;
    if (byKey && (full || !st.component || !keys[st.component] || code.componentKeys[st.component] !== keys[st.component])) continue;
    if (green.has(stepKey(st)) && (byKey || !green.get(stepKey(st))?.byKey)) continue;
    // No result has the flake of a check that ended early yet: this one takes it, for factory followups.
    const flake = !st.reused && name.startsWith("partial-") ? st.flaky?.code : undefined;
    green.set(stepKey(st), { name, code, shots, byKey, whole, ...(typeof flake === "number" ? { flaky: { code: flake } } : {}) });
  }
  // setup is skipped only when nothing else of its component runs.
  const stale = new Set(steps.filter((st) => st.kind !== "setup" && !green.has(stepKey(st))).map((st) => st.component));
  return (step) => step.kind === "setup" && stale.has(step.component) ? undefined : green.get(stepKey(step));
}
