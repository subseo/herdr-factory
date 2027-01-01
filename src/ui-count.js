// How many UI tests a project has: Playwright says it when a run begins, the result of a whole green step keeps it, and factory merge tells the
// human how many a job added. Only numbers, never times: a longer run also comes from the load of the machine.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { lastMergeCheck } from "./check-partial.js";
import { blockedAt, isObject, isPlainFile, oneLine, readPlainText, writeTextAtomic } from "./files.js";
import { isCut } from "./affected.js";
import { namedSteps } from "./step-times.js";

/** How much of a run's output is read: Playwright says the number before the first test, but after the output of its web server. */
const HEAD_BYTES = 1024 * 1024;
/** No project has that many: somebody wrote it. */
const ABSURD = 1e6;
/** Git-ignored, as the maps beside it. @param {string} repo */
const countsFile = (repo) => join(repo, "factory/log/ui-tests.json");

/** A number of tests that can be true; results and the kept numbers are files anybody can write. @param {unknown} n @returns {n is number} */
export const isCount = (n) => typeof n === "number" && Number.isInteger(n) && n > 0 && n < ABSURD;

/** What Playwright says when it begins, null when it says nothing. @param {string} output */
export function testsIn(output) {
  const n = Number(/^[ \t]*Running (\d+) tests? using \d+ workers?[ \t]*\r?$/m.exec(output.replace(/\x1b\[[\d;]*m/g, ""))?.[1]);
  return isCount(n) ? n : null;
}

/** The same from a log, from `start` on. Never throws: without the number a check is as good. @param {string} file @param {number} start @returns {Promise<number|null>} */
export async function testsInLog(file, start) {
  try {
    const log = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await log.stat()).isFile()) return null;
      const { buffer, bytesRead } = await log.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, start);
      return testsIn(buffer.toString("utf8", 0, bytesRead));
    } finally { await log.close(); }
  } catch { return null; }
}

/** @param {number} n */
const uiTests = (n) => `${n} UI test${n === 1 ? "" : "s"}`;

/**
 * After the merge of a job: how many UI tests its green --full check ran, and how many more or fewer than that of the merge before. The numbers become
 * the repo's; a component without one loses its old one, so the next job is not taken for the tests of two.
 * @param {string} repo @param {string} jobDir @param {string} tip the commit that was merged @param {string[]} components of the project: a result can name anything @returns {Promise<string[]>} a line per component
 */
export async function keepCounts(repo, jobDir, tip, components) {
  const last = await lastMergeCheck(jobDir, "check-"), file = countsFile(repo), there = await lstat(file).catch(() => null);
  /** @type {Map<string, number>} */
  const now = new Map();
  for (const { component, kind, code, tests } of last?.ok && last.head === tip ? namedSteps(last.steps) : [])
    if (kind === "e2e" && component !== null && components.includes(component) && code === 0 && isCount(tests)) now.set(component, tests);
  const isOurs = !await blockedAt(repo, dirname(file)) && (!there || isPlainFile(there));
  /** @type {unknown} */
  let old = null;
  try { old = isOurs ? JSON.parse(await readPlainText(file) ?? "null") : null; } catch { /* broken: as if there were none */ }
  // A --merge check says nothing about a component whose UI step it left out, or ran only some tests of: they keep what they had.
  const whole = new Set(namedSteps(last?.steps).filter((st) => st.kind === "e2e" && !isCut(st)).map((st) => st.component));
  const ran = last?.merge === true ? components.filter((c) => whole.has(c)) : components;
  const kept = isObject(old) ? Object.entries(old).filter(([c, n]) => components.includes(c) && !ran.includes(c) && isCount(n)) : [];
  if (isOurs && (there || now.size)) await writeTextAtomic(file, `${JSON.stringify(Object.fromEntries([...kept, ...now]))}\n`);
  return [...now].map(([component, n]) => {
    const before = isObject(old) && Object.hasOwn(old, component) ? old[component] : null;
    const more = isCount(before) ? n - before : null;
    return `${oneLine(component)}: ${uiTests(n)}${more === null ? "" : more === 0 ? ", as many as before" : `, ${Math.abs(more)} ${more > 0 ? "more" : "fewer"} than before`}`;
  });
}
