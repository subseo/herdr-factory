// What a diff touches: components, reviewers, and the commands to run for them.
import { matchesAny } from "./glob.js";
import { LANE_KEYS, REVIEWER_KEYS } from "./config.js";

/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** `name`, `env`: of a step that only a release has (release.steps). `rerun`: the command for only what failed (last-failed.js says which steps of a check have one); not part of the step's name (stepKey).
 *  `picked`, `leftOut`, `cut`: only of a UI step that runs a part of its tests (ui-run.js); `key` names that part, `task` or `level` whose choice it is.
 *  `build`: only in VMs, what compiles a component's tests. @typedef {{component: string|null, kind: "gate"|"setup"|"build"|"test"|"e2e", command: string, name?: string, env?: Record<string, string>, rerun?: string, picked?: {specs: number, of: number, why: string},
 *    leftOut?: {test: string, since: string}[], cut?: {task?: string, level?: "smoke"|"targeted", key: string}}} Step */
/** @typedef {{picked: string[], skipped: {key: string, why: string}[]}} Choice */

/** Names a step across checks and runs. @param {{component: string|null, kind: string, command: string}} step */
export const stepKey = (step) => JSON.stringify([step.component, step.kind, step.command]);

/** Did it run only a part of its tests? Then it says nothing about the step. @param {object} step also one read from JOB */
export const isCut = (step) => ["picked", "leftOut", "cut"].some((mark) => mark in step);

/** The step without these marks: it ran, or would run, all its tests. @template {object} S @param {S} step @returns {Omit<S, "picked"|"leftOut"|"cut">} */
export function asWhole(step) {
  const { picked: _, leftOut: __, cut: ___, ...whole } = /** @type {S & {picked?: unknown, leftOut?: unknown, cut?: unknown}} */ (step);
  return whole;
}

/** A file outside every component counts for all of them (unsure → check more), unless it is ignored (docs): then for none. */
/** @param {ProjectConfig} config @param {string[]} files @returns {string[]} */
export function componentsFor(config, files) {
  const names = Object.keys(config.components);
  const hit = new Set();
  for (const f of files) {
    const own = names.filter((n) => matchesAny(f, config.components[n].paths));
    if (!own.length && matchesAny(f, config.ignore)) continue;
    for (const n of own.length ? own : names) hit.add(n);
  }
  return names.filter((n) => hit.has(n));
}

/**
 * Is the file in a component's own paths? What a check or a live run writes there and git does not know is no output: it can be
 * source somebody wrote and forgot to commit, and main would not have it.
 * @param {ProjectConfig} config @param {string} file
 */
export const inComponent = (config, file) => Object.values(config.components).some((c) => matchesAny(file, c.paths));

/** Test files: a ux or ui reviewer has nothing to look at when a diff only changes these. */
export const TEST_FILES = ["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "**/test/**", "**/tests/**", "**/e2e/**"];
const UI_KEYS = ["ux", "ui"];

/** @param {ProjectConfig} config @param {string[]} files */
export function reviewersFor(config, files) {
  /** @type {string[]} */
  const picked = [];
  /** @type {{key: string, why: string}[]} */
  const skipped = [];
  for (const key of REVIEWER_KEYS) {
    const rule = config.reviewers[key];
    const paths = rule?.paths ?? [];
    const hits = files.filter((f) => matchesAny(f, paths));
    const seen = UI_KEYS.includes(key) ? hits.filter((f) => !matchesAny(f, TEST_FILES)) : hits;
    if (!rule) skipped.push({ key, why: "not configured in factory/project.json" });
    else if (rule.always || seen.length) picked.push(key);
    else if (hits.length) skipped.push({ key, why: `only test files match ${paths.join(", ")}` });
    else skipped.push({ key, why: `no changed file matches ${paths.join(", ")}` });
  }
  return { picked, skipped };
}

/** @param {ProjectConfig} config @param {string[]} components @param {{full: boolean}} opts @returns {Step[]} */
export function stepsFor(config, components, { full }) {
  /** @type {Step[]} */
  const steps = config.gate.map((command) => ({ component: null, kind: /** @type {const} */ ("gate"), command }));
  for (const name of full ? Object.keys(config.components) : components) {
    const c = config.components[name];
    if (c.setup) steps.push({ component: name, kind: "setup", command: c.setup });
    for (const command of c.gate) steps.push({ component: name, kind: "gate", command });
    for (const kind of /** @type {const} */ (["test", "e2e"])) {
      const command = c[kind];
      if (command) steps.push({ component: name, kind, command });
    }
  }
  return steps;
}

/** The lanes a diff opens: docs when every file is documentation, the others when any file matches. */
/** @param {ProjectConfig} config @param {string[]} files @returns {string[]} */
export function lanesFor(config, files) {
  if (!files.length) return [];
  return LANE_KEYS.filter((key) => {
    const paths = config.lanes[key]?.paths ?? [];
    if (!paths.length) return false;
    return key === "docs" ? files.every((f) => matchesAny(f, paths)) : files.some((f) => matchesAny(f, paths));
  });
}

/**
 * What lanes change in the choice: docs only → the code reviewer (and the architect for
 * architecture.md); a migration → security and the architect too.
 * @param {Choice} choice @param {string[]} lanes @param {string[]} files @returns {Choice}
 */
export function applyLanes(choice, lanes, files) {
  let { picked, skipped } = choice;
  /** @param {string} key */
  const add = (key) => { if (!picked.includes(key)) picked = [...picked, key]; skipped = skipped.filter((s) => s.key !== key); };
  if (lanes.includes("docs")) {
    const keep = ["code", ...(files.includes("factory/architecture.md") ? ["architecture"] : [])];
    for (const key of keep) add(key);
    skipped = [...skipped, ...picked.filter((k) => !keep.includes(k)).map((key) => ({ key, why: "docs only: the code reviewer covers it" }))];
    picked = picked.filter((k) => keep.includes(k));
  }
  if (lanes.includes("migrations")) { add("security"); add("architecture"); }
  return { picked, skipped };
}

/**
 * The reviewers and extra lanes a diff needs: reviewersFor, the lanes (applyLanes), then for a
 * small job one reviewer for everything plus security where it matters. factory reviewers picks
 * from it, factory gate checks the last round's board picks against it at HEAD – one place, so
 * the two can't drift.
 * @param {ProjectConfig} config @param {string[]} files
 * @param {string} [size] the job size; only "S" applies the small-job rule (the audit passes none)
 * @returns {{choice: Choice, lanes: string[]}} picked and skipped in REVIEWER_KEYS order
 */
export function diffChoice(config, files, size) {
  const lanes = lanesFor(config, files);
  let { picked, skipped } = applyLanes(reviewersFor(config, files), lanes, files);
  if (size === "S") {
    const small = picked.filter((k) => k !== "code" && k !== "security");
    picked = picked.filter((k) => !small.includes(k));
    skipped = [...skipped, ...small.map((key) => ({ key, why: "small job: the code reviewer covers it" }))];
  }
  return { choice: inOrder({ picked, skipped }), lanes };
}

/** Picked and skipped in REVIEWER_KEYS order, as sorted copies. @param {Choice} choice @returns {Choice} */
export function inOrder(choice) {
  const order = (/** @type {string} */ k) => REVIEWER_KEYS.indexOf(k);
  return { picked: [...choice.picked].sort((a, b) => order(a) - order(b)),
    skipped: [...choice.skipped].sort((a, b) => order(a.key) - order(b.key)) };
}
