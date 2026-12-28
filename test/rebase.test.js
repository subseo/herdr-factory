import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

test("main did not move: changed false", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "job\n" });
  const c = s.ctx();
  assert.equal(await main(["job", "rebase", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).changed, false);
});

for (const [stage, check] of [["build", "factory check 001-export"], ["review", "factory check 001-export"],
  ["merge-queue", "factory check 001-export --full"], ["merging", "factory check 001-export --full"]])
  test(`stage ${stage}: job rebase names ${check}, whether main moved or not`, async () => {
    const s = await startedJob();
    const file = join(s.repo, "factory/board.json");
    const board = s.board();
    board.jobs[0].stage = stage;
    writeFileSync(file, JSON.stringify(board, null, 2));
    commit(s.jobWt, { "src/types.ts": "job\n" });
    const rebase = async () => {
      const c = s.ctx();
      assert.equal(await main(["job", "rebase", "001-export"], c), 0, c.errors.join("\n"));
      return c.output.at(-1);
    };
    assert.equal(await rebase(), `001-export already has main: run ${check} (green steps are reused)`);
    writeFiles(s.repo, { "other.md": "main\n" });
    git(s.repo, "add", "other.md");
    git(s.repo, "commit", "-q", "-m", "main moves");
    assert.equal(await rebase(), `main merged into 001-export: run ${check}`);
  });

test("main moved: rebased, changed true", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "job\n" });
  commit(s.repo, { "other.md": "main\n" });
  const c = s.ctx();
  assert.equal(await main(["job", "rebase", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).changed, true);
  assert.ok(existsSync(join(s.jobWt, "other.md")));
});

test("a tag named like main is not merged: job rebase brings in the main branch", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "job\n" });
  commit(s.repo, { "other.md": "main\n" });
  // An agent's commit off main, tagged `main`: the short name would resolve to it.
  git(s.repo, "checkout", "-q", "-b", "side");
  commit(s.repo, { "planted.md": "x\n" });
  git(s.repo, "tag", "main", "HEAD");
  git(s.repo, "checkout", "-q", "main");
  assert.equal(await main(["job", "rebase", "001-export", "--json"], s.ctx()), 0);
  assert.ok(existsSync(join(s.jobWt, "other.md")));
  assert.ok(!existsSync(join(s.jobWt, "planted.md")));
  assert.equal(git(s.jobWt, "log", "-1", "--format=%s"), "Merge branch 'main'");
});

test("a conflict: exit 3 with the files, the rebase is aborted", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "job\n" });
  commit(s.repo, { "src/types.ts": "main\n" });
  const before = git(s.jobWt, "rev-parse", "HEAD");
  const c = s.ctx();
  assert.equal(await main(["job", "rebase", "001-export", "--json"], c), 3);
  assert.deepEqual(lastJson(c).conflicts, ["src/types.ts"]);
  assert.equal(git(s.jobWt, "rev-parse", "HEAD"), before);
  assert.equal(git(s.jobWt, "status", "--porcelain"), "");
});

test("after main moved, merged task branches stay merged and the next task merges without false foreign files", async () => {
  const s = await startedJob({ plan: "## Tasks\n- t1-contract | core | after: - | src/types.ts\n- t2-api | core | after: - | src/api/*\n" });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  await main(["task", "start", "001-export", "t2-api"], s.ctx());
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" });
  assert.equal(await main(["task", "merge", "001-export", "t1-contract"], s.ctx()), 0);
  commit(s.repo, { "other.md": "main\n" });
  assert.equal(await main(["job", "rebase", "001-export"], s.ctx()), 0);
  git(s.jobWt, "merge-base", "--is-ancestor", "factory/001-export-t1-contract", "HEAD");
  commit(s.taskWt("t2-api"), { "src/api/a.ts": "x" });
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t2-api", "--json"], c), 0, c.errors.join(""));
});

test("a task that merged main to resolve a conflict is not blamed for main's files", async () => {
  const s = await startedJob();
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  commit(s.repo, { "other.md": "main\n" });
  git(s.taskWt("t1-contract"), "merge", "-q", "--no-edit", "main");
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" });
  const c = s.ctx();
  assert.equal(await main(["task", "merge", "001-export", "t1-contract", "--json"], c), 0, c.errors.join(""));
});

test("AC8 job rebase leaves a merge that is still open alone", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "job\n" });
  commit(s.repo, { "src/types.ts": "main\n" });
  assert.throws(() => git(s.jobWt, "merge", "main"));
  writeFiles(s.jobWt, { "src/types.ts": "half solved\n" });
  const open = git(s.jobWt, "rev-parse", "MERGE_HEAD");
  const c = s.ctx();
  assert.equal(await main(["job", "rebase", "001-export"], c), 3);
  assert.deepEqual(c.errors, [`a git merge is still open in ${s.jobWt}: finish it (git commit) or drop it (git merge --abort), then run this again`]);
  assert.equal(git(s.jobWt, "rev-parse", "MERGE_HEAD"), open);
  assert.equal(readFileSync(join(s.jobWt, "src/types.ts"), "utf8"), "half solved\n");
});
