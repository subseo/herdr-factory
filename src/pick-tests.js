// Which UI specs a task's changes can concern, and how they are named in Playwright's lists (--test-list, --test-list-invert). Pure rules: in
// doubt the whole suite, never a smaller one. What nobody has to rerun here the job's own check runs all the same.
import { posix } from "node:path";
import { matchesAny } from "./glob.js";
import { someOf } from "./files.js";

/** @typedef {import("./test-map.js").UiMap} UiMap */
/** @typedef {import("./test-map.js").TestName} TestName */
/** `specs`: what to run, `picked` of the `of` specs there are; `also`: the files their tests may be declared in; or `whole`: why the whole suite.
 *  @typedef {{specs: string[], also: string[], picked: number, of: number, whole?: undefined}|{whole: string, of: number, specs?: undefined, also?: undefined, picked?: undefined}} Pick */

/** More than this share of the tests: picking saves too little for its risk. */
const MOST = 0.7;
/** A unit test: by its name, never by a folder. A file in e2e/ can be data a spec reads. */
const UNIT = ["**/*.test.*", "**/*.spec.*", "**/__tests__/**"];
const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const CONFIG = /\.config\.\w+$/;

/** `a.spec.ts` → `.spec.ts`; "" for `a.ts`. @param {string} path */
const ending = (path) => /\.[^./]+\.[^./]+$/.exec(path)?.[0] ?? "";
/** @param {string} dir @param {string} path */
const below = (dir, path) => dir === "." || path.startsWith(`${dir}/`);

/** @param {string[]} dirs @param {string} path */
const inOne = (dirs, path) => dirs.some((d) => below(d, path));

/** The folder that holds all of these files. @param {string[]} files */
function sharedFolder(files) {
  let dir = posix.dirname(files[0]);
  while (!files.every((f) => below(dir, f))) dir = posix.dirname(dir);
  return dir;
}

/**
 * The folders that hold only tests. Without a `testDir` Playwright's is the whole project: there each folder in it that has specs is one.
 * @param {UiMap} map @param {Set<string>} there
 */
function testFolders({ dirs, uses }, there) {
  return [...dirs].flatMap((dir) => {
    const specs = [...uses.keys()].filter((s) => below(dir, s));
    if (!specs.length) return [];
    const shared = sharedFolder(specs);
    if (shared !== "." && !there.has(`${shared}/package.json`)) return [shared];
    return specs.map((s) => posix.relative(shared, s).split("/")).filter((parts) => parts.length > 1).map(([first]) => posix.join(shared, first));
  });
}

/** Is this file one of the specs? By its entry, or by its place and a name like theirs. @param {UiMap} map @returns {(file: string) => boolean} */
export function specsOf({ dirs, uses }) {
  const endings = new Set([...uses.keys()].map(ending).filter(Boolean));
  return (f) => uses.has(f) || (inOne([...dirs], f) && endings.has(ending(f)));
}

/** A test by its name. */
const TEST_NAME = /\.(?:spec|test|e2e)\.[cm]?[jt]sx?$/;
/** Playwright's config says which folders and names are tests. */
const PLAYWRIGHT_CONFIG = /(?:^|\/)playwright[^/]*\.config\.\w+$/;

/**
 * Changed tests the recording says nothing of: with a new kind of name beside the known specs, or in a new folder, which takes a change of Playwright's config. A choice would
 * leave them out without a word, so a job's check runs the whole step then.
 * @param {UiMap} map @param {string[]} changed of the whole diff @returns {(file: string) => boolean}
 */
export function strangeSpecs(map, changed) {
  const isSpec = specsOf(map), homes = [...new Set([...map.uses.keys()].map((s) => posix.dirname(s)))].filter((d) => d !== "."), isNewFolder = changed.some((f) => PLAYWRIGHT_CONFIG.test(f));
  return (f) => !isSpec(f) && TEST_NAME.test(f) && (inOne(homes, f) || (isNewFolder && !inOne([...map.dirs], f)));
}

/** The specs of the map that are there, the files of the test folders nobody knows, and how many specs that makes.
 *  @param {UiMap} map @param {string[]} onDisk @param {Map<string, Set<string>>} users */
function specsThere(map, onDisk, users) {
  const { dirs, uses } = map, there = new Set(onDisk), isSpec = specsOf(map);
  const entries = [...uses.keys()].filter((s) => there.has(s));
  // Without an entry: new, never green in a whole run, without the recorder, or no spec at all.
  const unknown = onDisk.filter((f) => !uses.has(f) && inOne([...dirs], f) && CODE.test(f) && (!users.has(f) || isSpec(f)));
  return { there, isSpec, entries, unknown, of: entries.length + unknown.filter(isSpec).length };
}

/** The files the tests of these specs may be declared in: Playwright's list goes by that file, and it can be a function the spec imports.
 *  @param {UiMap} map @param {Map<string, Set<string>>} users @param {string[]} specs */
const declaredIn = ({ tests }, users, specs) => [...new Set([...[...users].filter(([f, by]) => CODE.test(f) && specs.some((s) => by.has(s))).map(([f]) => f),
  ...[...tests.values()].flatMap((t) => t.at !== undefined && specs.includes(t.spec) ? [t.at] : [])])].filter((f) => !specs.includes(f)).sort();

/**
 * The smaller choice for a UI step over the budget of a task's check (task-budget.js): the specs the task changed, then those its plan line names,
 * up to `share` (0 to 1) of all specs. null: there is none, or one has a name no list can hold. The job's check runs all.
 * @param {{map: UiMap, changed: string[], planFiles: string[], onDisk: string[], users: Map<string, Set<string>>, share: number, must?: string[]}} task as for pickSpecs
 * @returns {{specs: string[], also: string[], picked: number, of: number}|null}
 */
export function fewSpecs({ map, changed, planFiles, onDisk, users, share, must = [] }) {
  const { there, isSpec, of } = specsThere(map, onDisk, users), own = [...new Set([...changed.filter(isSpec), ...must])].filter((f) => there.has(f));
  const named = onDisk.filter((f) => isSpec(f) && !own.includes(f) && matchesAny(f, planFiles)).sort();
  const specs = [...new Set([...own, ...named.slice(0, Math.max(0, Math.floor(share * of) - own.length))])].sort(), also = declaredIn(map, users, specs);
  return specs.length && [...specs, ...also].every((s) => listLine(map.root, s) !== null) ? { specs, also, picked: specs.length, of } : null;
}

/**
 * @param {{map: UiMap, changed: string[], added: Set<string>, planFiles: string[], onDisk: string[], users: Map<string, Set<string>>, unsure: Set<string>, ignore: string[], must?: string[]}} task
 *   `changed`: the files of this component the task changed, `added`: those of them the job branch does not have; `planFiles`: paths and globs of its
 *   line in plan.md; `onDisk`: the component's files; `users`, `unsure`: specImports; `must`: specs that run in any case
 * @returns {Pick}
 */
export function pickSpecs({ map, changed, added, planFiles, onDisk, users, unsure, ignore, must = [] }) {
  const { root, uses, tests } = map, { there, isSpec, entries, unknown, of } = specsThere(map, onDisk, users);
  if (!entries.length) return { whole: "of no spec all files are known: has the tested build source maps?", of };
  if (!changed.length) return { whole: "no file of the component has changed", of };

  const homes = testFolders(map, there);
  const picked = new Set([...unknown, ...must.filter((s) => there.has(s)), ...[...entries, ...unknown].filter((s) => unsure.has(s) || (isSpec(s) && matchesAny(s, planFiles)))]);
  /** @type {string[]} */
  const others = [];
  for (const f of changed) {
    if (isSpec(f)) {
      if (there.has(f)) picked.add(f);
      continue;
    }
    const importers = users.get(f) ?? [], ran = entries.filter((s) => uses.get(s)?.has(f));
    for (const s of [...importers, ...ran]) picked.add(s);
    // Imported by specs, but not in their folder: the app may use it in a way no browser shows (types, plain values).
    if (ran.length || (users.has(f) && inOne(homes, f))) continue;
    if ((matchesAny(f, UNIT) && CODE.test(f)) || matchesAny(f, ignore)) continue;
    // Whoever uses a new file has changed too. A new style or config needs nobody.
    if (added.has(f) && CODE.test(f) && !CONFIG.test(f)) continue;
    others.push(f);
  }
  if (others.length) return { whole: `${someOf(others, 2).replace(/, ([^,]+)$/, " and $1")} ${others.length === 1 ? "is" : "are"} not in the map`, of };

  const count = (/** @type {(spec: string) => boolean} */ which) => [...tests.values()].filter((t) => uses.has(t.spec) && there.has(t.spec) && which(t.spec)).length;
  const all = count(() => true), some = count((s) => picked.has(s));
  if (some > all * MOST) return { whole: `the changes concern ${some} of ${all} tests`, of };
  const specs = [...picked].sort(), also = declaredIn(map, users, specs);
  const odd = [...specs, ...also].find((s) => listLine(root, s) === null);
  if (odd !== undefined) return { whole: `${odd} cannot be written into Playwright's list`, of };
  return { specs, also, picked: specs.filter(isSpec).length, of };
}

/** The line that names a spec file; null when Playwright would read it as something else. @param {string} root its test folder @param {string} spec */
export function listLine(root, spec) {
  const path = posix.relative(root, spec);
  return /[›>\r\n]|^[#[]|:\d+$|^\s|\s$/.test(path) ? null : path;
}

/** The line that names one test; null when Playwright would read it as something else. One that another file declares has none: its line would
 *  fit the tests of every spec that uses that file. @param {string} root @param {TestName} test */
export function skipLine(root, { spec, project, title, at }) {
  const file = listLine(root, spec), parts = [`[${project}]`, file ?? "", ...title];
  return file === null || at !== undefined || !title.length || parts.some((p) => p === "" || p !== p.trim() || /[›\r\n]/.test(p)) ? null : parts.join(" › ");
}

/**
 * The tests of `red` that can be left out, with their lines. A line also fits every test whose path goes on after it (a group may be called
 * like a test): such a test runs.
 * @template {TestName & {id: string}} T @param {string} root @param {T[]} red @param {Map<string, TestName>} tests all that are known @returns {{test: T, line: string}[]}
 */
export function skipLines(root, red, tests) {
  const all = [...tests.values()];
  return red.flatMap((test) => {
    const line = skipLine(root, test);
    const more = (/** @type {TestName} */ t) => t.spec === test.spec && t.project === test.project && t.title.length > test.title.length && test.title.every((part, i) => t.title[i] === part);
    return line === null || all.some(more) ? [] : [{ test, line }];
  });
}
