import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { validateConfig } from "../src/config.js";
import { writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

const CORE = { core: { paths: ["src/**"], test: "true" } };

/** Job 001 with `mine`, job 002 (started) with `theirs` as plan task lines; `hotspots`: instead of the defaults. */
async function twoJobs(/** @type {string} */ mine, /** @type {string} */ theirs, stage = "build", /** @type {string[]|undefined} */ hotspots = undefined) {
  const s = await startedJob({ plan: `## Tasks\n${mine}\n`, ...(hotspots ? { config: { version: 1, hotspots, components: CORE } } : {}) });
  await main(["job", "new", "import"], s.ctx());
  await main(["job", "start", "002-import"], s.ctx());
  writeFiles(join(s.repo, "factory/jobs/002-import"), { "plan.md": `## Tasks\n${theirs}\n` });
  const b = s.board();
  b.jobs[1].stage = stage;
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  const code = await main(["overlap", "001-export", "--json"], c);
  return { code, r: lastJson(c) };
}

test("no shared files: nothing to wait for", async () => {
  const { code, r } = await twoJobs("- t1-a | core | after: - | src/a.ts", "- t1-b | core | after: - | src/b.ts");
  assert.equal(code, 0);
  assert.deepEqual(r, { wait: null, files: [], ignored: [] });
});

test("a shared ordinary file is ignored: git merges it", async () => {
  const { r } = await twoJobs("- t1-a | core | after: - | src/a.ts, src/util.ts", "- t1-b | core | after: - | src/util.ts");
  assert.deepEqual(r, { wait: null, files: [], ignored: ["src/util.ts"] });
});

const line = (/** @type {string} */ id, /** @type {string} */ files) => `- ${id} | core | after: - | ${files}`;

test("a shared hotspot means waiting for that job", async () => {
  const { r } = await twoJobs(line("t1-a", "src/types.ts"), line("t1-b", "src/types.ts"));
  assert.deepEqual(r, { wait: "002-import", files: ["src/types.ts"], ignored: [] });
});

test("a contract file blocks only when both jobs change it in their contract task", async () => {
  const x = "src/api/x.ts";
  const one = await twoJobs(line("t1-a", x), line("t1-contract", "src/api/*"));
  assert.deepEqual(one.r, { wait: null, files: [], ignored: [x] });
  const mine = await twoJobs(line("t1-contract", x), line("t1-b", "src/api/*"));
  assert.deepEqual(mine.r, { wait: null, files: [], ignored: [x] });
  const both = await twoJobs(line("t1-contract", x), line("t1-contract", "src/api/*"));
  assert.deepEqual(both.r, { wait: "002-import", files: [x], ignored: [] });
  // Also in a normal task of the same job: named once, as a reason to wait.
  const twice = await twoJobs(`${line("t1-contract", x)}\n${line("t2-a", x)}`, line("t1-contract", x));
  assert.deepEqual(twice.r, { wait: "002-import", files: [x], ignored: [] });
});

test("a manifest blocks only when the project lists it as a hotspot", async () => {
  const [a, b] = [line("t1-a", "Cargo.toml"), line("t1-b", "Cargo.toml")];
  assert.deepEqual((await twoJobs(a, b)).r, { wait: null, files: [], ignored: ["Cargo.toml"] });
  assert.equal((await twoJobs(a, b, "build", ["Cargo.toml"])).r.wait, "002-import");
});

test("two jobs that name a migration in the same folder wait, whatever the names and the hotspots", async () => {
  const [a, b] = [line("t1-a", "db/migrations/0017_a.sql"), line("t1-b", "db/migrations/0017_b.sql")];
  for (const hotspots of [undefined, []])
    assert.deepEqual((await twoJobs(a, b, "build", hotspots)).r, { wait: "002-import", files: ["db/migrations/**"], ignored: [] });
  const same = await twoJobs(a, a, "build", []);
  assert.deepEqual(same.r, { wait: "002-import", files: ["db/migrations/**"], ignored: [] });
  const nested = await twoJobs(line("t1-a", "prisma/migrations/2026_a/m.sql"), line("t1-b", "prisma/migrations/2026_b/m.sql"));
  assert.equal(nested.r.wait, "002-import");
  for (const folder of ["db/migrations", "db/migrations/"])
    assert.equal((await twoJobs(line("t1-a", folder), line("t1-b", "db/migrations/2.sql"))).r.wait, "002-import", folder);
  const other = await twoJobs(line("t1-a", "a/migrations/1.sql"), line("t1-b", "b/migrations/1.sql"));
  assert.equal(other.r.wait, null);
  // A folder glob above migrations/ hides the migration: the full check before the merge is the net.
  const hidden = await twoJobs(line("t1-a", "crates/db/**"), line("t1-b", "crates/db/migrations/0017_b.sql"), "build", []);
  assert.equal(hidden.r.wait, null);
});

test("a job that waits for the human or is queued is never waited for", async () => {
  for (const stage of ["needs-human", "queued", "merged"]) {
    const { r } = await twoJobs("- t1-a | core | after: - | src/types.ts", "- t1-b | core | after: - | src/types.ts", stage);
    assert.equal(r.wait, null, stage);
  }
});

test("hotspots must be an array of globs", () => {
  assert.throws(() => validateConfig({ version: 1, hotspots: "x" }), /hotspots: must be an array of globs/);
  assert.ok(validateConfig({ version: 1 }).hotspots.includes("**/migrations/**"));
});

test("two jobs at plan ready sharing a hotspot don't wait for each other: only a job that got go blocks", async () => {
  const { r } = await twoJobs("- t1-a | core | after: - | src/types.ts", "- t1-b | core | after: - | src/types.ts", "spec");
  assert.equal(r.wait, null);
  const waiting = await twoJobs("- t1-a | core | after: - | src/types.ts", "- t1-b | core | after: - | src/types.ts", "plan");
  assert.equal(waiting.r.wait, "002-import");
});
