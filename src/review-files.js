// Reading review files: the verdict on top and the "- " items of a "## " section; and
// comparing follow-up items, so `factory followups` keeps a repeated item once.

/** The first word after "VERDICT:" (or the first word of the file, as in decision.md), upper case. */
/** @param {string} text @returns {string|null} */
export function verdictOf(text) {
  const m = /^\s*VERDICT:\s*(\w+)/im.exec(text) ?? /^\s*(\w+)/.exec(text);
  return m ? m[1].toUpperCase() : null;
}

/** The "- " items under "## <heading>" until the next "## ". A "None." line (or "- None.")
 *  ends the section, and so does a non-bullet "Notes:" line (any case, optional text after
 *  it): bullets after either are notes, not items; items before them stay. A line after an
 *  item that is not blank, not a "- " item and not a heading continues the item (joined with
 *  one space); a blank line or a heading ("#" to "######" and a space) ends it. A nested
 *  "  - " line is an item of its own.
 *  @param {string} markdown @param {string} heading @returns {string[]} */
export function section(markdown, heading) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return [];
  /** @type {string[]} */
  const items = [];
  let open = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ") || /^\s*(-\s+)?none\.\s*$/i.test(line) || /^\s*notes:/i.test(line)) break;
    const m = /^\s*-\s+(.*)$/.exec(line);
    if (m) {
      items.push(m[1].trim());
      open = true;
    } else if (!line.trim() || /^\s*#{1,6}(\s|$)/.test(line)) open = false;
    else if (open) items[items.length - 1] += " " + line.trim();
  }
  return items;
}

/** The origin `factory followups` appends: "(review-…, round n)", "(review-plan)", "(check-…)". */
const ORIGIN = /\s*\(((?:review|check)-[\w-]+)(, round \d+)?\)\s*$/;

/** The jobs `factory merge` appends: "(from 001-a, 004-b)". Each separator is fixed: an optional one would try 2^n splits of a long line. */
const FROM = /\s*\(from (\d{3,}-[a-z0-9-]+(?:, \d{3,}-[a-z0-9-]+)*)\)\s*$/;
/** The task `## Taken along` in plan.md names behind a line. */
const TASK = /\s*→\s*t\d+[\w-]*\s*$/;
/** What a reviewer says an item is; agents also write it as code or bold. */
const TAG = /^[`*]*\[(bug|security|later)\][`*]*:?\s*/i;
const PROOF = "(proof:";

/** The tag an item begins with (review format, `## Follow-ups`), else null. @param {string} item */
export const tagOf = (item) => /** @type {"bug"|"security"|"later"|null} */ (TAG.exec(item.trim())?.[1].toLowerCase() ?? null);

/** @param {string} item */
export const withoutTag = (item) => item.trim().replace(TAG, "");

/** Does it say what showed the problem? @param {string} item */
export const hasProof = (item) => /\(proof:\s*(?!none\b)[^\s)]/i.test(item);

/** @param {string} item */
export const isUnprovenBug = (item) => tagOf(item) === "bug" && !hasProof(item);

/** Where the proof that ends a text begins, or -1: text behind a proof belongs to the item. @param {string} text */
function proofAtEnd(text) {
  const start = text.toLowerCase().indexOf(PROOF);
  let open = 0;
  for (let i = start; start >= 0 && i < text.length; i++) {
    if (text[i] === "(") open++;
    else if (text[i] === ")" && --open === 0) return i === text.length - 1 ? start : -1;
  }
  // A bracket in it that nothing closes: all of it is the proof.
  return start;
}

/**
 * An item taken apart from its end: `<text> (proof: …) (review-code, round 1) (from 001-a) → t1`. The lead adds the proof behind the origin.
 * @param {string} item @returns {{text: string, proof: string, origin: boolean, jobs: string[]}}
 */
function parts(item) {
  let text = item.trim().replace(TASK, ""), proof = "", origin = false;
  /** @type {string[]} */ let jobs = [];
  // Each kind once, and once more on the other side of the proof; an item has no more of them.
  for (let n = 0; n < 5; n++) {
    const from = FROM.exec(text), by = from ? null : ORIGIN.exec(text), at = from || by || proof ? -1 : proofAtEnd(text);
    if (from) jobs = from[1].split(", ");
    else if (by) origin = true;
    else if (at >= 0) proof = text.slice(at);
    else break;
    text = text.slice(0, from?.index ?? by?.index ?? at).trimEnd();
  }
  return { text, proof, origin, jobs };
}

/** The jobs an item came from. @param {string} item */
export const jobsOf = (item) => parts(item).jobs;

/** Did `factory followups` collect it (it has an origin)? @param {string} item */
export const hasOrigin = (item) => parts(item).origin;

/** The item text without its origin and its jobs. @param {string} item */
export const withoutOrigin = (item) => { const { text, proof } = parts(item); return proof ? `${text} ${proof}` : text; };

/** Share of words two follow-ups need to be the same: near-verbatim repeats across rounds
 *  merge, short items that differ in one word ("db.rs – no index" / "no retry") don't. */
const SAME_WORDS = 0.8;

/** A leading path (optionally in backticks, with "/" or ending in ".<ext>"), without ":<line>". */
const LEADING_FILE = /^`?([^\s`:]*(?:\/[^\s`:]*|\.\w{1,6}))(?::\d+(?:[-–]\d+)?)?`?(?=[\s:,]|$)/;

/** The leading file of an item: `where` is it with its ":line" (no backticks), `file` without
 *  the line, `rest` the text after it without a leading "–", "-", ":" or ",". No leading file:
 *  `where` and `file` are "" and `rest` is the whole item.
 *  @param {string} item @returns {{where: string, file: string, rest: string}} */
export function leadingFile(item) {
  const t = item.trim();
  const m = LEADING_FILE.exec(t);
  if (!m) return { where: "", file: "", rest: t };
  return { where: m[0].replaceAll("`", ""), file: m[1], rest: t.slice(m[0].length).replace(/^\s*[–:,-]?\s*/, "") };
}

/** @param {string} item @returns {{file: string, spans: string, words: Set<string>}} */
function parse(item) {
  const t = withoutTag(parts(item).text);
  const m = LEADING_FILE.exec(t);
  const file = m ? m[1] : "";
  const rest = m ? t.slice(m[0].length) : t;
  const spans = [...rest.matchAll(/`([^`]*)`/g)].map((s) => s[1].trim()).sort().join("\n");
  return { file, spans, words: new Set(rest.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) };
}

/** True when two follow-up texts say the same about the same file (README.md, review format,
 *  `## Follow-ups`): same leading file (without :line), same code spans, word overlap >=
 *  SAME_WORDS. The tag, a proof, an origin and the jobs at the end are ignored. @param {string} a @param {string} b @returns {boolean} */
export function sameFollowUp(a, b) {
  const x = parse(a), y = parse(b);
  if (x.file !== y.file || x.spans !== y.spans) return false;
  const all = new Set([...x.words, ...y.words]);
  // Nothing but the file: only the same words in the proof make it the same item.
  if (!all.size) return parts(a).proof === parts(b).proof;
  const shared = [...x.words].filter((w) => y.words.has(w)).length;
  return shared / all.size >= SAME_WORDS;
}
