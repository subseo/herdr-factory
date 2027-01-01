// factory manager claim: the manager sets managerAddress through the CLI, under the board lock
// (the board guard denies an Edit on board.json). Worktree and live-manager refusals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { git, makeRepo } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { patchBoard, run, shaOf, stagingJob, started } from "./helpers/staging-setup.js";

const ls = (/** @type {string[]} */ ...addrs) => ({ hc: { ls: { code: 0, stderr: "",
  stdout: JSON.stringify({ terminals: addrs.map((address) => ({ address, state: "live" })) }) } } });

/** @param {string|null} managerAddress */
async function setup(managerAddress) {
  const repo = await makeRepo();
  mkdirSync(join(repo, "factory"), { recursive: true });
  writeFileSync(join(repo, "factory/board.json"), JSON.stringify({ managerAddress, queue: ["x"], mergeQueue: [], jobs: [], extra: 1 }));
  return repo;
}
const board = (/** @type {string} */ repo) => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));

test("claim sets managerAddress inside the lock and keeps other fields", async () => {
  const repo = await setup(null);
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls() });
  assert.equal(await main(["manager", "claim", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { old: null, address: "t9", cleaned: [], warnings: [] });
  const b = board(repo);
  assert.equal(b.managerAddress, "t9");
  assert.equal(b.extra, 1);
  assert.deepEqual(b.queue, ["x"]);
});

test("claim without HC_TERMINAL_ID is a usage error", async () => {
  const repo = await setup(null);
  const c = fakeCtx({ cwd: repo, responses: ls() });
  assert.equal(await main(["manager", "claim", "--json"], c), 2);
  assert.equal(board(repo).managerAddress, null);
});

test("claim from a factory worktree is refused", async () => {
  const repo = await setup(null);
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "board");
  const wt = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "factory-001-x");
  git(repo, "worktree", "add", "-q", "-b", "factory/001-x", wt);
  const c = fakeCtx({ cwd: wt, env: { HC_TERMINAL_ID: "t9" }, responses: ls() });
  assert.equal(await main(["manager", "claim", "--json"], c), 3);
  assert.match(c.errors.join("\n") + c.output.join("\n"), /factory manager claim is only for the manager.s own terminal in the main checkout: an agent reports to the manager instead/);
  assert.equal(board(repo).managerAddress, null);
});

test("claim refuses a live other manager without --takeover", async () => {
  const repo = await setup("t1");
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls("t1") });
  assert.equal(await main(["manager", "claim", "--json"], c), 3);
  assert.match(c.errors.join("\n") + c.output.join("\n"), /is live: ask the human, then factory manager claim --takeover/);
  assert.equal(board(repo).managerAddress, "t1");
  const d = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls("t1") });
  assert.equal(await main(["manager", "claim", "--takeover", "--json"], d), 0);
  assert.deepEqual(lastJson(d), { old: "t1", address: "t9", cleaned: [], warnings: [] });
  assert.equal(board(repo).managerAddress, "t9");
});

test("claim takes a dead address without --takeover", async () => {
  const repo = await setup("t1");
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls() });
  assert.equal(await main(["manager", "claim", "--json"], c), 0);
  assert.equal(board(repo).managerAddress, "t9");
});

test("claim again from the same terminal changes nothing and succeeds", async () => {
  const repo = await setup("t9");
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls("t9") });
  assert.equal(await main(["manager", "claim", "--json"], c), 0);
  assert.equal(board(repo).managerAddress, "t9");
});

test("claim refuses when managerAddress changed between its check and its write", async () => {
  const repo = await setup("t1");
  // Another claim writes t5 while this one asks hc whether t1 is live.
  const race = { hc: { ls: () => {
    writeFileSync(join(repo, "factory/board.json"), JSON.stringify({ ...board(repo), managerAddress: "t5" }));
    return { code: 0, stderr: "", stdout: JSON.stringify({ terminals: [] }) };
  } } };
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: race });
  assert.equal(await main(["manager", "claim", "--json"], c), 3);
  assert.match(c.errors.join("\n") + c.output.join("\n"), /managerAddress changed while claiming: run factory manager claim again/);
  assert.equal(board(repo).managerAddress, "t5");
});

// herdr opens a new tab or pane where the focused terminal is now, also after a `cd`; `hc ls` and the space name only where they were started.
test("claim says nothing when the terminal and its herdr space were started in another folder", async () => {
  const repo = await setup(null);
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: {
    hc: { ls: { code: 0, stderr: "", stdout: JSON.stringify({ terminals: [{ address: "t9", state: "live", cwd: "/elsewhere/a" }] }) } },
    "herdr-app": { ls: { code: 0, stderr: "", stdout: JSON.stringify({ spaces: [{ id: "sp1", name: "app", folder: "/elsewhere/b",
      tabs: [{ id: "tb1", terminals: [{ terminal: "t9", pane: "p9" }] }] }] }) } } } });
  assert.equal(await main(["manager", "claim", "--json"], c), 0);
  assert.deepEqual(lastJson(c).warnings, []);
  assert.equal(board(repo).managerAddress, "t9");
});

test("claim --harness codex stores managerHarness; a claim without it stores claude; pi is a usage error", async () => {
  const repo = await setup(null);
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls() });
  assert.equal(await main(["manager", "claim", "--harness", "codex", "--json"], c), 0);
  assert.equal(board(repo).managerHarness, "codex");
  assert.equal(await main(["manager", "claim", "--json"], fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls() })), 0);
  assert.equal(board(repo).managerHarness, "claude");
  const p = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: ls() });
  assert.equal(await main(["manager", "claim", "--harness", "pi", "--json"], p), 2);
  assert.equal(board(repo).managerHarness, "claude");
});

test("claim without --harness takes FACTORY_MANAGER_HARNESS from factory manager start (so --takeover keeps codex)", async () => {
  const repo = await setup("t1");
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9", FACTORY_MANAGER_HARNESS: "codex" }, responses: ls("t1", "t9") });
  assert.equal(await main(["manager", "claim", "--takeover", "--json"], c), 0);
  assert.equal(board(repo).managerHarness, "codex");
  const odd = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9", FACTORY_MANAGER_HARNESS: "pi" }, responses: ls("t9") });
  assert.equal(await main(["manager", "claim", "--json"], odd), 0);
  assert.equal(board(repo).managerHarness, "claude");
});

test("quiet AC12 claim starts the watch for what merges left to the check of staging", async () => {
  for (const left of [[], [{ component: "core", kind: "test", command: "true" }]]) {
    const s = await stagingJob({ live: [] });
    patchBoard(s, (b) => { Object.assign(b, { managerAddress: null, auto: { on: false, left: null }, staging: { merges: [{ job: "001-export", sha: shaOf(s), level: "smoke", left }] } }); b.jobs[0].stage = "merged"; });
    const r = await run(s, "manager", "claim");
    assert.equal(r.code, 0, r.data.error);
    assert.equal(started(r.c).filter((x) => x.endsWith("factory watch")).length, left.length);
  }
});
