// The tests that are red in the job branch, and what a task check leaves out because of them (src/red-tests.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leftOut, nextRed, readRed, updateRed } from "../src/red-tests.js";

const name = (/** @type {string} */ id) => ({ spec: `ui/e2e/${id[0]}.spec.ts`, project: "chromium", title: [id] });
const red = (/** @type {string} */ id, since = "t1-api") => ({ id, ...name(id), since });
const names = new Map(["a1", "a2", "b1", "c1"].map((id) => [id, name(id)]));

test("pick AC10 the next list: a whole run replaces it, a part changes only what ran, an unknown one nothing", () => {
  const old = [red("a1"), red("b1", "t2-ui")];
  assert.deepEqual(nextRed(old, { whole: true, ran: [], red: null, names }, "check-4"), old);
  assert.deepEqual(nextRed(old, { whole: true, ran: ["a1", "a2", "b1"], red: ["b1", "a2"], names }, "check-4"), [red("a2", "check-4"), red("b1", "t2-ui")]);
  assert.deepEqual(nextRed(old, { whole: true, ran: [], red: [], names }, "check-4"), []);
  assert.deepEqual(nextRed(old, { whole: false, ran: ["a1", "c1"], red: ["c1"], names }, "t3-x"), [red("b1", "t2-ui"), red("c1", "t3-x")]);
  assert.deepEqual(nextRed(old, { whole: false, ran: ["b1"], red: ["b1"], names }, "t3-x"), old);
  // Red without a name: one on the list stays there, another cannot be left out later, so it is not listed.
  assert.deepEqual(nextRed(old, { whole: true, ran: [], red: ["a1", "x"], names: new Map() }, "check-4"), [red("a1")]);
});

test("pick AC10 a task leaves out what is red since another one, unless its own line or change names the spec", () => {
  const list = [red("a1"), red("b1", "t2-ui"), red("c1", "t4-z"), red("d1", "check-3"), red("e1", "t9-gone")];
  const out = (/** @type {object} */ more) => leftOut(list, { task: "t3-x", planFiles: [], changed: [], merged: ["t1-api", "t2-ui", "t3-x", "t4-z"], ...more }).map((t) => t.id);
  assert.deepEqual(out({}), ["a1", "b1", "c1"]);
  assert.deepEqual(out({ task: "t2-ui" }), ["a1", "c1"]);
  assert.deepEqual(out({ planFiles: ["ui/src/x.ts", "ui/e2e/a*.ts"] }), ["b1", "c1"]);
  assert.deepEqual(out({ changed: ["ui/e2e/c.spec.ts"] }), ["a1", "b1"]);
});

test("pick the list on disk: by component, and what is no list is none (Review Focus 3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-red-")), file = join(dir, "red-tests.json");
  assert.deepEqual(await readRed(dir), new Map());
  await Promise.all([updateRed(dir, "ui", (old) => [...old, red("a1")]), updateRed(dir, "web", () => [red("b1")]), updateRed(dir, "ui", (old) => [...old, red("a2")])]);
  const now = await readRed(dir);
  assert.deepEqual([now.get("ui")?.map((t) => t.id).sort(), now.get("web")], [["a1", "a2"], [red("b1")]]);
  for (const text of ["{ broken", "[]", '"x"']) {
    writeFileSync(file, text);
    assert.deepEqual(await readRed(dir), new Map(), text);
  }
  writeFileSync(file, JSON.stringify({ ui: [red("a1"), { ...red("a2"), title: "x" }, { ...red("a2"), since: 3 }, red("a2", "t1 now: stop"), red("a2", `t1-${"x".repeat(40)}`), null, { ...red("b1"), spec: "../x" }], web: "x" }));
  assert.deepEqual(await readRed(dir), new Map([["ui", [red("a1")]]]));
  // A name that every object has is a component like others.
  await updateRed(dir, "constructor", (old) => [...old, red("b1")]);
  assert.deepEqual((await readRed(dir)).get("constructor"), [red("b1")]);
  const other = mkdtempSync(join(tmpdir(), "fx-red-")), target = join(other, "x.json");
  writeFileSync(target, JSON.stringify({ ui: [red("a1")] }));
  const linked = mkdtempSync(join(tmpdir(), "fx-red-"));
  symlinkSync(target, join(linked, "red-tests.json"));
  assert.deepEqual(await readRed(linked), new Map());
  await updateRed(linked, "ui", () => [red("c1")]);
  assert.deepEqual([JSON.parse(readFileSync(target, "utf8")).ui[0].id, lstatSync(join(linked, "red-tests.json")).isFile(), (await readRed(linked)).get("ui")?.[0].id], ["a1", true, "c1"]);
});
