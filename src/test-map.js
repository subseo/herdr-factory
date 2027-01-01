// Which source files each UI test used. The kit's recorder (templates/factory/tools/test-map.mjs) writes a line per test while a check runs;
// here a check's lines become one recording in JOB, and the recordings a task check may go by become its map. `factory merge` keeps the
// recording of a whole green run as REPO's map. Project code and agents write in these places: what has not the right shape is no recording.
import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { isCut } from "./affected.js";
import { lastMergeCheck } from "./check-partial.js";
import { namedSteps } from "./step-times.js";
import { blockedAt, isObject, isPlainFile, isStrings, readPlainText, writeTextAtomic } from "./files.js";

/** How a test is called. `spec`: the file Playwright loads; `at`: the one that declares the test, when that is another (a function the spec calls).
 *  @typedef {{spec: string, project: string, title: string[], at?: string}} TestName */
/**
 * One run of a UI step. Paths are relative to the repo. `root`: the folder Playwright's lists go by, `dirs`: the test
 * folders of all its projects. `cut`: only a part of the tests ran.
 * `specs`: per spec file the files it used (places in `files`), `whole`: this run shows all of them. `red`: the ids of the tests that did
 * not pass, null when nobody knows them.
 * @typedef {{component: string, command: string, head: string, root: string, dirs: string[], cut: boolean, files: string[],
 *   specs: Record<string, {uses: number[], whole: boolean}>, tests: Record<string, TestName>, red: string[]|null}} Recording
 */
/** What a task check goes by. `uses`: only the specs whose files are all known. @typedef {{root: string, dirs: Set<string>, uses: Map<string, Set<string>>, tests: Map<string, TestName>}} UiMap */
/** Names a UI step. @typedef {{component: string, command: string}} UiStep */

/** @param {unknown} p @returns {p is string} a path inside the repo, as git writes it */
export const isPath = (p) => typeof p === "string" && p !== "" && !isAbsolute(p) && normalize(p) === p && p !== ".." && !p.startsWith("../") && !/[\0\n]/.test(p);
/** @param {unknown} v @returns {v is string[]} */
const isPaths = (v) => Array.isArray(v) && v.every(isPath);
/** Is it a TestName? @param {unknown} v @returns {boolean} */
export const isName = (v) => isObject(v) && isPath(v.spec) && typeof v.project === "string" && isStrings(v.title) && (v.at === undefined || isPath(v.at));

/** The name of a component may be anything; only a plain word becomes part of a path. @param {string} name */
const isWord = (name) => /^[\w-][\w.-]*$/.test(name);
/** Where a check keeps its recording; null: nowhere. @param {string} jobDir @param {string} check e.g. "check-t1-a-2" @param {string} component */
export const recordingFile = (jobDir, check, component) => isWord(component) ? join(jobDir, `ui-tests-${check}-${component}.json`) : null;
/** REPO's map; null: the component has none. @param {string} repo @param {string} component */
export const mapFile = (repo, component) => isWord(component) ? join(repo, "factory/log", `test-map-${component}.json`) : null;

/**
 * The recording of one run (with its second one) from the recorder's lines; null when there are none.
 * @param {string} text @param {UiStep & {head: string, cut: boolean, leftOut: string[], red: string[]|null}} run `leftOut`: the specs some tests of which were left out
 * @param {Map<string, TestName>} [names] those known from before: a test that never started has no line
 * @returns {Recording|null}
 */
export function makeRecording(text, { leftOut, ...run }, names = new Map()) {
  /** @type {Map<string, Set<string>>} */
  const used = new Map();
  /** @type {Map<string, TestName>} */
  const tests = new Map();
  /** The specs this run does not show all of. */
  const part = new Set(leftOut), dirs = new Set();
  /** The tests a browser ran that cannot say what it used; and those another one ran too. @type {Map<string, string>} */
  const blind = new Map(), seen = new Set();
  let root = "", unknown = run.red === null;
  for (const l of text.split("\n").filter(Boolean)) {
    /** @type {unknown} */
    let v = null;
    try { v = JSON.parse(l); } catch { /* Cut off: a worker was ended. */ }
    if (!isObject(v) || typeof v.id !== "string" || !isName(v) || !isPath(v.root) || !isPaths(v.dirs) || !(v.files === null || isStrings(v.files))) {
      unknown = true;
      continue;
    }
    root ||= v.root;
    for (const d of v.dirs) dirs.add(d);
    tests.set(v.id, { spec: v.spec, project: v.project, title: v.title, ...(v.at === undefined ? {} : { at: v.at }) });
    const name = JSON.stringify([v.spec, v.title]);
    if (v.lost) part.add(v.spec);
    if (v.files === null) {
      blind.set(name, v.spec);
      continue;
    }
    seen.add(name);
    if (!v.files.every(isPath)) part.add(v.spec);
    const files = used.get(v.spec) ?? new Set();
    for (const f of v.files.filter(isPath)) files.add(f);
    used.set(v.spec, files);
  }
  if (!root) return null;
  for (const [name, spec] of blind) if (!seen.has(name)) part.add(spec);
  for (const id of run.red ?? []) {
    const name = tests.get(id) ?? names.get(id);
    if (name) {
      part.add(name.spec);
      tests.set(id, name);
    }
    else unknown = true;
  }
  const files = [...new Set([...used.values()].flatMap((f) => [...f]))].sort(), place = new Map(files.map((f, i) => [f, i]));
  return { ...run, root, dirs: [...dirs].sort(), files, tests: Object.fromEntries(tests), specs: Object.fromEntries([...used].map(([spec, f]) =>
    [spec, { uses: [...f].map((x) => /** @type {number} */ (place.get(x))).sort((a, b) => a - b), whole: !unknown && !part.has(spec) }])) };
}

/** The recording in a file, null when there is none for this step. @param {string} path @param {UiStep} step @returns {Promise<Recording|null>} */
export async function loadRecording(path, { component, command }) {
  /** @type {unknown} */
  let v;
  try { v = JSON.parse(await readPlainText(path) ?? ""); } catch { return null; }
  if (!isObject(v) || v.component !== component || v.command !== command) return null;
  const { files, specs, tests, red, dirs } = v;
  if (typeof v.head !== "string" || !isPath(v.root) || !isPaths(dirs) || !isPaths(files) || !(red === null || isStrings(red))) return null;
  if (!isObject(tests) || !Object.values(tests).every(isName) || !isObject(specs)) return null;
  const isSpec = (/** @type {[string, unknown]} */ [path, s]) => isPath(path) && isObject(s) && Array.isArray(s.uses) && s.uses.every((i) => Number.isInteger(i) && i >= 0 && i < files.length);
  if (!Object.entries(specs).every(isSpec)) return null;
  return /** @type {Recording} */ (/** @type {unknown} */ (v));
}

/** The recordings of a UI step by checks whose names begin like these. @param {string} jobDir @param {UiStep} step @param {string[]} checks "check-", "check-t1-a-" */
async function recordingsOf(jobDir, step, checks) {
  const end = `-${step.component}.json`;
  const own = (await readdir(jobDir).catch(() => /** @type {string[]} */ ([]))).filter((f) => f.endsWith(end)
    && checks.some((c) => f.startsWith(`ui-tests-${c}`) && /^\d+$/.test(f.slice(`ui-tests-${c}`.length, -end.length))));
  return (await Promise.all(own.sort().map((f) => loadRecording(join(jobDir, f), step)))).filter((r) => r !== null);
}

/** The tests that were red, or may have been, in a check of the job or of one of these tasks: somebody may have repaired them since.
 *  @param {string} jobDir @param {UiStep} step @param {string[]} tasks @returns {Promise<Set<string>>} */
export async function onceRed(jobDir, step, tasks) {
  const runs = await recordingsOf(jobDir, step, ["check-", ...tasks.map((t) => `check-${t}-`)]);
  return new Set(runs.flatMap((r) => r.red ?? Object.keys(r.tests)));
}

/**
 * What is known about the specs in this job: REPO's map, the job's own checks and those of its merged tasks, all put together. Too many files
 * for a spec only means that it runs once more than needed. Null: nothing is known.
 * @param {string} repo @param {string} jobDir @param {UiStep} step @param {string[]} mergedTasks @returns {Promise<UiMap|null>}
 */
export async function jobMap(repo, jobDir, step, mergedTasks) {
  const file = mapFile(repo, step.component);
  return file === null ? null : mapOf([await loadRecording(file, step), ...await recordingsOf(jobDir, step, ["check-", ...mergedTasks.map((t) => `check-${t}-`)])]);
}

/** Only REPO's map: no agent of a job has written it. @param {string} repo @param {UiStep} step @returns {Promise<UiMap|null>} */
export async function repoMap(repo, step) {
  const file = mapFile(repo, step.component);
  return file === null ? null : mapOf([await loadRecording(file, step)]);
}

/** @param {(Recording|null)[]} recordings the first one's test folder counts @returns {UiMap|null} */
function mapOf(recordings) {
  /** @type {UiMap|null} */
  let map = null;
  /** The files of the specs without an entry yet. @type {Map<string, Set<string>>} */
  const used = new Map(), entries = new Set();
  for (const r of recordings) {
    if (!r || (map && r.root !== map.root)) continue;
    map ??= { root: r.root, dirs: new Set(), uses: new Map(), tests: new Map() };
    for (const d of r.dirs) map.dirs.add(d);
    for (const [id, name] of Object.entries(r.tests)) map.tests.set(id, name);
    for (const [spec, { uses, whole }] of Object.entries(r.specs)) {
      if (whole) entries.add(spec);
      const files = used.get(spec) ?? new Set();
      for (const i of uses) files.add(r.files[i]);
      used.set(spec, files);
    }
  }
  for (const [spec, files] of used) if (entries.has(spec)) map?.uses.set(spec, files);
  return map;
}

/**
 * The recordings of the UI steps of a check: a step it reused has that of the check that ran it.
 * @param {string} jobDir @param {string} check its name, "check-3" @param {unknown} steps of its result
 * @returns {Promise<(UiStep & {green: boolean, recording: Recording|null})[]>}
 */
export async function stepRecordings(jobDir, check, steps) {
  /** @type {(UiStep & {green: boolean, recording: Recording|null})[]} */
  const out = [];
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!isObject(step) || step.kind !== "e2e" || typeof step.component !== "string" || typeof step.command !== "string") continue;
    const { component, command, reused } = step, name = typeof reused === "string" ? reused.replace(/^partial-/, "") : check;
    // The result lies in JOB: its text must not lead out of there.
    const file = /^check-[\w-]*\d$/.test(name) ? recordingFile(jobDir, name, component) : null;
    out.push({ component, command, green: step.code === 0, recording: file === null ? null : await loadRecording(file, { component, command }) });
  }
  return out;
}

/**
 * After the merge of a job: the recordings of its green check before the merge become REPO's maps. Without a new one the old map stays.
 * @param {string} repo @param {string} jobDir @param {string} tip the commit that was merged @returns {Promise<string[]>} what the human should know
 */
export async function keepMaps(repo, jobDir, tip) {
  const last = await lastMergeCheck(jobDir, "check-");
  if (!last?.ok || last.head !== tip) return [];
  /** With staging a job's check may run some of the UI tests: the next check of staging records them all. */
  const some = new Set(namedSteps(last.steps).filter(isCut).map((st) => st.component));
  /** @type {string[]} */
  const said = [];
  for (const { component, recording } of await stepRecordings(jobDir, `check-${last.n}`, last.steps)) {
    const file = mapFile(repo, component), of = `the map of the UI tests of ${component}`;
    if (file === null) continue;
    const there = await lstat(file).catch(() => null);
    if (!recording || recording.cut || recording.red?.length !== 0) {
      if (there && !some.has(component)) said.push(`${of} stays the old one: the job's last full check has no recording of the whole step`);
      continue;
    }
    const link = await blockedAt(repo, dirname(file)), foreign = there && !isPlainFile(there);
    if (link || foreign) said.push(`${of} is not kept: ${link ? `${link} is a link or no folder` : `${file} is a link or no plain file`}`);
    else await writeTextAtomic(file, `${JSON.stringify(recording)}\n`);
  }
  return said;
}
