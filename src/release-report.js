// The text of a release's pull request: what it brings, what was checked and what was not, and what to look at by hand. It is made from git and the board, without a model.
// Agents wrote the texts in it, and GitHub acts on some: a name with @ notifies somebody, "fixes #3" closes an issue, markup hides a line. None of that gets through.
import { parseCap } from "./capabilities.js";
import { mainConfigAt } from "./check-changes.js";
import { cut, oneLine } from "./files.js";
import { newDecisions } from "./decisions.js";
import { manualLines } from "./questions.js";
import { git } from "./repo.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

/** GitHub takes 65,536. */
export const MAX_TEXT = 60_000;
const MAX_LINE = 400;

/** One line of somebody's text as plain text on GitHub. @param {unknown} text */
export const plain = (text) => cut(oneLine(text).replace(/\p{Cf}/gu, "").trim(), MAX_LINE).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replace(/[`*_[\]\\|~]/g, "\\$&").replace(/@/g, "@\u200b").replace(/#(?=\d)/g, "#\u200b").replace(/\b(GH)-(?=\d)/gi, "$1\u200b-").replace(/\b(www)\./gi, "$1\u200b.").replace(/:\/\//g, ":\u200b//");

/** @param {Ctx} ctx @param {string} repo @param {string} rev @param {string} path @returns {Promise<string>} "" when it is not there */
const fileAt = async (ctx, repo, rev, path) => { const r = await ctx.run("git", ["cat-file", "blob", `${rev}:${path}`], { cwd: repo }); return r.code === 0 ? r.stdout : ""; };

/** The jobs a range brings, by the history their merge wrote. @param {Ctx} ctx @param {string} repo @param {string} base @param {string} sha @returns {Promise<string[]>} */
export async function jobsIn(ctx, repo, base, sha) {
  const files = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "--diff-filter=A", "-z", base, sha, "--", "factory/history"], repo)).split("\0");
  const found = [...new Set(files.flatMap((f) => /^factory\/history\/(\d{3,}-[a-z0-9-]+)\//.exec(f)?.[1] ?? []))];
  // A job that added a file later was there before.
  const isNew = await Promise.all(found.map(async (id) => (await ctx.run("git", ["cat-file", "-e", `${base}:factory/history/${id}`], { cwd: repo })).code !== 0));
  return found.filter((_, i) => isNew[i]);
}

/** @param {Ctx} ctx @param {string} repo @param {string} rev @returns {Promise<string[]>} the capabilities that are done there */
async function doneCaps(ctx, repo, rev) {
  const list = (await ctx.run("git", ["ls-tree", "-z", "--name-only", rev, "factory/capabilities/"], { cwd: repo })).stdout.split("\0").filter((f) => f.endsWith(".md"));
  const docs = await Promise.all(list.map(async (f) => ({ id: f.slice("factory/capabilities/".length, -3), doc: parseCap(await fileAt(ctx, repo, rev, f)) })));
  return docs.filter((d) => d.doc.status === "done").map((d) => `${d.id}: ${d.doc.title}`);
}

/**
 * @param {Ctx} ctx @param {string} repo @param {import("./board.js").Board} board @param {import("./board.js").Release} release
 * @returns {Promise<string>}
 */
export async function releaseText(ctx, repo, board, release) {
  const { base, sha, version } = release, ids = await jobsIn(ctx, repo, base, sha), config = await mainConfigAt(ctx, repo, sha);
  /** @type {string[]} */ const jobs = [];
  /** @type {string[]} */ const approved = [];
  /** @type {string[]} */ const byHand = [];
  for (const id of ids) {
    const job = board.jobs.find((j) => j.id === id), dir = `factory/history/${id}`, spec = await fileAt(ctx, repo, sha, `${dir}/spec.md`);
    jobs.push(`${id}: ${plain(job?.feature ?? /^# (.+)$/m.exec(spec)?.[1] ?? "")}`);
    for (const key of job?.approvedCheckChanges ?? []) approved.push(`${id}: ${plain(key)}`);
    const steps = manualLines(await fileAt(ctx, repo, sha, `${dir}/decision.md`)), looked = typeof job?.lookedAt === "string";
    // What they have tried by hand is no news; a manual criterion nobody showed them still is.
    if (!looked || !steps.length) byHand.push(...spec.split("\n").filter((l) => /\[manual\]/i.test(l)).map((l) => `${id}: ${plain(l.replace(/^[\s*-]+/, ""))}`));
    if (!looked) byHand.push(...job?.lookDue ? [`${id}: what it changed in the app, which nobody has looked at`] : [], ...steps.map((l) => `${id}: ${plain(l)}`));
  }
  const before = new Set(await doneCaps(ctx, repo, base)), caps = (await doneCaps(ctx, repo, sha)).filter((c) => !before.has(c)).map(plain);
  const ran = (release.steps ?? []).map((st) => `${plain(st.name)}: ${st.code === 0 ? "green" : "red"}${typeof st.seconds === "number" ? `, ${st.seconds < 60 ? "under 1" : Math.round(st.seconds / 60)} min` : ""}`);
  const decisions = (await newDecisions(ctx, repo, base, sha)).map((d) => plain(d.replace(/^#+\s*/, "")));
  const extra = config?.release.steps.length ?? 0;
  const head = [`Release ${version} of commit ${sha}, which was checked as a whole (${release.check}${release.place === "vm" ? ", in fresh microVMs" : ""}).`, "",
    "**Merge it with \"Create a merge commit\".** Then say so to the manager: it tags the merge and brings it back into the staging branch.", ""];
  /** @type {[string, string[]][]} */
  const parts = [["Look at by hand", byHand], ["Not checked", extra ? [] : ["installation, update from the last release, other themes and sizes (this project has no release.steps)"]], ["Jobs", jobs], ["Capabilities done", caps],
    ["Checked", ran], ["Changes of the checks that were approved", approved], ["Decisions", decisions]];
  const lines = [...head, ...parts.flatMap(([title, items]) => items.length ? [`## ${title}`, ...items.map((i) => `- ${i}`), ""] : [])];
  // Whole lines only: the first parts are the ones somebody has to read.
  let size = 0, n = 0;
  while (n < lines.length && size + lines[n].length + 1 <= MAX_TEXT - 200) size += lines[n++].length + 1;
  return `${[...lines.slice(0, n), ...n < lines.length ? ["", `… and ${lines.length - n} more lines: factory/history and factory/decisions.md have them.`] : []].join("\n").trimEnd()}\n`;
}
