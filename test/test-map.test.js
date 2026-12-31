// What a check makes of the recorder's lines, and the map a task check reads (src/test-map.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobMap, loadRecording, makeRecording, mapFile, recordingFile } from "../src/test-map.js";
import { writeFiles } from "./helpers/git-repo.js";

const STEP = { component: "ui", command: "pnpm e2e" };
/** A line of the recorder. @param {string} id @param {string} spec @param {string[]|null} files @param {object} [more] */
const line = (id, spec, files, more = {}) => JSON.stringify({ id, project: "chromium", spec: `ui/e2e/${spec}.spec.ts`, root: "ui/e2e", dirs: ["ui/e2e"], title: [id], files, ...more });
/** @param {string[]} lines @param {{red?: string[]|null, leftOut?: string[], cut?: boolean, component?: string, command?: string}} [more] */
const recording = (lines, more = {}) => makeRecording(lines.join("\n"), { ...STEP, head: "abc", cut: false, leftOut: [], red: [], ...more });
const A = "ui/e2e/a.spec.ts", B = "ui/e2e/b.spec.ts";
/** @param {ReturnType<typeof recording>} r */
const whole = (r) => Object.entries(r?.specs ?? {}).filter(([, s]) => s.whole).map(([spec]) => spec);
/** A repo with this map and these recordings of its job. @param {{map?: unknown, checks?: Record<string, unknown>}} opts */
function repoWith({ map, checks = {} }) {
  const repo = mkdtempSync(join(tmpdir(), "fx-map-")), jobDir = join(repo, "factory/jobs/001-x");
  const text = (/** @type {unknown} */ v) => typeof v === "string" ? v : JSON.stringify(v);
  writeFiles(repo, { "factory/jobs/001-x/plan.md": "", ...(map === undefined ? {} : { "factory/log/test-map-ui.json": text(map) }),
    ...Object.fromEntries(Object.entries(checks).map(([check, r]) => [`factory/jobs/001-x/ui-tests-${check}-ui.json`, text(r)])) });
  return { repo, jobDir };
}
/** @param {Awaited<ReturnType<typeof jobMap>>} map */
const uses = (map) => map && Object.fromEntries([...map.uses].map(([spec, files]) => [spec, [...files].sort()]));

test("pick a recording: the files of each spec, from all its tests and both runs, and the names of the tests", () => {
  const r = recording([line("1", "a", ["ui/src/x.ts"]), line("2", "a", ["ui/src/y.ts"]), line("2", "a", ["ui/src/z.ts"]), line("3", "b", []), ""]);
  assert.deepEqual(r && { ...r, files: undefined, specs: Object.fromEntries(Object.entries(r.specs).map(([s, u]) => [s, [u.uses.map((i) => r.files[i]), u.whole]])) }, {
    ...STEP, head: "abc", root: "ui/e2e", dirs: ["ui/e2e"], cut: false, red: [], files: undefined,
    specs: { [A]: [["ui/src/x.ts", "ui/src/y.ts", "ui/src/z.ts"], true], [B]: [[], true] },
    tests: Object.fromEntries([["1", A], ["2", A], ["3", B]].map(([id, spec]) => [id, { spec, project: "chromium", title: [id] }])) });
  assert.equal(recording([]), null);
});

test("pick AC12 only a run that shows all of a spec gives it an entry", () => {
  const two = [line("1", "a", ["x"]), line("2", "a", ["y"]), line("3", "b", ["z"])];
  assert.deepEqual(whole(recording(two)), [A, B]);
  assert.deepEqual(whole(recording(two, { red: ["2"] })), [B]);
  assert.deepEqual(whole(recording(two, { leftOut: [A] })), [B]);
  assert.deepEqual(whole(recording([...two, line("4", "b", ["z"], { lost: true })])), [A]);
  // Red without a name: it can be a test of any spec. Not known which are red: the same.
  assert.deepEqual([whole(recording(two, { red: ["9"] })), whole(recording(two, { red: null }))], [[], []]);
  // Known from an earlier run: only that spec is not whole.
  const known = makeRecording(two.join("\n"), { ...STEP, head: "abc", cut: false, leftOut: [], red: ["9"] }, new Map([["9", { spec: B, project: "", title: ["never started"] }]]));
  assert.deepEqual([whole(known), known?.tests["9"].title], [[A], ["never started"]]);
  // A line that is cut off is a test nobody knows.
  assert.deepEqual(whole(recording([...two, '{"id":"5","pro'])), []);
  // No browser but Chromium says what ran: the spec's other project does.
  assert.deepEqual(whole(recording([line("1", "a", ["x"]), line("1f", "a", null, { title: ["1"] }), line("2f", "b", null)])), [A]);
  // But not for a test that only the other browser ran.
  assert.deepEqual(whole(recording([line("1", "a", ["x"]), line("2f", "a", null)])), []);
});

test("pick AC12 a job reads the map of REPO, its own checks and those of its merged tasks together", async () => {
  const { repo, jobDir } = repoWith({ map: recording([line("1", "a", ["old"]), line("3", "b", ["z"])]), checks: {
    "check-1": recording([line("1", "a", ["new"])], { red: ["1"] }), "check-t1-api-2": recording([line("7", "c", ["w"])]),
    "check-t2-2": recording([line("8", "d", ["other"])]), "check-t1-api-3": recording([line("9", "e", ["part"])], { red: ["9"] }) } });
  const map = await jobMap(repo, jobDir, STEP, ["t1-api"]);
  assert.deepEqual(uses(map), { [A]: ["new", "old"], [B]: ["z"], "ui/e2e/c.spec.ts": ["w"] });
  assert.equal(map?.root, "ui/e2e");
  // Their names are known all the same: the list of red tests needs them.
  assert.deepEqual([...map?.tests.keys() ?? []].sort(), ["1", "3", "7", "9"]);
  assert.equal(await jobMap(repo, jobDir, { ...STEP, command: "pnpm e2e:all" }, ["t1-api"]), null);
  assert.equal(await jobMap(repo, jobDir, { ...STEP, component: "app" }, ["t1-api"]), null);
});

test("pick what is no recording is none, and paths outside the repo are left out (Review Focus 3)", async () => {
  const good = /** @type {NonNullable<ReturnType<typeof recording>>} */ (recording([line("1", "a", ["x"])]));
  for (const map of ["{ broken", "[]", "null", { ...good, files: [1] }, { ...good, files: undefined }, { ...good, specs: { [A]: { uses: [5], whole: true } } }, { ...good, specs: { [A]: null } },
    { ...good, tests: { 1: { spec: A } } }, { ...good, root: "../x" }, { ...good, dirs: undefined }, { ...good, dirs: ["/etc"] }, { ...good, specs: { "../a.spec.ts": { uses: [0], whole: true } } }, { ...good, files: ["/etc/passwd"] }]) {
    const { repo, jobDir } = repoWith({ map });
    assert.equal(await jobMap(repo, jobDir, STEP, []), null, JSON.stringify(map));
  }
  const { repo, jobDir } = repoWith({ map: good });
  const other = repoWith({});
  writeFiles(other.repo, { "factory/log/x": "" });
  symlinkSync(join(repo, "factory/log/test-map-ui.json"), join(other.repo, "factory/log/test-map-ui.json"));
  assert.equal(await jobMap(other.repo, other.jobDir, STEP, []), null);
  assert.deepEqual(await loadRecording(mapFile(repo, "ui") ?? "", STEP), good);
  assert.deepEqual(uses(await jobMap(repo, jobDir, STEP, [])), { [A]: ["x"] });
  assert.deepEqual(whole(recording([line("1", "a", ["x", "../y", "/z", "a//b"]), line("2", "b", ["x"], { spec: "/abs.spec.ts" })])), []);
});

test("pick a component whose name is no plain word has no recording: it would be part of a path", () => {
  assert.equal(recordingFile("/j", "check-1", "ui"), "/j/ui-tests-check-1-ui.json");
  for (const name of ["../x", "a/b", "", "a b", ".."]) assert.deepEqual([recordingFile("/j", "check-1", name), mapFile("/r", name)], [null, null]);
});
