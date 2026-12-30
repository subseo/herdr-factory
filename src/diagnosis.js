// JOB/diagnosis.md of a bug job (board field `diagnose`): what the factory-debugger found, before anyone plans a fix. The job goes on by
// itself only with a proven cause and one way to fix it; everything else is the human's to answer in the diagnosis check (factory hold …
// diagnosis check, then approve --fix). Whether "PROVEN" is true, the code reviewer looks at: this only keeps a step from being forgotten.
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

/** The lines of each `## ` section, by its heading in lower case. @param {string[]} lines */
function sections(lines) {
  /** @type {Map<string, string[]>} */
  const out = new Map();
  /** @type {string[]|null} */
  let open = null;
  // A log in a code block may hold a line that looks like a heading.
  let code = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) code = !code;
    const heading = code ? undefined : /^##\s+(.*?)\s*$/.exec(line)?.[1].toLowerCase();
    if (heading !== undefined) { if (!out.has(heading)) out.set(heading, open = []); else open = null; }
    else open?.push(line);
  }
  return out;
}

const isNone = (/** @type {string} */ text) => /^(?:-\s*)?none\b\.?$/i.test(text);

/** Numbered items at the start of a line; an indented line, or one right below, belongs to the item. @param {string[]} lines */
function numbered(lines) {
  /** @type {{n: number, text: string}[]} */
  const items = [];
  let open = false;
  for (const line of lines) {
    const m = /^ {0,3}(\d+)[.)]\s+(.*\S)\s*$/.exec(line);
    if (m) { items.push({ n: Number(m[1]), text: m[2] }); open = true; }
    else if (!line.trim()) open = false;
    else if (open) items[items.length - 1].text += ` ${line.trim()}`;
  }
  return items;
}

/** @param {string} text @returns {Diagnosis} */
export function parseDiagnosis(text) {
  const lines = text.split(/\r?\n/), at = sections(lines);
  // Above the first section only: the report below quotes the human.
  const top = lines.slice(0, lines.findIndex((l) => /^##\s/.test(l)) >>> 0);
  const said = top.map((l) => /^\s*VERDICT:\s*(.*?)\s*$/i.exec(l.replace(/[*`_]/g, ""))?.[1]).find((v) => v !== undefined);
  // The whole line: the format's own "PROVEN | NOT PROVEN | NO BUG" is no verdict.
  const word = /^(NOT PROVEN|PROVEN|NO BUG)(?:\.|\s*[–—:,(-][^|]*)?$/i.exec(said ?? "")?.[1].toUpperCase();
  const verdict = /** @type {Diagnosis["verdict"]} */ (word ?? null);
  const fix = at.get("fix") ?? [], items = numbered(fix);
  const body = (/** @type {string} */ name) => (at.get(name) ?? []).join("\n").trim();
  const problems = [...verdict ? [] : ["no line VERDICT: PROVEN, NOT PROVEN or NO BUG above the first section"],
    ...["Reproduced", "Cause", "Fix"].filter((h) => !body(h.toLowerCase())).map((h) => `## ${h} is missing or empty`)];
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

/** What `approve --fix` got: a way's number, NO_FIX, or null without the flag. @param {unknown} value @returns {string|null} */
export function fixValue(value) {
  if (value === undefined) return null;
  const v = String(value).trim().toLowerCase();
  if (v === NO_FIX || /^[1-9]\d?$/.test(v)) return v;
  throw new FactoryError(`--fix takes the number of a way in diagnosis.md, or ${NO_FIX}`, 2);
}

/** The diagnosis when it can be relied on, else exit 3 with what is wrong. @param {string} repo @param {string} id @param {string} then what to do after it @returns {Promise<Diagnosis>} */
export async function soundDiagnosis(repo, id, then) {
  const d = await readDiagnosis(repo, id);
  if (!d) throw new FactoryError(`${id} is a bug job without a readable JOB/diagnosis.md: the lead runs the factory-debugger, ${then}`, 3);
  if (d.problems.length) throw new FactoryError(`JOB/diagnosis.md of ${id}: ${d.problems.join("; ")} – the factory-debugger completes it, ${then}`, 3, { problems: d.problems });
  return d;
}

/** Before a bug job builds. Other jobs are not checked. @param {string} repo @param {Job} job */
export async function assertDiagnosed(repo, job) {
  if (!job.diagnose) return;
  if (job.fixPick === NO_FIX) throw new FactoryError(`${job.id}: the human wants no fix, nothing is built – factory gate ${job.id}, then report`, 3);
  const d = await soundDiagnosis(repo, job.id, "then factory go again");
  if (job.fixPick) {
    if (Number(job.fixPick) > d.ways.length) throw new FactoryError(`the human picked fix ${job.fixPick}, JOB/diagnosis.md of ${job.id} has ${d.ways.length} – report "${job.id} diagnosis ready – details in JOB/diagnosis.md" again`, 3);
    return;
  }
  const why = stopReason(job, d);
  if (why) throw new FactoryError(`${job.id} waits for the human's answer to the diagnosis (${why}): report "${job.id} diagnosis ready – details in JOB/diagnosis.md" and end your turn`, 3);
}
