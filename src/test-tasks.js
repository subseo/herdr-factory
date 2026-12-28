// The test-writer's part of a job (a mixed preset with a test-writer in its codex block): which plan tasks are
// its own, which ACs of spec.md need a test, and which of them the test files name.

import { join } from "node:path";
import { FactoryError } from "./errors.js";
import { readText } from "./files.js";
import { parsePlanTasks } from "./plan.js";
import { git } from "./repo.js";

/** @typedef {import("./plan.js").PlanTask} PlanTask */
/** @typedef {import("./ctx.js").Ctx} Ctx */

/** The kinds a script or test proves. The others: [review] (a reviewer) and [manual] (the human). */
const TESTABLE = ["unit", "integration", "e2e", "live"];
const KINDS = [...TESTABLE, "review", "manual"];

/** The line that defines an AC: "- **AC1** [unit] …", "### AC1 [unit] …", "| AC1 | [unit] |"; not one that
 *  mentions it in running text ("CAP-AC1" is the capability's). */
const AC_LINE = /^\s*(?:[-*]\s+(?:\[[ x]\]\s+)?|#{2,}\s+|\d+[.)]\s+|\|\s*)?[*`]*AC(\d+)\b(.*)$/;

/** Ends an AC's paragraph: a blank line, a list item (its test cases) or a heading. */
const PARAGRAPH_END = /^\s*(?:$|[-*]\s|#)/;

/** The test kinds in brackets, "[unit, e2e]". @param {string} text */
const kindsIn = (text) => [...text.matchAll(/\[([^\]]*)\]/g)].flatMap(([, tag]) => tag.split(/[^a-z0-9]+/i)).filter((k) => KINDS.includes(k));

/** @param {Pick<PlanTask, "by">} task */
export const isTestTask = (task) => task.by === "test-writer";

/** Does plan.md give the task to the test-writer? It has a worktree of its own, also in a small job.
 *  @param {string} jobDir @param {string} taskId */
export const isTestTaskId = async (jobDir, taskId) =>
  parsePlanTasks((await readText(join(jobDir, "plan.md"))) ?? "").some((t) => t.id === taskId && isTestTask(t));

/**
 * The ACs of spec.md that need a test, and the ones without a test kind. The kind stands on the AC's
 * line or, when that has none, on a wrapped line of its paragraph; one tagged line is enough (a spec may repeat
 * an id in its test cases).
 * @param {string} spec @returns {{testable: number[], untagged: number[]}}
 */
export function readAcs(spec) {
  /** @type {Map<number, Set<string>>} */
  const acs = new Map();
  const lines = spec.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const m = AC_LINE.exec(line);
    if (!m) continue;
    let kinds = kindsIn(m[2]);
    for (let j = i + 1; !kinds.length && j < lines.length && !PARAGRAPH_END.test(lines[j]) && !AC_LINE.test(lines[j]); j++) kinds = kindsIn(lines[j]);
    acs.set(Number(m[1]), new Set([...(acs.get(Number(m[1])) ?? []), ...kinds]));
  }
  const ids = [...acs.keys()].sort((a, b) => a - b);
  return {
    testable: ids.filter((id) => TESTABLE.some((k) => acs.get(id)?.has(k))),
    untagged: ids.filter((id) => !acs.get(id)?.size),
  };
}

/** Does spec.md define any AC? "1. [unit] …" is none: no test could name it. @param {string} spec */
export const hasAcs = (spec) => spec.split(/\r?\n/).some((l) => AC_LINE.test(l));

/** What go and gate say when it does not. */
export const NO_ACS = 'spec.md has no acceptance criteria: number each one "AC1", "AC2", … at the start of its line, with its test kind';

/** The ACs that no file names, in its path or its text. @param {number[]} testable @param {{path: string, text: string}[]} files */
export const uncovered = (testable, files) => testable.filter((id) => {
  const name = new RegExp(`(?<!cap-)(?<![a-z])ac${id}(?!\\d)`, "i");
  return !files.some((f) => name.test(f.path) || name.test(f.text));
});

/**
 * Must the job's tests come from the test-writer? A repo whose main has no component yet (the walking skeleton)
 * is exempt: that job creates the test setup. An AC without a kind counts, and so does a spec without any AC: leaving them out avoids nothing.
 * @param {{testWriter?: boolean, codexOff?: boolean}} job @param {string} spec
 * @param {Pick<import("./config.js").ProjectConfig, "components">|null} mainConfig main's committed one (mainConfigAt)
 */
export function jobNeedsTests(job, spec, mainConfig) {
  const { testable, untagged } = readAcs(spec);
  return !!job.testWriter && !job.codexOff && Object.keys(mainConfig?.components ?? {}).length > 0
    && (testable.length + untagged.length > 0 || !hasAcs(spec));
}

/** The committed list of acceptance tests of merged jobs, {"files": [...]}: factory merge adds to it. */
export const ACCEPTANCE = "factory/acceptance-tests.json";

/**
 * The git blob of each path at `ref` (a commit or tree), null for one that is not there.
 * @param {Ctx} ctx @param {string} dir a worktree's top folder @param {string} ref @param {string[]} paths @returns {Promise<Map<string, string|null>>}
 */
export async function blobsAt(ctx, dir, ref, paths) {
  /** @type {Map<string, string|null>} */
  const blobs = new Map(paths.map((p) => [p, null]));
  if (!paths.length) return blobs;
  for (const entry of (await git(ctx, ["ls-tree", "-z", ref, "--", ...paths], dir)).split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (blobs.has(path)) blobs.set(path, entry.slice(0, tab).split(" ")[2]);
  }
  return blobs;
}

/**
 * The job's test files that `ref` has in another version than the test-writer's last merge (board: testFiles),
 * or not at all. None after codex-off: a wrong test must not block a job without a test-writer.
 * @param {Ctx} ctx @param {string} dir @param {string} ref @param {Pick<import("./board.js").Job, "testFiles"|"codexOff">} job
 */
export async function changedTestFiles(ctx, dir, ref, job) {
  if (job.codexOff) return [];
  const files = Object.entries(job.testFiles ?? {});
  const now = await blobsAt(ctx, dir, ref, files.map(([f]) => f));
  return files.filter(([f, blob]) => now.get(f) !== blob).map(([f]) => f);
}

/** The acceptance tests of earlier jobs, as main has them committed. @param {Ctx} ctx @param {string} repo @param {string} main main's sha @returns {Promise<string[]>} */
export async function readAcceptance(ctx, repo, main) {
  const r = await ctx.run("git", ["show", `${main}:${ACCEPTANCE}`], { cwd: repo });
  if (r.code !== 0) return [];
  try {
    const { files } = JSON.parse(r.stdout);
    if (Array.isArray(files) && files.every((f) => typeof f === "string")) return files;
  } catch { /* reported below */ }
  throw new FactoryError(`${ACCEPTANCE} on main is not valid: it must be {"files": ["<path>", …]} – the human repairs it`, 1);
}

/** The texts of `paths` at `ref`; a path that is not there is left out. @param {Ctx} ctx @param {string} dir @param {string} ref @param {string[]} paths */
export async function textsAt(ctx, dir, ref, paths) {
  /** @type {{path: string, text: string}[]} */
  const texts = [];
  for (const [path, blob] of await blobsAt(ctx, dir, ref, paths))
    if (blob) texts.push({ path, text: await git(ctx, ["cat-file", "blob", blob], dir) });
  return texts;
}

/** The way out for test tasks nobody started. @param {string} job @param {string[]} tasks */
export const notStarted = (job, tasks) => `${tasks.join(", ")} (by: test-writer) not started: ${tasks.map((t) => `factory task start ${job} ${t}`).join(", ")} `
  + `(if it is no longer in plan.md: factory go ${job} --self)`;

/**
 * What the job's branch at `ref` does to acceptance tests that nobody but the test-writer may do, each with the
 * way out; the same for factory gate (HEAD) and factory merge (the tip). Empty without a test-writer or after
 * codex-off.
 * @param {Ctx} ctx @param {string} dir a checkout that has both commits @param {string} ref @param {string} main main's sha @param {import("./board.js").Job} job
 * @returns {Promise<string[]>}
 */
export async function testFileProblems(ctx, dir, ref, main, job) {
  if (!job.testWriter || job.codexOff) return [];
  /** @type {string[]} */
  const problems = [];
  const open = Object.entries(job.testTasks ?? {}).filter(([, t]) => !t.merged);
  const started = open.filter(([, t]) => t.base).map(([id]) => id), waiting = open.filter(([, t]) => !t.base).map(([id]) => id);
  if (started.length) problems.push(`${started.join(", ")} (by: test-writer) not merged: ${started.map((t) => `factory task merge ${job.id} ${t}`).join(", ")}`);
  if (waiting.length) problems.push(notStarted(job.id, waiting));
  const changed = await changedTestFiles(ctx, dir, ref, job);
  if (changed.length) problems.push(`${changed.join(", ")}: not the test-writer's version. The test-writer runs git merge ${job.branch} in its worktree, `
    + `keeps the tests the spec asks for and commits, then factory task merge ${job.id} <its task>`);
  // Both names of a renamed file count: a moved test is one that is gone.
  const diff = (await git(ctx, ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", `${main}...${ref}`], dir)).split("\0").filter(Boolean);
  const earlier = (await readAcceptance(ctx, dir, main)).filter((f) => diff.includes(f) && !Object.hasOwn(job.testFiles ?? {}, f));
  if (earlier.length) problems.push(`${earlier.join(", ")}: an acceptance test of an earlier job, only the test-writer changes it: take the change back, `
    + "or add the file to the test task's line in plan.md when the request changes what it proves");
  if (diff.includes(ACCEPTANCE)) problems.push(`${ACCEPTANCE} changed on the branch: take the change back, factory merge writes it`);
  return problems;
}

/**
 * The list of acceptance tests after this job: main's, plus the test-writer's files as it left them, without
 * the ones that are gone at `ref`. @param {Ctx} ctx @param {string} repo @param {string} ref @param {string} main @param {import("./board.js").Job} job
 */
export async function nextAcceptance(ctx, repo, ref, main, job) {
  const { testFiles = {} } = job;
  // After codex-off a developer may have rewritten one: no longer the test-writer's.
  const changed = await changedTestFiles(ctx, repo, ref, { testFiles });
  const files = [...new Set([...await readAcceptance(ctx, repo, main), ...Object.keys(testFiles).filter((f) => !changed.includes(f))])].sort();
  const there = await blobsAt(ctx, repo, ref, files);
  return `${JSON.stringify({ files: files.filter((f) => there.get(f)) }, null, 2)}\n`;
}
