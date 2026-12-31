// Job ids, task ids and hc terminal names. hc accepts 1-32 characters of a-z 0-9 - _.
import { FactoryError } from "./errors.js";

const HC_NAME = /^[a-z0-9_-]{1,32}$/;
const UMLAUTS = /** @type {Record<string,string>} */ ({ ä: "ae", ö: "oe", ü: "ue", ß: "ss" });

/**
 * Has a job, a task, a run or a terminal the form of a name the factory writes? They also come from files and environments anybody can write, and
 * the lines of factory watch and the night report go to a model that copies commands out of them: so they have only names of this form.
 * @param {string} name
 */
export const isName = (name) => /^[\w.-]{1,80}$/.test(name);

/** @param {string} text @param {number} [max] */
export function slugify(text, max = 20) {
  let s = text.toLowerCase().replace(/[äöüß]/g, (c) => UMLAUTS[c])
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s.length > max) {
    const cut = s.slice(0, max + 1);
    const dash = cut.lastIndexOf("-");
    s = (dash > 0 ? cut.slice(0, dash) : s.slice(0, max)).replace(/-+$/, "");
  }
  return s || "job";
}

/** @param {string[]} existing @param {string} feature */
export function nextJobId(existing, feature) {
  const top = Math.max(0, ...existing.map((id) => Number.parseInt(id, 10) || 0));
  // "Title – details": the title names the job.
  return `${String(top + 1).padStart(3, "0")}-${slugify(feature.split(" – ")[0])}`;
}

/** @param {string} jobId */
export const jobNumber = (jobId) => jobId.split("-")[0];

/** @param {string} id */
export const isTaskId = (id) => id.length <= 20 && /^t\d+(-[a-z0-9]+)*$/.test(id);

/** @param {string} id */
export function assertTaskId(id) {
  if (!isTaskId(id))
    throw new FactoryError(`bad task id "${id}": use t<n>-<words>, a-z 0-9, at most 20 characters`, 2);
}

/**
 * An hc terminal name: `<kind>-<code><n>[-<task>]` (`rev`: the review lane or "approver" as the task), with the project's code (src/project-code.js);
 * without a code the old form `<kind>-<n>[-<task>]` that jobs started before the codes still use.
 * @param {"lead"|"dev"|"tests"|"rev"} kind @param {string} jobId @param {string} [taskId] @param {string|null} [code]
 */
export function terminalName(kind, jobId, taskId, code) {
  const head = `${kind}-${code ?? ""}${jobNumber(jobId)}`;
  const name = taskId ? `${head}-${taskId}` : head;
  if (name.length > 32 && taskId)
    throw new FactoryError(`"${name}" is too long for hc (32 characters): use a task id of at most ${31 - head.length} characters for this job`, 2);
  if (!HC_NAME.test(name)) throw new FactoryError(`"${name}" is not a valid hc name (1-32 of a-z 0-9 - _)`, 2);
  return name;
}

/**
 * A job's terminal names, from the lead name the board keeps: a job started before the codes keeps
 * its old names to the end. The job number anchors the code, so a code of digits stays apart from it.
 * A job without a lead yet gets the old form here; its first start names the lead with the code.
 * @param {{id: string, lead?: string|null}} job
 * @returns {{code: string|null, lead: string, tests: string, dev: (taskId: string) => string, testsOf: (taskId: string) => string,
 *   rev: (key: string) => string}} `rev`: a codex reviewer's terminal, key: its lane or "approver"
 */
export function jobNames(job) {
  const n = jobNumber(job.id);
  const code = (job.lead ? new RegExp(`^lead-([a-z0-9]{2})?${n}$`).exec(job.lead)?.[1] : undefined) ?? null;
  return { code, lead: job.lead || terminalName("lead", job.id, undefined, code),
    tests: terminalName("tests", job.id, undefined, code),
    dev: (taskId) => terminalName("dev", job.id, taskId, code),
    testsOf: (taskId) => terminalName("tests", job.id, taskId, code),
    rev: (key) => terminalName("rev", job.id, key, code) };
}

/**
 * Is `name` one of a job's terminals under these names: its tests terminal, a task's developer or
 * tests terminal, a codex reviewer's, with `withLead` also its lead? Matches the name only; `ownTerminal` checks where.
 * @param {ReturnType<typeof jobNames>} names @param {string} name @param {boolean} withLead
 */
export function isJobTerminal(names, name, withLead) {
  const tests = names.tests, dev = tests.replace(/^tests-/, "dev-"), rev = tests.replace(/^tests-/, "rev-");
  return name === tests || name.startsWith(`${tests}-`) || name.startsWith(`${dev}-`) || name.startsWith(`${rev}-`)
    || (withLead && name === names.lead);
}
