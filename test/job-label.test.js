// What kind of job it is: on the board, in herdr's names of the space and the lead, in factory status.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { leadTitle, showType, spaceName, typeOf, typeWord } from "../src/job-label.js";
import { patchJob, reviewRepo, startedJob } from "./helpers/job-setup.js";

/** @typedef {import("../src/board.js").Job} Job */
const job = (/** @type {object} */ over = {}) => /** @type {Job} */ (/** @type {unknown} */ ({ id: "126-export", lead: "lead-hm126", ...over }));

test("the names: the type first in the space, a title for the lead's tab; an unknown type is left out", () => {
  const names = (/** @type {object} */ over) => [spaceName(job(over)), leadTitle(job(over))];
  assert.deepEqual(names({ type: "feature" }), ["feature 126-export", "Feature Job hm126"]);
  assert.deepEqual(names({ type: "bugfix" }), ["bug 126-export", "Bug Job hm126"]);
  assert.deepEqual(names({}), ["126-export", "Job hm126"]);
  assert.deepEqual(names({ type: "constructor" }), ["126-export", "Job hm126"]);
  assert.deepEqual(names({ review: ["src"] }), ["review 126-export", "Review Job hm126"], "a review job from before the field");
  // An old-form lead name has no project code; a job not started has no lead.
  assert.equal(leadTitle(job({ lead: "lead-126", type: "chore" })), "Chore Job 126");
  assert.equal(leadTitle(job({ lead: null, type: "chore" })), "Chore Job 126");
});

test("the board's type wins over lead.json, which counts for jobs from before", () => {
  assert.equal(typeOf(job({ type: "bugfix" }), { type: "feature" }), "bugfix");
  assert.equal(typeOf(job(), { type: "refactor" }), "refactor");
  assert.equal(typeOf(job(), { type: "whatever" }), null);
  assert.equal(typeWord(null), null);
});

const window = (/** @type {string} */ space, /** @type {object} */ over = {}) => ({ code: 0, stderr: "", stdout: JSON.stringify({ spaces: [
  { id: "spx", name: "other", tabs: [{ id: "tbx", terminals: [{ terminal: "t1", pane: "p1", name: "lead-mr001" }] }] },
  { id: space, name: "001-export", tabs: [{ id: "tb2", terminals: [{ terminal: "t8", pane: "p8", name: "dev-mr001-t1" }] },
    { id: "tb1", terminals: [{ terminal: "t7", pane: "p7", name: "lead-mr001" }], ...over }] }] }) });
const renames = (/** @type {{calls: {cmd: string, args: string[]}[]}} */ c) => c.calls.filter((x) => x.cmd === "herdr-app" && x.args[0] === "do").map((x) => [x.args[1], JSON.parse(x.args[2])]);

test("status set type=…: on the board, and the space, the lead's tab and its pane get it once", async () => {
  const s = await startedJob();
  const ctx = () => s.ctx({ responses: { "herdr-app": { ls: window(s.space) } } });
  const c = ctx();
  assert.equal(await main(["status", "set", "001-export", "lead", "type=bugfix", "size=S"], c), 0, c.errors.join());
  assert.deepEqual([s.board().jobs[0].type, s.board().jobs[0].size], ["bugfix", "S"]);
  assert.deepEqual(renames(c), [["space.rename", { id: s.space, name: "bug 001-export" }], ["tab.rename", { id: "tb1", name: "Bug Job mr001" }],
    ["pane.rename", { pane: "p7", name: "Bug Job mr001" }]]);
  const again = ctx();
  assert.equal(await main(["status", "set", "001-export", "lead", "type=bugfix"], again), 0);
  assert.deepEqual(renames(again), []);
});

test("status set type=…: a wrong word, another agent and a fixed type are refused before anything changes", async () => {
  const s = await startedJob();
  const refused = async (/** @type {string[]} */ args, /** @type {number} */ code, /** @type {RegExp} */ why) => {
    const c = s.ctx();
    assert.equal(await main(["status", "set", "001-export", ...args], c), code);
    assert.match(c.errors.join(""), why);
  };
  await refused(["lead", "type=nonsense"], 2, /type must be one of feature, bugfix, refactor, chore, skeleton, review/);
  await refused(["developer-t1-contract", "type=chore"], 2, /only the lead sets size and type/);
  assert.equal(s.board().jobs[0].type, undefined);
  patchJob(s, (j) => { j.review = ["src"]; j.type = "review"; });
  await refused(["lead", "type=feature", "size=L"], 3, /001-export is a review job: its type stays review/);
  assert.equal(s.board().jobs[0].size, undefined);
  assert.equal(await main(["status", "set", "001-export", "lead", "type=review"], s.ctx()), 0, "what it is may be said again");
});

test("a window that does not answer, or a rename that fails, never stops the command", async () => {
  const s = await startedJob();
  const closed = s.ctx({ responses: { "herdr-app": { ls: { code: 1, stdout: "", stderr: "no window" } } } });
  assert.equal(await main(["status", "set", "001-export", "lead", "type=chore", "--json"], closed), 0);
  assert.deepEqual(renames(closed), []);
  const failing = s.ctx({ responses: { "herdr-app": { ls: window(s.space), do: { code: 1, stdout: "", stderr: "nope" } } } });
  assert.equal(await main(["status", "set", "001-export", "lead", "type=feature", "--json"], failing), 0);
  assert.match(JSON.parse(failing.output.at(-1) ?? "{}").warnings.join(), /tab\.rename: nope/);
  assert.equal(s.board().jobs[0].type, "feature");
  // No space on the board, or entries without ids: nothing to rename.
  const odd = s.ctx({ responses: { "herdr-app": { ls: { code: 0, stderr: "", stdout: '{"spaces":[null,{"id":5,"tabs":{}}]}' } } } });
  assert.deepEqual(await showType(odd, job({ space: s.space })), []);
});

test("factory status shows type and size, also with --for; nothing for an unknown type", async () => {
  const s = await startedJob();
  const text = async (/** @type {string[]} */ ...args) => { const c = s.ctx(); assert.equal(await main(["status", ...args], c), 0); return c.output.join("\n"); };
  assert.match(await text(), /^001-export {2}plan/m);
  assert.doesNotMatch(await text(), /\[/);
  patchJob(s, (j) => { j.type = "bugfix"; });
  assert.match(await text(), /^001-export {2}\[bug\] {2}plan/m);
  patchJob(s, (j) => { j.size = "S"; });
  assert.match(await text(), /^001-export {2}\[bug S\] {2}plan/m);
  const data = JSON.parse(await text("--json")).jobs[0];
  assert.deepEqual([data.type, data.size], ["bugfix", "S"]);
  // A job from before the field: what its lead wrote.
  patchJob(s, (j) => { delete j.type; delete j.size; j.stage = "needs-human"; j.waitingFor = "spec check"; });
  writeFileSync(join(s.jobDir, "status/lead.json"), JSON.stringify({ type: "refactor", size: "M", updated: "2026-12-10T12:00:00Z" }));
  assert.match(await text("--for", "approve"), /^001-export {2}\[refactor M\] {2}needs-human/m);
  // The lead writes this file: a word that is none never reaches the terminal.
  writeFileSync(join(s.jobDir, "status/lead.json"), JSON.stringify({ type: "x\u001b[2J", size: "S]\n002-x  done", updated: "2026-12-10T12:00:00Z" }));
  assert.match(await text("--for", "approve"), /^001-export {2}needs-human/m);
});

test("a started review job has its type at once, on the board and in the names, the pane's too", async () => {
  const s = await reviewRepo({ start: false });
  assert.equal(s.board().jobs[0].type, "review");
  const ls = { code: 0, stderr: "", stdout: JSON.stringify({ spaces: [{ id: "sp1", tabs: [{ id: "tb1", terminals: [{ terminal: "t7", pane: "p7", name: "lead-mr001" }] }] }] }) };
  const run = { code: 0, stderr: "", stdout: JSON.stringify({ address: "t7" }) };
  const c = s.ctx({ responses: { "herdr-app": { ls }, hc: { run, ls: { code: 0, stderr: "", stdout: '{"terminals":[]}' } } } });
  assert.equal(await main(["job", "start", s.id], c), 0, c.errors.join());
  assert.deepEqual(renames(c).map(([action, p]) => [action, p.name]), [["space.rename", "review 001-audit"], ["tab.rename", "Review Job mr001"], ["pane.rename", "Review Job mr001"]]);
});

test("the panel shows the type as factory status does", () => {
  const panel = readFileSync(new URL("../mod/main.js", import.meta.url), "utf8");
  const src = /^const TYPES = .*$/m.exec(panel)?.[0] + "\n" + /^const typeWord = [\s\S]*?^};$/m.exec(panel)?.[0];
  const word = new Function(`${src}; return typeWord;`)();
  for (const [j, lead] of [[{ type: "bugfix" }, {}], [{ type: "feature" }, { type: "bugfix" }], [{}, { type: "refactor" }], [{}, {}], [{ review: ["src"] }, {}], [{ type: 5 }, { type: ["feature"] }]])
    assert.equal(word(j, lead), typeWord(typeOf(/** @type {Job} */ (/** @type {unknown} */ (j)), lead)), JSON.stringify([j, lead]));
  assert.match(panel, /pill\(type, /);
});
