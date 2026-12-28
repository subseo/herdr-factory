// factory job state: what a restart cut off, and the steps to follow. It only looks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, sends, startedJob } from "./helpers/job-setup.js";

const RUN = { id: "now", at: Date.parse("2026-12-10T11:00:00Z") };
/** A job with a started task t1-contract, paused by a restart. @param {object[]} [live] */
async function restarted(live = []) {
  const s = await startedJob({ files: { "factory/kit.lock.json": JSON.stringify({ kitVersion: "0.38.0" }), ".gitignore": "factory/jobs/\nfactory/board.json\nfactory/log/\n" } });
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  const lead = JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"));
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ ...lead, stage: "build", updated: "2026-12-10T10:00:00Z" }) });
  const ctx = (/** @type {object} */ over = {}) => s.ctx({ herdrRun: RUN, responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: live }), stderr: "" } } }, ...over });
  /** @param {string[]} args @param {object} [over] */
  const state = async (args = ["001-export"], over = {}) => {
    const c = ctx(over);
    assert.equal(await main(["job", "state", ...args, "--json"], c), 0, c.errors.join("\n"));
    return lastJson(c);
  };
  /** @param {string[]} args @param {object} [over] */
  const text = async (args = ["001-export"], over = {}) => {
    const c = ctx(over);
    assert.equal(await main(["job", "state", ...args], c), 0, c.errors.join("\n"));
    return c.output.join("\n");
  };
  return { ...s, ctx, state, text, task: s.taskWt("t1-contract"), editBoard: (/** @type {(b: any) => void} */ fn) => { const b = s.board(); fn(b); writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) }); } };
}
const term = (/** @type {string} */ name, /** @type {string} */ cwd, agent = "claude-code") => ({ address: `t-${name}`, name, cwd, agent, state: "live", status: "idle" });

test("AC11 the changed files of each worktree, with what was added and removed, and its last commit", async () => {
  const s = await restarted();
  appendFileSync(join(s.task, "src/types.ts"), "b\nc\n");
  writeFiles(s.task, { "src/new file.ts": "x\n" });
  const d = await s.state();
  assert.equal(d.pausedSince, RUN.at);
  assert.deepEqual(d.trees.map((/** @type {any} */ t) => [t.task, t.worktree]), [[null, s.jobWt], ["t1-contract", s.task]]);
  assert.deepEqual(d.trees[0].changed, []);
  assert.deepEqual(d.trees[1].changed, [{ code: "M", path: "src/types.ts", added: 2, removed: 0 }, { code: "??", path: "src/new file.ts", added: null, removed: null }]);
  assert.equal(d.trees[1].head, git(s.task, "rev-parse", "--short", "HEAD"));
  const text = await s.text();
  assert.match(text, /^001-export · build · paused since the restart \d{4}-\d\d-\d\d \d\d:\d\d$/m);
  assert.match(text, /^t1-contract +[0-9a-f]{7,} .*\n +changed +M src\/types\.ts  \+2 -0\n +\?\? src\/new file\.ts$/m);
  assert.match(text, /^job +[0-9a-f]{7,} .*, no changes$/m);
});
test("AC11 an unfinished merge is named", async () => {
  const s = await restarted();
  commit(s.task, { "src/types.ts": "theirs\n" }, "task");
  commit(s.jobWt, { "src/types.ts": "ours\n" }, "job");
  assert.throws(() => execFileSync("git", ["merge", "factory/001-export"], { cwd: s.task, stdio: "pipe" }));
  assert.deepEqual((await s.state()).trees.map((/** @type {any} */ t) => t.unfinished), [null, "merge"]);
  assert.match(await s.text(), /a merge is not finished/);
});
test("AC11 a cut-off run is the newest of its name, without a result and without a process", async () => {
  const s = await restarted();
  const cutOff = async (over = {}) => (await s.state(undefined, over)).cutOff;
  writeFiles(s.jobDir, { "live-t1-contract-1.log": "# x\n$ old\n", "live-t1-contract-1.json": "{}",
    "live-t1-contract-2.log": "# factory live\n$ bash scripts/live.sh\n$ echoed by the script\n", "check-3.log": "# factory check\n\n$ cargo test  [core test]\nok\n\n$ pnpm e2e  [ui e2e]\n",
    "partial-check-3.json": "{}", "test-1.log": "" });
  assert.deepEqual(await cutOff(), [{ run: "check-3", command: "pnpm e2e  [ui e2e]" }, { run: "live-t1-contract-2", command: "bash scripts/live.sh" }, { run: "test-1", command: "did not start" }]);
  // It still runs: a process of it, whatever else its log says.
  assert.deepEqual((await cutOff({ processes: [{ pid: 1, run: join(s.jobDir, "live-t1-contract-2"), command: "x" }] })).map((/** @type {any} */ r) => r.run), ["check-3", "test-1"]);
  // Run again since then: the newer one counts.
  writeFiles(s.jobDir, { "live-t1-contract-3.log": "x", "live-t1-contract-3.json": "{}" });
  assert.deepEqual((await cutOff()).map((/** @type {any} */ r) => r.run), ["check-3", "test-1"]);
  assert.match(await s.text(), /^cut off +check-3: pnpm e2e {2}\[ui e2e\]\n +test-1: did not start$/m);
});
test("AC7 what waits for the lead: an answer that was not sent and a kept message", async () => {
  const s = await restarted();
  s.editBoard((b) => {
    b.jobs[0].heldMessages = ["go – 000-x is merged"];
    b.questions = [{ id: "q7", job: "001-export", from: "lead-mr001", text: "Blue?", options: [], links: [], asked: "", answer: "yes", answeredAt: "", delivered: false },
      { id: "q8", job: "001-export", from: "lead-mr001", text: "?", options: [], links: [], asked: "", answer: "sent", answeredAt: "", delivered: true },
      { id: "q6", job: "001-export", from: "manager", text: "?", options: [], links: [], asked: "", answer: "for the manager", answeredAt: "", delivered: false },
      { id: "q9", job: "002-other", from: "lead-mr001", text: "?", options: [], links: [], asked: "", answer: "no", answeredAt: "", delivered: false }];
  });
  assert.deepEqual((await s.state()).waiting, ["go – 000-x is merged", "answer to q7: yes"]);
  assert.match(await s.text(), /^waiting +go – 000-x is merged\n +answer to q7: yes$/m);
});
test("AC11 a report that did not arrive", async () => {
  const s = await restarted();
  writeFiles(s.jobDir, { "status/developer-t1-contract.json": JSON.stringify({ state: "done", pendingReport: { text: "t1-contract done", to: null, since: "", tries: 3, error: "x" } }) });
  assert.deepEqual((await s.state()).pendingReports, ["developer-t1-contract: t1-contract done"]);
});
test("AC11 a kit older than main's is named with the step for it, else not", async () => {
  const s = await restarted();
  assert.doesNotMatch(await s.text(), /kit/);
  writeFiles(s.repo, { "factory/kit.lock.json": JSON.stringify({ kitVersion: "0.39.0" }) });
  assert.match(await s.text(), /^kit +0\.38\.0 in job, t1-contract; main has 0\.39\.0$/m);
  assert.match(await s.text(), /^4\. The kit is older than main's: commit your work, then factory job rebase 001-export\./m);
  assert.match(await s.text(["001-export", "--task", "t1-contract"]), /^4\. .* then git merge main\./m);
});
test("the steps stand below, numbered without a gap; the lead's name what to do for each developer", async () => {
  const names = { lead: "lead-mr001", dev: "dev-mr001-t1-contract" };
  const s = await restarted();
  const text = await s.text(undefined, { responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [term(names.lead, s.jobWt), term(names.dev, s.task)] }), stderr: "" } } } });
  assert.match(text, /^1\. git diff .*broke on purpose.*\n2\. .*\n3\. .*\n4\. Set your status.*\n {3}hc send dev-mr001-t1-contract 'restart: all terminals ended\. First run factory job state 001-export --task t1-contract and follow it\.'$/m);
  // A developer that is gone, or only a shell, is started again.
  const shell = { responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [term(names.dev, s.task, "bash")] }), stderr: "" } } } };
  for (const over of [{}, shell]) assert.match(await s.text(undefined, over), /^ {3}factory task start 001-export t1-contract$/m);
  assert.deepEqual((await s.state(undefined, shell)).terminals, [{ task: null, name: names.lead, state: "gone" }, { task: "t1-contract", name: names.dev, state: "shell" }]);
  // Done or merged: nothing to do for it.
  const lead = JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"));
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ ...lead, tasks: { "t1-contract": "merged" } }) });
  assert.doesNotMatch(await s.text(), /factory task start|hc send/);
});
test("AC11 in a task worktree it needs no arguments and shows only that task", async () => {
  const s = await restarted();
  writeFiles(s.jobDir, { "live-t1-contract-2.log": "$ mine\n", "check-3.log": "$ the lead's\n" });
  const d = await s.state([], { cwd: s.task });
  assert.deepEqual([d.job, d.trees.map((/** @type {any} */ t) => t.task), d.cutOff.map((/** @type {any} */ r) => r.run)], ["001-export", ["t1-contract"], ["live-t1-contract-2"]]);
  assert.deepEqual((await s.state([], { cwd: join(s.jobWt, "src") })).trees.length, 2);
  const outside = s.ctx();
  assert.equal(await main(["job", "state"], outside), 2);
});
test("AC11 it changes nothing", async () => {
  const s = await restarted();
  appendFileSync(join(s.task, "src/types.ts"), "b\n");
  const look = () => execFileSync("sh", ["-c", 'find "$1" "$2" -type f -not -path "*/.git/*" | sort | xargs -d "\\n" sha256sum', "sh", s.repo, s.wt], { encoding: "utf8" });
  const before = look();
  const c = s.ctx({ herdrRun: RUN });
  assert.equal(await main(["job", "state", "001-export"], c), 0);
  assert.equal(look(), before);
  assert.deepEqual(sends(c), []);
});
test("a job that is not paused says so by leaving the restart out", async () => {
  const s = await restarted();
  assert.match(await s.text(undefined, { herdrRun: null }), /^001-export · build$/m);
});
test("what is missing or broken is said, and the rest is shown", async () => {
  const s = await restarted();
  rmSync(s.task, { recursive: true });
  writeFiles(s.jobDir, { "status/lead.json": "{broken", "check-1.log": "$ x  [ui test]\n" });
  const text = await s.text(undefined, { responses: { hc: { ls: { code: 1, stdout: "", stderr: "no herdr" } } } });
  assert.match(text, /^t1-contract +the worktree is gone: /m);
  assert.match(text, /^cut off +check-1: x {2}\[ui test\]$/m);
  assert.match(text, /status\/lead\.json is not valid JSON/);
});
test("texts of agents stay on one line, and a linked log is not read", async () => {
  const s = await restarted();
  writeFiles(s.jobDir, { "live-1.log": `$ a\u001b[2J${"b".repeat(400)}\n` });
  writeFileSync(join(s.home, "secret"), "$ secret\n");
  symlinkSync(join(s.home, "secret"), join(s.jobDir, "test-1.log"));
  const { cutOff } = await s.state();
  assert.equal(cutOff.length, 1);
  assert.ok(cutOff[0].command.length <= 160 && !cutOff[0].command.includes("\u001b"));
});
test("AC11 an unfinished rebase is named, also from inside its worktree, whose branch git does not name then", async () => {
  const s = await restarted();
  commit(s.task, { "src/types.ts": "theirs\n" }, "task");
  commit(s.jobWt, { "src/types.ts": "ours\n" }, "job");
  assert.throws(() => execFileSync("git", ["rebase", "factory/001-export"], { cwd: s.task, stdio: "pipe" }));
  assert.deepEqual((await s.state()).trees.map((/** @type {any} */ t) => [t.task, t.unfinished]), [[null, null], ["t1-contract", "rebase"]]);
  for (const [args, over] of /** @type {[string[], object][]} */ ([[["001-export", "--task", "t1-contract"], {}], [[], { cwd: s.task }]]))
    assert.deepEqual((await s.state(args, over)).trees.map((/** @type {any} */ t) => [t.worktree, t.unfinished]), [[s.task, "rebase"]]);
  assert.match(await s.text(), /a rebase is not finished: finish it, or git rebase --abort/);
});
test("a worktree git cannot read is not called gone, and the manager's list says so", async () => {
  const s = await restarted();
  const index = join(git(s.task, "rev-parse", "--absolute-git-dir"), "index");
  writeFileSync(index, Buffer.alloc(200));
  const text = await s.text();
  assert.match(text, /^t1-contract +[0-9a-f]{7,} .*\n +git cannot read it \(.+\): the files are still in .*t1-contract/m);
  assert.doesNotMatch(text, /is gone|no changes\n +git/);
  const c = s.ctx();
  assert.equal(await main(["status", "--for", "resume"], c), 0);
  assert.match(c.output.join("\n"), /git cannot read t1-contract/);
});
test("a task whose worktree was removed is gone; a small job's task is in the job's worktree", async () => {
  const s = await restarted();
  assert.deepEqual((await s.state(["001-export", "--task", "t2-small"])).trees.map((/** @type {any} */ t) => t.task), [null]);
  rmSync(s.task, { recursive: true });
  git(s.repo, "worktree", "prune");
  const [tree] = (await s.state(["001-export", "--task", "t1-contract"])).trees;
  assert.deepEqual([tree.task, tree.head], ["t1-contract", null]);
});
test("odd files of agents stop neither the state nor the manager's list, and print nothing raw", async () => {
  const s = await restarted();
  writeFiles(s.jobDir, { "status/lead_old.json": "{}", "live-\u001b[2Jx-1.log": "$ x\n", "check-1.log": "\n$ pnpm test  [ui test]\n$ rm -rf build && vitest run\n" });
  rmSync(join(s.task, "factory/kit.lock.json"));
  writeFileSync(join(s.home, "kit.json"), JSON.stringify({ kitVersion: "9.9.9" }));
  symlinkSync(join(s.home, "kit.json"), join(s.task, "factory/kit.lock.json"));
  const d = await s.state();
  assert.deepEqual(d.cutOff, [{ run: "check-1", command: "pnpm test  [ui test]" }]);
  assert.equal(d.trees[1].kit, null);
  const list = async () => { const c = s.ctx(); assert.equal(await main(["status", "--for", "resume", "--json"], c), 0, c.errors.join("\n")); return lastJson(c).candidates; };
  assert.deepEqual((await list())[0].cutOff, ["check-1"]);
  // One job that cannot be read hides no other.
  renameSync(s.jobDir, `${s.jobDir}-real`);
  symlinkSync(`${s.jobDir}-real`, s.jobDir);
  const [job] = await list();
  assert.equal(job.id, "001-export");
  assert.match(job.problem, /001-export is not a real folder|not a folder|link/);
});
