// factory panel: the manager opens the herdr panel beside itself once; the board remembers the
// pane, and a pane herdr still knows in the same tab is not opened again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";

/** @param {object} extra */
async function setup(extra = {}) {
  const repo = await makeRepo();
  mkdirSync(join(repo, "factory"), { recursive: true });
  writeFileSync(join(repo, "factory/board.json"), JSON.stringify({ managerAddress: "t9", queue: [], mergeQueue: [], jobs: [], extra: 1, ...extra }));
  return repo;
}
const board = (/** @type {string} */ repo) => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
// herdr-app ls: the manager t9 in pane p9 of tab tb1.
const LS = { code: 0, stderr: "", stdout: JSON.stringify({ spaces: [{ id: "sp1", name: "app", folder: "/x", tabs: [
  { id: "tb1", name: "Ender", terminals: [{ terminal: "t9", pane: "p9" }, { terminal: "t3", pane: "p3" }] }] }] }) };
/** @typedef {{code: number, stdout: string, stderr: string}} Run */
/** @param {{known?: string[], split?: Run}} opts */
function herdr({ known = [], split = { code: 0, stderr: "", stdout: JSON.stringify({ pane: "pnew" }) } } = {}) {
  return { "herdr-app": {
    ls: LS,
    do: (/** @type {string[]} */ args) => /** @type {Run} */ ((() => {
      const payload = JSON.parse(args[2] ?? "{}");
      if (args[1] === "pane.rename") return known.includes(payload.pane) ? { code: 0, stdout: '{"ok":true}', stderr: "" }
        : { code: 1, stdout: JSON.stringify({ error: `no pane "${payload.pane}"` }), stderr: "" };
      if (args[1] === "pane.split") return split;
      return { code: 0, stdout: "{}", stderr: "" };
    })()) } };
}
/** @param {ReturnType<typeof fakeCtx>} c */
const splits = (c) => c.calls.filter((x) => x.cmd === "herdr-app" && x.args[1] === "pane.split").map((x) => JSON.parse(x.args[2]));

test("AC1 panel splits the manager's own pane with the factory mod and remembers it", async () => {
  const repo = await setup();
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: herdr() });
  assert.equal(await main(["panel", "--json"], c), 0);
  assert.deepEqual(splits(c), [{ pane: "p9", direction: "right", mod: "factory", props: { folder: repo } }]);
  assert.deepEqual(lastJson(c), { pane: "pnew", tab: "tb1", opened: true });
  assert.deepEqual(board(repo).panel, { pane: "pnew", tab: "tb1" });
  assert.equal(board(repo).extra, 1);
});

test("AC2 a remembered panel herdr still knows in this tab is not opened again", async () => {
  const repo = await setup({ panel: { pane: "pold", tab: "tb1" } });
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: herdr({ known: ["pold"] }) });
  assert.equal(await main(["panel", "--json"], c), 0);
  assert.deepEqual(splits(c), []);
  assert.deepEqual(lastJson(c), { pane: "pold", tab: "tb1", opened: false });
  const d = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: herdr({ known: ["pold"] }) });
  assert.equal(await main(["panel"], d), 0);
  assert.match(d.output.join("\n"), /panel: already open/);
});

test("AC3 a closed panel, or one in another tab, is opened again beside this terminal", async () => {
  for (const panel of [{ pane: "pgone", tab: "tb1" }, { pane: "pold", tab: "tbother" }]) {
    const repo = await setup({ panel });
    const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: herdr({ known: ["pold"] }) });
    assert.equal(await main(["panel", "--json"], c), 0);
    assert.equal(splits(c).length, 1, JSON.stringify(panel));
    assert.deepEqual(board(repo).panel, { pane: "pnew", tab: "tb1" });
  }
});

test("AC4 panel refuses another terminal, needs HC_TERMINAL_ID, and fails plainly when herdr does", async () => {
  const repo = await setup();
  const other = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t3" }, responses: herdr() });
  assert.equal(await main(["panel", "--json"], other), 3);
  assert.deepEqual(splits(other), []);
  const none = fakeCtx({ cwd: repo, responses: herdr() });
  assert.equal(await main(["panel", "--json"], none), 2);
  const lost = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: { "herdr-app": { ls: { code: 0, stderr: "", stdout: '{"spaces":[]}' } } } });
  assert.equal(await main(["panel"], lost), 1);
  assert.match(lost.errors.join("\n"), /herdr-app ls shows no pane for t9: open the herdr window/);
  const failed = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" },
    responses: herdr({ split: { code: 1, stdout: JSON.stringify({ error: "no mod \"factory\"" }), stderr: "" } }) });
  assert.equal(await main(["panel"], failed), 1);
  assert.match(failed.errors.join("\n"), /herdr-app do pane.split: no mod .factory. – if the panel is not installed, run factory mod install/);
  assert.equal(board(repo).panel, undefined);
});

test("AC3 a malformed board.panel, or one that names a terminal's pane, means a new split and no rename", async () => {
  for (const panel of ["x", null, { pane: 5, tab: "tb1" }, { pane: "p3", tab: "tb1" }]) {
    const repo = await setup({ panel });
    const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: herdr({ known: ["p3"] }) });
    assert.equal(await main(["panel", "--json"], c), 0, JSON.stringify(panel));
    assert.equal(splits(c).length, 1);
    assert.ok(!c.calls.some((x) => x.cmd === "herdr-app" && x.args[1] === "pane.rename"), JSON.stringify(panel));
    assert.deepEqual(board(repo).panel, { pane: "pnew", tab: "tb1" });
  }
});

test("AC4 an ls entry without a pane id is not found: no split of whatever pane has focus", async () => {
  const repo = await setup();
  const ls = { code: 0, stderr: "", stdout: JSON.stringify({ spaces: [{ id: "sp1", tabs: [{ id: "tb1", terminals: [{ terminal: "t9" }] }] }] }) };
  const c = fakeCtx({ cwd: repo, env: { HC_TERMINAL_ID: "t9" }, responses: { "herdr-app": { ...herdr()["herdr-app"], ls } } });
  assert.equal(await main(["panel"], c), 1);
  assert.match(c.errors.join("\n"), /herdr-app ls shows no pane for t9: open the herdr window and run factory panel in the manager's terminal/);
  assert.deepEqual(splits(c), []);
});
