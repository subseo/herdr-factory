// factory night check | start | stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { LINES, QUESTIONS, RUN, nightRepo } from "./helpers/night.js";
import { git } from "./helpers/git-repo.js";
import { sends } from "./helpers/job-setup.js";

const job = (/** @type {string} */ id, /** @type {object} */ o = {}) =>
  ({ id, feature: id, branch: `factory/${id}`, stage: "build", capability: null, waitingFor: null, lead: `lead-x${id.slice(0, 3)}`, space: "sp", ...o });

test("night check: ready, exit 0, and nothing changes", async () => {
  const s = await nightRepo();
  const before = s.read("factory/board.json");
  const r = await s.run("night", "check", "cap-a");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.data.points, []);
  assert.equal(r.data.questions, join(s.repo, "factory/night", RUN, "questions.md"));
  assert.deepEqual(r.data.lines, ["One", "Two", "Three"]);
  assert.equal(s.read("factory/board.json"), before);
  assert.equal(existsSync(join(s.repo, "factory/night")), false);
});

test("night check names each point, exit 3", async () => {
  const s = await nightRepo({ lines: `${LINES}\n## Triage\n- [?] Later\n` });
  rmSync(join(s.home, ".claude.json"));
  s.files({ "src/new.js": "x\n", "factory/later.md": "# Later\n", "factory/backlog.md": s.read("factory/backlog.md") + "- [?] More\n" });
  s.setBoard((b) => {
    b.jobs = [job("001-held", { stage: "needs-human", waitingFor: "spec check" }), job("002-queued", { stage: "queued" }), job("003-ours", { stage: "queued", capability: "cap-a" }), job("004-done", { stage: "merged" })];
    b.queue = ["002-queued", "003-ours"];
    b.questions = [{ id: "q1", job: "001-held", from: "x", text: "Why?", options: [], links: [], asked: "", answer: null },
      { id: "q2", job: "004-done", from: "x", text: "Old?", options: [], links: [], asked: "", answer: null }];
    b.pendingSetups = [{ component: "app", setup: "x", job: "004-done", reason: "new" }];
  });
  const r = await s.run("night", "check", "cap-a");
  assert.equal(r.code, 3);
  const text = r.data.points.join("\n");
  assert.match(text, /^doctor: trusted – /m);
  assert.match(text, /changed files in the main checkout: src\/new\.js$/m);
  assert.match(text, /001-held waits for the human \(spec check\)/);
  assert.match(text, /002-queued is queued and not in the scope/);
  assert.doesNotMatch(text, /003-ours/);
  assert.match(text, /q1 is open: Why\?/);
  assert.doesNotMatch(text, /^q2 /m);
  assert.match(text, /2 follow-ups wait for triage/);
  assert.match(text, /setup of app was not run/);
});

test("night start stores the run, switches the autopilot on, starts the watch and tells the live leads", async () => {
  const s = await nightRepo();
  s.questions();
  s.setBoard((b) => {
    b.auto = { on: true, left: 2 };
    b.jobs = [job("001-spec", { stage: "spec" }), job("002-build"), job("003-small", { stage: "spec", size: "S" }), job("004-ok", { stage: "spec", specApproved: true }), job("005-old", { stage: "merged" })];
  });
  s.live = [{ address: "t5", name: "lead-x001", state: "live", status: "done", turn: 1 }];
  const r = await s.run("night", "start", "cap-a", "--until", "07:00");
  assert.equal(r.code, 0, r.err);
  const b = s.board();
  assert.deepEqual({ ...b.night, until: null, linesBefore: b.night.linesBefore.length }, { run: RUN, cap: "cap-a", titles: [], decide: false,
    jobs: ["001-spec", "002-build", "003-small", "004-ok"], started: "2026-12-10T12:00:00.000Z", until: null, ended: null, why: null, autoBefore: { on: true, left: 2 },
    linesBefore: 4, accepted: null, decisions: [], reported: false });
  assert.equal(new Date(b.night.until).getHours(), 7);
  assert.deepEqual(b.auto, { on: true, left: null });
  assert.deepEqual(b.jobs.map((/** @type {any} */ j) => [j.night ?? null, j.specReview ?? null]), [[RUN, true], [RUN, null], [RUN, null], [RUN, null], [null, null]]);
  assert.ok(r.c.calls.some((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "run" && x.args.some((/** @type {string} */ a) => a.startsWith("watch-"))));
  const sent = sends(r.c);
  assert.equal(sent.length, 1, "only live leads get the message");
  assert.match(sent[0].join(" "), /lead-x001 night run: read .*\/factory\/night\/2026-12-10\/questions\.md: the answers bind this job like a brief/);
});

test("night start refuses and changes nothing", async () => {
  const s = await nightRepo({ lines: `${LINES}- [~] Four (cap: cap-b)\n` });
  s.files({ "factory/capabilities/cap-b.md": "# B\n\nStatus: proposed\n" });
  const before = s.read("factory/board.json");
  /** @param {RegExp} why @param {number} code @param {string[]} args */
  const refused = async (why, code, ...args) => {
    const r = await s.run("night", "start", ...args);
    assert.equal(r.code, code, args.join(" "));
    assert.match(r.err, why);
    assert.equal(s.read("factory/board.json"), before);
  };
  await refused(/questions\.md/, 3, "cap-a");
  s.questions(QUESTIONS.replace("Answer: 1000", "Answer:"));
  await refused(/Q1 has no answer/, 3, "cap-a");
  s.questions(QUESTIONS.replace("Features: One\n", ""));
  await refused(/line 3: Q1 has no Features: line/, 3, "cap-a");
  s.questions();
  await refused(/no capability cap-x/, 3, "cap-x");
  await refused(/cap-b is not approved/, 3, "cap-b", "--anyway", "ok");
  await refused(/--until takes HH:MM/, 2, "cap-a", "--until", "25:00");
  await refused(/--anyway needs/, 2, "cap-a", "--anyway", " ");
  await refused(/usage/, 2, "everything");
  await refused(/usage/, 2, "0");
  s.env = { HC_TERMINAL_ID: "t9" };
  await refused(/is for the manager/, 3, "cap-a");
  s.env = { HC_TERMINAL_ID: "t2y" };
  s.files({ "src/x.js": "x" });
  await refused(/changed files in the main checkout/, 3, "cap-a");
  const ok = await s.run("night", "start", "cap-a", "--anyway", "lass liegen");
  assert.equal(ok.code, 0, ok.err);
  assert.equal(s.board().night.accepted.words, "lass liegen");
  assert.match(s.board().night.accepted.points[0], /src\/x\.js/);
  const again = await s.run("night", "start", "cap-a", "--anyway", "x");
  assert.equal(again.code, 3);
  assert.match(again.err, /night run 2026-12-10 is on/);
});

test("night start does not read or write questions.md through a link", async () => {
  const s = await nightRepo();
  s.files({ "../outside.md": QUESTIONS, [`factory/night/${RUN}/x`]: "" });
  symlinkSync(join(s.repo, "../outside.md"), join(s.repo, "factory/night", RUN, "questions.md"));
  const r = await s.run("night", "start", "cap-a", "--decide");
  assert.equal(r.code, 3);
  assert.match(r.err, /not a plain file/);
});

test("a number fixes the first open lines by title, all fixes every open one", async () => {
  const s = await nightRepo();
  await s.start("2");
  assert.deepEqual(s.board().night.titles, ["Side job", "One"]);
  assert.equal((await s.run("night", "stop")).code, 0);
  s.questions(QUESTIONS, `${RUN}-2`);
  const r = await s.run("night", "start", "all", "--anyway", "x");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.board().night.run, `${RUN}-2`, "a second run on the same day has its own folder");
  assert.deepEqual(s.board().night.titles, ["Side job", "One", "Two", "Three"]);
});

test("questions written before midnight are used by a start after it", async () => {
  const s = await nightRepo();
  s.questions();
  s.now = new Date(s.now.getTime() + 24 * 3600e3);
  assert.equal((await s.run("night", "start", "cap-a")).code, 0);
  assert.equal(s.board().night.run, RUN);
});

test("--decide takes the recommendation for an open answer and records it", async () => {
  const s = await nightRepo();
  s.questions(QUESTIONS.replace("Answer: 1000", "Answer:"));
  const r = await s.run("night", "start", "cap-a", "--decide");
  assert.equal(r.code, 0, r.err);
  assert.match(s.read(`factory/night/${RUN}/questions.md`), /^Answer: as recommended: 100 – fast$/m);
  const n = s.board().night;
  assert.equal(n.decide, true);
  assert.deepEqual(n.decisions, [{ at: s.now.toISOString(), job: "-", check: "evening question Q1", choice: "as recommended: 100 – fast", why: "How many rows? (left open, --decide)" }]);
});

test("a job started in the run gets the Night line and the spec review", async () => {
  const s = await nightRepo();
  await s.start("cap-a");
  const r = await s.run("next");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.job("001-side-job").night, undefined, "a line outside the scope is no job of the run");
  const auto = await s.run("next", "--auto");
  assert.equal(auto.data.id, "002-one", auto.data.reason);
  const j = s.job("002-one");
  assert.deepEqual([j.night, j.specReview], [RUN, true]);
  assert.ok(s.board().night.jobs.includes("002-one"));
  const start = auto.c.calls.find((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "run");
  assert.match(start.args.join(" "), new RegExp(`Night: ${s.repo}/factory/night/${RUN}/questions\\.md\\.`));
});

test("night stop gives the autopilot back; without a run exit 3", async () => {
  const s = await nightRepo();
  s.setBoard((b) => { b.auto = { on: true, left: 2 }; });
  assert.equal((await s.run("night", "stop")).code, 3);
  await s.start("cap-a");
  const r = await s.run("night", "stop");
  assert.equal(r.code, 0);
  assert.deepEqual(s.board().auto, { on: true, left: 2 });
  assert.deepEqual([s.board().night.ended, s.board().night.why], [s.now.toISOString(), "stopped"]);
});

test("questions written for other features do not count: the missing ones are named", async () => {
  const s = await nightRepo();
  s.questions(QUESTIONS, RUN, ["one", "Two"]);
  const r = await s.run("night", "start", "cap-a", "--anyway", "ok");
  assert.equal(r.code, 3);
  assert.match(r.err, /no evening questions for Three: run the factory-spec-reviewer in mode Night questions again/);
  assert.equal(s.board().night, undefined);
  s.questions(QUESTIONS, RUN, ["One", "Two", "Three"]);
  assert.equal((await s.run("night", "start", "cap-a", "--anyway", "ok")).code, 0);
});

test("night check names a project without components, unless its walking skeleton is a job", async () => {
  const s = await nightRepo({ components: {} });
  const point = "no components yet: the walking skeleton job comes first";
  assert.ok((await s.run("night", "check", "all")).data.points.includes(point));
  s.setBoard((b) => { b.jobs = [{ id: "001-ws", feature: "Walking skeleton: x", branch: "factory/001-ws", stage: "build", waitingFor: null, lead: null }]; });
  assert.ok(!(await s.run("night", "check", "all")).data.points.includes(point));
});

test("night check lists what could fill free slots", async () => {
  const s = await nightRepo();
  const r = await s.run("night", "check", "cap-a");
  assert.deepEqual([r.code, r.data.fill], [0, ["Side job"]]);
  assert.deepEqual((await s.run("night", "check", "all")).data.fill, []);
});

test("night check also lists lines that can fill once their predecessor merged", async () => {
  const s = await nightRepo({ lines: `${LINES}- [ ] Hidden (after: One)\n- [ ] Look (after: One, design)\n` });
  assert.deepEqual((await s.run("night", "check", "cap-a")).data.fill, ["Side job", "Hidden"]);
});

test("a new run takes over a fill job that still works", async () => {
  const s = await nightRepo();
  s.setBoard((b) => { b.jobs = [job("001-old", { fill: true, night: "2026-12-09" })]; });
  await s.start("cap-a");
  assert.deepEqual([s.job("001-old").fill, s.job("001-old").night, s.board().night.only], [undefined, RUN, undefined]);
});

test("night start in a project with staging asks for a check of staging, so that the night starts from a green one", async () => {
  const s = await nightRepo();
  s.questions();
  s.files({ "factory/project.json": JSON.stringify({ ...JSON.parse(s.read("factory/project.json")), mainBranch: "staging", releaseBranch: "main" }) });
  git(s.repo, "switch", "-q", "-c", "staging");
  git(s.repo, "commit", "-qam", "staging");
  const r = await s.run("night", "start", "cap-a", "--until", "07:00", "--anyway", "the hook can wait");
  assert.equal(r.code, 0, r.err);
  assert.equal(typeof s.board().staging?.wanted?.why, "string");
  assert.equal(r.c.calls.filter((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "run" && x.args.some((/** @type {string} */ a) => a.startsWith("staging-"))).length, 1);
});
