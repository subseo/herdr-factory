// Which UI specs a task's changes can concern, and how they are named in Playwright's lists (--test-list, --test-list-invert). Pure rules: in
// doubt the whole suite, never a smaller one. What nobody has to rerun here the job's own check runs all the same.
import { posix } from "node:path";
import { matchesAny } from "./glob.js";
import { someOf } from "./files.js";

/** @typedef {import("./test-map.js").UiMap} UiMap */
/** @typedef {import("./test-map.js").TestName} TestName */
/** `specs`: what to run, `picked` of the `of` specs there are; or `whole`: why the whole suite. @typedef {{specs: string[], picked: number, of: number, whole?: undefined}|{whole: string, of: number, specs?: undefined, picked?: undefined}} Pick */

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

/** The folder that holds all of these files. @param {string[]} files */
function sharedFolder(files) {
  let dir = posix.dirname(files[0]);
  while (!files.every((f) => below(dir, f))) dir = posix.dirname(dir);
  return dir;
}

/** Is this file one of the specs? By its entry, or by its place and a name like theirs. @param {UiMap} map @returns {(file: string) => boolean} */
export function specsOf({ root, uses }) {
  const endings = new Set([...uses.keys()].map(ending).filter(Boolean));
  return (f) => uses.has(f) || (below(root, f) && endings.has(ending(f)));
}

/**
 * @param {{map: UiMap, changed: string[], added: Set<string>, planFiles: string[], onDisk: string[], users: Map<string, Set<string>>, unsure: Set<string>, ignore: string[]}} task
 *   `changed`: the files of this component the task changed, `added`: those of them the job branch does not have; `planFiles`: paths and globs of its
 *   line in plan.md; `onDisk`: the component's files; `users`, `unsure`: specImports
 * @returns {Pick}
 */
export function pickSpecs({ map, changed, added, planFiles, onDisk, users, unsure, ignore }) {
  const { root, uses, tests } = map, there = new Set(onDisk);
  const entries = [...uses.keys()].filter((s) => there.has(s));
  const isSpec = specsOf(map);
  // Without an entry: new, never green in a whole run, without the recorder, or no spec at all.
  const unknown = onDisk.filter((f) => !uses.has(f) && below(root, f) && CODE.test(f) && (!users.has(f) || isSpec(f)));
  const of = entries.length + unknown.filter(isSpec).length;
  if (!entries.length) return { whole: "of no spec all files are known: has the tested build source maps?", of };
  if (!changed.length) return { whole: "no file of the component has changed", of };

  const home = sharedFolder([...uses.keys()]);
  const picked = new Set([...unknown, ...[...entries, ...unknown].filter((s) => unsure.has(s) || (isSpec(s) && matchesAny(s, planFiles)))]);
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
    if (ran.length || (users.has(f) && below(home, f))) continue;
    if ((matchesAny(f, UNIT) && CODE.test(f)) || matchesAny(f, ignore)) continue;
    // Whoever uses a new file has changed too. A new style or config needs nobody.
    if (added.has(f) && CODE.test(f) && !CONFIG.test(f)) continue;
    others.push(f);
  }
  if (others.length) return { whole: `${someOf(others, 2).replace(/, ([^,]+)$/, " and $1")} ${others.length === 1 ? "is" : "are"} not in the map`, of };

  const count = (/** @type {(spec: string) => boolean} */ which) => [...tests.values()].filter((t) => uses.has(t.spec) && there.has(t.spec) && which(t.spec)).length;
  const all = count(() => true), some = count((s) => picked.has(s));
  if (some > all * MOST) return { whole: `the changes concern ${some} of ${all} tests`, of };
  const specs = [...picked].sort(), odd = specs.find((s) => listLine(root, s) === null);
  if (odd !== undefined) return { whole: `${odd} cannot be written into Playwright's list`, of };
  return { specs, picked: specs.filter(isSpec).length, of };
}

/** The line that names a spec file; null when Playwright would read it as something else. @param {string} root its test folder @param {string} spec */
export function listLine(root, spec) {
  const path = posix.relative(root, spec);
  return /[›>\r\n]|^[#[]|:\d+$|^\s|\s$/.test(path) ? null : path;
}

/** The line that names one test; null when Playwright would read it as something else. @param {string} root @param {TestName} test */
export function skipLine(root, { spec, project, title }) {
  const file = listLine(root, spec), parts = [`[${project}]`, file ?? "", ...title];
  return file === null || !title.length || parts.some((p) => p === "" || p !== p.trim() || /[›\r\n]/.test(p)) ? null : parts.join(" › ");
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
