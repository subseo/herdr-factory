// JOB/diagnosis.md of a bug job (board field `diagnose`): what the factory-debugger found, before anyone plans a fix. The job goes on by
// itself only with a proven cause and one way to fix it; everything else is the human's to answer in the diagnosis check (factory hold …
// diagnosis check, then approve --fix). Whether "PROVEN" is true, the code reviewer looks at: this only keeps a step from being forgotten.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { cut, oneLine, readPlainText } from "./files.js";
import { irregularJobDir } from "./repo.js";

/** @typedef {import("./board.js").Job} Job */
/**
 * @typedef {object} Diagnosis
 * @property {"PROVEN"|"NOT PROVEN"|"NO BUG"|null} verdict null: no VERDICT line with one of the three
 * @property {string[]} ways the numbered ways under ## Fix, way 1 first
 * @property {string} cause the first paragraph of ## Cause
 * @property {string[]} problems what is missing for anybody to rely on the file
 */

/** The hold reason, and what the board's waitingFor says. */
export const DIAGNOSIS_CHECK = "diagnosis check";
/** The human wants no fix: the job ends without code. */
export const NO_FIX = "none";

/** A code block begins or ends; "```x```" on one line does neither. */
const FENCE = /^\s*```[^`]*$/;

/** The lines of each `## ` section, by its heading in lower case. @param {string[]} lines */
function sections(lines) {
  /** @type {Map<string, string[]>} */
  const out = new Map();
  /** @type {string[]|null} */
  let open = null;
  // A log in a code block may hold a line that looks like a heading.
  let code = false;
  for (const line of lines) {
    if (FENCE.test(line)) code = !code;
    const heading = code ? undefined : /^##\s+(\S.*)$/.exec(line.trimEnd())?.[1].toLowerCase();
    if (heading !== undefined) { if (!out.has(heading)) out.set(heading, open = []); else open = null; }
    else open?.push(line);
  }
  return out;
}

/** "None.", also with a reason behind it; "None of these is safe" is not. @param {string} text */
const isNone = (text) => /^(?:-\s*)?none(?:$|[.,:;]|\s+[–—(-])/i.test(text);

/** Numbered items, as far left as the first one; what is indented more, stands in a code block or right below belongs to the item. @param {string[]} lines @returns {{items: {n: number, text: string}[], open: boolean}} open: a code block never ends, so a way may hide in it */
function numbered(lines) {
  /** @type {{n: number, text: string}[]} */
  const items = [];
  let open = false, code = false, left = 3;
  for (const line of lines) {
    if (FENCE.test(line)) { code = !code; continue; }
    if (code) continue;
    const m = /^( {0,3})(?:[-*] |\*\*)?(\d+)[.)](?:\*\*)?\s+(\S.*)$/.exec(line.trimEnd());
    if (m && m[1].length <= left) { left = items.length ? left : m[1].length; items.push({ n: Number(m[2]), text: m[3] }); open = true; }
    else if (!line.trim()) open = false;
    else if (open) items[items.length - 1].text += ` ${line.trim()}`;
  }
  return { items, open: code };
}

/** @param {string} text @returns {Diagnosis} */
export function parseDiagnosis(text) {
  // Every kind of line break: a progress bar's \r in pasted output would else leave one very long line.
  const lines = text.split(/\r\n?|[\n\u2028\u2029]/), at = sections(lines);
  // Above the first section only: the report below quotes the human.
  const top = lines.slice(0, lines.findIndex((l) => /^##\s/.test(l)) >>> 0);
  const said = top.map((l) => /^VERDICT:(.*)$/i.exec(l.replace(/[*`_]/g, "").trim())?.[1].trim()).find((v) => v !== undefined);
  // The whole line: the format's own "PROVEN | NOT PROVEN | NO BUG" is no verdict.
  const word = /^(NOT PROVEN|PROVEN|NO BUG)(?:\.|\s*[–—:,(-][^|]*)?$/i.exec(said ?? "")?.[1].toUpperCase();
  const verdict = /** @type {Diagnosis["verdict"]} */ (word ?? null);
  const fix = at.get("fix") ?? [], { items, open } = numbered(fix);
  const body = (/** @type {string} */ name) => (at.get(name) ?? []).join("\n").trim();
  const problems = [...verdict ? [] : ["no line VERDICT: PROVEN, NOT PROVEN or NO BUG above the first section"],
    ...["Reproduced", "Cause", "Fix"].filter((h) => !body(h.toLowerCase())).map((h) => `## ${h} is missing or empty`)];
  if (open) problems.push("a code block under ## Fix never ends");
  if (items.some((w, i) => w.n !== i + 1)) problems.push("the ways under ## Fix are not numbered 1, 2, 3 …");
  else if (!items.length && body("fix") && !isNone(fix.find((l) => l.trim())?.trim() ?? "")) problems.push('## Fix has no numbered way ("1. …") and does not say None.');
  return { verdict, ways: items.map((w) => w.text), cause: body("cause").split(/\n\s*\n/)[0].replace(/\s+/g, " "), problems };
}

/** Null when there is none, or it is no plain file in a real job folder. @param {string} repo @param {string} id @returns {Promise<Diagnosis|null>} */
export async function readDiagnosis(repo, id) {
  if (await irregularJobDir(repo, id)) return null;
  const text = await readPlainText(join(repo, "factory/jobs", id, "diagnosis.md"));
  return text === null ? null : parseDiagnosis(text);
}

/** Why the human must answer before the job builds, or null: a proven cause with one way to fix it. @param {Job} job @param {Diagnosis} d */
export const stopReason = (job, d) => job.diagnose === "only" ? "the human asked only for the analysis"
  : d.verdict !== "PROVEN" ? `the verdict is ${d.verdict}`
  : d.ways.length === 1 ? null : d.ways.length ? `it names ${d.ways.length} ways to fix it` : "it names no way to fix it";

/** The ways as the human sees them, one line each. @param {Diagnosis} d */
export const wayLines = (d) => d.ways.map((w, i) => `fix ${i + 1}: ${cut(oneLine(w), 300)}`);

/** What the human saw of the ways when the diagnosis check began (board field fixSeen): a pick is only a number, so it counts for exactly these. @param {Diagnosis|null} d */
export const waysSeen = (d) => createHash("sha256").update(JSON.stringify(d?.ways ?? [])).digest("hex");

/** What `approve --fix` got: a way's number, NO_FIX, or null without the flag. @param {unknown} value @returns {string|null} */
export function fixValue(value) {
  if (value === undefined) return null;
  const v = String(value).trim().toLowerCase();
  if (v === NO_FIX || /^[1-9]\d?$/.test(v)) return v;
  throw new FactoryError(`--fix takes the number of a way in diagnosis.md, or ${NO_FIX}`, 2);
}

/** The diagnosis when it can be relied on, else exit 3 with what is wrong. @param {string} repo @param {string} id @param {string} then who completes it, and what comes after @returns {Promise<Diagnosis>} */
export async function soundDiagnosis(repo, id, then) {
  const d = await readDiagnosis(repo, id);
  if (!d) throw new FactoryError(`${id} is a bug job without a readable JOB/diagnosis.md: ${then}`, 3);
  if (d.problems.length) throw new FactoryError(`JOB/diagnosis.md of ${id}: ${d.problems.join("; ")} – ${then}`, 3, { problems: d.problems });
  return d;
}

/** Before a bug job builds. Other jobs are not checked. @param {string} repo @param {Job} job */
export async function assertDiagnosed(repo, job) {
  if (!job.diagnose) return;
  if (job.fixPick === NO_FIX) throw new FactoryError(`${job.id}: the human wants no fix, nothing is built – factory gate ${job.id}, then report. A fix after all is a new diagnosis check`, 3);
  const d = await soundDiagnosis(repo, job.id, "the lead runs the factory-debugger, then goes on");
  if (job.fixPick) {
    if (job.fixSeen !== waysSeen(d)) throw new FactoryError(`the ways in JOB/diagnosis.md of ${job.id} changed since the human picked fix ${job.fixPick} – report "${job.id} diagnosis ready – details in JOB/diagnosis.md" again (the manager: factory hold ${job.id} ${DIAGNOSIS_CHECK})`, 3);
    return;
  }
  const why = stopReason(job, d);
  if (why) throw new FactoryError(`${job.id} waits for the human's answer to the diagnosis (${why}): report "${job.id} diagnosis ready – details in JOB/diagnosis.md" and end your turn`, 3);
}
