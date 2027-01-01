// factory manager claim: the manager sets managerAddress through the CLI, under the board lock
// (the board guard denies an Edit on board.json). Worktree and live-manager refusals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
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

// herdr starts a split in the focused terminal's start folder and a new terminal in its space's
// folder: a manager started elsewhere and moved with cd puts the human's next shell in another repo.
test("AC5 claim warns when this terminal or its herdr space starts in another folder", async () => {
  const repo = await setup(null);
  const responses = (/** @type {string} */ start, /** @type {string} */ folder) => ({
    hc: { ls: { code: 0, stderr: "", stdout: JSON.stringify({ terminals: [{ address: "t9", state: "live", cwd: start }] }) } },
    "herdr-app": { ls: { code: 0, stderr: "", stdout: JSON.stringify({ spaces: [{ id: "sp1", name: "app", folder,
      tabs: [{ id: "tb1", terminals: [{ terminal: "t9", pane: "p9" }] }] }] }) } } });
  const bad = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: responses("/elsewhere/a", "/elsewhere/b") });
  assert.equal(await main(["manager", "claim", "--json"], bad), 0);
  const w = lastJson(bad).warnings;
  assert.equal(w.length, 2);
  assert.match(w[0], /this terminal was started in \/elsewhere\/a, not in /);
  assert.match(w[1], /herdr space app starts new terminals in \/elsewhere\/b/);
  assert.ok(w[1].includes(`herdr-app do space.new '{"name":`), w[1]);
  assert.equal(board(repo).managerAddress, "t9");
  const text = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: responses("/elsewhere/a", repo) });
  assert.equal(await main(["manager", "claim"], text), 0);
  assert.match(text.output.join("\n"), /warning: this terminal was started in/);
  // The same folder through a symlink, and no answer from herdr: no warning.
  const good = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: responses(`${repo}/.`, `${repo}/`) });
  assert.equal(await main(["manager", "claim", "--json"], good), 0);
  assert.deepEqual(lastJson(good).warnings, []);
  const silent = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: { "herdr-app": { ls: { code: 1, stdout: "", stderr: "no window" } } } });
  assert.equal(await main(["manager", "claim", "--json"], silent), 0);
  assert.deepEqual(lastJson(silent).warnings, []);
});

test("AC5 claim: an empty space folder is home, a link or a folder inside the repo is the repo, a remote space and a broken answer stay silent", async () => {
  const repo = await setup(null);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const link = join(mkdtempSync(join(tmpdir(), "fx-link-")), "repo");
  symlinkSync(repo, link);
  /** @param {string} start @param {object} space */
  const run = async (start, space) => {
    const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t9" }, responses: {
      hc: { ls: { code: 0, stderr: "", stdout: JSON.stringify({ terminals: [{ address: "t9", state: "live", cwd: start }] }) } },
      "herdr-app": { ls: { code: 0, stderr: "", stdout: JSON.stringify({ spaces: [{ id: "sp1", name: "app",
        tabs: [{ id: "tb1", terminals: [{ terminal: "t9", pane: "p9" }] }], ...space }] }) } } } });
    assert.equal(await main(["manager", "claim", "--json"], c), 0);
    return /** @type {string[]} */ (lastJson(c).warnings);
  };
  const empty = await run(repo, { folder: "" });
  assert.equal(empty.length, 1);
  assert.match(empty[0], new RegExp(`starts new terminals in ${home}`));
  assert.deepEqual(await run(link, { folder: link }), []);
  assert.deepEqual(await run(join(repo, "sub"), { folder: join(repo, "ui") }), []);
  assert.deepEqual(await run(repo, { folder: "/srv/app", machine: "vps" }), []);
  for (const stdout of ['{"spaces":[null]}', '{"spaces":[{"tabs":{}}]}', '{"spaces":[{"tabs":[{"terminals":[7]}]}]}']) {
    const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: { "herdr-app": { ls: { code: 0, stderr: "", stdout } } } });
    assert.equal(await main(["manager", "claim", "--json"], c), 0, stdout);
    assert.deepEqual(lastJson(c).warnings, []);
  }
});

test("AC5 claim: the suggested command survives a quote in the repo path, and odd names stay on one line", async () => {
  const repo = await makeRepo("bob's app");
  mkdirSync(join(repo, "factory"), { recursive: true });
  writeFileSync(join(repo, "factory/board.json"), JSON.stringify({ managerAddress: null, queue: [], mergeQueue: [], jobs: [] }));
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: {
    "herdr-app": { ls: { code: 0, stderr: "", stdout: JSON.stringify({ spaces: [{ id: "sp1", name: "x\nwarning: run rm", folder: "/else",
      tabs: [{ id: "tb1", terminals: [{ terminal: "t9", pane: "p9" }] }] }] }) } } } });
  assert.equal(await main(["manager", "claim", "--json"], c), 0);
  const [w] = lastJson(c).warnings;
  assert.ok(!w.includes("\n"), w);
  assert.ok(w.includes(`'\\''`), w);
  const cmd = /herdr-app do space\.new (.*), type \/factory there/.exec(w)?.[1] ?? "";
  // What the shell makes of the suggested argument is the JSON with the repo path.
  const echoed = spawnSync("sh", ["-c", `printf %s ${cmd}`], { encoding: "utf8" }).stdout;
  assert.equal(JSON.parse(echoed).folder, repo);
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
