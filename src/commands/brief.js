// factory brief <job>: what the project guides say about the files of a task, a diff or --files, one page at a time (src/guide-brief.js).
// It reads the guides of the worktree it runs in: a task sees what the tasks before it added. Reads only.
import { lstat } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { componentsFor, inComponent } from "../affected.js";
import { findJob, readBoard } from "../board.js";
import { briefPages, chooseEntries, entryRef, parseGuide } from "../guide-brief.js";
import { register } from "../cli.js";
import { loadJobConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { blockedAt, cut, exists, NOT_A_PLAIN_FILE, oneLine, readPlainText } from "../files.js";
import { matchesAny, same } from "../glob.js";
import { toTracked, trackedFiles } from "../later.js";
import { parsePlanTasks, taskForRef } from "../plan.js";
import { changedFiles, git, jobPaths, mainSha, repoRoot, worktreeBase } from "../repo.js";
import { shWord } from "../send.js";

const USAGE = "factory brief <job> [--task <task> | --files <path>…] [--page <n>]";
/** A guide this big was never written by hand. */
const MAX_GUIDE = 5 * 1024 * 1024;
const isGlob = (/** @type {string} */ f) => /[*?]/.test(f);

register("brief", {
  summary: "What the project guides say about the files of a task, the job or --files, in pages",
  usage: USAGE,
  options: { task: { type: "string" }, files: { type: "string", multiple: true }, page: { type: "string" } },
  async run(ctx, { positionals: [id, ...more], values }) {
    const ref = /** @type {string|undefined} */ (values.task), named = /** @type {string[]|undefined} */ (values.files);
    if (!id || (more.length && !named) || (ref && named)) throw new FactoryError(`usage: ${USAGE}`, 2);
    const page = Number(values.page ?? 1);
    if (!Number.isInteger(page) || page < 1) throw new FactoryError(`--page needs a number from 1 on, not ${cut(oneLine(values.page), 40)}`, 2);
    const repo = await repoRoot(ctx);
    const job = findJob(await readBoard(repo), id);
    const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
    const [top, prefix = ""] = (await git(ctx, ["rev-parse", "--show-toplevel", "--show-prefix"], ctx.cwd)).split("\n");
    const config = await loadJobConfig(repo, top);
    const tracked = await trackedFiles(ctx, top);

    const planned = parsePlanTasks((await readPlainText(join(jp.dir, "plan.md"))) ?? "");
    const task = ref ? taskForRef(planned, ref) : undefined;
    if (ref && !task) throw new FactoryError(`${id}: plan.md has no task ${cut(oneLine(ref), 80)}: ${planned.length ? `it has ${planned.map((t) => t.id).join(", ")}` : "it has no task line yet"}`, 3);
    const tasks = named ? [] : task ? [task] : planned;
    let files = named ? [...named, ...more].map((f) => inside(top, prefix, f)) : tasks.flatMap((t) => t.files);
    if (!named && !task) {
      if (await exists(jp.worktree)) files.push(...await changedFiles(ctx, jp.worktree, await mainSha(ctx, jp.worktree, config.mainBranch)));
      if (!files.length) files = await auditTargets(jp.dir);
    }
    files = [...new Set(files.map((f) => f.replace(/\/+$/, "")))].filter(Boolean);
    if (!files.length) throw new FactoryError(`${id} has no task line and no change yet: name the files you look at with --files <path>…`, 3);
    const paths = files.map((f) => !tracked.files.has(f) && tracked.folders.has(f) ? `${f}/**` : f);

    // Unlike in a check, a file outside every component does not bring all component docs.
    const components = new Set([...tasks.map((t) => t.component), ...componentsFor(config, paths.filter((f) => inComponent(config, f)))]);
    /** @type {string[]} */ const missing = [];
    /** @type {string[]} */ const notes = [];
    const entries = [];
    for (const guide of ["architecture.md", ...[...components].map((c) => `components/${c}.md`), "lessons.md"]) {
      if (!/^(components\/)?[\w.-]+$/.test(guide)) { notes.push(`the guide of ${cut(guide.slice("components/".length, -".md".length), 80)} has no usable file name`); continue; }
      const file = join(top, "factory", guide), st = await lstat(file).catch(() => null);
      const big = st !== null && st.size > MAX_GUIDE, text = big || await blockedAt(top, dirname(file)) ? null : await readPlainText(file);
      if (text !== null) { entries.push(parseGuide(guide, text)); continue; }
      if (st) notes.push(`factory/${guide} ${big ? "is bigger than 5 MB" : NOT_A_PLAIN_FILE}`);
      // A new project has no lessons yet.
      else if (guide !== "lessons.md") { missing.push(guide); notes.push(`factory/${guide} is missing`); }
    }
    const all = [...new Set([...tracked.files, ...paths.filter((f) => !isGlob(f))])];
    const own = Object.fromEntries([...components].map((c) => [`components/${c}.md`, all.filter((f) => matchesAny(f, config.components[c]?.paths ?? []))]));
    // A folder or glob stands for its files; UI tests count too, and a design job always has a look.
    const touched = [...paths, ...all.filter((f) => paths.some((p) => same(f, p)))];
    const ui = job.design === true || ["ux", "ui"].some((key) => config.reviewers[key]?.always || touched.some((f) => matchesAny(f, config.reviewers[key]?.paths ?? [])));
    const chosen = chooseEntries(entries.flat(), { files: paths, tracked: toTracked(all), ui, own });
    const command = ["factory brief", id, ...(task ? ["--task", task.id] : []), ...(named ? ["--files", ...files.map((f) => shWord(typed(prefix, f)))] : [])].join(" ");
    const pages = briefPages(chosen, { command, title: `${id}${task ? ` ${task.id}` : ""}, ${files.length} path${files.length === 1 ? "" : "s"}`,
      notes: notes.length ? [`Not read: ${notes.join(", ")}.`] : [] });
    if (page > pages.length) throw new FactoryError(`the brief has ${pages.length} page${pages.length === 1 ? "" : "s"}, not ${page}`, 3);
    return { data: { job: id, task: task?.id ?? null, files, whole: chosen.whole.map(entryRef), titles: chosen.titles.map(entryRef), elsewhere: chosen.elsewhere.map(entryRef), missing, page, pages: pages.length },
      text: pages[page - 1] };
  },
});

/** A path or glob the agent typed, from the top of the worktree. @param {string} top @param {string} prefix the current folder below it @param {string} path */
function inside(top, prefix, path) {
  if (!path) throw new FactoryError("--files got an empty path: name a file, a folder or a glob", 2);
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) throw new FactoryError(`${cut(oneLine(path), 200)} has control characters: name another path`, 3);
  const rel = relative(top, resolve(top, prefix, path)) || "**";
  if (/^\.\.(\/|$)/.test(rel)) throw new FactoryError(`${path} is outside this worktree (${top}): name files below it`, 3);
  return rel;
}

/** The other way round, for the command of the next page: the agent runs it in the same folder. @param {string} prefix @param {string} file */
function typed(prefix, file) {
  const rel = posix.relative(`/${prefix}`, `/${file}`) || ".";
  return rel.startsWith("-") ? `./${rel}` : rel;
}

/** An audit has no plan and no diff: the files `factory reviewers <job> audit` listed. @param {string} jobDir */
async function auditTargets(jobDir) {
  const list = ((await readPlainText(join(jobDir, "audit/targets.md"))) ?? "").split("\n## Files\n")[1] ?? "";
  return list.split(/\r?\n/).flatMap((l) => l.startsWith("- ") ? [l.slice(2)] : []);
}
