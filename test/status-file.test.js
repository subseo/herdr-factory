import { factoryError } from "./helpers/assert.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokenMessage, readLeadTasks, readStatus, setLeadTask, writeStatus } from "../src/status-file.js";
import { SIZE_ORDER, jobMeta } from "../src/job-meta.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/** A job folder 001-export with status/ and, when given, status/lead.json with `text`. @param {string} [text] */
function jobDir(text) {
  const repo = mkdtempSync(join(tmpdir(), "fx-"));
  const dir = join(repo, "factory/jobs/001-export");
  mkdirSync(join(dir, "status"), { recursive: true });
  if (text !== undefined) writeFileSync(join(dir, "status/lead.json"), text);
  return { repo, dir, file: join(dir, "status/lead.json") };
}
const read = (/** @type {string} */ file) => JSON.parse(readFileSync(file, "utf8"));
const UPDATED = "2026-12-10T12:00:00.000Z";

test("writeStatus merges fields and stamps updated", async () => {
  const { dir, file } = jobDir();
  const ctx = fakeCtx({ cwd: dir });
  await writeStatus(ctx, dir, "lead", { stage: "spec", doing: "a" });
  assert.deepEqual(await writeStatus(ctx, dir, "lead", { doing: "b" }), { written: true, warning: null });
  assert.deepEqual(read(file), { stage: "spec", doing: "b", updated: UPDATED });
});

test("lead tasks", async () => {
  const { dir } = jobDir();
  const ctx = fakeCtx({ cwd: dir });
  assert.deepEqual(await readLeadTasks(dir), {});
  await setLeadTask(ctx, dir, "t1-a", "working");
  await setLeadTask(ctx, dir, "t2-b", "queued");
  await setLeadTask(ctx, dir, "t1-a", "merged");
  assert.deepEqual(await readLeadTasks(dir), { "t1-a": "merged", "t2-b": "queued" });
});

test("readStatus: a missing file is empty, a valid one is read", async () => {
  const { dir } = jobDir();
  assert.deepEqual(await readStatus(dir, "lead"), { exists: false, broken: false, data: {} });
  writeFileSync(join(dir, "status/lead.json"), JSON.stringify({ stage: "plan" }));
  assert.deepEqual(await readStatus(dir, "lead"), { exists: true, broken: false, data: { stage: "plan" } });
});

test("readStatus treats unparsable text as broken", async () => {
  const { dir } = jobDir('{"round":1 0}');
  assert.deepEqual(await readStatus(dir, "lead"), { exists: true, broken: true, data: {} });
});

test("readStatus treats JSON that is not an object as broken", async () => {
  for (const text of ["[]", '"x"', "null"]) {
    const { dir } = jobDir(text);
    assert.deepEqual(await readStatus(dir, "lead"), { exists: true, broken: true, data: {} }, text);
  }
});

test("brokenMessage names the file and the repair", () => {
  assert.equal(brokenMessage("001-export", "lead"), "JOB/status/lead.json is not valid JSON: factory status set 001-export lead "
    + "--reset <key>=<value>… (then set stage, round, size, type again)");
});

test("writeStatus refuses a broken file and leaves it byte for byte", async () => {
  const { dir, file } = jobDir('{"round":1 0}');
  await assert.rejects(writeStatus(fakeCtx({ cwd: dir }), dir, "lead", { stage: "plan" }),
    factoryError(/^JOB\/status\/lead\.json is not valid JSON: factory status set 001-export lead --reset/, 3));
  assert.equal(readFileSync(file, "utf8"), '{"round":1 0}');
});

test("writeStatus skip and replace", async () => {
  const { dir, file } = jobDir("[]");
  const ctx = fakeCtx({ cwd: dir });
  assert.deepEqual(await writeStatus(ctx, dir, "lead", { stage: "plan" }, { onBroken: "skip" }),
    { written: false, warning: "status/lead.json of 001-export is not valid JSON: left as it is" });
  assert.equal(readFileSync(file, "utf8"), "[]");
  assert.deepEqual(await writeStatus(ctx, dir, "lead", { stage: "merged", state: "done" }, { onBroken: "replace" }),
    { written: true, warning: null });
  assert.deepEqual(read(file), { stage: "merged", state: "done", updated: UPDATED });
});

test("two parallel writeStatus calls keep both fields", async () => {
  const { dir, file } = jobDir(JSON.stringify({ stage: "build" }));
  const ctx = fakeCtx({ cwd: dir });
  await Promise.all([writeStatus(ctx, dir, "lead", { a: 1 }), writeStatus(ctx, dir, "lead", { b: 2 }),
    setLeadTask(ctx, dir, "t1-a", "working"), setLeadTask(ctx, dir, "t2-b", "working")]);
  assert.deepEqual(read(file), { stage: "build", a: 1, b: 2, tasks: { "t1-a": "working", "t2-b": "working" }, updated: UPDATED });
});

test("readLeadTasks and setLeadTask refuse a broken lead.json", async () => {
  const { dir, file } = jobDir("null");
  await assert.rejects(readLeadTasks(dir), factoryError(/lead\.json is not valid JSON/, 3));
  await assert.rejects(setLeadTask(fakeCtx({ cwd: dir }), dir, "t1-a", "merged"), factoryError(/lead\.json is not valid JSON/, 3));
  assert.equal(readFileSync(file, "utf8"), "null");
});

test("jobMeta prefers the board size and refuses a broken lead.json", async () => {
  const { repo, file } = jobDir(JSON.stringify({ size: "M", type: "bugfix" }));
  const job = { id: "001-export", feature: "export", branch: "factory/001-export", stage: "plan", waitingFor: null, lead: null, space: null };
  const board = (/** @type {object} */ extra) => writeFileSync(join(repo, "factory/board.json"), JSON.stringify({ jobs: [{ ...job, ...extra }] }));
  board({ size: "L" });
  assert.deepEqual(await jobMeta(repo, "001-export"), { size: "L", type: "bugfix" });
  board({});
  assert.deepEqual(await jobMeta(repo, "001-export"), { size: "M", type: "bugfix" });
  writeFileSync(file, '{"size":"S"');
  await assert.rejects(jobMeta(repo, "001-export"), factoryError(/^JOB\/status\/lead\.json is not valid JSON: factory status set 001-export lead/, 3));
});

test("jobMeta reads a board size XL as L, without lead.json's size", async () => {
  const { repo } = jobDir(JSON.stringify({ size: "S", type: "bugfix" }));
  const job = { id: "001-export", feature: "export", branch: "factory/001-export", stage: "plan", waitingFor: null, lead: null, space: null, size: "XL" };
  writeFileSync(join(repo, "factory/board.json"), JSON.stringify({ jobs: [job] }));
  assert.deepEqual(await jobMeta(repo, "001-export"), { size: "L", type: "bugfix" });
});

test("readStatus: a link, a folder or a FIFO is broken and never read through", async () => {
  const { dir, file } = jobDir();
  const target = join(dir, "target.json");
  writeFileSync(target, JSON.stringify({ stage: "plan" }));
  symlinkSync(target, file);
  assert.deepEqual(await readStatus(dir, "lead"), { exists: true, broken: true, data: {} }, "link");
  await assert.rejects(writeStatus(fakeCtx({ cwd: dir }), dir, "lead", { stage: "build" }), factoryError(/lead\.json/, 3));
  assert.equal(readFileSync(target, "utf8"), JSON.stringify({ stage: "plan" }));
  symlinkSync(join(dir, "missing.json"), join(dir, "status/developer-t1.json"));
  assert.deepEqual(await readStatus(dir, "developer-t1"), { exists: true, broken: true, data: {} }, "dangling link");
  mkdirSync(join(dir, "status/developer-t2.json"));
  assert.deepEqual(await readStatus(dir, "developer-t2"), { exists: true, broken: true, data: {} }, "folder");
  execFileSync("mkfifo", [join(dir, "status/developer-t3.json")]);
  assert.deepEqual(await readStatus(dir, "developer-t3"), { exists: true, broken: true, data: {} }, "FIFO");
});

test("status files take only agent names of a-z 0-9 -", async () => {
  const { dir } = jobDir();
  for (const agent of ["../x", "developer-../../x", "Lead", "a/b", ""]) {
    await assert.rejects(readStatus(dir, agent), factoryError(/agent/, 2), agent);
    await assert.rejects(writeStatus(fakeCtx({ cwd: dir }), dir, agent, { stage: "x" }), factoryError(/agent/, 2), agent);
  }
});

test("SIZE_ORDER lists every size from small to big, XL last", () => {
  assert.deepEqual(SIZE_ORDER, ["S", "M", "L", "XL"]);
});
