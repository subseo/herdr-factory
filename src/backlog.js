// The backlog file: parse its lines (mark, title, capability tags, job id) and resolve "after:" dependencies.
import { join } from "node:path";
import { withLock } from "./lock.js";

/** @typedef {{lineNo: number, start: number, end: number, mark: " "|"x"|"~"|"-"|"?", title: string, feature: string, cap: string|null, after: string[], brief: string|null, design: boolean, specCheck: boolean, diagnose: boolean, jobId: string|null, splitInto: string|null, triage: boolean, badTag: string|null}} BacklogLine */
/** @typedef {{merged: (jobId: string) => boolean, capDone: (capId: string) => boolean}} BacklogState */

/**
 * Runs fn while no other factory command changes factory/backlog.md: whoever writes it reads it in here first. The board's lock is taken
 * inside of this one, never the other way round.
 * @template T @param {string} repo @param {() => Promise<T>} fn @returns {Promise<T>}
 */
export const lockBacklog = (repo, fn) => withLock(join(repo, "factory/backlog.md.lock"), fn, "another factory command is changing factory/backlog.md: run this again");

const LINE = /^- \[([ x~?-])\] (.*)$/;
const JOB_ID = / → (\d{3,}-[a-z0-9-]+)$/;
const SPLIT = / \(split into (cap-[a-z0-9-]+)\)$/;
const DROPPED = / \(dropped: .*\)$/;
// The tag bracket: keys in the order cap, after, brief, design, spec check, diagnose (cap and brief never together; see parseTags).
const BRACKET = / \(([^()]+)\)$/;
const BRIEF = /(?:^|, )brief: ([a-z0-9-]+)$/;
const KEYS = /^(?:cap: ([^,()]+)(?:, after: (.+))?|after: (.+))$/;
// A trailing bracket that looks like tags but is not the exact form; "(design system work)" stays
// text. Stays in step with parseTags.
const LOOSE_TAGS = /\(\s*(?:(?:cap|after|brief)\s*:[^()]*|design\s*(?:[:,][^()]*)?|spec[\s-]*check\s*(?:[:,][^()]*)?|diagnose(?:[\s-]+only)?\s*(?:[:,][^()]*)?)\)\s*$/i;
const TRIAGE = /^## Triage[ \t]*$/;

/**
 * The keys of a tag bracket's text, or null when it is not the exact form. The flags are taken off
 * the end first ("diagnose", "spec check", "design", then "brief: <slug>"), so a trailing ", design" is a key,
 * never part of the last "after:" title.
 * @param {string} inner @returns {{cap: string|null, after: string|null, brief: string|null, design: boolean, specCheck: boolean, diagnose: boolean}|null}
 */
function parseTags(inner) {
  let rest = inner;
  /** @param {string} word */
  const peel = (word) => {
    if (rest === word) { rest = ""; return true; }
    if (!rest.endsWith(`, ${word}`)) return false;
    rest = rest.slice(0, -(word.length + 2));
    return true;
  };
  const diagnose = peel("diagnose");
  const specCheck = peel("spec check");
  const design = peel("design");
  const b = BRIEF.exec(rest);
  if (b) rest = rest.slice(0, b.index);
  const brief = b ? b[1] : null;
  if (!rest) return brief || design || specCheck || diagnose ? { cap: null, after: null, brief, design, specCheck, diagnose } : null;
  const m = KEYS.exec(rest);
  if (!m || (m[1] && brief)) return null;
  return { cap: m[1] ?? null, after: m[2] ?? m[3] ?? null, brief, design, specCheck, diagnose };
}

/** Lists only the "- [.]" lines. @param {string} text @returns {BacklogLine[]} */
export function parseBacklog(text) {
  /** @type {BacklogLine[]} */
  const out = [];
  let triage = false;
  let start = 0;
  text.split("\n").forEach((raw, i) => {
    const end = start + (raw.endsWith("\r") ? raw.length - 1 : raw.length);
    const at = start;
    start += raw.length + 1;
    const line = raw.replace(/[ \t\r]+$/, "");
    if (TRIAGE.test(line)) { triage = true; return; }
    const m = LINE.exec(line);
    if (!m) return;
    let rest = m[2];
    const id = JOB_ID.exec(rest);
    if (id) rest = rest.slice(0, id.index);
    const split = SPLIT.exec(rest);
    if (split) rest = rest.slice(0, split.index);
    else { const d = DROPPED.exec(rest); if (d) rest = rest.slice(0, d.index); }
    const bracket = BRACKET.exec(rest);
    const tags = bracket ? parseTags(bracket[1]) : null;
    if (bracket && tags) rest = rest.slice(0, bracket.index);
    const bad = tags ? null : LOOSE_TAGS.exec(rest);
    const afterText = tags?.after;
    const dash = rest.indexOf(" – ");
    out.push({
      lineNo: i + 1, start: at, end, mark: /** @type {BacklogLine["mark"]} */ (m[1]),
      title: (dash < 0 ? rest : rest.slice(0, dash)).trim(), feature: rest,
      cap: tags?.cap?.trim() ?? null,
      after: afterText ? afterText.split(" & ").map((t) => t.trim()).filter(Boolean) : [],
      brief: tags?.brief ?? null, design: !!tags?.design, specCheck: !!tags?.specCheck, diagnose: !!tags?.diagnose,
      jobId: id ? id[1] : null, splitInto: split ? split[1] : null, triage, badTag: bad ? bad[0].trim() : null,
    });
  });
  return out;
}

/**
 * The line text with the tag bracket.
 * @param {string} feature @param {{cap?: string|null, after?: string[], brief?: string|null, design?: boolean, specCheck?: boolean, diagnose?: boolean}} tags
 */
export function withTags(feature, { cap, after, brief, design, specCheck, diagnose }) {
  const parts = [...cap ? [`cap: ${cap}`] : [], ...after?.length ? [`after: ${after.join(" & ")}`] : [], ...brief ? [`brief: ${brief}`] : [], ...design ? ["design"] : [],
    ...specCheck ? ["spec check"] : [], ...diagnose ? ["diagnose"] : []];
  return parts.length ? `${feature} (${parts.join(", ")})` : feature;
}

/** @param {BacklogLine[]} lines @param {string} capId */
export const capLines = (lines, capId) => lines.filter((l) => l.cap === capId);

/**
 * Sort the open lines ([ ] and [~] above Triage) into ready ([ ] only), waiting (a predecessor is not merged yet),
 * blocked (a predecessor was dropped without a split, or is untriaged) and errors (a title that matches no line or
 * several lines, a cycle, a tag bracket that is not the exact form). A line with an error is in none of the lists.
 * @param {BacklogLine[]} lines @param {BacklogState} is
 */
export function resolveBacklog(lines, is) {
  /** @type {string[]} */ const errors = [];
  /** @type {BacklogLine[]} */ const ready = [];
  /** @type {{line: BacklogLine, on: string}[]} */ const waiting = [];
  /** @type {{line: BacklogLine, on: string}[]} */ const blocked = [];
  const queue = lines.filter((l) => !l.triage);
  /** @param {BacklogLine} l */
  const open = (l) => l.mark === " " || l.mark === "~";
  /** @type {Map<string, BacklogLine[]>} */ const byTitle = new Map();
  for (const l of queue) {
    const key = l.title.toLowerCase();
    byTitle.set(key, [...byTitle.get(key) ?? [], l]);
  }

  /** @type {Map<BacklogLine, BacklogLine[]>} */ const edges = new Map();
  /** @type {Set<BacklogLine>} */ const broken = new Set();
  for (const l of queue) {
    /** @type {BacklogLine[]} */ const to = [];
    if (l.badTag && open(l)) {
      broken.add(l);
      errors.push(`line ${l.lineNo}: tag bracket not understood: ${l.badTag}`);
    }
    for (const t of l.after) {
      const hits = byTitle.get(t.toLowerCase()) ?? [];
      if (hits.length === 1) to.push(hits[0]);
      else if (open(l)) {
        broken.add(l);
        errors.push(`line ${l.lineNo}: after "${t}": ${hits.length ? `${hits.length} lines have this title` : "no line has this title"}`);
      }
    }
    edges.set(l, to);
  }

  // Depth-first search for cycles; each is reported once, at the line where the walk entered it.
  /** @type {Map<BacklogLine, 1|2>} */ const seen = new Map();
  /** @type {BacklogLine[]} */ const path = [];
  /** @type {Set<BacklogLine>} */ const cyclic = new Set();
  /** @param {BacklogLine} l */
  const walk = (l) => {
    seen.set(l, 1);
    path.push(l);
    for (const next of edges.get(l) ?? []) {
      if (seen.get(next) === 1) {
        const ring = path.slice(path.indexOf(next));
        for (const r of ring) cyclic.add(r);
        errors.push(`line ${next.lineNo}: after cycle ${[...ring, next].map((r) => r.title).join(" → ")}`);
      } else if (!seen.has(next)) walk(next);
    }
    path.pop();
    seen.set(l, 2);
  };
  for (const l of queue) if (open(l) && !seen.has(l)) walk(l);
  /** @param {string} e */
  const lineOf = (e) => Number(/^line (\d+)/.exec(e)?.[1]);
  errors.sort((a, b) => lineOf(a) - lineOf(b));

  /** @param {BacklogLine} p @returns {"met"|"waiting"|"blocked"} */
  const state = (p) => {
    if (p.mark === "x" && p.jobId && is.merged(p.jobId)) return "met";
    if (p.mark === "-") return !p.splitInto ? "blocked" : is.capDone(p.splitInto) ? "met" : "waiting";
    return p.mark === "?" ? "blocked" : "waiting";
  };

  for (const l of queue) {
    if (!open(l) || broken.has(l) || cyclic.has(l)) continue;
    const unmet = (edges.get(l) ?? []).map((p) => ({ p, s: state(p) })).filter((x) => x.s !== "met");
    const block = unmet.find((x) => x.s === "blocked");
    const wait = unmet.find((x) => x.s === "waiting");
    if (block) blocked.push({ line: l, on: block.p.title });
    else if (wait) waiting.push({ line: l, on: wait.p.title });
    else if (l.mark === " ") ready.push(l);
  }
  return { errors, ready, waiting, blocked };
}
