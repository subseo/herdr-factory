import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

const leadFile = (/** @type {{jobDir: string}} */ s) => join(s.jobDir, "status/lead.json");
const lead = (/** @type {{jobDir: string}} */ s) => JSON.parse(readFileSync(leadFile(s), "utf8"));
const set = (/** @type {Awaited<ReturnType<typeof startedJob>>} */ s, /** @type {string[]} */ ...args) => {
  const c = s.ctx();
  return main(["status", "set", "001-export", ...args, "--json"], c).then((code) => ({ code, c }));
};

test("status set writes the named fields and keeps the others", async () => {
  const s = await startedJob();
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  assert.equal((await set(s, "lead", "stage=build", "round=1", "doing=t1")).code, 0);
  const f = lead(s);
  assert.ok(f.tasks, "tasks kept");
  assert.equal(f.stage, "build");
  assert.equal(f.round, 1);
  assert.equal(f.doing, "t1");
  assert.ok(f.updated);
});

test("status set splits at the first = only", async () => {
  const s = await startedJob();
  assert.equal((await set(s, "lead", "doing=run x=1 now")).code, 0);
  assert.equal(lead(s).doing, "run x=1 now");
});

test("status set refuses unknown keys and CLI keys", async () => {
  const s = await startedJob();
  for (const kv of ["tasks=x", "pendingReport=x", "foo=1", "stage"]) {
    const { code, c } = await set(s, "lead", kv);
    assert.equal(code, 2, kv);
    assert.match([...c.errors, ...c.output].join("\n"), /stage, round, size, type, sizeWhy, state, done, doing, next/);
  }
});

test("status set checks values", async () => {
  const s = await startedJob();
  for (const kv of ["round=a", "size=XXL", "state=busy", "stage=coding"]) assert.equal((await set(s, "lead", kv)).code, 2, kv);
});

test("status set checks the agent name and the job", async () => {
  const s = await startedJob();
  for (const a of ["../x", "Lead"]) assert.equal((await set(s, a, "doing=x")).code, 2, a);
  const c = s.ctx();
  assert.equal(await main(["status", "set", "009-none", "lead", "doing=x", "--json"], c), 2);
});

test("status set: a size only grows on the board", async () => {
  const s = await startedJob();
  assert.equal((await set(s, "lead", "size=S")).code, 0);
  assert.equal(s.board().jobs[0].size, "S");
  assert.equal((await set(s, "lead", "size=M")).code, 0);
  assert.equal(s.board().jobs[0].size, "M");
  assert.equal(lead(s).size, "M");
  assert.equal((await set(s, "lead", "size=M")).code, 0, "the same size again");
});

test("status set: a smaller size exits 3, board and lead.json unchanged", async () => {
  const s = await startedJob();
  assert.equal((await set(s, "lead", "size=L")).code, 0);
  const { code, c } = await set(s, "lead", "size=S");
  assert.equal(code, 3);
  assert.match([...c.errors, ...c.output].join("\n"), /size is L: a job never gets smaller – keep L \(a bigger size only adds checks\)/);
  assert.equal(s.board().jobs[0].size, "L");
  assert.equal(lead(s).size, "L");
});

test("status set: only the lead sets size", async () => {
  const s = await startedJob();
  const { code, c } = await set(s, "developer-t1-contract", "size=S");
  assert.equal(code, 2);
  assert.match([...c.errors, ...c.output].join("\n"), /only the lead sets size/);
  assert.equal(s.board().jobs[0].size, undefined);
  assert.ok(!existsSync(join(s.jobDir, "status/developer-t1-contract.json")));
});

test("status set --reset repairs a broken file", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": '{"round":1 0}' });
  assert.equal((await set(s, "lead", "stage=build")).code, 3);
  const { code, c } = await set(s, "lead", "--reset", "stage=build");
  assert.equal(code, 0);
  assert.equal(readFileSync(leadFile(s) + ".broken", "utf8"), '{"round":1 0}');
  const f = lead(s);
  assert.deepEqual(Object.keys(f).sort(), ["stage", "updated"]);
  assert.equal(lastJson(c).reset, true);
  assert.equal((await set(s, "lead", "--reset", "stage=plan")).code, 2, "valid file");
  assert.ok(existsSync(leadFile(s)));
});

test("status set --reset on a missing file exits 2", async () => {
  const s = await startedJob();
  assert.equal((await set(s, "lead", "--reset", "stage=plan")).code, 2);
});

test("status set accepts size=XL and fixes it on the board", async () => {
  const s = await startedJob();
  assert.equal((await set(s, "lead", "size=XL")).code, 0);
  assert.equal(s.board().jobs[0].size, "XL");
  assert.equal(lead(s).size, "XL");
});

test("status set --reset size=L on a valid file exits 2 and leaves the board without a size", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": '{"stage":"spec"}' });
  assert.equal((await set(s, "lead", "--reset", "size=L")).code, 2);
  assert.equal(s.board().jobs[0].size, undefined);
  writeFiles(s.jobDir, { "status/lead.json": "{bad" });
  assert.equal((await set(s, "lead", "size=L")).code, 3);
  assert.equal(s.board().jobs[0].size, undefined);
});

test("status set on a symlinked lead.json exits 3 and leaves the target unchanged", async () => {
  const s = await startedJob();
  const target = join(s.repo, "target.json");
  writeFiles(s.repo, { "target.json": '{"stage":"plan"}' });
  symlinkSync(target, leadFile(s));
  assert.equal((await set(s, "lead", "stage=build")).code, 3);
  assert.equal(readFileSync(target, "utf8"), '{"stage":"plan"}');
  assert.equal((await set(s, "lead", "--reset", "stage=build")).code, 0);
  assert.equal(readFileSync(target, "utf8"), '{"stage":"plan"}');
  assert.equal(lead(s).stage, "build");
});

test("two parallel status set calls keep both fields", async () => {
  const s = await startedJob();
  const [a, b] = await Promise.all([set(s, "lead", "doing=a"), set(s, "lead", "next=b")]);
  assert.deepEqual([a.code, b.code], [0, 0], [...a.c.errors, ...b.c.errors].join("\n"));
  assert.deepEqual([lead(s).doing, lead(s).next], ["a", "b"]);
});

test("a second --reset replaces the older .broken", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": "{first" });
  assert.equal((await set(s, "lead", "--reset", "stage=plan")).code, 0);
  writeFiles(s.jobDir, { "status/lead.json": "{second" });
  assert.equal((await set(s, "lead", "--reset", "stage=build")).code, 0);
  assert.equal(readFileSync(leadFile(s) + ".broken", "utf8"), "{second");
  assert.equal(lead(s).stage, "build");
});
