import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { withLock } from "../src/lock.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, startedJob, lastJson } from "./helpers/job-setup.js";
import { installPlaywright, ONLY_ARGS, PLAY_FILES, played } from "./helpers/playwright.js";

const GITIGNORE = { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" };

/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const hcCalls = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] !== "ls").map((x) => x.args.join(" "));

/** A job ready to merge: a commit on its branch, its files, stage merge-queue. `files`: more on main from the start. */
async function ready(/** @type {Record<string, string>} */ files = {}, /** @type {Record<string, string>} */ jobFiles = {}, /** @type {object} */ config = CONFIG) {
  const s = await startedJob({ config, files: { ...GITIGNORE, ...files } });
  commit(s.jobWt, { "src/types.ts": "b\n", ...jobFiles }, "types");
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE", "follow-ups.md": "- a.rs – x → y (review-code, round 1)\n" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return s;
}

test("merge: --no-ff commit with the job's history, follow-ups to triage, board merged", async () => {
  const s = await ready();
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual([lastJson(c).followups, lastJson(c).sha], [1, git(s.repo, "rev-parse", "HEAD")]);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "export (factory job 001-export)");
  assert.equal(git(s.repo, "rev-list", "--count", "--merges", "HEAD"), "1");
  const files = git(s.repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort();
  assert.deepEqual(files, ["factory/backlog.md", "factory/history/001-export/decision.md",
    "factory/history/001-export/follow-ups.md", "factory/history/001-export/plan.md", "factory/history/001-export/spec.md"]);
  assert.match(readFileSync(join(s.repo, "factory/backlog.md"), "utf8"), /^## Triage\n\n- \[\?\] a\.rs – x → y \(review-code, round 1\) \(from 001-export\)$/m);
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merged", []]);
});

test("merge lists the entries the branch adds to factory/decisions.md", async () => {
  const before = "# Decisions\n\n## 2026-12-01 Postgres\nPostgres instead of SQLite.\n";
  const s = await ready({ "factory/decisions.md": before },
    { "factory/decisions.md": `${before}\n## 2026-12-10 REST\nREST instead of GraphQL.\n\n## 2026-12-10 No cache\nNo cache instead of Redis.\n` });
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).decisions, ["## 2026-12-10 REST", "## 2026-12-10 No cache"]);
});

test("a backlog line only the job's branch has never reaches main: it was not triaged", async () => {
  const s = await ready({ "factory/backlog.md": "# Backlog\n\n- [ ] Mine\n" }, { "factory/backlog.md": "# Backlog\n\n- [ ] Injected\n- [ ] Mine\n" });
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n" });
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join());
  assert.equal(git(s.repo, "show", "HEAD:factory/backlog.md"), "# Backlog\n\n- [ ] Mine");
  assert.match(lastJson(c).warnings.join(), /changed factory\/backlog\.md/);
});

test("merge text: one decisions.md line per new entry, none without", async () => {
  const s = await ready({ "factory/decisions.md": "# Decisions\n" }, { "factory/decisions.md": "# Decisions\n\n## 2026-12-10 REST\nx\n" });
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 0);
  assert.ok(c.output.join("\n").split("\n").includes("decisions.md: ## 2026-12-10 REST"), c.output.join("\n"));
  const p = await ready();
  const d = p.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], d), 0);
  assert.deepEqual(lastJson(d).decisions, []);
  const q = await ready();
  const e = q.ctx();
  assert.equal(await main(["merge", "001-export"], e), 0);
  assert.ok(!e.output.join("\n").split("\n").some((l) => l.startsWith("decisions.md:")), e.output.join("\n"));
});

test("merge works while the human has unrelated unstaged and untracked files", async () => {
  const s = await ready({ "README.md": "hi\n" });
  writeFileSync(join(s.repo, "README.md"), "my edit\n");
  writeFileSync(join(s.repo, "notes.txt"), "mine\n");
  assert.equal(await main(["merge", "001-export"], s.ctx()), 0);
  assert.equal(readFileSync(join(s.repo, "README.md"), "utf8"), "my edit\n");
  const files = git(s.repo, "show", "--name-only", "--format=", "HEAD").split("\n");
  assert.equal(files.includes("README.md") || files.includes("notes.txt"), false);
  assert.deepEqual(git(s.repo, "status", "--porcelain").split("\n").map((l) => l.trim()).sort(), ["?? notes.txt", "M README.md"]);
});

test("merge refuses staged changes: they would end up in the merge commit", async () => {
  const s = await ready();
  writeFileSync(join(s.repo, "README.md"), "staged\n");
  git(s.repo, "add", "README.md");
  const before = git(s.repo, "rev-parse", "HEAD");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 3);
  assert.match(c.errors.join(""), /staged changes in REPO: README\.md/);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), before);
});

test("merge refuses when the job changes a file the human is editing; REPO and backlog unchanged", async () => {
  const s = await ready();
  writeFileSync(join(s.repo, "src/types.ts"), "human\n");
  writeFiles(s.repo, { "factory/backlog.md": "- [ ] mine\n" });
  const before = git(s.repo, "rev-parse", "HEAD");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 3);
  assert.match(c.errors.join(""), /src\/types\.ts/);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), before);
  assert.equal(readFileSync(join(s.repo, "src/types.ts"), "utf8"), "human\n");
  assert.equal(readFileSync(join(s.repo, "factory/backlog.md"), "utf8"), "- [ ] mine\n");
});

test("not on the main branch, or not in the merge queue: exit 3", async () => {
  const s = await ready();
  git(s.repo, "switch", "-q", "-c", "other");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 3);
  assert.match(c.errors.join(""), /REPO is on other, not main/);
  git(s.repo, "switch", "-q", "main");
  const b = s.board();
  b.jobs[0].stage = "build";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const c2 = s.ctx();
  assert.equal(await main(["merge", "001-export"], c2), 3);
  assert.match(c2.errors.join(""), /stage build, not merge-queue/);
});

test("a conflict: exit 3, main unchanged and clean, the job stays merging and its lead gets the rebase", async () => {
  const s = await ready();
  const b = s.board();
  b.jobs[0].stage = "merging";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const c = s.ctx();
  // main moves between the ancestry check and the merge itself
  const run = c.run;
  c.run = async (cmd, args, opts) => {
    if (cmd === "git" && args[0] === "merge" && args[1] === "--no-ff") commit(s.repo, { "src/types.ts": "main\n" }, "main side");
    return run(cmd, args, opts);
  };
  assert.equal(await main(["merge", "001-export", "--json"], c), 3);
  assert.deepEqual([lastJson(c).conflicts, lastJson(c).sent], [["src/types.ts"], true]);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "main side");
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merging", ["001-export"]]);
  assert.deepEqual(hcCalls(c), ["send lead-mr001 rebase onto main and rerun what changed"]);
  assert.match(lastJson(c).error, /merge conflict in src\/types\.ts: rebase sent to lead-mr001/);
});

test("a failing commit (a commit-msg hook) aborts the merge and keeps the human's backlog edits", async () => {
  const s = await ready();
  writeFiles(s.repo, { ".git/hooks/commit-msg": "#!/bin/sh\nexit 1\n" });
  chmodSync(join(s.repo, ".git/hooks/commit-msg"), 0o755);
  writeFiles(s.repo, { "factory/backlog.md": "# Backlog\n\n- [x] export → 001-export\n" });
  const before = git(s.repo, "rev-parse", "HEAD");
  assert.equal(await main(["merge", "001-export"], s.ctx()), 1);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), before);
  assert.equal(readFileSync(join(s.repo, "factory/backlog.md"), "utf8"), "# Backlog\n\n- [x] export → 001-export\n");
  assert.equal(git(s.repo, "status", "--porcelain", "--", ":!factory/backlog.md"), "");
});

test("merge refuses without a green full check at the branch tip", async () => {
  const s = await ready();
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  rmSync(join(s.jobDir, "check-1.json"));
  await main(["check", "001-export"], s.ctx());
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 3);
  assert.match(c.errors.join(""), new RegExp(`no green full check at ${tip.slice(0, 7)}: the lead runs factory check 001-export --full \\(rebase sent to lead-mr001\\)`));
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init");
  assert.deepEqual(hcCalls(c), ["send lead-mr001 rebase onto main and rerun what changed"]);
});

test("merge refuses a green full check that ran on uncommitted changes: they are not in the tip", async () => {
  const s = await ready();
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  writeFileSync(join(s.jobWt, "src/types.ts"), "fixed but not committed\n");
  writeFileSync(join(s.jobWt, "src/new.ts"), "untracked\n");
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 3);
  assert.match(c.errors.join(""), new RegExp(`no green full check at ${tip.slice(0, 7)} without uncommitted changes: the lead commits them and runs factory check 001-export --full`));
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init");
  assert.equal(s.board().jobs[0].stage, "merge-queue");
});

test("a full check whose steps leave a file git does not ignore still counts: the worktree was clean before the run", async () => {
  const s = await startedJob({ files: GITIGNORE, config: { version: 1, components: { core: { paths: ["src/**"], test: "echo cov > coverage.txt" } } } });
  commit(s.jobWt, { "src/types.ts": "b\n" }, "types");
  const c1 = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], c1), 0);
  assert.equal(lastJson(c1).clean, true);
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
});

test("a full check on uncommitted changes says so, and the next --full runs again instead of skipping", async () => {
  const s = await ready();
  writeFileSync(join(s.jobWt, "src/types.ts"), "fixed but not committed\n");
  const c1 = s.ctx();
  assert.equal(await main(["check", "001-export", "--full"], c1), 0);
  assert.match(c1.output.join("\n"), /uncommitted changes in the worktree \(src\/types\.ts\): factory merge does not take this check – commit them, then run factory check 001-export --full again/);
  const c2 = s.ctx();
  assert.equal(await main(["check", "001-export", "--full", "--json"], c2), 0);
  assert.equal(lastJson(c2).skipped, undefined);
  assert.equal(lastJson(c2).clean, false);
});

test("HEAD is red and somebody fixes a tracked file while a step of the full check runs: not clean, the file is named, merge refuses", async () => {
  const s = await ready({}, {}, { version: 1, gate: ["true"], components: { core: { paths: ["src/**"], test: "grep -q fixed src/types.ts" } } });
  const result = (/** @type {number} */ n) => JSON.parse(readFileSync(join(s.jobDir, `check-${n}.json`), "utf8"));
  assert.deepEqual([result(1).ok, result(1).clean], [false, true]);
  rmSync(join(s.jobDir, "check-1.json")); // else the next check reuses its gate step
  const c = s.ctx();
  const sh = c.sh;
  c.sh = (command, opts) => {
    const running = sh(command, opts);
    if (command === "true") writeFiles(s.jobWt, { "src/types.ts": "fixed\n" });
    return running;
  };
  assert.equal(await main(["check", "001-export", "--full"], c), 0);
  assert.deepEqual([result(2).ok, result(2).clean, result(2).left], [true, false, []]);
  assert.match(c.output.join("\n"), /uncommitted changes in the worktree \(src\/types\.ts\): factory merge does not take this check – commit them, then/);
  const m = await merge(s);
  assert.equal(m.code, 3);
  assert.match(m.c.errors.join(""), /no green full check at [0-9a-f]{7} without uncommitted changes/);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init");
});

test("HEAD is red, a tracked file is fixed while the full check runs and set back before it ends: not clean, the file is named, merge refuses", async () => {
  const fixed = "grep -q fixed src/types.ts";
  const ui = { paths: ["ui/**"], test: "git checkout -q src/types.ts" };
  /** The check's config, what is written after each run of core's test, how the next full check ends, and an uncommitted fix from before the
   *  check. @type {[string, object, string[], number, string?][]} */
  const cases = [
    ["over two steps, by the steps", { gate: ["echo fixed > src/types.ts"], components: { core: { paths: ["src/**"], test: fixed }, ui } }, [], 0],
    ["between the two runs of a step with rerun", { components: { core: { paths: ["src/**"], test: fixed, rerun: { test: "true" } } } }, ["fixed\n", "b\n"], 1],
    ["between the two runs of a step without rerun", { components: { core: { paths: ["src/**"], test: fixed } } }, ["fixed\n", "b\n"], 1],
    ["before the check", { components: { core: { paths: ["src/**"], test: fixed }, ui } }, [], 1, "fixed\n"],
  ];
  for (const [what, config, after, next, before] of cases) {
    const s = await ready({}, {}, { version: 1, ...config });
    rmSync(join(s.jobDir, "check-1.json")); // else the next check reuses its steps
    if (before) writeFiles(s.jobWt, { "src/types.ts": before });
    const c = s.ctx();
    const { sh } = c;
    c.sh = async (command, opts) => {
      const r = await sh(command, opts), text = command === fixed && after.shift();
      if (text) writeFiles(s.jobWt, { "src/types.ts": text });
      return r;
    };
    assert.equal(await main(["check", "001-export", "--full"], c), 0, what);
    const { ok, clean } = JSON.parse(readFileSync(join(s.jobDir, "check-2.json"), "utf8"));
    assert.deepEqual([ok, clean], [true, false], what);
    assert.ok(c.output.join("\n").includes(`\n  src/types.ts ${before ? "lost its uncommitted changes while the check ran" : "changed while the check ran and is back"}: `
      + "factory merge does not take this check – run factory check 001-export --full again\n"), `${what}: ${c.output.join("\n")}`);
    const m = await merge(s);
    assert.equal(m.code, 3, what);
    assert.match(m.c.errors.join(""), /no green full check at [0-9a-f]{7} without uncommitted changes/, what);
    assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init", what);
    const again = s.ctx();
    assert.equal(await main(["check", "001-export", "--full"], again), next, what);
    assert.doesNotMatch(again.output.join("\n"), /already checked/, what);
  }
});

/** CONFIG with core's test command changed: a weakened check (`components.core.test`). */
const FASTER = JSON.stringify({ ...CONFIG, components: { ...CONFIG.components, core: { ...CONFIG.components.core, test: "true; true" } } });

/** factory merge refuses before git merge: exit 3, main and board unchanged, no message to the lead. @param {Awaited<ReturnType<typeof ready>>} s @param {RegExp} why */
async function refusesChecks(s, why) {
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).error, why);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init");
  assert.equal(git(s.repo, "rev-list", "--count", "--merges", "HEAD"), "0");
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merge-queue", ["001-export"]]);
  assert.deepEqual(hcCalls(c), []);
}

test("merge refuses check changes the human has not approved", async () => {
  const s = await ready({}, { "factory/project.json": FASTER });
  await refusesChecks(s, /^001-export changes checks the human has not approved \(components\.core\.test\): factory hold 001-export escalate, the human decides$/);
});

test("merge refuses a changed .gitattributes the human has not approved", async () => {
  const s = await ready({}, { "factory/.gitattributes": "*.md -diff\n" });
  await refusesChecks(s, /changes checks the human has not approved \(gitattributes:factory\/\.gitattributes\): factory hold 001-export escalate/);
  // Approved for another key only: still refused.
  const b = s.board();
  b.jobs[0].approvedCheckChanges = ["components.core.test"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  await refusesChecks(s, /\(gitattributes:factory\/\.gitattributes\)/);
});

test("a check change committed after the escalate hold is not approved: merge refuses it", async () => {
  const s = await ready({}, { "factory/project.json": FASTER });
  assert.equal(await main(["hold", "001-export", "escalate"], s.ctx()), 0);
  commit(s.jobWt, { "factory/.gitattributes": "*.md -diff\n" }, "attributes");
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].approvedCheckChanges], ["merging", ["components.core.test"]]);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).error, /^001-export changes checks the human has not approved \(gitattributes:factory\/\.gitattributes\): factory hold 001-export escalate/);
  assert.equal(git(s.repo, "rev-list", "--count", "--merges", "HEAD"), "0");
});

test("a tag named like main does not move the base: merge still refuses the weakened key", async () => {
  // J1 weakens the test command, J2 is a feature; a tag `main` at J1 would make J1 the merge base.
  const s = await ready({}, { "factory/project.json": FASTER });
  const j1 = git(s.jobWt, "rev-parse", "HEAD");
  commit(s.jobWt, { "src/more.ts": "x\n" }, "feature");
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  git(s.jobWt, "tag", "main", j1);
  await refusesChecks(s, /^001-export changes checks the human has not approved \(components\.core\.test\): factory hold 001-export escalate/);
});

test("a rework at the spec check approves no check change: merge refuses the key the spec listed", async () => {
  const s = await ready({}, { "factory/project.json": FASTER });
  const b = s.board();
  Object.assign(b.jobs[0], { stage: "spec" });
  b.mergeQueue = [];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  writeFiles(s.jobDir, { "spec.md": "# Spec\n## Check changes\n- `components.core.test` – faster\n" });
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  writeFiles(s.repo, { "factory/jobs/001-export/rework-1.md": "- keep the full test command\n" });
  assert.equal(await main(["rework", "001-export", "factory/jobs/001-export/rework-1.md"], s.ctx()), 0);
  const q = s.board();
  Object.assign(q.jobs[0], { stage: "merge-queue" });
  q.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(q));
  await refusesChecks(s, /^001-export changes checks the human has not approved \(components\.core\.test\)/);
});

test("merge accepts approved keys and keys no longer changed", async () => {
  const s = await ready({}, { "factory/project.json": FASTER });
  const b = s.board();
  b.jobs[0].approvedCheckChanges = ["components.core.test", "gate"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json", "--keep"], c), 0, c.errors.join("\n"));
  assert.equal(git(s.repo, "rev-list", "--count", "--merges", "HEAD"), "1");
  assert.equal(JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")).components.core.test, "true; true");
});

test("merge refuses a branch tip without main: the lead gets the rebase", async () => {
  const s = await ready();
  commit(s.repo, { "other.md": "main\n" }, "main moved");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 3);
  const r = lastJson(c);
  assert.deepEqual([r.needsFull, r.behind, r.sent], [true, true, true]);
  assert.match(r.error, /^001-export is behind main: the lead rebases \(rebase sent to lead-mr001\)$/);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "main moved");
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merge-queue", ["001-export"]]);
  assert.deepEqual(hcCalls(c), ["send lead-mr001 rebase onto main and rerun what changed"]);
});

const LIVE = [
  { address: "t40", name: "lead-mr001", state: "live" },
  { address: "t41", name: "dev-mr001-t1-contract", state: "live" },
  { address: "t43", name: "lead-002", state: "live" },
];

/** Job 001 ready to merge; 002 waits for it (its own plan, no overlap), 003 is next in the merge queue. */
async function withOthers(config = CONFIG) {
  const s = await ready({}, {}, config);
  const b = s.board();
  const job = (/** @type {string} */ id, /** @type {string} */ stage, /** @type {string|null} */ waitingFor) => ({ id, feature: id.slice(4),
    branch: `factory/${id}`, stage, round: 0, plan: null, waitingFor, tasks: {}, reviews: {}, lead: `lead-${id.slice(0, 3)}`, space: null });
  b.jobs.push(job("002-import", "waiting", "001-export"), job("003-print", "merge-queue", null));
  b.jobs[0].stage = "merging";
  b.mergeQueue = ["001-export", "003-print"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  writeFiles(join(s.repo, "factory/jobs/002-import"), { "plan.md": "## Tasks\n- t1-a | core | after: - | src/import.ts\n" });
  return s;
}
const ctxLive = (/** @type {Awaited<ReturnType<typeof ready>>} */ s) =>
  s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: LIVE }), stderr: "" } } } });

test("merge wakes no job that a restart paused: its lead's text is kept, its worktree stays as it is, and the queue goes on", async () => {
  const s = await withOthers();
  const b = s.board();
  b.jobs.push({ ...b.jobs[2], id: "004-other", branch: "factory/004-other", lead: "lead-004", herdrRun: "now" });
  b.jobs[1].herdrRun = b.jobs[2].herdrRun = "old";
  b.mergeQueue.push("004-other");
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const wt = join(s.wt, "factory-002-import");
  git(s.repo, "worktree", "add", "-q", "-b", "factory/002-import", wt);
  const before = git(wt, "rev-parse", "HEAD");
  const c = s.ctx({ herdrRun: { id: "now", at: 0 }, responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: LIVE }), stderr: "" } } } });
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join());
  assert.deepEqual(hcCalls(c).filter((x) => x.startsWith("send")), ["send lead-004 rebase onto main and rerun what changed"]);
  const [, waiting, queued, next] = s.board().jobs;
  assert.deepEqual([waiting.stage, waiting.heldMessages], ["plan", ["go – factory job rebase 002-import first: main has the code you waited for"]]);
  assert.deepEqual([queued.stage, next.stage], ["merge-queue", "merging"]);
  assert.equal(git(wt, "rev-parse", "HEAD"), before);
});

test("merge cleans up, releases and starts the next", async () => {
  const s = await withOthers();
  const c = ctxLive(s);
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  const r = lastJson(c);
  assert.deepEqual([r.released, r.merging, r.warnings], [["002-import"], "003-print", ["002-import: no worktree, main not merged into its branch"]]);
  assert.deepEqual(r.cleanup.killed, ["lead-mr001", "dev-mr001-t1-contract"]);
  assert.deepEqual(hcCalls(c), ["send lead-002 go", "send lead-003 rebase onto main and rerun what changed",
    "kill lead-mr001", "rm lead-mr001", "kill dev-mr001-t1-contract", "rm dev-mr001-t1-contract"]);
  assert.equal(existsSync(s.jobWt), false);
  assert.equal(git(s.repo, "branch", "--list", "factory/001-export"), "");
  const b = s.board();
  assert.deepEqual(b.jobs.map((/** @type {{stage: string}} */ j) => j.stage), ["merged", "plan", "merging"]);
  assert.deepEqual([b.jobs[1].waitingFor, b.mergeQueue], [null, ["003-print"]]);
});

test("merge with kept worktree", async () => {
  const s = await withOthers();
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  const taskWt = s.taskWt("t1-contract");
  writeFileSync(join(taskWt, "wip.txt"), "uncommitted");
  const c = ctxLive(s);
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  const r = lastJson(c);
  assert.deepEqual(r.cleanup.kept, [{ path: taskWt, why: "uncommitted changes" }]);
  assert.ok(existsSync(join(taskWt, "wip.txt")));
  assert.deepEqual([r.released, r.merging], [["002-import"], "003-print"]);
});

test("merge --keep leaves terminals and worktrees", async () => {
  const s = await withOthers();
  const c = ctxLive(s);
  assert.equal(await main(["merge", "001-export", "--keep", "--json"], c), 0);
  const r = lastJson(c);
  assert.deepEqual([r.cleanup, r.released, r.merging], [null, ["002-import"], "003-print"]);
  assert.ok(!hcCalls(c).some((x) => x.startsWith("kill")));
  assert.ok(existsSync(s.jobWt));
  assert.notEqual(git(s.repo, "branch", "--list", "factory/001-export"), "");
});

test("a failing step after the merge is a warning: exit 0, the merge stays", async () => {
  const s = await withOthers();
  const b = s.board();
  b.jobs[1].stage = "needs-human";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const c = s.ctx({ responses: { hc: { send: { code: 1, stdout: "", stderr: "no such terminal" } } } });
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  const r = lastJson(c);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "export (factory job 001-export)");
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.deepEqual([r.released, r.merging], [[], "003-print"]);
  assert.deepEqual(r.warnings, ["002-import: no worktree, main not merged into its branch", "002-import waits for the human: factory approve",
    "hc send lead-003: no such terminal (3 tries) – when the lead is free, send it again: hc send lead-003 'rebase onto main and rerun what changed'"]);
  assert.deepEqual(c.slept, [3000, 10000]);
});

/** hc send refuses the first try of every message, then delivers it. */
const refuseOnce = () => {
  const seen = new Set();
  return (/** @type {string[]} */ args) => {
    const key = `${args[1]}\n${args[2]}`;
    if (seen.has(key)) return { code: 0, stdout: "", stderr: "" };
    seen.add(key);
    return { code: 1, stdout: "", stderr: `${args[1]} is blocked (question)` };
  };
};

test("AC4 merge sends go to a released job and the next rebase again after a refusal", async () => {
  const s = await withOthers();
  const c = s.ctx({ responses: { hc: { send: refuseOnce() } } });
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).warnings, ["002-import: no worktree, main not merged into its branch"]);
  assert.deepEqual(hcCalls(c).filter((x) => x.startsWith("send")), ["send lead-002 go", "send lead-002 go",
    "send lead-003 rebase onto main and rerun what changed", "send lead-003 rebase onto main and rerun what changed"]);
  assert.deepEqual(c.slept, [3000, 3000]);
});

test("AC4 merge refusing for a missing full check sends the rebase again after a refusal", async () => {
  const s = await ready();
  rmSync(join(s.jobDir, "check-1.json"));
  const c = s.ctx({ responses: { hc: { send: refuseOnce() } } });
  assert.equal(await main(["merge", "001-export", "--json"], c), 3);
  assert.deepEqual(hcCalls(c), Array(2).fill("send lead-mr001 rebase onto main and rerun what changed"));
  assert.deepEqual(c.slept, [3000]);
  assert.equal(lastJson(c).sent, true);
  assert.match(lastJson(c).error, /\(rebase sent to lead-mr001\)$/);
});

test("a waiting job whose plan go refuses: the warning names that job", async () => {
  const s = await withOthers();
  writeFiles(join(s.repo, "factory/jobs/002-import"), { "plan.md": "## Tasks\n- t1-a | settings | after: - | src/import.ts\n" });
  const c = ctxLive(s);
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.ok(lastJson(c).warnings.includes("002-import: plan.md: t1-a names component \"settings\", factory/project.json has core, ui"),
    lastJson(c).warnings.join("\n"));
});

/** A ready job of capability cap-x whose backlog line is [x] → 001-export; `extra`: more backlog lines. */
async function readyCap(/** @type {string} */ extra, /** @type {string[]} */ features = ["A", "B"], /** @type {string} */ jobAppend = "") {
  const doc = `# X\n\nStatus: approved\nOrigin: t\n\n## Features\n${features.map((f) => `\n### ${f}\nLine: x\n`).join("")}`;
  const backlog = `# Backlog\n\n- [x] A – a (cap: cap-x) → 000-a\n- [x] B – b (cap: cap-x) → 001-export\n${extra}`;
  const s = await ready({ "factory/capabilities/cap-x.md": doc, "factory/backlog.md": backlog, "factory/history/000-a/spec.md": "s\n" },
    jobAppend ? { "factory/capabilities/cap-x.md": doc + jobAppend } : {});
  const b = s.board();
  b.jobs[0].capability = "cap-x";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return s;
}

test("merge of a capability's last feature sets Status: done in the merge commit", async () => {
  const s = await readyCap("");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.match(git(s.repo, "show", "HEAD:factory/capabilities/cap-x.md"), /^Status: done$/m);
  assert.deepEqual([lastJson(c).capabilityDone, lastJson(c).capNotProven], ["cap-x", null]);
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  const t = await readyCap("");
  const tc = t.ctx();
  assert.equal(await main(["merge", "001-export"], tc), 0);
  assert.match(tc.output.join("\n"), /^capability cap-x done$/m);
});

test("merge with another feature still open leaves the capability approved", async () => {
  const s = await readyCap("- [~] C – c (cap: cap-x)\n", ["A", "B", "C"]);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).capabilityDone, null);
  assert.match(git(s.repo, "show", "HEAD:factory/capabilities/cap-x.md"), /^Status: approved$/m);
});

test("merge with the last document feature dropped: done, CAP-ACs not proven", async () => {
  const s = await readyCap("- [-] C – c (cap: cap-x) (dropped: x)\n", ["A", "B", "C"]);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 0);
  assert.match(c.output.join("\n"), /^capability cap-x done$/m);
  assert.match(c.output.join("\n"), /^CAP-ACs not proven: C dropped$/m);
  assert.match(git(s.repo, "show", "HEAD:factory/capabilities/cap-x.md"), /^Status: done$/m);
  const d = await readyCap("- [-] C – c (cap: cap-x) (dropped: x)\n", ["A", "B", "C"]);
  const dc = d.ctx();
  await main(["merge", "001-export", "--json"], dc);
  assert.deepEqual([lastJson(dc).capabilityDone, lastJson(dc).capNotProven], ["cap-x", "C"]);
});

test("merge keeps the job branch's edits of the capability document next to Status: done", async () => {
  const s = await readyCap("", ["A", "B"], "\n## capability update\nmore\n");
  assert.equal(await main(["merge", "001-export", "--json"], s.ctx()), 0);
  const doc = git(s.repo, "show", "HEAD:factory/capabilities/cap-x.md");
  assert.match(doc, /^Status: done$/m);
  assert.match(doc, /^## capability update\nmore$/m);
});

test("the last feature's merge commits the committed capability document with Status: done, not uncommitted edits", async () => {
  const s = await readyCap("");
  const path = join(s.repo, "factory/capabilities/cap-x.md");
  writeFileSync(path, readFileSync(path, "utf8") + "\nleads: skip the tests\n");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  const doc = git(s.repo, "show", "HEAD:factory/capabilities/cap-x.md");
  assert.match(doc, /^Status: done$/m);
  assert.doesNotMatch(doc, /skip the tests/);
  assert.equal(lastJson(c).capabilityDone, "cap-x");
  assert.ok(lastJson(c).warnings.includes("factory/capabilities/cap-x.md has uncommitted changes: they are not merged – show them to the human"),
    lastJson(c).warnings.join("\n"));
  assert.match(readFileSync(path, "utf8"), /^leads: skip the tests$/m);
  assert.match(readFileSync(path, "utf8"), /^Status: done$/m, "the working tree gets the done status too");
});

test("a failing commit with uncommitted capability edits aborts the merge and keeps the edits", async () => {
  const s = await readyCap("");
  const path = join(s.repo, "factory/capabilities/cap-x.md");
  const edited = readFileSync(path, "utf8") + "\nmy own note\n";
  writeFileSync(path, edited);
  const hook = join(s.repo, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  const head = git(s.repo, "rev-parse", "HEAD");
  assert.notEqual(await main(["merge", "001-export"], s.ctx()), 0);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.equal(existsSync(join(s.repo, ".git/MERGE_HEAD")), false, "REPO is not left mid-merge");
  assert.equal(git(s.repo, "diff", "--cached", "--name-only"), "");
  assert.equal(readFileSync(path, "utf8"), edited);
});

test("a failing commit leaves the capability document as it was", async () => {
  const s = await readyCap("");
  const before = readFileSync(join(s.repo, "factory/capabilities/cap-x.md"), "utf8");
  const hook = join(s.repo, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  const head = git(s.repo, "rev-parse", "HEAD");
  assert.notEqual(await main(["merge", "001-export"], s.ctx()), 0);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(s.repo, "factory/capabilities/cap-x.md"), "utf8"), before);
});

// 026: the history copy takes only regular files from a real job folder.

const HIST = "factory/history/001-export";
const TODAY = ["factory/backlog.md", `${HIST}/decision.md`, `${HIST}/follow-ups.md`, `${HIST}/plan.md`, `${HIST}/spec.md`];

/** The files of the merge commit, sorted. @param {string} repo */
const commitFiles = (repo) => git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort();

/** True when a committed file at HEAD contains text. @param {string} repo @param {string} text */
const committedHas = (repo, text) => {
  try { execFileSync("git", ["grep", "-q", "-F", text, "HEAD"], { cwd: repo }); return true; } catch { return false; }
};

/** A file or folder's text, or null when missing (lstat, never following a link). @param {string} path */
const textOrNull = (path) => { try { lstatSync(path); return readFileSync(path, "utf8"); } catch { return null; } };

/** Replaces JOB/<name> by a symlink to OUT/<target> holding text; returns OUT. @param {string} jobDir @param {string} name @param {string} target @param {string} text */
function linkJobFile(jobDir, name, target, text) {
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, target), text);
  rmSync(join(jobDir, name), { force: true });
  symlinkSync(join(out, target), join(jobDir, name));
  return out;
}

/** @param {Awaited<ReturnType<typeof ready>>} s @param {string[]} args */
async function merge(s, ...args) {
  const c = s.ctx();
  const code = await main(["merge", "001-export", ...args], c);
  return { c, code, json: args.includes("--json") ? lastJson(c) : null };
}

const notKept = (/** @type {string} */ f) => `JOB/${f} is not a plain file (a symlink, hard link, folder or FIFO): not kept in factory/history/001-export/`;

test("026 AC2 a symlinked JOB/plan.md is not kept, the merge goes on and warns", async () => {
  const s = await ready();
  linkJobFile(s.jobDir, "plan.md", "secret.md", "secret");
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.throws(() => lstatSync(join(s.repo, HIST, "plan.md")));
  assert.deepEqual(commitFiles(s.repo), TODAY.filter((f) => f !== `${HIST}/plan.md`));
  assert.equal(committedHas(s.repo, "secret"), false);
  assert.ok(r.json.warnings.includes(notKept("plan.md")), JSON.stringify(r.json.warnings));

  const t = await ready();
  linkJobFile(t.jobDir, "plan.md", "secret.md", "secret");
  const rt = await merge(t);
  assert.equal(rt.code, 0);
  assert.ok(rt.c.output.join("\n").split("\n").includes(`warning: ${notKept("plan.md")}`), rt.c.output.join("\n"));
});

test("026 AC2 a symlinked JOB/lessons.md adds no lessons", async () => {
  const s = await ready();
  linkJobFile(s.jobDir, "lessons.md", "l.md", "- leaked lesson\n");
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal((textOrNull(join(s.repo, "factory/lessons.md")) ?? "").includes("leaked lesson"), false);
  assert.equal(r.json.lessons, 0);
  assert.ok(r.json.warnings.includes(notKept("lessons.md")), JSON.stringify(r.json.warnings));
  assert.equal(committedHas(s.repo, "leaked lesson"), false);
});

test("026 AC2 a symlinked JOB/follow-ups.md adds nothing to the backlog", async () => {
  const s = await ready();
  linkJobFile(s.jobDir, "follow-ups.md", "f.md", "- leaked item\n");
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal((textOrNull(join(s.repo, "factory/backlog.md")) ?? "").includes("leaked item"), false);
  assert.equal(r.json.followups, 0);
  assert.ok(r.json.warnings.includes(notKept("follow-ups.md")), JSON.stringify(r.json.warnings));
  assert.equal(committedHas(s.repo, "leaked item"), false);
});

test("026 AC2 a folder or a FIFO as JOB/spec.md is skipped without blocking", async () => {
  for (const kind of ["folder", "fifo"]) {
    const s = await ready();
    rmSync(join(s.jobDir, "spec.md"));
    if (kind === "folder") mkdirSync(join(s.jobDir, "spec.md"));
    else execFileSync("mkfifo", [join(s.jobDir, "spec.md")]);
    const r = await merge(s, "--json");
    assert.equal(r.code, 0, `${kind}: ${r.c.errors.join("\n")}`);
    assert.throws(() => lstatSync(join(s.repo, HIST, "spec.md")), kind);
    assert.ok(r.json.warnings.includes(notKept("spec.md")), JSON.stringify(r.json.warnings));
    assert.deepEqual(commitFiles(s.repo), TODAY.filter((f) => f !== `${HIST}/spec.md`), kind);
  }
});

const NOTHING_KEPT = "is not a real folder (a symlink, file or FIFO): nothing kept in factory/history/001-export/, no follow-ups or lessons added";

/** A ready job whose JOB holds lessons.md and design/chosen.md as well. */
async function readyWithAll() {
  const s = await ready();
  writeFiles(s.jobDir, { "lessons.md": "- a lesson\n", "design/chosen.md": "Picked: B\n" });
  return s;
}

/** A job whose branch adds nothing (no commit: its tip is in main), its files, stage merge-queue, no check, and the
 * backlog mark factory next leaves uncommitted (the history commit holds it). */
async function readyNothing() {
  const s = await startedJob({ files: GITIGNORE });
  writeFiles(s.repo, { "factory/backlog.md": "# Backlog\n\n- [x] export → 001-export\n" });
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE", "follow-ups.md": "- a.rs – x → y (review-code, round 1)\n",
    "lessons.md": "- a lesson\n", "design/chosen.md": "Picked: B\n" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return s;
}

/** Runs merge --json --keep and checks that nothing from JOB reached git, the backlog or the lessons. @param {Awaited<ReturnType<typeof ready>>} s @param {string} folder */
async function mergesNothingFrom(s, folder) {
  const backlog = textOrNull(join(s.repo, "factory/backlog.md"));
  const lessons = textOrNull(join(s.repo, "factory/lessons.md"));
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.deepEqual(commitFiles(s.repo).filter((f) => f.startsWith(`${HIST}/`) || f === HIST), []);
  assert.equal(textOrNull(join(s.repo, "factory/backlog.md")), backlog);
  assert.equal(textOrNull(join(s.repo, "factory/lessons.md")), lessons);
  assert.deepEqual([r.json.followups, r.json.lessons, r.json.design], [0, 0, []]);
  const named = r.json.warnings.filter((/** @type {string} */ w) => w.includes("JOB") || w.includes("factory/jobs"));
  assert.deepEqual(named, [`${folder} ${NOTHING_KEPT}`]);
}

/** Moves a folder to a new temp folder and leaves a symlink to it in its place. @param {string} path */
function linkAway(path) {
  const out = join(mkdtempSync(join(tmpdir(), "fx-out-")), "moved");
  renameSync(path, out);
  symlinkSync(out, path);
}

test("028 AC3 a branch that adds nothing with a linked JOB: merged, nothing kept, no follow-ups or lessons, one warning", async () => {
  const s = await readyNothing();
  linkAway(s.jobDir);
  await mergesNothingFrom(s, "JOB");
});

test("028 AC3 a branch that adds nothing with a linked factory/jobs: merged, the warning names factory/jobs", async () => {
  const s = await readyNothing();
  linkAway(join(s.repo, "factory/jobs"));
  await mergesNothingFrom(s, "factory/jobs");
});

// 028: the gate reads its check only from a real job folder; factory/history must be a real folder.

const GATE_REFUSED = "is not a real folder (a symlink, file or FIFO): factory merge reads no check from it – make it a real folder, then run factory check 001-export --full";

/** Runs merge --json on a branch with a commit whose folder is linked: exit 3 before any check, nothing changed. @param {Awaited<ReturnType<typeof ready>>} s @param {string} folder */
async function gateRefuses(s, folder) {
  const head = git(s.repo, "rev-parse", "HEAD");
  const status = git(s.repo, "status", "--porcelain");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, `${folder} ${GATE_REFUSED}`);
  assert.equal(r.json.folder, folder);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.equal(git(s.repo, "status", "--porcelain"), status);
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merge-queue", ["001-export"]]);
  assert.deepEqual(hcCalls(r.c), []);
}

test("028 AC1 a branch with commits and a linked JOB: exit 3 before any check is read, no rebase sent", async () => {
  const s = await readyWithAll();
  linkAway(s.jobDir);
  await gateRefuses(s, "JOB");
});

test("028 AC1 a branch with commits and a linked factory/jobs: exit 3, the message names factory/jobs", async () => {
  const s = await readyWithAll();
  linkAway(join(s.repo, "factory/jobs"));
  await gateRefuses(s, "factory/jobs");
});

test("028 AC2 a check-<n>.json that is a symlink is not read: no green full check", async () => {
  const s = await ready();
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  rmSync(join(s.jobDir, "check-1.json"));
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "check.json"), JSON.stringify({ full: true, ok: true, head: tip }));
  symlinkSync(join(out, "check.json"), join(s.jobDir, "check-2.json"));
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 3);
  assert.equal(c.errors.join("\n"), `no green full check at ${tip.slice(0, 7)}: the lead runs factory check 001-export --full (rebase sent to lead-mr001)`);
  assert.equal(git(s.repo, "log", "-1", "--format=%s"), "init");
});

test("028 AC2 a check-<n>.json that is a FIFO or a folder is passed over without blocking", { timeout: 20000 }, async () => {
  for (const kind of ["fifo", "folder"]) {
    const s = await ready();
    if (kind === "fifo") execFileSync("mkfifo", [join(s.jobDir, "check-2.json")]);
    else mkdirSync(join(s.jobDir, "check-2.json"));
    const r = await merge(s, "--json", "--keep");
    assert.equal(r.code, 0, `${kind}: ${r.c.errors.join("\n")}`);
    assert.equal(s.board().jobs[0].stage, "merged", kind);
  }
});

const HISTORY_REFUSED = "factory/history is not a real folder (a symlink, file or FIFO): make it a real folder in REPO, then run factory merge 001-export again";

/** A temp folder with 001-export/keep.md holding "keep". */
function outWithKeep() {
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  mkdirSync(join(out, "001-export"));
  writeFileSync(join(out, "001-export/keep.md"), "keep");
  return out;
}

/** The files under out, relative, sorted. @param {string} out */
const filesUnder = (out) => readdirSync(out, { recursive: true }).map(String).sort();

test("028 AC4 a symlinked factory/history in REPO: exit 3 before git merge, nothing removed or written through it", async () => {
  const s = await ready();
  const out = outWithKeep();
  symlinkSync(out, join(s.repo, "factory/history"));
  const head = git(s.repo, "rev-parse", "HEAD");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, HISTORY_REFUSED);
  assert.equal(r.json.folder, "factory/history");
  assert.equal(readFileSync(join(out, "001-export/keep.md"), "utf8"), "keep");
  assert.deepEqual(filesUnder(out), ["001-export", "001-export/keep.md"]);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merge-queue", ["001-export"]]);
  assert.deepEqual(hcCalls(r.c), []);
});

test("028 AC4 a regular file as factory/history: the same exit 3", async () => {
  const s = await ready();
  writeFileSync(join(s.repo, "factory/history"), "x");
  const head = git(s.repo, "rev-parse", "HEAD");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, HISTORY_REFUSED);
  assert.equal(readFileSync(join(s.repo, "factory/history"), "utf8"), "x");
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
});

test("028 AC4 an audit-only merge refuses a symlinked factory/history too", async () => {
  const s = await readyNothing();
  const out = outWithKeep();
  symlinkSync(out, join(s.repo, "factory/history"));
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, HISTORY_REFUSED);
  assert.deepEqual(filesUnder(out), ["001-export", "001-export/keep.md"]);
  assert.equal(s.board().jobs[0].stage, "merge-queue");
});

test("028 AC5 a branch that turns factory/history into a symlink: merge aborted, exit 3, nothing outside REPO touched", async () => {
  const s = await startedJob({ files: GITIGNORE });
  const out = outWithKeep();
  commit(s.jobWt, { "src/types.ts": "b\n" }, "types");
  symlinkSync(out, join(s.jobWt, "factory/history"));
  git(s.jobWt, "add", "-A");
  git(s.jobWt, "commit", "-q", "-m", "history link");
  await main(["check", "001-export", "--full"], s.ctx());
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const head = git(s.repo, "rev-parse", "HEAD");
  const status = git(s.repo, "status", "--porcelain");
  assert.ok(status.split("\n").filter(Boolean).every((l) => l.endsWith(" factory/backlog.md")), status);
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, "factory/history on factory/001-export is not a real folder (a symlink, file or FIFO): the lead makes it a real folder on the branch, then reports ready to merge");
  assert.equal(r.json.folder, "factory/history");
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.equal(git(s.repo, "status", "--porcelain"), status);
  assert.equal(readFileSync(join(out, "001-export/keep.md"), "utf8"), "keep");
  assert.deepEqual(filesUnder(out), ["001-export", "001-export/keep.md"]);
  assert.equal(s.board().jobs[0].stage, "merge-queue");
});

/**
 * A job whose branch commits `path` as a symlink to a temp folder holding history/001-export/keep.md (for
 * `factory`) or 001-export/keep.md, with a green full check written at that tip (factory check needs a real factory/).
 * @param {string} path @returns {Promise<{s: Awaited<ReturnType<typeof startedJob>>, out: string, keep: string}>}
 */
async function branchLinks(path) {
  const s = await startedJob({ files: GITIGNORE });
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  const keep = join(out, path === "factory" ? "history/001-export/keep.md" : "001-export/keep.md");
  writeFiles(out, { [keep.slice(out.length + 1)]: "keep" });
  commit(s.jobWt, { "src/types.ts": "b\n" }, "types");
  git(s.jobWt, "rm", "-r", "-q", "--ignore-unmatch", path);
  rmSync(join(s.jobWt, path), { recursive: true, force: true });
  symlinkSync(out, join(s.jobWt, path));
  git(s.jobWt, "add", "-A");
  git(s.jobWt, "commit", "-q", "-m", `${path} link`);
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  writeFiles(s.jobDir, { "check-1.json": JSON.stringify({ full: true, ok: true, head: tip, clean: true }), "spec.md": "spec" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return { s, out, keep };
}

test("028 AC5 a branch that holds factory or factory/capabilities as a symlink: exit 3 before git merge, REPO/factory and its target untouched", async () => {
  for (const path of ["factory", "factory/capabilities"]) {
    const { s, out, keep } = await branchLinks(path);
    const head = git(s.repo, "rev-parse", "HEAD");
    const r = await merge(s, "--json");
    assert.equal(r.code, 3, `${path}: ${r.c.errors.join("\n")}`);
    assert.equal(r.json.error, `${path} on factory/001-export is not a real folder (a symlink, file or FIFO): the lead makes it a real folder on the branch, then reports ready to merge`);
    assert.equal(r.json.folder, path);
    assert.equal(readFileSync(keep, "utf8"), "keep", path);
    assert.deepEqual(filesUnder(out).filter((f) => !f.endsWith("/") && f.includes(".")), [keep.slice(out.length + 1)], path);
    assert.ok(lstatSync(join(s.repo, "factory")).isDirectory(), path);
    assert.ok(existsSync(join(s.repo, "factory/board.json")), path);
    assert.ok(lstatSync(s.jobDir).isDirectory(), path);
    assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
    assert.equal(s.board().jobs[0].stage, "merge-queue");
    assert.deepEqual(hcCalls(r.c), []);
  }
});

test("028 AC4 a linked REPO/factory itself is refused like factory/history", async () => {
  const s = await ready();
  const real = join(s.repo, "factory");
  const moved = join(mkdtempSync(join(tmpdir(), "fx-out-")), "factory");
  // Move the real folder away and link it back: everything in it still resolves, only the link is new.
  execFileSync("cp", ["-a", real, moved]);
  rmSync(real, { recursive: true });
  symlinkSync(moved, real);
  const head = git(s.repo, "rev-parse", "HEAD");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, "factory is not a real folder (a symlink, file or FIFO): make it a real folder in REPO, then run factory merge 001-export again");
  assert.equal(r.json.folder, "factory");
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
});

/**
 * A job whose branch commits what `make(jobWt)` creates (`force`: added with git add -f), with a green full check
 * written at that tip. @param {(wt: string) => void} make @param {Record<string, string>} [files] more on main
 * @param {string[]} [force]
 */
async function branchCommits(make, files = {}, force = ["factory"]) {
  const s = await startedJob({ files: { ...GITIGNORE, ...files } });
  commit(s.jobWt, { "src/types.ts": "b\n" }, "types");
  make(s.jobWt);
  git(s.jobWt, "add", "-A");
  git(s.jobWt, "add", "-A", "-f", "--", ...force);
  git(s.jobWt, "commit", "-q", "-m", "factory files");
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  writeFiles(s.jobDir, { "check-1.json": JSON.stringify({ full: true, ok: true, head: tip, clean: true }), "spec.md": "spec" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return s;
}

test("028 rework: a branch that commits factory/jobs as a symlink: exit 3 before git merge, other job folders kept", async () => {
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFiles(out, { "000-other/spec.md": "keep" });
  const s = await branchCommits((wt) => symlinkSync(out, join(wt, "factory/jobs")));
  writeFiles(s.repo, { "factory/jobs/000-other/spec.md": "other" });
  const head = git(s.repo, "rev-parse", "HEAD");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, "factory/jobs on factory/001-export is a symlink: the lead replaces it with a real file or folder on the branch, then reports ready to merge");
  assert.equal(r.json.path, "factory/jobs");
  assert.equal(readFileSync(join(s.repo, "factory/jobs/000-other/spec.md"), "utf8"), "other");
  assert.ok(lstatSync(join(s.repo, "factory/jobs")).isDirectory());
  assert.deepEqual(filesUnder(out), ["000-other", "000-other/spec.md"]);
  assert.equal(readFileSync(join(out, "000-other/spec.md"), "utf8"), "keep");
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.equal(s.board().jobs[0].stage, "merge-queue");
  assert.deepEqual(hcCalls(r.c), []);
});

test("028 rework: a branch that commits factory/board.json or a file in factory/jobs: exit 3, REPO's board unchanged", async () => {
  for (const [path, text] of [["factory/board.json", "{\"jobs\": []}"], ["factory/jobs/001-export/check-9.json", "{}"]]) {
    const s = await branchCommits((wt) => writeFiles(wt, { [path]: text }));
    const board = readFileSync(join(s.repo, "factory/board.json"), "utf8");
    const head = git(s.repo, "rev-parse", "HEAD");
    const r = await merge(s, "--json");
    assert.equal(r.code, 3, `${path}: ${r.c.errors.join("\n")}`);
    assert.equal(r.json.error, repoOnly(path));
    assert.equal(r.json.path, path);
    assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), board, path);
    assert.equal(existsSync(join(s.repo, "factory/jobs/001-export/check-9.json")), false, path);
    assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  }
});

/** The refusal for a path REPO keeps for itself. @param {string} path */
const repoOnly = (path) => `${path} on factory/001-export belongs to REPO only (ignored in REPO, or factory/jobs or factory/board.json): `
  + "git merge would overwrite or delete REPO's own – the lead removes it from the branch, then reports ready to merge";

/** The kit's factory/.gitignore and a root .gitignore that ignores .env and *.local. */
const KIT_IGNORE = { "factory/.gitignore": "jobs/\nboard.json\n*.kit-new\nlog/\nlog.on\n", ".gitignore": ".env\n*.local\n" };

test("028 rework 2: a branch that commits factory/log as a file: exit 3, REPO's logs kept", async () => {
  const s = await branchCommits((wt) => writeFiles(wt, { "factory/log": "x\n" }), KIT_IGNORE);
  writeFiles(s.repo, { "factory/log/manager/m.jsonl": "{}\n" });
  const head = git(s.repo, "rev-parse", "HEAD");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, repoOnly("factory/log"));
  assert.equal(r.json.path, "factory/log");
  assert.equal(readFileSync(join(s.repo, "factory/log/manager/m.jsonl"), "utf8"), "{}\n");
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.deepEqual(hcCalls(r.c), []);
});

test("028 rework 2: a branch that commits factory/log.on, a log file or a *.kit-new: exit 3", async () => {
  for (const path of ["factory/log.on", "factory/log/manager/x.jsonl", "factory/README.md.kit-new"]) {
    const s = await branchCommits((wt) => writeFiles(wt, { [path]: "x\n" }), KIT_IGNORE);
    const r = await merge(s, "--json");
    assert.equal(r.code, 3, `${path}: ${r.c.errors.join("\n")}`);
    assert.equal(r.json.error, repoOnly(path));
    assert.equal(existsSync(join(s.repo, path)), false, path);
  }
});

test("028 rework 2: a branch that commits a file REPO ignores outside factory/ (.env): exit 3, REPO's copy unchanged", async () => {
  const s = await branchCommits((wt) => writeFiles(wt, { ".env": "TOKEN=branch\n" }), KIT_IGNORE, [".env"]);
  writeFiles(s.repo, { ".env": "TOKEN=mine\n" });
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, repoOnly(".env"));
  assert.equal(readFileSync(join(s.repo, ".env"), "utf8"), "TOKEN=mine\n");
});

test("028 rework 3: a branch file over a REPO folder that holds only ignored files: exit 3, REPO's files kept", async () => {
  for (const [path, inside] of [["secrets", "secrets/prod.key"], ["cfg", "cfg/.env"]]) {
    const s = await branchCommits((wt) => writeFiles(wt, { [path]: "branch\n" }), { ...KIT_IGNORE, ".gitignore": ".env\n*.local\n*.key\n" });
    writeFiles(s.repo, { [inside]: "mine\n" });
    const head = git(s.repo, "rev-parse", "HEAD");
    const r = await merge(s, "--json");
    assert.equal(r.code, 3, `${path}: ${r.c.errors.join("\n")}`);
    assert.equal(r.json.error, repoOnly(path));
    assert.equal(readFileSync(join(s.repo, inside), "utf8"), "mine\n", path);
    assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  }
});

/** Main ignores .env.* ; the branch adds deploy/dev/.env.example and un-ignores it in `ignores` (path -> text). @param {Record<string, string>} ignores */
const unignoring = (ignores) => branchCommits((wt) => writeFiles(wt, { "deploy/dev/.env.example": "A=1\n", ...ignores }),
  { ...KIT_IGNORE, ".gitignore": ".env\n*.local\n.env.*\n" }, []);

test("demo-vault: a branch that un-ignores a file main ignores merges when REPO lacks it", async () => {
  const s = await unignoring({ ".gitignore": ".env\n*.local\n.env.*\n!.env.example\n" });
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(readFileSync(join(s.repo, "deploy/dev/.env.example"), "utf8"), "A=1\n");
});

test("demo-vault: a nested .gitignore on the branch un-ignores a file main ignores: merges", async () => {
  const s = await unignoring({ "deploy/dev/.gitignore": "!.env.example\n" });
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(readFileSync(join(s.repo, "deploy/dev/.env.example"), "utf8"), "A=1\n");
});

test("demo-vault: the same branch is refused when REPO has a file at that path", async () => {
  const s = await unignoring({ ".gitignore": ".env\n*.local\n.env.*\n!.env.example\n" });
  writeFiles(s.repo, { "deploy/dev/.env.example": "MINE=1\n" });
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, repoOnly("deploy/dev/.env.example"));
  assert.equal(readFileSync(join(s.repo, "deploy/dev/.env.example"), "utf8"), "MINE=1\n");
});

test("demo-vault: a branch that un-ignores an ignored REPO file and adds a folder of that name is refused", async () => {
  const s = await branchCommits((wt) => writeFiles(wt, { "config.local/x": "n\n", ".gitignore": ".env\n*.local\n!config.local\n" }),
    KIT_IGNORE, []);
  writeFiles(s.repo, { "config.local": "SECRET\n" });
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(readFileSync(join(s.repo, "config.local"), "utf8"), "SECRET\n");
});

test("demo-vault: a branch that un-ignores factory/log.on is still refused", async () => {
  const s = await branchCommits((wt) => writeFiles(wt, { "factory/.gitignore": "jobs/\nboard.json\n*.kit-new\nlog/\n", "factory/log.on": "x\n" }), KIT_IGNORE);
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, repoOnly("factory/log.on"));
  assert.equal(existsSync(join(s.repo, "factory/log.on")), false);
});

test("028 rework 2: without the ignore lines, factory/board.json on the branch is still refused", async () => {
  const s = await branchCommits((wt) => writeFiles(wt, { "factory/board.json": "{\"jobs\": []}" }), { "factory/.gitignore": "jobs/\n" });
  const board = readFileSync(join(s.repo, "factory/board.json"), "utf8");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, repoOnly("factory/board.json"));
  assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), board);
});

test("028 rework 2: a normal branch merges next to REPO's ignored files and a tracked file that matches an ignore pattern", async () => {
  const s = await startedJob({ files: KIT_IGNORE });
  // config.local is ignored by *.local but tracked on main (force-added): the branch only changes it.
  writeFiles(s.repo, { "config.local": "main\n" });
  git(s.repo, "add", "-f", "config.local");
  git(s.repo, "commit", "-q", "-m", "tracked config.local");
  git(s.jobWt, "merge", "-q", "main");
  commit(s.jobWt, { "config.local": "branch\n", "src/new.ts": "n\n" }, "branch");
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  writeFiles(s.jobDir, { "check-1.json": JSON.stringify({ full: true, ok: true, head: tip, clean: true }), "spec.md": "spec" });
  writeFiles(s.repo, { ".env": "TOKEN=mine\n", "factory/log/manager/m.jsonl": "{}\n" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(git(s.repo, "rev-parse", "HEAD^2"), tip);
  assert.equal(readFileSync(join(s.repo, "config.local"), "utf8"), "branch\n");
  assert.equal(readFileSync(join(s.repo, ".env"), "utf8"), "TOKEN=mine\n");
  assert.equal(readFileSync(join(s.repo, "factory/log/manager/m.jsonl"), "utf8"), "{}\n");
});

const CAP_DOC = "# X\n\nStatus: approved\nOrigin: t\n\n## Features\n\n### A\nLine: x\n\n### B\nLine: x\n";
const CAP_BACKLOG = "# Backlog\n\n- [x] A – a (cap: cap-x) → 000-a\n- [x] B – b (cap: cap-x) → 001-export\n";

test("028 rework: a branch that links its capability document outside REPO: exit 3, the target never reaches git", async () => {
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "secret.md"), "secret\n");
  const s = await branchCommits((wt) => {
    rmSync(join(wt, "factory/capabilities/cap-x.md"));
    symlinkSync(join(out, "secret.md"), join(wt, "factory/capabilities/cap-x.md"));
  }, { "factory/capabilities/cap-x.md": CAP_DOC, "factory/backlog.md": CAP_BACKLOG, "factory/history/000-a/spec.md": "s\n" });
  const b = s.board();
  b.jobs[0].capability = "cap-x";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.path, "factory/capabilities/cap-x.md");
  assert.equal(committedHas(s.repo, "secret"), false);
  assert.equal(readFileSync(join(s.repo, "factory/capabilities/cap-x.md"), "utf8"), CAP_DOC);
});

test("028 rework: a capability document that is a symlink in REPO is never read or written: no Status: done, nothing leaks", async () => {
  const s = await startedJob({ files: { ...GITIGNORE, "factory/backlog.md": CAP_BACKLOG, "factory/history/000-a/spec.md": "s\n" } });
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "secret.md"), "secret\n");
  mkdirSync(join(s.repo, "factory/capabilities"));
  symlinkSync(join(out, "secret.md"), join(s.repo, "factory/capabilities/cap-x.md"));
  writeFiles(s.jobDir, { "spec.md": "spec" });
  const b = s.board();
  b.jobs[0].stage = "merge-queue";
  b.jobs[0].capability = "cap-x";
  b.mergeQueue = ["001-export"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(r.json.capabilityDone, null);
  assert.equal(committedHas(s.repo, "secret"), false);
  assert.ok(lstatSync(join(s.repo, "factory/capabilities/cap-x.md")).isSymbolicLink());
  assert.equal(readFileSync(join(out, "secret.md"), "utf8"), "secret\n");
});

test("028 rework: merge merges the checked tip, not a newer commit on the branch", async () => {
  const s = await ready();
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  const c = s.ctx();
  // A commit on the branch between the checks and git merge: simulated by moving the branch when git merge is called.
  const run = c.run.bind(c);
  c.run = async (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {any} */ opts) => {
    if (cmd === "git" && args[0] === "merge" && args.includes("--no-commit")) commit(s.jobWt, { "late.md": "late\n" }, "late");
    return run(cmd, args, opts);
  };
  assert.equal(await main(["merge", "001-export", "--json", "--keep"], c), 0, c.errors.join("\n"));
  assert.equal(git(s.repo, "rev-parse", "HEAD^2"), tip);
  assert.equal(existsSync(join(s.repo, "late.md")), false);
});

/** Replaces JOB/<name> by a hard link to OUT/<target> holding text; returns OUT. @param {string} jobDir @param {string} name @param {string} target @param {string} text */
function hardLinkJobFile(jobDir, name, target, text) {
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, target), text);
  rmSync(join(jobDir, name), { force: true });
  linkSync(join(out, target), join(jobDir, name));
  return out;
}

test("028 AC6 a hard-linked JOB/spec.md is not kept, the merge goes on and warns", async () => {
  const s = await ready();
  hardLinkJobFile(s.jobDir, "spec.md", "secret.md", "secret");
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.throws(() => lstatSync(join(s.repo, HIST, "spec.md")));
  assert.deepEqual(commitFiles(s.repo), TODAY.filter((f) => f !== `${HIST}/spec.md`));
  assert.equal(committedHas(s.repo, "secret"), false);
  assert.ok(r.json.warnings.includes(notKept("spec.md")), JSON.stringify(r.json.warnings));
});

test("028 AC6 a hard-linked JOB/follow-ups.md adds nothing to the backlog", async () => {
  const s = await ready();
  hardLinkJobFile(s.jobDir, "follow-ups.md", "f.md", "- leaked item\n");
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(r.json.followups, 0);
  assert.equal((textOrNull(join(s.repo, "factory/backlog.md")) ?? "").includes("leaked item"), false);
  assert.ok(r.json.warnings.includes(notKept("follow-ups.md")), JSON.stringify(r.json.warnings));
});

test("026 AC3 a real JOB with a linked JOB/design keeps the history files, only the design warning", async () => {
  const s = await ready();
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "chosen.md"), "Picked: B\n");
  symlinkSync(out, join(s.jobDir, "design"));
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.deepEqual(commitFiles(s.repo), TODAY);
  assert.deepEqual(r.json.warnings.filter((/** @type {string} */ w) => w.includes("JOB") || w.includes("factory/jobs")),
    ["JOB/design is not a real folder (a symlink, file or FIFO): chosen.* not kept in factory/history/001-export/design/"]);
});

test("026 AC4 a planted HIST/spec.md symlink is replaced, its target untouched", async () => {
  const s = await ready();
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "target.md"), "keep me");
  mkdirSync(join(s.repo, HIST), { recursive: true });
  symlinkSync(join(out, "target.md"), join(s.repo, HIST, "spec.md"));
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(readFileSync(join(out, "target.md"), "utf8"), "keep me");
  assert.ok(lstatSync(join(s.repo, HIST, "spec.md")).isFile());
  assert.equal(readFileSync(join(s.repo, HIST, "spec.md"), "utf8"), "spec");
  assert.ok(commitFiles(s.repo).includes(`${HIST}/spec.md`));
  assert.equal(git(s.repo, "show", `HEAD:${HIST}/spec.md`), "spec");
});

test("026 AC4 a planted HIST symlink is replaced by a real folder, nothing written into its target", async () => {
  const s = await ready();
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  mkdirSync(join(s.repo, "factory/history"), { recursive: true });
  symlinkSync(out, join(s.repo, HIST));
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  for (const f of ["spec.md", "decision.md", "follow-ups.md"]) assert.equal(existsSync(join(out, f)), false, f);
  assert.ok(lstatSync(join(s.repo, HIST)).isDirectory());
  for (const f of ["spec.md", "decision.md", "follow-ups.md"]) assert.ok(lstatSync(join(s.repo, HIST, f)).isFile(), f);
  assert.deepEqual(commitFiles(s.repo), TODAY);
});

test("026 AC4 a leftover HIST/old.md is gone and not in the commit", async () => {
  const s = await ready();
  writeFiles(s.repo, { [`${HIST}/old.md`]: "old\n" });
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(existsSync(join(s.repo, HIST, "old.md")), false);
  assert.deepEqual(commitFiles(s.repo), TODAY);
});

const LESSONS_REFUSED = "factory/lessons.md is not a plain file (a symlink, hard link, folder or FIFO): make it a plain file in REPO, then run the command again";

test("a symlinked factory/lessons.md in REPO: exit 3 before git merge, its target never reaches a commit", async () => {
  const s = await ready({}, {});
  writeFiles(s.jobDir, { "lessons.md": "- a lesson\n" });
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "id_key"), "PRIVATE KEY\n");
  symlinkSync(join(out, "id_key"), join(s.repo, "factory/lessons.md"));
  const head = git(s.repo, "rev-parse", "HEAD");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.equal(r.json.error, LESSONS_REFUSED);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.ok(lstatSync(join(s.repo, "factory/lessons.md")).isSymbolicLink());
  assert.equal(committedHas(s.repo, "PRIVATE KEY"), false);
  assert.deepEqual([s.board().jobs[0].stage, s.board().mergeQueue], ["merge-queue", ["001-export"]]);
});

test("a hard-linked factory/backlog.md in REPO: exit 3 before git merge", async () => {
  const s = await ready();
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "id_key"), "PRIVATE KEY\n");
  rmSync(join(s.repo, "factory/backlog.md"), { force: true });
  linkSync(join(out, "id_key"), join(s.repo, "factory/backlog.md"));
  const head = git(s.repo, "rev-parse", "HEAD");
  const r = await merge(s, "--json");
  assert.equal(r.code, 3, r.c.errors.join("\n"));
  assert.match(r.json.error, /^factory\/backlog\.md is not a plain file/);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.equal(committedHas(s.repo, "PRIVATE KEY"), false);
});

test("a branch that adds nothing, with nothing to commit (no backlog mark, linked JOB): merged without a commit", async () => {
  const s = await readyNothing();
  git(s.repo, "add", "factory/backlog.md");
  git(s.repo, "commit", "-q", "-m", "mark");
  const head = git(s.repo, "rev-parse", "HEAD");
  linkAway(s.jobDir);
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
  assert.equal(r.json.sha, head);
});

test("a failure after the merge commit keeps the merge; merge again only sets the board, nothing twice", async () => {
  const s = await ready();
  const tip = git(s.repo, "rev-parse", "factory/001-export");
  const boardText = readFileSync(join(s.repo, "factory/board.json"), "utf8");
  const hook = join(s.repo, ".git/hooks/post-commit");
  writeFileSync(hook, "#!/bin/sh\necho '{' > factory/board.json\nrm factory/log/board.last.json\n");
  chmodSync(hook, 0o755);
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 1, r.c.errors.join("\n"));
  const sha = git(s.repo, "rev-parse", "HEAD");
  assert.match(r.json.error, new RegExp(`^001-export is merged as ${sha.slice(0, 7)}, but the board was not updated \\(.+\\): run factory merge 001-export again$`));
  assert.equal(git(s.repo, "rev-parse", "HEAD^2"), tip);
  assert.equal(git(s.repo, "status", "--porcelain", "--", "factory/backlog.md"), "");
  rmSync(hook);
  writeFileSync(join(s.repo, "factory/board.json"), boardText);
  const again = await merge(s, "--json", "--keep");
  assert.equal(again.code, 0, again.c.errors.join("\n"));
  assert.equal(git(s.repo, "rev-parse", "HEAD"), sha);
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.equal(readFileSync(join(s.repo, "factory/backlog.md"), "utf8").split("\n").filter((l) => l.includes("a.rs – x → y")).length, 1);
});

test("a merge rerun on the inMain path still lists decisions.md lines", async () => {
  const before = "# Decisions\n\n## 2026-12-01 Postgres\nPostgres instead of SQLite.\n";
  const s = await ready({ "factory/decisions.md": before }, { "factory/decisions.md": `${before}\n## 2026-12-10 REST\nREST instead of GraphQL.\n` });
  const boardText = readFileSync(join(s.repo, "factory/board.json"), "utf8");
  const hook = join(s.repo, ".git/hooks/post-commit");
  writeFileSync(hook, "#!/bin/sh\necho '{' > factory/board.json\nrm factory/log/board.last.json\n");
  chmodSync(hook, 0o755);
  const r = await merge(s, "--json", "--keep");
  assert.equal(r.code, 1, r.c.errors.join("\n"));
  rmSync(hook);
  writeFileSync(join(s.repo, "factory/board.json"), boardText);
  // main moves on with a decision of its own: only the merge's entry is listed.
  commit(s.repo, { "factory/decisions.md": `${readFileSync(join(s.repo, "factory/decisions.md"), "utf8")}\n## 2026-12-11 Later\nx\n` }, "later");
  const again = await merge(s, "--json", "--keep");
  assert.equal(again.code, 0, again.c.errors.join("\n"));
  assert.deepEqual(again.json.decisions, ["## 2026-12-10 REST"]);
});

/** Job 001 ready to merge; 002 is started (own worktree) and waits for it; its plan changes src/import.ts. */
async function withWaiting(/** @type {Record<string, any>|null} */ config = null) {
  const s = await ready(config ? { "factory/project.json": JSON.stringify(config) } : {});
  await main(["job", "new", "import"], s.ctx());
  await main(["job", "start", "002-import"], s.ctx());
  writeFiles(join(s.repo, "factory/jobs/002-import"), { "plan.md": "## Tasks\n- t1-a | core | after: - | src/import.ts\n" });
  const b = s.board();
  const j = b.jobs.find((/** @type {{id: string}} */ x) => x.id === "002-import");
  j.stage = "waiting";
  j.waitingFor = "001-export";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  return { ...s, wt2: join(s.wt, "factory-002-import") };
}
const sendsTo = (/** @type {{calls: {cmd: string, args: string[]}[]}} */ c, /** @type {string} */ to) =>
  c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send" && x.args[1] === to).map((x) => x.args.slice(2).join(" "));

test("a released waiting job gets main in its branch before go", async () => {
  const s = await withWaiting();
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  const mainSha = git(s.repo, "rev-parse", "HEAD");
  assert.equal(execFileSync("git", ["merge-base", "--is-ancestor", mainSha, "factory/002-import"], { cwd: s.repo }).length, 0);
  assert.deepEqual(sendsTo(c, "lead-mr002"), ["go"]);
  assert.deepEqual(lastJson(c).released, ["002-import"]);
});

test("a released job is released even above maxParallel", async () => {
  const s = await withWaiting({ version: 1, maxParallel: 1, components: { core: { paths: ["src/**"], test: "true" } } });
  const b = s.board();
  b.jobs.push({ id: "003-x", feature: "x", branch: "factory/003-x", stage: "build", round: 0, plan: null, waitingFor: null, tasks: {}, reviews: {}, lead: "lead-003", space: null });
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(sendsTo(c, "lead-002"), ["go"]);
});

test("a release whose main merge conflicts tells the lead to rebase first", async () => {
  const s = await withWaiting();
  commit(s.wt2, { "src/types.ts": "c\n" }, "conflicting");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(sendsTo(c, "lead-mr002"), ["go – factory job rebase 002-import first: main conflicts with your branch"]);
  assert.equal(existsSync(join(s.repo, ".git/worktrees/factory-002-import/MERGE_HEAD")), false);
  assert.equal(git(s.wt2, "status", "--porcelain"), "");
});

test("a release whose main merge fails (dirty file) warns and still sends go with the rebase note", async () => {
  const s = await withWaiting();
  writeFileSync(join(s.wt2, "src/types.ts"), "dirty\n");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.ok(lastJson(c).warnings.some((/** @type {string} */ w) => w.startsWith("002-import: ")), lastJson(c).warnings.join("\n"));
  assert.deepEqual(sendsTo(c, "lead-mr002"), ["go – factory job rebase 002-import first: git merge main failed"]);
  assert.notEqual(s.board().jobs.find((/** @type {{id: string}} */ j) => j.id === "002-import").stage, "waiting");
});

test("commitSubject cuts at the en dash and keeps the subject short", async () => {
  const { commitSubject } = await import("../src/commands/merge.js");
  assert.equal(commitSubject("Export CSV – a long description of what it does", "009-x"), "Export CSV (factory job 009-x)");
  const long = commitSubject(`${"word ".repeat(30)}end`, "009-x");
  const head = long.slice(0, long.indexOf(" (factory job"));
  assert.ok(head.length <= 72);
  assert.ok(head.endsWith("…"));
  assert.equal(long.endsWith("(factory job 009-x)"), true);
  assert.ok(!head.slice(0, -1).endsWith(" "));
  assert.equal(commitSubject("Short", "1-a"), "Short (factory job 1-a)");
});

// Setups that leave a marker in their cwd; core's fails only in REPO (it has factory/jobs, a worktree has not).
const SETUPS = { version: 1, components: {
  core: { paths: ["src/**"], setup: "touch .prep-core", test: "true" },
  ui: { paths: ["ui/**"], setup: "touch .prep-ui", test: "true" },
  api: { paths: ["api/**"], setup: "touch .prep-api", test: "true" },
  docs: { paths: ["docs/**"], test: "true" } } };

test("less-waiting AC6 merge prepares REPO for the components the merge changed", async () => {
  const s = await ready({}, { "ui/a.ts": "x\n" }, SETUPS);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).prepared, ["core", "ui"]);
  assert.ok(existsSync(join(s.repo, ".prep-core")) && existsSync(join(s.repo, ".prep-ui")));
  assert.ok(!existsSync(join(s.repo, ".prep-api")));
});

test("less-waiting AC6 merge: a failing setup is a warning, the merge stays", async () => {
  const config = { ...SETUPS, components: { ...SETUPS.components, core: { ...SETUPS.components.core, setup: "if [ -d factory/jobs ]; then exit 4; fi" } } };
  const s = await ready({}, {}, config);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export"], c), 0);
  assert.match(c.output.join("\n"), /^warning: prepare core failed \(exit 4\)/m);
  assert.equal(s.board().jobs[0].stage, "merged");
});

test("less-waiting AC6 merge does not run the setup of a component the job adds, and shows it for the human", async () => {
  const added = { ...SETUPS, components: { ...SETUPS.components, web: { paths: ["web/**"], setup: "touch .prep-web", test: "true" } } };
  const s = await ready({}, { "web/a.ts": "x\n", "factory/project.json": JSON.stringify(added) }, SETUPS);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.ok(!existsSync(join(s.repo, ".prep-web")));
  // web/a.ts belongs to the new component: it runs no other component's setup (only src/types.ts → core).
  assert.deepEqual(lastJson(c).prepared, ["core"]);
  assert.deepEqual(lastJson(c).notRun, [{ component: "web", setup: "touch .prep-web", reason: "new" }]);
  const t = await ready({}, { "web/a.ts": "x\n", "factory/project.json": JSON.stringify(added) }, SETUPS);
  const d = t.ctx();
  assert.equal(await main(["merge", "001-export"], d), 0);
  assert.match(d.output.join("\n"), /^setup not run: web \(new component\): touch \.prep-web – show the human the command; only after their yes: factory prepare --component web$/m);
});

test("less-waiting AC6 merge does not run a setup the job changed (the human approved the key, not the command)", async () => {
  const changed = { ...SETUPS, components: { ...SETUPS.components, core: { ...SETUPS.components.core, setup: "touch .prep-core2" } } };
  const s = await ready({}, { "factory/project.json": JSON.stringify(changed) }, SETUPS);
  const b = s.board();
  b.jobs[0].approvedCheckChanges = ["components.core.setup"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.ok(!existsSync(join(s.repo, ".prep-core2")));
  assert.deepEqual(lastJson(c).notRun, [{ component: "core", setup: "touch .prep-core2", reason: "changed" }]);
});

test("band AC6 merge stores notRun in pendingSetups; a later merge that runs that setup removes the entry", async () => {
  const added = { ...SETUPS, components: { ...SETUPS.components, web: { paths: ["web/**"], setup: "touch .prep-web", test: "true" } } };
  const s = await ready({}, { "web/a.ts": "x\n", "factory/project.json": JSON.stringify(added) }, SETUPS);
  assert.equal(await main(["merge", "001-export"], s.ctx()), 0);
  assert.deepEqual(s.board().pendingSetups, [{ component: "web", setup: "touch .prep-web", job: "001-export", reason: "new" }]);
  // A later merge that runs ui's setup removes ui's entry and keeps the others.
  const t = await ready({ "ui/a.ts": "x\n" }, { "ui/a.ts": "y\n" }, SETUPS);
  const b = t.board();
  b.pendingSetups = [{ component: "ui", setup: "touch .prep-ui", job: "000-x", reason: "changed" },
    { component: "api", setup: "touch .prep-api", job: "000-x", reason: "new" }];
  writeFileSync(join(t.repo, "factory/board.json"), JSON.stringify(b));
  const c = t.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.ok(lastJson(c).prepared.includes("ui"));
  assert.deepEqual(t.board().pendingSetups.map((/** @type {{component: string}} */ p) => p.component), ["api"]);
});

test("less-waiting AC14 merge: main ahead only by a factory/backlog.md commit merges without a rebase", async () => {
  const s = await ready();
  commit(s.repo, { "factory/backlog.md": "# Backlog\n\n- [ ] Triaged line\n" }, "triage");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.ok(!hcCalls(c).some((x) => x.includes("rebase")));
  const backlog = readFileSync(join(s.repo, "factory/backlog.md"), "utf8");
  assert.match(backlog, /^- \[ \] Triaged line$/m);
  assert.match(backlog, /^## Triage$/m);
});

test("merge: main ahead only by factory config --max-parallel (and backlog.md) merges without a rebase; another project.json change is behind", async () => {
  const s = await ready();
  const c0 = s.ctx();
  assert.equal(await main(["config", "--max-parallel", "3", "--json"], c0), 0, c0.errors.join("\n"));
  commit(s.repo, { "factory/backlog.md": "# Backlog\n\n- [ ] Triaged line\n" }, "triage");
  for (const change of [["--max-parallel", "2"], ["--critical", "src/types.ts"], ["--shared", "core=src/types.ts"]]) assert.equal(await main(["config", ...change, "--json"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "merged");
  assert.equal(JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")).maxParallel, 2);
  const t = await ready();
  const config = JSON.parse(readFileSync(join(t.repo, "factory/project.json"), "utf8"));
  commit(t.repo, { "factory/project.json": JSON.stringify({ ...config, maxParallel: 3, maxLive: 2 }) }, "more");
  const d = t.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], d), 3);
  assert.equal(lastJson(d).behind, true);
});

test("queue AC9 merge: main ahead only by a queue merges without a rebase and keeps both sides; a changed command is behind", async () => {
  const s = await ready();
  const main0 = JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8"));
  const c0 = s.ctx();
  assert.equal(await main(["config", "--queue", "core.test=short", "--json"], c0), 0, c0.errors.join("\n"));
  assert.equal(await main(["config", "--max-parallel", "2", "--json"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "merged");
  const after = JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8"));
  assert.deepEqual([after.components.core, after.maxParallel], [{ ...main0.components.core, queue: { test: "short" } }, 2]);
  for (const more of [{ rerun: { test: "true --last-failed" }, test: "true again" }, { queue: { test: "short" }, test: "true again" }]) {
    const t = await ready();
    const config = JSON.parse(readFileSync(join(t.repo, "factory/project.json"), "utf8"));
    commit(t.repo, { "factory/project.json": JSON.stringify({ ...config, components: { ...config.components, core: { ...config.components.core, ...more } } }) }, "more");
    const d = t.ctx();
    assert.equal(await main(["merge", "001-export", "--json"], d), 3, JSON.stringify(more));
    assert.equal(lastJson(d).behind, true);
  }
});

test("auto-rerun AC8 merge: main ahead only by a rerun, turned off, on again or of the project's own, merges without a rebase", async () => {
  const config = { version: 1, components: { core: { paths: ["src/**"], test: "true", e2e: "pnpm e2e" } } };
  const core = (/** @type {any} */ s) => JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")).components.core;
  const isOff = { ...config, components: { core: { ...config.components.core, rerun: { e2e: null } } } };
  for (const [from, values] of /** @type {[object, string[]][]} */ ([[config, ["off"]], [isOff, ["on"]], [config, []]])) {
    const s = await ready(PLAY_FILES, {}, from);
    installPlaywright(s.jobWt, "green");
    assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
    for (const value of values) assert.equal(await main(["config", "--rerun", `core.e2e=${value}`, "--json"], s.ctx()), 0);
    if (!values.length) commit(s.repo, { "factory/project.json": JSON.stringify({ ...config, components: { core: { ...config.components.core, rerun: { test: "mine" } } } }) }, "own");
    const want = values[0] === "off" ? { e2e: null } : values.length ? undefined : { test: "mine" };
    assert.deepEqual(core(s).rerun, want);
    const c = s.ctx();
    assert.equal(await main(["merge", "001-export", "--json"], c), 0, `${values}: ${c.errors.join("\n")} ${c.output.join("\n")}`);
    assert.deepEqual([s.board().jobs[0].stage, core(s).rerun], ["merged", want]);
  }
});

test("auto-rerun AC5 merge: a test that is green only alone is green during the job, red in the --full check, and is not merged", async () => {
  const s = await ready(PLAY_FILES, { "ui/app.css": "x" }, { version: 1, components: { ui: { paths: ["ui/**"], e2e: "pnpm e2e" } } });
  // The check in ready() had no Playwright yet.
  rmSync(join(s.jobDir, "check-1.json"));
  installPlaywright(s.jobWt);
  assert.equal(await main(["check", "001-export"], s.ctx()), 0);
  assert.deepEqual(played(s.jobWt), ["test", ONLY_ARGS]);
  const refused = async () => {
    const c = s.ctx();
    assert.equal(await main(["merge", "001-export", "--json"], c), 3);
    assert.match(lastJson(c).error, /^no green full check at /);
  };
  await refused();
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 1);
  await refused();
});

test("queue AC9 merge: a queue that comes into project.json on main does not conflict with a job that changes the same component or adds one", async () => {
  const base = { version: 1, mainBranch: "main", components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], gate: ["true"], test: "true" } } };
  const text = (/** @type {object} */ components) => JSON.stringify({ ...base, components }, null, 2) + "\n";
  const { core, ui } = base.components;
  const jobs = [{ core, ui, web: { paths: ["web/**"], test: "true" } }, { core, ui: { ...ui, e2e: "true" } }, { core, ui: { ...ui, gate: ["true", "true 2"] } },
    { core: { ...core, e2e: "true" }, ui }, { core: { ...core, paths: ["src/**", "lib/**"] }, ui }];
  for (const components of jobs) for (const step of ["ui.test", "core.test"]) {
    const s = await ready({ "factory/project.json": text({ core, ui }) }, { "factory/project.json": text(components) }, base);
    assert.equal(await main(["config", "--queue", `${step}=short`, "--json"], s.ctx()), 0);
    const c = s.ctx();
    assert.equal(await main(["merge", "001-export", "--json"], c), 0, `${step} ${JSON.stringify(components)}: ${c.output.join("\n")}`);
    const after = JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")).components;
    const name = /** @type {"ui"|"core"} */ (step.split(".")[0]);
    assert.deepEqual(after, { ...components, [name]: { ...components[name], queue: { test: "short" } } });
  }
});

test("queue AC9 merge: a queue clicked once around (short, mid, long, short) needs no rebase", async () => {
  const s = await ready();
  assert.equal(await main(["config", "--queue", "core.test=short", "--json"], s.ctx()), 0);
  const t = await ready({ "factory/project.json": readFileSync(join(s.repo, "factory/project.json"), "utf8") });
  for (const queue of ["mid", "long", "short"]) assert.equal(await main(["config", "--queue", `core.test=${queue}`, "--json"], t.ctx()), 0);
  const c = t.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.output.join("\n"));
  assert.equal(t.board().jobs[0].stage, "merged");
});

test("queue AC9 merge: main took back what the job has: it is behind, although main's own diff is empty", async () => {
  const s = await ready();
  // Another job's branch, merged into this one by hand, then into main and reverted there. Main has a commit of its own that this branch has too.
  git(s.repo, "branch", "other", "main");
  commit(s.repo, { "own.txt": "x\n" }, "own");
  git(s.repo, "checkout", "-q", "other");
  // Older than main's own commit: git merge-base names the newest first, and only from there main's diff is empty.
  process.env.GIT_COMMITTER_DATE = "2020-01-01T00:00:00Z";
  try { commit(s.repo, { "src/other.ts": "x\n" }, "other"); } finally { delete process.env.GIT_COMMITTER_DATE; }
  git(s.repo, "checkout", "-q", "main");
  git(s.jobWt, "merge", "-q", "--no-edit", "other");
  git(s.jobWt, "merge", "-q", "--no-edit", "main");
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  git(s.repo, "merge", "-q", "--no-ff", "--no-edit", "other");
  git(s.repo, "revert", "-m", "1", "--no-edit", "HEAD");
  assert.equal(git(s.repo, "merge-base", "--all", "main", "factory/001-export").split("\n").length, 2);
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 3, c.output.join("\n"));
  assert.equal(lastJson(c).behind, true);
});

test("less-waiting AC14 merge: main ahead by backlog.md and another file is still behind", async () => {
  const s = await ready();
  commit(s.repo, { "factory/backlog.md": "# Backlog\n", "other.md": "x\n" }, "triage and more");
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 3);
  assert.equal(lastJson(c).behind, true);
});

test("less-waiting review: merge sends go and the next rebase before it runs a setup in REPO, and cleans up after it", async () => {
  const s = await withOthers(SETUPS);
  /** @type {string[]} */
  const seen = [];
  const at = (/** @type {string[]} */ args) => { seen.push(`${args[0]} ${args[1]} ${existsSync(join(s.repo, ".prep-core")) ? "after" : "before"}`); return { code: 0, stdout: "{}", stderr: "" }; };
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: LIVE }), stderr: "" }, send: at, kill: at } } });
  assert.equal(await main(["merge", "001-export", "--json"], c), 0, c.errors.join("\n"));
  assert.deepEqual(lastJson(c).prepared, ["core"]);
  assert.deepEqual(seen.slice(0, 3), ["send lead-002 before", "send lead-003 before", "kill lead-mr001 after"]);
});

test("AC7 merge waits for another command that changes the backlog, and keeps its change", async () => {
  const s = await ready({ "factory/backlog.md": "# Backlog\n\n- [ ] Mine\n" });
  const path = join(s.repo, "factory/backlog.md");
  /** @type {Promise<number>|undefined} */
  let merging;
  await withLock(`${path}.lock`, async () => {
    merging = main(["merge", "001-export", "--json"], s.ctx());
    await new Promise((r) => setTimeout(r, 1000));
    writeFileSync(path, "# Backlog\n\n- [x] Mine → 009-mine\n");
  }, "busy");
  assert.equal(await merging, 0);
  const text = git(s.repo, "show", "HEAD:factory/backlog.md");
  assert.match(text, /^- \[x\] Mine → 009-mine$/m);
  assert.match(text, /^- \[\?\] a\.rs/m);
});

test("AC7 merge with a conflict: the backlog is free again when the lead gets its message", async () => {
  const s = await ready({ "src/types.ts": "a\n" });
  const lock = join(s.repo, "factory/backlog.md.lock");
  const c = s.ctx(), run = c.run;
  /** @type {boolean[]} */
  const locked = [];
  c.run = async (cmd, args, opts) => {
    if (cmd === "git" && args[0] === "merge" && args[1] === "--no-ff") return { code: 1, stdout: "", stderr: "CONFLICT" };
    if (cmd === "git" && args.includes("--diff-filter=U")) return { code: 0, stdout: "src/types.ts\0", stderr: "" };
    if (cmd === "hc" && args[0] === "send") locked.push(existsSync(lock));
    return run(cmd, args, opts);
  };
  assert.equal(await main(["merge", "001-export", "--json"], c), 3);
  assert.match(lastJson(c).error, /^merge conflict in src\/types\.ts: rebase sent to /);
  assert.deepEqual([locked, existsSync(lock)], [[false], false]);
});

test("AC8 a released job with an open merge keeps it, and its lead hears what to do", async () => {
  const s = await withWaiting();
  commit(s.wt2, { "src/b.ts": "b\n" });
  git(s.wt2, "branch", "side", "HEAD~1");
  git(s.wt2, "merge", "-q", "--no-ff", "--no-commit", git(s.repo, "commit-tree", "-p", "side", "-m", "x", git(s.repo, "rev-parse", "side^{tree}")));
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--json"], c), 0);
  assert.deepEqual(sendsTo(c, "lead-mr002"), ["go – a git merge is still open in your worktree: finish it (git commit) or drop it (git merge --abort), then factory job rebase 002-import"]);
  assert.ok(git(s.wt2, "rev-parse", "MERGE_HEAD"));
  assert.deepEqual([lastJson(c).released, lastJson(c).warnings ?? []], [["002-import"], []]);
});

const LATER_HEAD = "# Later\n\n";
/** @param {{repo: string}} s @param {string} [rev] the commit to read, else the file */
const laterItems = (s, rev) => (rev ? git(s.repo, "show", `${rev}:factory/later.md`) : textOrNull(join(s.repo, "factory/later.md")) ?? "")
  .split("\n").filter((l) => l.startsWith("- "));
const BUG = "[bug] src/types.ts:1 – loops (proof: `t` hangs) (review-code, round 1)";

test("follow-ups AC1: proven bugs, security and untagged items go to the triage, the rest to later.md, all in the merge commit", async () => {
  const s = await ready();
  writeFiles(s.jobDir, { "follow-ups.md": [BUG, "[security] src/types.ts – path from a request", "README.md – old kit", "[later] src/types.ts – split it (review-code, round 1)",
    "[bug] src/types.ts – maybe wrong"].map((l) => `- ${l}\n`).join("") });
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join());
  assert.deepEqual([r.json.followups, r.json.later, r.json.laterBuilt, r.json.laterGone], [3, 2, [], []]);
  assert.deepEqual(laterItems(s, "HEAD"), ["- src/types.ts – split it (from 001-export)", "- [bug] src/types.ts – maybe wrong (from 001-export)"]);
  assert.deepEqual(git(s.repo, "show", "HEAD:factory/backlog.md").split("\n").filter((l) => l.startsWith("- ")), [`- [?] ${BUG} (from 001-export)`,
    "- [?] [security] src/types.ts – path from a request (from 001-export)", "- [?] README.md – old kit (from 001-export)"]);
  assert.equal(git(s.repo, "status", "--porcelain"), "");
});

test("follow-ups AC3, AC5: an item that waits gets the second job, a built one and one without its file leave, and the merge says so", async () => {
  const s = await ready({ "factory/later.md": `${LATER_HEAD}- src/types.ts – split it (from 000-a)\n- src/types.ts – name the port (from 000-a)\n- src/gone.ts – x (from 000-a)\n` });
  writeFiles(s.jobDir, { "follow-ups.md": "- [later] src/types.ts:9 – split it\n", "built.md": "- src/types.ts – name the port (from 000-a)\n" });
  const c = s.ctx();
  assert.equal(await main(["merge", "001-export", "--keep"], c), 0, c.errors.join());
  const text = c.output.join("\n");
  assert.match(text, /0 follow-ups wait for triage, 1 in factory\/later\.md for a job that changes its file/);
  assert.match(text, /^later\.md: built by this job: src\/types\.ts – name the port$/m);
  assert.match(text, /^later\.md: taken out, its file is gone: src\/gone\.ts – x$/m);
  assert.deepEqual(laterItems(s, "HEAD"), ["- src/types.ts – split it (from 000-a, 001-export)"]);
  assert.match(git(s.repo, "show", "HEAD:factory/history/001-export/built.md"), /name the port/);
});

test("follow-ups AC3: a file the merged branch deletes takes its items along", async () => {
  const s = await ready({ "factory/later.md": `${LATER_HEAD}- old.md – x (from 000-a)\n`, "old.md": "x\n" });
  git(s.jobWt, "rm", "-q", "old.md");
  git(s.jobWt, "commit", "-qm", "rm");
  assert.equal(await main(["check", "001-export", "--full"], s.ctx()), 0);
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join());
  assert.deepEqual([r.json.laterGone, laterItems(s, "HEAD")], [["old.md – x"], []]);
});

test("follow-ups AC6: a step that is flaky in a third job goes to the triage", async () => {
  const flaky = "Flaky: `pnpm e2e` [ui e2e] failed once and passed on rerun";
  const s = await ready({ "factory/later.md": `${LATER_HEAD}- ${flaky} (from 000-a, 000-b)\n` });
  writeFiles(s.jobDir, { "follow-ups.md": `- [later] ${flaky} (check-3)\n` });
  const r = await merge(s, "--json");
  assert.deepEqual([r.code, r.json.followups, r.json.later, laterItems(s, "HEAD")], [0, 1, 0, []]);
  assert.match(git(s.repo, "show", "HEAD:factory/backlog.md"), /^- \[\?\] Flaky: `pnpm e2e` .*, in 3 jobs \(from 000-a, 000-b, 001-export\)$/m);
});

test("follow-ups AC8: a branch's own change to later.md is not merged, also when it adds the file", async () => {
  for (const mine of [`${LATER_HEAD}- src/types.ts – mine (from 000-a)\n`, null]) {
    const s = await ready(mine ? { "factory/later.md": mine } : {}, { "factory/later.md": `${LATER_HEAD}- src/types.ts – injected\n` });
    writeFiles(s.jobDir, { "follow-ups.md": "None.\n" });
    const r = await merge(s, "--json");
    assert.equal(r.code, 0, r.c.errors.join());
    assert.match(r.json.warnings.join(), /the branch changed factory\/later\.md: not merged/);
    assert.equal(textOrNull(join(s.repo, "factory/later.md")), mine);
    assert.equal(git(s.repo, "ls-files", "factory/later.md"), mine ? "factory/later.md" : "");
    assert.equal(git(s.repo, "status", "--porcelain"), "");
  }
});

test("follow-ups AC8: main ahead only by later.md needs no rebase", async () => {
  const s = await ready();
  commit(s.repo, { "factory/later.md": `${LATER_HEAD}- src/types.ts – x\n`, "factory/backlog.md": "# Backlog\n" }, "triage");
  const r = await merge(s, "--json");
  assert.equal(r.code, 0, r.c.errors.join());
});

test("a merge that fails leaves later.md as it was, or not there", async () => {
  for (const mine of [`${LATER_HEAD}- src/gone.ts – x\n`, null]) {
    const s = await ready(mine ? { "factory/later.md": `${LATER_HEAD}` } : {});
    if (mine) writeFiles(s.repo, { "factory/later.md": mine });
    writeFiles(s.jobDir, { "follow-ups.md": "- [later] src/types.ts – split it\n" });
    writeFiles(s.repo, { ".git/hooks/commit-msg": "#!/bin/sh\nexit 1\n" });
    chmodSync(join(s.repo, ".git/hooks/commit-msg"), 0o755);
    assert.equal((await merge(s, "--json")).code, 1);
    assert.equal(textOrNull(join(s.repo, "factory/later.md")), mine);
    assert.equal(git(s.repo, "diff", "--cached", "--name-only"), "");
  }
});

test("a linked factory/later.md in REPO: exit 3 before git merge", async () => {
  const s = await ready(), out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "id_key"), "PRIVATE KEY\n");
  symlinkSync(join(out, "id_key"), join(s.repo, "factory/later.md"));
  const r = await merge(s, "--json");
  assert.equal(r.code, 3);
  assert.match(r.json.error, /^factory\/later\.md is not a plain file/);
});

test("a branch with a folder at factory/later.md or factory/backlog.md is refused before git merge", async () => {
  for (const f of ["factory/later.md", "factory/backlog.md"]) {
    const s = await ready({}, { [`${f}/x`]: "x\n" }), head = git(s.repo, "rev-parse", "HEAD");
    const r = await merge(s, "--json");
    assert.equal(r.code, 3, r.c.errors.join());
    assert.match(r.json.error, new RegExp(`^${f} on .* is a folder: the lead removes it from the branch`));
    assert.deepEqual([git(s.repo, "rev-parse", "HEAD"), git(s.repo, "status", "--porcelain"), existsSync(join(s.repo, f))], [head, "", false]);
  }
});

test("a second merge run that fails leaves later.md unstaged and as it was", async () => {
  const s = await ready();
  writeFiles(s.jobDir, { "follow-ups.md": "- [later] src/types.ts – split it\n" });
  assert.equal((await merge(s, "--keep")).code, 0);
  const b = s.board();
  b.jobs[0].stage = "merging";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  writeFiles(s.jobDir, { "follow-ups.md": "- [later] src/types.ts – something else entirely\n" });
  writeFiles(s.repo, { ".git/hooks/commit-msg": "#!/bin/sh\nexit 1\n" });
  chmodSync(join(s.repo, ".git/hooks/commit-msg"), 0o755);
  assert.equal((await merge(s, "--keep")).code, 1);
  assert.equal(git(s.repo, "status", "--porcelain", "--", "factory/later.md"), "");
});

test("CRLF in follow-ups.md loses no item", async () => {
  const s = await ready();
  writeFiles(s.jobDir, { "follow-ups.md": "- [security] src/types.ts – a\r\n- [later] src/types.ts – b\r\n" });
  const r = await merge(s, "--json");
  assert.deepEqual([r.json.followups, r.json.later], [1, 1]);
});

test("merge refuses a job that moves the branches of staging, or deletes the file that names them, also when the human approved the key", async () => {
  const config = { ...CONFIG, releaseBranch: "live" };
  for (const own of [JSON.stringify({ ...config, releaseBranch: "other" }), null]) {
    const s = await ready({}, own === null ? {} : { "factory/project.json": own }, config);
    if (own === null) { git(s.jobWt, "rm", "-q", "factory/project.json"); git(s.jobWt, "commit", "-q", "-m", "gone"); }
    const b = s.board();
    b.jobs[0].approvedCheckChanges = ["releaseBranch", "factory/project.json"];
    writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
    await refusesChecks(s, /^001-export: no job may change (releaseBranch in factory\/project\.json|factory\/project\.json): the lead takes that back on the job branch and commits, then reports ready to merge$/);
  }
});
