// What the project guides (architecture.md, the component docs, lessons.md) say about the files of a task: the entries that name one of
// them whole, all others as titles with their lines, in pages no tool cuts. Agents used to print the whole guides and got the first 2 KB.
// Pure functions; factory brief finds the files and prints one page.
import { cut, oneLine } from "./files.js";
import { same } from "./glob.js";
import { namedFiles } from "./later.js";

/** @typedef {{guide: string, section: string, heading: string, first: number, last: number, text: string}} Entry `guide`: below factory/; `section`: its `##` heading, `heading`: the nearest one */
/** @typedef {{guide: string, heading: string, first: number, last: number, count: number}} Elsewhere */
/** @typedef {{always: Entry[], whole: Entry[], titles: Entry[], elsewhere: Elsewhere[]}} Chosen */

/** Claude Code shows 30,000 characters of a command's output and only 2 KB of a longer one. */
export const PAGE = 28_000;
/** From this size on factory doctor asks to move entries out of architecture.md. */
export const BIG_GUIDE = 60 * 1024;
const TITLE = 100;
/** A longer command is not repeated at the end of a page. */
const MAX_COMMAND = 1500;
/** The first lines, the headings and the last line of a page. */
const FRAME = 1200;
const ALWAYS = /^(stack|commands)\b/i;
const FOR_UI = /^(ui tests|design)\b/i;
const HEADS = {
  always: "## For every task",
  whole: "## About these files",
  titles: "## Everything else, only the beginning of each entry\nAn entry can hold a rule for you: read its lines when it concerns your work, for example with sed -n '9,12p' factory/architecture.md.",
  elsewhere: "## About files elsewhere",
};

/** The lines of a Markdown text, each with its heading when it is one; none inside a code block. A block that never ends is none: it would hide the rest of the guide. @param {string} text */
function markdownLines(text) {
  // Control characters could move the cursor of the agent's or the human's terminal.
  const lines = text.split(/\r?\n/).map((raw) => raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ""));
  const marks = lines.map((line) => /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/.exec(line.slice(0, 1000)));
  /** Behind each line, the longest mark that can end a block. */
  const ends = lines.map(() => ({ "`": 0, "~": 0 }));
  for (let i = lines.length - 2; i >= 0; i--) {
    const next = marks[i + 1];
    ends[i] = { ...ends[i + 1] };
    if (next && !next[2].trim()) { const c = /** @type {"`"|"~"} */ (next[1][0]); ends[i][c] = Math.max(ends[i][c], next[1].length); }
  }
  let fence = "";
  return lines.map((line, i) => {
    const mark = marks[i], inside = fence !== "";
    if (!fence && mark && ends[i][/** @type {"`"|"~"} */ (mark[1][0])] >= mark[1].length) fence = mark[1];
    else if (fence && mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
    const h = inside || mark ? null : /^(#{1,6})\s+(.+?)[\s#]*$/.exec(line.slice(0, 1000));
    return { line, inside, level: h ? h[1].length : 0, name: h ? h[2] : "" };
  });
}

/** An entry is a list item or a paragraph, with its indented lines and the code block right behind it. @param {string} guide @param {string} text @returns {Entry[]} */
export function parseGuide(guide, text) {
  /** @type {Entry[]} */ const entries = [];
  const lines = markdownLines(text);
  let section = "", heading = "", blank = true;
  /** @type {Entry|null} */ let open = null;
  for (const [i, { line, inside, level, name }] of lines.entries()) {
    if (level) {
      heading = name;
      if (level < 3) section = name;
      open = null;
      continue;
    }
    if (!line.trim()) { blank = true; continue; }
    const starts = !inside && (/^(?:[-*+]|\d+[.)])\s/.test(line) || (blank && !/^\s/.test(line)));
    if (!open || starts) entries.push(open = { guide, section, heading, first: i + 1, last: i + 1, text: "" });
    open.last = i + 1;
    blank = false;
  }
  for (const e of entries) e.text = lines.slice(e.first - 1, e.last).map((l) => l.line).join("\n");
  return entries;
}

/**
 * Which entries a task needs whole: the more of the files an entry names the task changes, the earlier. The others are titles, those about
 * the same folders first. A component's guide is long and mostly about single files: what it says about files in other folders is one
 * line per heading. A rule that names no file keeps its title.
 * @param {Entry[]} entries @param {{files: string[], tracked: import("./later.js").Tracked, ui: boolean, own?: Record<string, string[]>}} opts `files`: paths and globs; new ones are in `tracked` too; `own`: by component guide, the component's files
 * @returns {Chosen}
 */
export function chooseEntries(entries, { files, tracked, ui, own = {} }) {
  const mine = new Set([...tracked.files].filter((f) => files.some((q) => same(f, q))));
  const folderOf = (/** @type {string} */ f) => f.slice(0, f.lastIndexOf("/") + 1);
  const folders = [...new Set([...mine].map(folderOf))].filter(Boolean);
  const near = (/** @type {string} */ f) => folders.some((d) => f.startsWith(d) || (folderOf(f) !== "" && d.startsWith(folderOf(f))));
  /** @type {Entry[]} */ const always = [];
  /** @type {{entry: Entry, share: number}[]} */ const whole = [];
  /** @type {{entry: Entry, near: boolean}[]} */ const titles = [];
  /** @type {Elsewhere[]} */ const elsewhere = [];
  for (const entry of entries) {
    if (entry.guide === "architecture.md" && (ALWAYS.test(entry.section) || (ui && FOR_UI.test(entry.section)))) { always.push(entry); continue; }
    const named = namedFiles(entry.text, tracked, own[entry.guide]), hits = named.filter((f) => mine.has(f)).length;
    if (hits) { whole.push({ entry, share: hits / named.length }); continue; }
    const isNear = named.some(near);
    if (isNear || !named.length || !entry.guide.startsWith("components/")) { titles.push({ entry, near: isNear }); continue; }
    const { guide, heading, first, last } = entry, group = elsewhere[elsewhere.length - 1];
    if (group?.guide === guide && group.heading === heading) Object.assign(group, { last, count: group.count + 1 });
    else elsewhere.push({ guide, heading, first, last, count: 1 });
  }
  return { always, whole: whole.sort((a, b) => b.share - a.share).map((w) => w.entry),
    titles: titles.sort((a, b) => Number(b.near) - Number(a.near)).map((t) => t.entry), elsewhere };
}

/** "architecture.md:9-12" @param {{guide: string, first: number, last: number}} e */
export const entryRef = (e) => `${e.guide}:${e.first}${e.last > e.first ? `-${e.last}` : ""}`;

/** A text in parts of at most `max` characters, cut between lines or words. @param {string} text @param {number} max */
function inParts(text, max) {
  /** @type {string[]} */ const parts = [];
  while (text.length > max) {
    const head = text.slice(0, max), at = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(" "));
    const end = at > max / 2 ? at : max;
    parts.push(text.slice(0, end));
    text = text.slice(at > max / 2 ? end + 1 : end);
  }
  return [...parts, text];
}

/**
 * @param {Chosen} chosen @param {{title: string, command: string, notes?: string[]}} opts `command`: what the agent ran, without --page
 * @returns {string[]} the pages, at least one
 */
export function briefPages(chosen, { title, command, notes = [] }) {
  const shown = command.length <= MAX_COMMAND;
  const top = cut(oneLine(title), 300), said = cut(notes.map(oneLine).join("\n"), 1000);
  const room = PAGE - FRAME - top.length - said.length - (shown ? command.length : 0);
  /** @type {{kinds: Set<string>, body: string}[]} */ const pages = [{ kinds: new Set(), body: "" }];
  const add = (/** @type {keyof typeof HEADS} */ kind, /** @type {string} */ text) => {
    let page = pages[pages.length - 1];
    if (page.body && page.body.length + text.length > room) pages.push(page = { kinds: new Set(), body: "" });
    if (!page.kinds.has(kind)) page.body += `${page.body ? "\n\n" : ""}${HEADS[kind]}\n`;
    else if (kind === "always" || kind === "whole") page.body += "\n";
    page.kinds.add(kind);
    page.body += `\n${text}`;
  };
  for (const kind of /** @type {const} */ (["always", "whole"])) for (const e of chosen[kind])
    for (const [i, part] of inParts(e.text, room - 300).entries()) add(kind, `${entryRef(e)} (${i ? "continued" : cut(e.heading, 200)})\n${part}`);
  for (const e of chosen.titles) add("titles", `${entryRef(e)} ${cut(oneLine(e.text).replace(/\s+/g, " "), TITLE)}`);
  for (const e of chosen.elsewhere) add("elsewhere", `${entryRef(e)} ${cut(e.heading, TITLE)} (${e.count} ${e.count === 1 ? "entry" : "entries"})`);
  return pages.map(({ body }, i) => {
    const next = pages[i + 1];
    const holds = !next ? "" : next.kinds.has("whole") || next.kinds.has("always") ? "more of what the guides say about these files" : "the titles of the rest";
    return [`Run this command alone, not together with another one: a longer output is cut to its first lines.`,
      `What the project's guides say for ${top}. Page ${i + 1} of ${pages.length}. Line numbers are those of factory/<guide>.`, ...(i || !said ? [] : [said]), "",
      body || "The guides have no entry yet.", "",
      next ? `Page ${i + 2} holds ${holds}. Read it too: ${shown ? `${command} --page ${i + 2}` : `the same command with --page ${i + 2}`}` : "This was the last page."].join("\n");
  });
}

/** How big the `##` sections of a guide are, the biggest first. @param {string} text */
export function biggestSections(text) {
  /** @type {{name: string, bytes: number}[]} */ const sections = [];
  const lines = markdownLines(text.replace(/\n$/, ""));
  for (const { line, level, name } of lines) {
    if (level === 2) sections.push({ name, bytes: 0 });
    if (sections.length) sections[sections.length - 1].bytes += Buffer.byteLength(line) + 1;
  }
  return sections.sort((a, b) => b.bytes - a.bytes);
}
