// The findings of a review job: collecting the audit files (JOB/audit/review-<key>.md) into
// JOB/findings.md, reading it back, and the decisions the human takes per finding. The fix ids
// the human approved at the findings check live on the board (approvedFix); approvalDrift
// compares them with findings.md, findingsLocked says when factory findings may no longer write.
import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { readText, writeTextAtomic } from "./files.js";
import { withLock } from "./lock.js";
import { leadingFile, sameFollowUp, section, verdictOf, withoutTag } from "./review-files.js";

export const FINDINGS_CHECK = "findings check";

export const SEVERITIES = /** @type {const} */ (["changes", "polish", "follow-up"]); // highest first
export const DECISIONS = ["fix", "backlog", "drop"];

/** The proposed decision of a new finding: fix for changes and polish, backlog for follow-up.
 *  @param {string} severity @returns {"fix"|"backlog"} */
export const proposal = (severity) => severity === "follow-up" ? "backlog" : "fix";

/** @typedef {{n: number, where: string, severity: string, lanes: string[], decision: string, text: string}} Finding
 *  where: "src/a.js:12" (leading file of the item with its :line, no backticks) or "(no file)" */
/** @typedef {{key: string, text: string|null}} AuditFile  one per REVIEWER_KEYS entry; null: missing */

const NO_FILE = "(no file)";
/** 0 for the highest severity. @param {string} s */
const rank = (s) => /** @type {readonly string[]} */ (SEVERITIES).indexOf(s);
/** The audit sections in severity order. */
const SECTIONS = [["CHANGES", "changes"], ["Polish", "polish"], ["Follow-ups", "follow-up"]];

/** What two findings are compared by: file and text (only the text when there is no file). */
const key = (/** @type {{where: string, text: string}} */ f) => f.where === NO_FILE ? f.text : `${f.where} – ${f.text}`;
const same = (/** @type {Finding} */ a, /** @type {Finding} */ b) => sameFollowUp(key(a), key(b));

/** Checks and collects the audit files. old: the findings of the current findings.md ([] if none).
 *  The audits come in REVIEWER_KEYS order, so lanes and ids follow it.
 *  @param {AuditFile[]} audits @param {Finding[]} old
 *  @returns {{findings: Finding[], picked: string[], skipped: {key: string, why: string}[], problems: string[]}} */
export function collectFindings(audits, old) {
  /** @type {string[]} */
  const problems = [], picked = [];
  /** @type {{key: string, why: string}[]} */
  const skipped = [];
  /** @type {Finding[]} */
  const found = [];
  for (const { key: lane, text } of audits) {
    const file = `audit/review-${lane}.md`;
    if (text === null) { problems.push(`${file} is missing`); continue; }
    // Strict: a file without a VERDICT line is refused, not read by its first word.
    const verdict = /^\s*VERDICT:\s*(\w+)/im.exec(text)?.[1]?.toUpperCase() ?? null;
    if (verdict === "SKIPPED") {
      skipped.push({ key: lane, why: /^\s*VERDICT:\s*SKIPPED\s*[–-]?\s*(.*?)\s*$/im.exec(text)?.[1] ?? "" });
      continue;
    }
    if (verdict !== "FINDINGS" && verdict !== "CLEAN") {
      problems.push(`${file} has ${verdict ? `VERDICT: ${verdict}` : "no VERDICT line"}, not FINDINGS, CLEAN or SKIPPED`);
      continue;
    }
    if (!section(text, "Checked").length) { problems.push(`${file} has no ## Checked section with an item`); continue; }
    picked.push(lane);
    for (const [heading, severity] of SECTIONS)
      for (const line of section(text, heading)) {
        // The tags are for a review round (follow-ups of a diff); here the human decides on every item.
        const item = withoutTag(line);
        const { where, rest } = leadingFile(item);
        /** @type {Finding} */
        const f = { n: 0, where: where || NO_FILE, severity, lanes: [lane], decision: "backlog", text: where ? rest : item };
        const seen = found.find((x) => same(x, f));
        if (!seen) { found.push(f); continue; }
        if (!seen.lanes.includes(lane)) seen.lanes.push(lane);
        if (rank(severity) < rank(seen.severity)) seen.severity = severity;
      }
  }
  // A finding that is still reported keeps its id and decision; new ones count on above every old id
  // and get the proposal of their merged severity.
  const left = [...old];
  let next = Math.max(0, ...old.map((f) => f.n)) + 1;
  for (const f of found) {
    const at = left.findIndex((o) => same(o, f));
    if (at < 0) { f.n = next++; f.decision = proposal(f.severity); continue; }
    f.n = left[at].n;
    f.decision = left[at].decision;
    left.splice(at, 1);
  }
  return { findings: found.sort((a, b) => a.n - b.n), picked, skipped, problems };
}

/** @param {string} markdown @returns {Finding[]} */
export function parseFindings(markdown) {
  /** @type {Finding[]} */
  const out = [];
  for (const block of markdown.split(/^(?=## F\d+ – )/m).slice(1)) {
    const [head, meta = "", ...body] = block.split("\n");
    const h = /^## F(\d+) – (.*?)\s*$/.exec(head);
    const m = /^Severity:\s*(.*?)\s*·\s*Lanes:\s*(.*?)\s*·\s*Decision:\s*(.*?)\s*$/.exec(meta);
    if (!h) continue;
    out.push({ n: Number(h[1]), where: h[2], severity: m?.[1] ?? "", lanes: m?.[2] ? m[2].split(/\s*,\s*/) : [],
      decision: m?.[3] ?? "", text: body.map((l) => l.trim()).filter(Boolean).join(" ") });
  }
  return out;
}

/** @param {{job: string, targets: string[], picked: string[], skipped: {key: string, why: string}[], findings: Finding[]}} f @returns {string} */
export function formatFindings({ job, targets, picked, skipped, findings }) {
  const skips = skipped.length ? ` · skipped: ${skipped.map((s) => `${s.key} (${s.why})`).join(", ")}` : "";
  const head = `# Findings – ${job}\n\nTarget: ${targets.join(", ")}\nLanes: ${picked.join(", ") || "none"}${skips}\n\n`;
  const blocks = findings.map((f) =>
    `## F${f.n} – ${f.where}\nSeverity: ${f.severity} · Lanes: ${f.lanes.join(", ")} · Decision: ${f.decision}\n${f.text}\n`);
  return head + (blocks.join("\n") || "None.\n");
}

/** null when valid, else "a decision is fix, backlog or drop". @param {string} decision @returns {string|null} */
export function decisionProblem(decision) {
  return DECISIONS.includes(decision) ? null : "a decision is fix, backlog or drop";
}

/** Every finding whose decision is not valid, as `F<n> (<value or "no decision">)`.
 *  @param {Finding[]} findings @returns {string[]} */
export const invalidDecisions = (findings) => findings.filter((f) => decisionProblem(f.decision) !== null)
  .map((f) => `F${f.n} (${f.decision || "no decision"})`);

/** The findings with decision fix, in id order. @param {Finding[]} findings @returns {Finding[]} */
export const fixFindings = (findings) => findings.filter((f) => f.decision === "fix").sort((a, b) => a.n - b.n);

/** `F<n>` ids of the fix findings, id order. @param {Finding[]} findings @returns {string[]} */
export const fixIds = (findings) => fixFindings(findings).map((f) => `F${f.n}`);

/** approvedFix after the human's decisions (factory rework F<n>=…): fix adds the id (once),
 *  backlog and drop remove it; id order. @param {string[]} approved
 *  @param {{n: number, decision: string}[]} sets @returns {string[]} */
export function withApproved(approved, sets) {
  const ids = new Set(approved);
  for (const { n, decision } of sets)
    if (decision === "fix") ids.add(`F${n}`);
    else ids.delete(`F${n}`);
  return [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/** What factory findings and factory rework report for the decisions they set: the `set` data
 *  ({"F3": "backlog"}) and the text line `set F3=backlog in <file>`.
 *  @param {{n: number, decision: string}[]} sets @param {string} file @returns {{set: Record<string, string>, line: string}} */
export const setSummary = (sets, file) => ({ set: Object.fromEntries(sets.map((x) => [`F${x.n}`, x.decision])),
  line: `set ${sets.map((x) => `F${x.n}=${x.decision}`).join(", ")} in ${file}` });

/** The refusal while another command holds findings.md's lock. @param {string} file findings.md */
export const findingsLockBusy = (file) => `${file} is locked by another factory findings or factory rework (${file}.lock): run it again in a moment`;

/** True when factory findings may no longer write: approved, and not held for the findings check again.
 *  @param {import("./board.js").Job} job @returns {boolean} */
export const findingsLocked = (job) => job.approvedFix !== undefined && job.waitingFor !== FINDINGS_CHECK;

/** `F<n>=<decision>` arguments; anything else throws exit 2 `"<a>" is not F<n>=<decision>\nusage: <usage>`.
 *  The decision is checked later, against findings.md (setDecisions).
 *  @param {string[]} args @param {string} usage @returns {{n: number, decision: string}[]} */
export function parseDecisionArgs(args, usage) {
  return args.map((a) => {
    const m = /^F(\d+)=(.*)$/.exec(a);
    if (!m) throw new FactoryError(`"${a}" is not F<n>=<decision>\nusage: ${usage}`, 2);
    return { n: Number(m[1]), decision: m[2] };
  });
}

/** findings.md with the Decision value of the given findings replaced, every other byte as it was.
 *  @param {string} markdown @param {Map<number, string>} set */
function withDecisions(markdown, set) {
  let n = 0;
  return markdown.split("\n").map((l) => {
    const h = /^## F(\d+) – /.exec(l);
    if (h) { n = Number(h[1]); return l; }
    if (!set.has(n) || !/^Severity:.*·\s*Decision:/.test(l)) return l;
    const d = /** @type {string} */ (set.get(n));
    set.delete(n); // only the first Decision line of a finding
    return l.replace(/(Decision:\s*).*?(\s*)$/, (_, a, b) => `${a}${d}${b}`);
  }).join("\n");
}

/** Sets the decisions in findings.md under `${file}.lock`, every other byte unchanged. Exit 3
 *  without findings.md, or listing every unknown id and invalid decision – then nothing is written.
 *  @param {string} file @param {string} id @param {{n: number, decision: string}[]} sets
 *  @returns {Promise<Finding[]>} the new findings */
export async function setDecisions(file, id, sets) {
  return withLock(`${file}.lock`, async () => {
    const text = await readText(file);
    if (text === null) throw new FactoryError(`no findings.md yet: factory findings ${id}`, 3);
    const ids = new Set(parseFindings(text).map((f) => f.n));
    const problems = sets.flatMap(({ n, decision }) => {
      if (!ids.has(n)) return [`F${n}: no such finding in ${file}`];
      const why = decisionProblem(decision);
      return why ? [`F${n}=${decision}: ${why}`] : [];
    });
    if (problems.length) throw new FactoryError(problems.join("\n"), 3, { problems });
    const next = withDecisions(text, new Map(sets.map((p) => [p.n, p.decision])));
    await writeTextAtomic(file, next);
    return parseFindings(next);
  }, findingsLockBusy(file));
}

/** What differs between the board's approvedFix and the fix findings of findings.md, one line
 *  each, [] when they match: approved ids in their order, then extra fix ids in id order.
 *  approved undefined: one line (the board has none). findings null: no findings.md.
 *  @param {string} id @param {string[]|undefined} approved @param {Finding[]|null} findings @returns {string[]} */
export function approvalDrift(id, approved, findings) {
  if (approved === undefined)
    return [`the board has no approved fix findings for ${id} (approvedFix): the findings check was never approved with factory approve`];
  const all = findings ?? [];
  const fix = fixIds(all);
  const gone = approved.flatMap((a) => {
    if (fix.includes(a)) return [];
    const now = all.find((f) => `F${f.n}` === a);
    return [`${a} was approved as fix at the findings check and ${now ? `is now ${now.decision || "without a decision"}` : "is gone from findings.md"}`];
  });
  const extra = fix.filter((f) => !approved.includes(f)).map((f) => `${f} is fix in findings.md but was not approved as fix at the findings check`);
  return [...gone, ...extra];
}

/** The finding ids spec.md names inside a bracket: every `F<n>` (word boundary) in a `(…)` group
 *  without nested brackets, e.g. `(F1)`, `(F1, F3)`, `(CAP-AC7, F1)`. `see F2` and `(F12)` do not
 *  name F1 or F2. `prefix` "B" does the same for a brief's acceptance criteria, `(B<n>)`.
 *  @param {string} spec @param {"F"|"B"} [prefix] @returns {Set<number>} */
export function namedInSpec(spec, prefix = "F") {
  /** @type {Set<number>} */
  const out = new Set();
  for (const [, inner] of spec.matchAll(/\(([^()]*)\)/g))
    for (const [, n] of inner.matchAll(new RegExp(`\\b${prefix}(\\d+)\\b`, "g"))) out.add(Number(n));
  return out;
}

/** The items of a review file's `## Findings` section, each `F<n> closed – <text>` or
 *  `F<n> open – <text>` (state case-insensitive, separator `–`, `-` or `:` optional); other items
 *  are left out. @param {string} review @returns {{n: number, state: "closed"|"open", text: string}[]} */
export function closingItems(review) {
  return section(review, "Findings").flatMap((item) => {
    const m = /^F(\d+)\s+(closed|open)\b\s*(?:[–:-]\s*)?(.*)$/i.exec(item);
    return m ? [{ n: Number(m[1]), state: /** @type {"closed"|"open"} */ (m[2].toLowerCase()), text: m[3].trim() }] : [];
  });
}

/** The gate's closing check over the last round's review files (REVIEWER_KEYS order, text null
 *  when missing). Each open item of a `fix` finding is a problem, and so is a fix finding with no
 *  item at all; closed: the fix findings with a closed item and no open item. Any reviewer's open
 *  line blocks a finding that another reviewer calls closed. A closed line counts from any
 *  reviewer only while none of the finding's own lanes reviewed the round (its file there and not
 *  SKIPPED); else one of those lanes must write it.
 *  @param {Finding[]} findings @param {{key: string, text: string|null}[]} reviews @param {number} round
 *  @returns {{closed: string[], problems: string[]}} */
export function closingCheck(findings, reviews, round) {
  const items = reviews.flatMap(({ key, text }) => text === null ? [] : closingItems(text).map((i) => ({ key, ...i })));
  const reviewed = new Set(reviews.filter(({ text }) => text && verdictOf(text) !== "SKIPPED").map((r) => r.key));
  /** @type {string[]} */
  const closed = [], problems = [];
  for (const f of fixFindings(findings)) {
    const mine = items.filter((i) => i.n === f.n);
    const open = mine.filter((i) => i.state === "open");
    for (const i of open) problems.push(`round-${round}: F${f.n} is open in review-${i.key}.md: ${i.text}`);
    if (open.length) continue;
    const own = f.lanes.filter((l) => reviewed.has(l));
    if (mine.length && own.length && !mine.some((i) => own.includes(i.key)))
      problems.push(`round-${round}: F${f.n} is closed only by ${[...new Set(mine.map((i) => i.key))].join(", ")}: `
        + `a reviewer of its lanes (${own.join(", ")}) must confirm it – rerun ${own.join(" or ")} with the fix findings line`);
    else if (mine.length) closed.push(`F${f.n}`);
    else problems.push(`round-${round}: F${f.n} is not confirmed closed (no "- F${f.n} closed – …" line under ## Findings): `
      + `rerun the code reviewer and the reviewers of its lanes (${f.lanes.join(", ")})`);
  }
  return { closed, problems };
}

/** `F<n> <where> – <text> (finding F<n>, <lanes joined ", "> audit)` @param {Finding} f */
export const backlogItem = (f) => `F${f.n} ${f.where} – ${f.text} (finding F${f.n}, ${f.lanes.join(", ")} audit)`;

/** True for a line `backlogItem` wrote (its "(finding F<n>, <lanes> audit)" at the end). @param {string} item */
export const isBacklogItem = (item) => /\(finding F\d+, [^()]* audit\)\s*$/.test(item);

/** The findings of JOB/findings.md, or null when the file is missing. @param {string} jobDir */
export async function readFindings(jobDir) {
  const text = await readText(join(jobDir, "findings.md"));
  return text === null ? null : parseFindings(text);
}
