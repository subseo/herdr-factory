// factory/later.md: the follow-ups that wait until a job changes their file. Only a proven bug and a security problem may become a job
// of their own (docs/design.md); factory merge sorts a job's follow-ups with sortFollowUps, factory later shows a plan the items of its
// files. No job ever starts from this file. Pure functions, but for trackedFiles.
import { isBacklogItem } from "./findings.js";
import { globToRegExp, same } from "./glob.js";
import { git } from "./repo.js";
import { hasProof, jobsOf, sameFollowUp, tagOf, withoutOrigin, withoutTag } from "./review-files.js";

/** @typedef {{text: string, jobs: string[]}} LaterItem `text`: without `[later]`, origin and jobs */
/** @typedef {{files: Set<string>, folders: Set<string>, byName: Map<string, string[]>}} Tracked */

export const LATER = "factory/later.md";
/** A step that was flaky in so many jobs costs more than its fix. */
const FLAKY_JOBS = 3;
/** A longer item is no follow-up any more: only its beginning is searched for files. */
const MAX_SEARCHED = 20_000;
/** A longer word, or one with more asterisks, is no path. */
const MAX_WORD = 500, MAX_STARS = 6;
const FLAKY = /^Flaky: `.+` \[[^\]]+\] failed once and passed on rerun/;
const HEAD = `# Later

Follow-ups that wait until a job changes their file. \`factory merge\` writes this file, \`factory later <job>\` shows a job the ones for its plan.
No job starts from here.
`;

/** @param {string[]} files @returns {Tracked} */
export function toTracked(files) {
  /** @type {Set<string>} */ const folders = new Set();
  /** @type {Map<string, string[]>} */ const byName = new Map();
  for (const f of files) {
    const parts = f.split("/"), name = parts[parts.length - 1];
    byName.set(name, [...byName.get(name) ?? [], f]);
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }
  return { files: new Set(files), folders, byName };
}

/** The files git tracks in a checkout (in the middle of a merge: those of the merge). @param {import("./ctx.js").Ctx} ctx @param {string} dir */
export const trackedFiles = async (ctx, dir) => toTracked((await git(ctx, ["ls-files", "-z"], dir)).split("\0").filter(Boolean));

/** The tracked files a word of an item means: a path, a folder, the end of a path (`history.rs`), a glob, or a file that moved. @param {string} word @param {Tracked} tracked */
function filesOf(word, { files, folders, byName }) {
  if (files.has(word)) return [word];
  // A link or a place outside the repo: its end may look like a file of ours.
  if (/^[~/]|:\/\/|^node_modules\//.test(word)) return [];
  if (!/[./]/.test(word)) return [];
  const folder = word.replace(/\/$/, "");
  if (word.includes("/") && folders.has(folder)) return [...files].filter((f) => f.startsWith(`${folder}/`));
  if (word.includes("/") && word.includes("*")) return [...files].filter((f) => globToRegExp(word).test(f));
  const name = word.slice(word.lastIndexOf("/") + 1), alike = byName.get(name) ?? [];
  const ends = alike.filter((f) => f.endsWith(`/${word}`));
  // A path that is no more: the file has moved when it is the only one of its name.
  return ends.length || alike.length !== 1 || !name.includes(".") ? ends : alike;
}

/**
 * Every tracked file a text names.
 * @param {string} text @param {Tracked} tracked
 * @param {string[]} [own] the files of the component the text is about: it may name a folder or glob from the component's own folder (`src/files/` for app/src/files/)
 */
export const namedFiles = (text, tracked, own = []) => [...new Set([...new Set(text.split(/[\s`,;|]+/))].flatMap((raw) => {
  if (raw.length > MAX_WORD || raw.split("*").length > MAX_STARS * 2 + 1) return [];
  const word = raw.replace(/^[("'„“‚<]+/, "").replace(/[)"'”“.:;>!?]+$/, "").replace(/:\d+(?:[-–:]\d+)*$/, "").replace(/^\.\//, "");
  const files = word ? filesOf(word, tracked) : [];
  if (files.length || !own.length || !/^[^/~:]+\//.test(word)) return files;
  const inside = `/${word.replace(/\/$/, "")}/`;
  return own.filter(word.includes("*") ? (f) => globToRegExp(`**/${word}`).test(f) : (f) => f.includes(inside));
}))];

/** The files an item is about: those before its first " – ", else every one its text names. @param {string} item @param {Tracked} tracked */
export function itemFiles(item, tracked) {
  const text = withoutTag(item).slice(0, MAX_SEARCHED), first = namedFiles(text.split(" – ")[0], tracked);
  return first.length ? first : namedFiles(text, tracked);
}

/** The line of a flaky step without what follows it, else null. A `[bug]` or `[security]` item that only begins like one is none. @param {string} item */
const flakyStep = (item) => ["later", null].includes(tagOf(item)) ? FLAKY.exec(withoutTag(item))?.[0] ?? null : null;

/** @param {string} item */
export const isFlaky = (item) => flakyStep(item) !== null;

/** May it become a job of its own? An item without a tag (a job of an older kit) and a finding the human sent to the backlog: the manager decides. @param {string} item */
export function forTriage(item) {
  if (isBacklogItem(item)) return true;
  const tag = tagOf(item);
  return tag === "bug" ? hasProof(item) : tag !== "later";
}

/** @param {LaterItem} item */
export const laterLine = ({ text, jobs }) => `- ${text}${jobs.length ? ` (from ${jobs.join(", ")})` : ""}`;

/** What waits of an item: a `[bug]` keeps its tag, so that whoever takes it sees that nobody proved it. @param {string} item @returns {LaterItem} */
export function toLater(item) {
  const text = withoutOrigin(item);
  return { text: tagOf(text) === "later" ? withoutTag(text) : text, jobs: jobsOf(item) };
}

/** @param {string} text @returns {LaterItem[]} */
export function parseLater(text) {
  /** @type {string[]} */ const items = [];
  let open = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("- ")) { items.push(line.slice(2).trim()); open = true; }
    else if (open && /^\s+\S/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
    else open = false;
  }
  return items.map(toLater);
}

/** The file with these items; the lines that are no item stay above them. @param {string|null} old @param {LaterItem[]} items */
export function writeLater(old, items) {
  let open = false;
  const own = (old ?? HEAD).split(/\r?\n/).filter((line) => {
    open = line.startsWith("- ") || (open && /^\s+\S/.test(line));
    return !open;
  }).join("\n").trimEnd();
  return `${own}\n${items.length ? `\n${items.map((i) => `${laterLine(i)}\n`).join("")}` : ""}`;
}

/** Puts an item among the waiting ones: one that is there only gets the jobs, and the tag of a bug. @param {LaterItem[]} waiting @param {LaterItem} item */
export function addLater(waiting, item) {
  // Two steps' lines differ in one word only: here the same text counts.
  const old = waiting.find((w) => isFlaky(item.text) ? w.text === item.text : sameFollowUp(w.text, item.text));
  if (!old) { waiting.push(item); return; }
  old.jobs = [...new Set([...old.jobs, ...item.jobs])];
  if (tagOf(item.text) && !tagOf(old.text)) old.text = item.text;
}

/**
 * Where a merged job's follow-ups go. `triage`: lines for the backlog; `later`: all that waits now, `added` of them from this job;
 * `built` and `gone`: what left because the job built it, or because its file is gone.
 * @param {string[]} items @param {{id: string, built: string[], later: LaterItem[], tracked: Tracked, backlog: string}} opts
 */
export function sortFollowUps(items, { id, built, later, tracked, backlog }) {
  const waiting = later.map((l) => ({ text: l.text, jobs: [...l.jobs] }));
  const take = (/** @type {(l: LaterItem) => boolean} */ is) => {
    const at = waiting.findIndex(is);
    return at < 0 ? null : waiting.splice(at, 1)[0];
  };
  const done = built.flatMap((b) => take((l) => sameFollowUp(l.text, b))?.text ?? []);
  // Without a file nothing would ever show it again: the manager decides now.
  const now = items.filter((i) => !isFlaky(i) && (forTriage(i) || !itemFiles(i, tracked).length));
  for (const item of now) take((l) => sameFollowUp(l.text, item));
  const triage = now.map((item) => `${item} (from ${id})`);
  let added = 0;
  for (const item of items) {
    if (now.some((n) => n === item || sameFollowUp(n, item))) continue;
    const flaky = flakyStep(item);
    if (flaky === null) addLater(waiting, { ...toLater(item), jobs: [id] });
    // A merge that runs again: this job's flake reached the triage already.
    else if (backlog.split("\n").some((l) => l.includes(flaky) && l.includes(id))) continue;
    else {
      addLater(waiting, { text: flaky, jobs: [id] });
      const often = take((l) => l.text === flaky && l.jobs.length >= FLAKY_JOBS);
      if (often) { triage.push(`${flaky}, in ${often.jobs.length} jobs (from ${often.jobs.join(", ")})`); continue; }
    }
    added++;
  }
  const stays = (/** @type {LaterItem} */ l) => isFlaky(l.text) || itemFiles(l.text, tracked).length > 0;
  return { triage, later: waiting.filter(stays), added, built: done, gone: waiting.filter((l) => !stays(l)).map((l) => l.text) };
}

/** The waiting items whose file is in a plan's task lines. @param {LaterItem[]} items @param {string[]} planFiles paths or globs @param {Tracked} tracked */
export function laterFor(items, planFiles, tracked) {
  const plan = planFiles.map((p) => p.endsWith("/") ? `${p}**` : p);
  return items.filter((i) => !isFlaky(i.text) && itemFiles(i.text, tracked).some((f) => plan.some((p) => same(f, p))));
}
