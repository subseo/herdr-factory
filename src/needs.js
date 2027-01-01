// What a job's diff needs before its merge into staging, step by step, at the level its risk and the mode give (src/level.js). The check goes by it, its "already
// checked" answer, the gate and the merge, so they cannot disagree. It asks no measured time: a check that was enough stays enough. What a result says about its own
// level, or about what it left out, counts for nothing here: only which steps are in it, green, and with all their tests or with which choice of them.
import { basename, join } from "node:path";
import { componentsFor, isCut, stepKey, stepsFor } from "./affected.js";
import { ownChanges } from "./based-on.js";
import { withoutOutputs } from "./code-state.js";
import { exists } from "./files.js";
import { matchesAny } from "./glob.js";
import { isJobCut, redOpen } from "./job-red.js";
import { jobMeta } from "./job-meta.js";
import { levelOf } from "./level.js";
import { specsOf } from "./pick-tests.js";
import { namedSteps } from "./step-times.js";
import { repoMap } from "./test-map.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** @typedef {import("./job-red.js").Red} Red */
/** What has to be green of a step: `none`: nothing; `smoke`: the changed specs; `targeted`: those the change can concern; `whole`: all of it. @typedef {"none"|"smoke"|"targeted"|"whole"} Need */
/** `red`: it is red in this job's newest results. @typedef {{step: Step, need: Need, red?: Red}} Needed */
/** `needs`: in the order of the check, of the touched `components`, and a red step of others. @typedef {import("./level.js").JobLevel & {components: string[], needs: Needed[]}} Judged */

/** Which choices of a job's check are enough for a need. @type {Partial<Record<Need, unknown[]>>} */
const ENOUGH = { smoke: ["smoke", "targeted"], targeted: ["targeted"] };
/** A UI spec by its name, while there is no recording that says which files are. @param {string} file */
const namedLikeSpec = (file) => /\.(?:spec|e2e)\.[cm]?[jt]sx?$/.test(basename(file)) || matchesAny(file, ["**/e2e/**"]);

/**
 * @param {{own: ProjectConfig, rules: ProjectConfig, level: import("./level.js").Level, files: string[], gone: Set<string>, red: Map<string, Red>, design: boolean,
 *   isSpec: (component: string, file: string) => boolean}} diff `own`: the config of the job's code, which has the commands; `rules`: REPO's; `gone`: the files of the diff that are not there any more;
 *   `design`: a design job, whose UI somebody has picked
 * @returns {{components: string[], needs: Needed[]}}
 */
export function needsOf({ own, rules, level, files, gone, red, design, isSpec }) {
  const full = level === "full", components = full ? Object.keys(own.components) : componentsFor(own, files);
  const rule = (/** @type {string} */ c) => Object.hasOwn(rules.components, c) ? rules.components[c] : null;
  /** The component's files among these. @param {string} c */
  const of = (c) => files.filter((f) => componentsFor(own, [f]).includes(c));
  const ownsOne = (/** @type {string} */ c) => of(c).some((f) => !matchesAny(f, rule(c)?.shared ?? []));
  /** @param {Step} step @returns {Need} */
  const needed = ({ component: c, kind, ...rest }) => {
    if (c === null || (kind !== "test" && kind !== "e2e") || full || level === "affected" || rule(c)?.inTask[kind] === "always") return "whole";
    const found = red.get(stepKey({ component: c, kind, ...rest }));
    if (kind === "test") return found || ownsOne(c) || rules.taskBudget === 0 ? "whole" : "none";
    const choice = level === "smoke" && !design ? "smoke" : "targeted";
    if (choice === "smoke" && !found && !of(c).some((f) => !gone.has(f) && isSpec(c, f))) return "none";
    return (found && !found.specs) || rule(c)?.pick.e2e === false ? "whole" : choice;
  };
  const withRed = (/** @type {Step} */ step, /** @type {Need} */ need) => ({ step, need, ...(red.has(stepKey(step)) ? { red: red.get(stepKey(step)) } : {}) });
  const needs = stepsFor(own, components, { full }).map((step) => withRed(step, needed(step)));
  // Of a component the diff does not touch: the job's own checks found it all the same.
  const others = stepsFor(own, [], { full: true }).filter((st) => st.component !== null && !components.includes(st.component));
  const ill = new Set(others.filter((st) => (st.kind === "test" || st.kind === "e2e") && red.has(stepKey(st))).map((st) => st.component));
  return { components, needs: [...needs, ...others.filter((st) => ill.has(st.component) && (st.kind === "setup" || red.has(stepKey(st)))).map((st) => withRed(st, "whole"))] };
}

/** The steps a check still lacks. `exact`: for the merge, only what ran on this very code. @param {Needed[]} needs @param {Record<string, unknown>} result @param {{exact: boolean}} opts @returns {Step[]} */
export function lacking(needs, result, { exact }) {
  const green = new Map(namedSteps(result.steps).filter((st) => st.code === 0 && !(exact && st.byKey)).map((st) => [stepKey(st), st]));
  return needs.filter(({ step, need, red }) => {
    if (need === "none" || step.kind === "setup") return false;
    const ran = green.get(stepKey(step));
    // Still red: this result is older than the red one.
    if (!ran || red) return true;
    if (!isCut(ran)) return false;
    return !isJobCut(ran) || !ENOUGH[need]?.includes(/** @type {{level: unknown}} */ (ran.cut).level);
  }).map(({ step }) => step);
}

/** Does a check that is there say enough for what the diff needs now? null: then a green one does. @param {Judged|null} judged @param {Record<string, unknown>} result */
export const isEnough = (judged, result) => !judged || !lacking(judged.needs, result, { exact: true }).length;

/** The test steps of the diff's components that this check did not run whole: staging's check has to. @param {Judged} judged @param {Record<string, unknown>} result @returns {import("./board.js").Red["steps"]} */
export function leftOut({ components, needs }, result) {
  const whole = new Set(namedSteps(result.steps).filter((st) => !isCut(st)).map(stepKey));
  return needs.filter(({ step }) => (step.kind === "test" || step.kind === "e2e") && step.component !== null && components.includes(step.component) && !whole.has(stepKey(step)))
    .map(({ step: { component, kind, command } }) => ({ component, kind, command }));
}

/** What a result says about it, for whoever reads it: nothing decides by it. @param {Judged|null} judged */
export const levelOfResult = (judged) => judged ? { level: judged.level, risk: judged.risk, mode: judged.mode } : {};

/** The files of a job's diff in its worktree, with what nobody has committed yet, without what its checks left there. @param {Ctx} ctx @param {string} jobDir @param {string} dir @param {import("./board.js").Job} job @param {string} mainBranch */
export async function jobFiles(ctx, jobDir, dir, job, mainBranch) {
  const files = await withoutOutputs(ctx, jobDir, dir, await ownChanges(ctx, dir, job, mainBranch)), there = await Promise.all(files.map((f) => exists(join(dir, f))));
  return { files, gone: new Set(files.filter((_, i) => !there[i])) };
}

/**
 * All of it for a job as it is now.
 * @param {Ctx} ctx
 * @param {{repo: string, jobDir: string, board: import("./board.js").Board, job: import("./board.js").Job, own: ProjectConfig, rules: ProjectConfig, files: string[], gone: Set<string>}} about `files`: of the job's diff
 * @returns {Promise<Judged>}
 */
export async function judge(ctx, { repo, jobDir, board, job, own, rules, files, gone }) {
  const { size } = await jobMeta(repo, job.id).catch(() => ({ size: "M" })), about = levelOf({ config: rules, board, job, files, size, now: ctx.now() });
  /** @type {Map<string, (file: string) => boolean>} */
  const specs = new Map();
  for (const [component, { e2e }] of Object.entries(own.components)) {
    const map = e2e === null ? null : await repoMap(repo, { component, command: e2e });
    specs.set(component, map ? specsOf(map) : namedLikeSpec);
  }
  return { ...about, ...needsOf({ own, rules, level: about.level, files, gone, red: await redOpen(jobDir), design: job.design === true, isSpec: (c, f) => specs.get(c)?.(f) ?? false }) };
}
