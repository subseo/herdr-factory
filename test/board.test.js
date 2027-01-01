import { factoryError } from "./helpers/assert.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoard, takeBoardNotes, updateBoard, findJob } from "../src/board.js";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo } from "./helpers/git-repo.js";

const tmp = () => mkdtempSync(join(tmpdir(), "fx-"));

test("readBoard without a file gives the default", async () => {
  const repo = tmp();
  assert.deepEqual(await readBoard(repo),
    { managerAddress: null, queue: [], mergeQueue: [], jobs: [], auto: { on: false, left: null }, questions: [], pendingSetups: [], nextQuestion: 1 });
});

test("updateBoard keeps both of two updates", async () => {
  const repo = tmp();
  await updateBoard(repo, (b) => { b.queue.push("001-a"); });
  await updateBoard(repo, (b) => { b.mergeQueue.push("002-b"); });
  const b = JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  assert.deepEqual([b.queue, b.mergeQueue], [["001-a"], ["002-b"]]);
});

test("updateBoard keeps a job's preset and a job without one", async () => {
  const repo = tmp();
  const job = (/** @type {string} */ id, /** @type {object} */ extra) => ({ id, feature: "f", branch: `factory/${id}`, stage: "queued",
    waitingFor: null, lead: null, space: null, ...extra });
  await updateBoard(repo, (b) => { b.jobs.push(job("001-a", { preset: "DeepSeek" }), job("002-b", {}), job("003-c", { preset: null })); });
  await updateBoard(repo, (b) => { b.queue.push("001-a"); });
  const b = await readBoard(repo);
  assert.deepEqual(b.jobs.map((j) => j.preset), ["DeepSeek", undefined, null]);
});

test("findJob fails with code 2 for an unknown job", async () => {
  assert.throws(() => findJob({ jobs: [] }, "009-x"), factoryError(/no job 009-x/, 2));
});

/** A repo with a board of one job, and its copy. */
async function withBoard() {
  const repo = tmp(), file = join(repo, "factory/board.json"), copy = join(repo, "factory/log/board.last.json");
  await updateBoard(repo, (b) => { b.queue.push("001-a"); });
  return { repo, file, copy, log: join(repo, "factory/log") };
}
const BROKEN = ['{"queue": ["001-a"', "", "null", "[]", '{"jobs": 1}'];

test("AC4 a broken board.json: the copy of the last write counts, the broken text is kept, and it is said once", async () => {
  for (const text of BROKEN) {
    const s = await withBoard();
    writeFileSync(s.file, text);
    takeBoardNotes();
    assert.deepEqual((await readBoard(s.repo)).queue, ["001-a"], text);
    assert.equal(readFileSync(s.file, "utf8"), text, "reading changes nothing");
    await readBoard(s.repo);
    assert.deepEqual(takeBoardNotes(), ["factory/board.json was broken: went on with the copy of its last write (factory/log/board.last.json)"]);
    assert.deepEqual(takeBoardNotes(), []);
    await updateBoard(s.repo, (b) => { b.queue.push("002-b"); });
    assert.deepEqual(JSON.parse(readFileSync(s.file, "utf8")).queue, ["001-a", "002-b"]);
    const kept = readdirSync(s.log).filter((f) => /^board\.broken-\d{4}-\d\d-\d\dT[\d-]+Z\.json$/.test(f));
    assert.equal(kept.length, 1);
    assert.equal(readFileSync(join(s.log, kept[0]), "utf8"), text);
  }
});

test("AC4 a broken board.json without a good copy: exit 3, and nothing is written", async () => {
  for (const copy of [null, "{", "a link"]) {
    const s = await withBoard();
    writeFileSync(s.file, "{");
    rmSync(s.copy);
    if (copy === "a link") { writeFileSync(join(s.repo, "other.json"), "{}"); symlinkSync(join(s.repo, "other.json"), s.copy); }
    else if (copy) writeFileSync(s.copy, copy);
    const refused = factoryError(/^factory\/board\.json is broken and there is no good copy of it \(factory\/log\/board\.last\.json\): nothing was changed, show this to the human$/, 3);
    await assert.rejects(readBoard(s.repo), refused);
    await assert.rejects(updateBoard(s.repo, () => {}), refused);
    assert.equal(readFileSync(s.file, "utf8"), "{");
  }
});

test("AC4 a copy that cannot be written does not fail the write of the board", async () => {
  const repo = tmp();
  mkdirSync(join(repo, "factory"));
  writeFileSync(join(repo, "factory/log"), "a file");
  await updateBoard(repo, (b) => { b.queue.push("001-a"); });
  assert.deepEqual((await readBoard(repo)).queue, ["001-a"]);
});

test("AC4 an old copy that can be neither written nor removed is named: it would bring an older board back", { skip: process.getuid?.() === 0 }, async (t) => {
  const repo = tmp(), log = join(repo, "factory/log");
  await updateBoard(repo, (b) => { b.queue.push("001-a"); });
  takeBoardNotes();
  chmodSync(log, 0o555);
  t.after(() => chmodSync(log, 0o755));
  await updateBoard(repo, (b) => { b.queue = []; });
  assert.match(takeBoardNotes().join(), /^factory\/log\/board\.last\.json could not be written \(.*EACCES.*\) and is older than the board now: make factory\/log writable$/);
});

test("AC4 a linked factory/log gets no copy, and none is taken from there", async () => {
  const s = await withBoard(), elsewhere = tmp();
  rmSync(s.log, { recursive: true });
  symlinkSync(elsewhere, s.log);
  await updateBoard(s.repo, (b) => { b.queue.push("002-b"); });
  assert.deepEqual(readdirSync(elsewhere), []);
  writeFileSync(join(elsewhere, "board.last.json"), '{"queue": ["planted"]}');
  writeFileSync(s.file, "{");
  await assert.rejects(readBoard(s.repo), factoryError(/there is no good copy of it/, 3));
});

test("AC4 a command says that it went on with the copy", async () => {
  const repo = await makeRepo("my repo", { "factory/project.json": '{"version": 1, "components": {}}' });
  await updateBoard(repo, (b) => { b.auto = { on: true, left: 3 }; });
  writeFileSync(join(repo, "factory/board.json"), "{");
  const c = fakeCtx({ cwd: repo });
  assert.equal(await main(["auto", "--json"], c), 0);
  assert.deepEqual(JSON.parse(c.output[0]), { on: true, left: 3, mode: "standard" });
  assert.deepEqual(c.errors, ["warning: factory/board.json was broken: went on with the copy of its last write (factory/log/board.last.json)"]);
});
