// JOB/spec-review.md: what the factory-spec-reviewer found in a job's spec.md. It counts as passed only for
// the spec it was written for (its hash) and only without a decision a human must make. factory go asks for it
// when the board says `specReview` for the job.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readPlainBytes, readPlainText } from "./files.js";
import { section, verdictOf } from "./review-files.js";

/** @typedef {{kind: "settled"|"reversible"|"human", text: string}} Assumption */
/**
 * @typedef {object} SpecReview
 * @property {string|null} verdict from the VERDICT line only
 * @property {string|null} spec the sha256 of the spec.md it read
 * @property {Assumption[]} assumptions
 * @property {string[]} unclear items of ## Assumptions without one of the three classes
 * @property {string[]} notProven ACs only a stub, a mock or a fixture proves

 * @property {string[]} changes
 */

/** Without one of these sections nobody can tell what was checked. */
const REQUIRED = ["Coverage", "Assumptions", "CHANGES"];

/**
 * Every item of a section, strictly: unlike `section()` no line is left out, so a question in another list form or
 * after a "None." is never lost. A line that continues an item belongs to it; any other text is an item of its own.
 * @param {string} text @param {string} heading @returns {string[]}
 */
function strictItems(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  /** @type {string[]} */
  const items = [];
  let open = false;
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    const marked = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line)?.[1].trim();
    const item = marked ?? line.trim();
    if (!item || /^none\.?$/i.test(item)) { open = false; continue; }
    if (open && marked === undefined && !CLASS.test(item)) items[items.length - 1] += ` ${item}`;
    else items.push(item);
    open = true;
  }
  return items;
}

const CLASS = /^\**(settled|reversible|human)\**:\**\s*(.*)$/i;

/** @param {string} text @returns {SpecReview} */
export function parseSpecReview(text) {
  /** @type {Assumption[]} */
  const assumptions = [];
  /** @type {string[]} */
  const unclear = [];
  for (const item of strictItems(text, "Assumptions")) {
    const m = CLASS.exec(item);
    if (m) assumptions.push({ kind: /** @type {Assumption["kind"]} */ (m[1].toLowerCase()), text: m[2] });
    else unclear.push(item);
  }
  return { verdict: /^\s*VERDICT:/im.test(text) ? verdictOf(text) : null,
    spec: /^Spec:\s*`?([0-9a-f]{64})\b/im.exec(text)?.[1].toLowerCase() ?? null,
    assumptions, unclear, changes: strictItems(text, "CHANGES"), notProven: section(text, "Not proven for real") };
}

/** Why JOB/spec-review.md is no pass for the current spec.md; null when it is one. @param {string} jobDir @returns {Promise<string|null>} */
export async function specReviewProblem(jobDir) {
  const spec = await readPlainBytes(join(jobDir, "spec.md"));
  if (!spec) return "there is no JOB/spec.md (a plain file)";
  const text = await readPlainText(join(jobDir, "spec-review.md"));
  if (text === null) return "no JOB/spec-review.md yet (a plain file)";
  const r = parseSpecReview(text);
  if (r.verdict === null) return "JOB/spec-review.md has no VERDICT line";
  if (r.verdict !== "PASS") return `JOB/spec-review.md says VERDICT: ${r.verdict}, not PASS`;
  if (r.spec !== createHash("sha256").update(spec).digest("hex")) return "spec.md changed after its review (its Spec: line is another hash)";
  const missing = REQUIRED.find((h) => !new RegExp(`^## ${h}\\s*$`, "im").test(text));
  if (missing) return `JOB/spec-review.md has no ## ${missing} section`;
  const human = r.assumptions.find((a) => a.kind === "human");
  if (human) return `a human must decide: ${human.text}`;
  if (r.unclear.length) return `JOB/spec-review.md has an assumption without settled, reversible or human: ${r.unclear[0]}`;
  if (r.changes.length) return `JOB/spec-review.md lists a change: ${r.changes[0]}`;
  return null;
}

/** What the spec review leaves open, one line each, for the human's check of the spec; empty after a pass. @param {string} jobDir @returns {Promise<string[]>} */
export async function openReviewPoints(jobDir) {
  const problem = await specReviewProblem(jobDir);
  if (!problem) return [];
  const r = parseSpecReview(await readPlainText(join(jobDir, "spec-review.md")) ?? "");
  const points = [...r.assumptions.filter((a) => a.kind === "human").map((a) => `a human must decide: ${a.text}`),
    ...r.unclear.map((u) => `unclear assumption: ${u}`), ...r.changes.map((c) => `open change: ${c}`)];
  return points.length ? points : [problem];
}
