// Who answers in a night run: approve, rework and answer with --night or --human; parking.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { designJob, nightRepo } from "./helpers/night.js";
import { sends, passGate } from "./helpers/job-setup.js";

const SPEC = "# One\n\nAC1 [unit]\n\n## Check changes\n- test lines: fewer\n";
const PASS = `VERDICT: PASS\nSpec: ${createHash("sha256").update(SPEC).digest("hex")}\n\n## Coverage\n| a | AC1 |\n\n## Assumptions\n- reversible: 100 rows (a constant)\n\n## Not proven for real\nNone.\n\n## CHANGES\nNone.\n`;

/** A run on cap-a with 001-one active at `fields`. @param {object} fields @param {{review?: string|null, start?: string[], maxParallel?: number}} [o] */
async function inRun(fields, { review = PASS, start = ["cap-a"], maxParallel } = {}) {
  const s = await nightRepo({ lines: "- [x] One (cap: cap-a) → 001-one\n- [ ] Two (cap: cap-a, after: One)\n- [ ] Open (cap: cap-a)\n", ...(maxParallel ? { maxParallel } : {}) });
  s.setBoard((b) => { b.jobs = [{ id: "001-one", feature: "One", branch: "factory/001-one", stage: "plan", capability: "cap-a", waitingFor: null, lead: "lead-x001", space: "sp", ...fields }]; });
  mkdirSync(join(s.repo, "factory/jobs/001-one"), { recursive: true });
  s.files({ "factory/jobs/001-one/spec.md": SPEC, "note.md": "do it\n", ...(review ? { "factory/jobs/001-one/spec-review.md": review } : {}) });
  await s.start(...start);
  return s;
}
const held = (/** @type {string} */ waitingFor, more = {}) => ({ stage: "needs-human", waitingFor, ...more });
/** @param {any} s @param {RegExp} why @param {number} code @param {string[]} args */
async function refused(s, why, code, ...args) {
  const before = s.read("factory/board.json");
  const r = await s.run(...args);
  assert.equal(r.code, code, `${args.join(" ")}: ${r.err}`);
  assert.match(r.err, why);
  assert.equal(s.read("factory/board.json"), before);
  assert.equal(sends(r.c).length, 0);
}
const sentText = (/** @type {any} */ r) => sends(r.c).map((a) => a.join(" ")).join("\n");

test("a job in scope needs --night or --human; both ways are named", async () => {
  const s = await inRun(held("spec check"));
  await refused(s, /001-one is in the night run: --night "<why>" decides for the human, --human passes on their own answer/, 3, "approve", "001-one");
  await refused(s, /001-one is in the night run/, 3, "rework", "001-one", "note.md");
  await refused(s, /001-one is in the night run/, 3, "answer", "001-one:spec", "Approve");
  await refused(s, /--night needs a reason/, 2, "approve", "001-one", "--night", " ");
  await refused(s, /--night or --human, not both/, 2, "approve", "001-one", "--night", "x", "--human");
});

test("approve --night in the spec check records the decision and approves no check change", async () => {
  const s = await inRun(held("spec check", { specCheckChanges: ["test lines"] }));
  const r = await s.run("approve", "001-one", "--night", "the review passed");
  assert.equal(r.code, 0, r.err);
  const j = s.job("001-one");
  assert.deepEqual([j.stage, j.specApproved, j.approvedCheckChanges], ["spec", true, undefined]);
  assert.match(r.data.warning, /check changes are not approved at night: test lines/);
  assert.deepEqual(s.board().night.decisions, [{ at: s.now.toISOString(), job: "001-one", check: "spec check", choice: "approve", why: "the review passed" }]);
  assert.match(sentText(r), /lead-x001 go/);
});

test("approve --night in the spec check needs the passed review", async () => {
  const s = await inRun(held("spec check"), { review: null });
  await refused(s, /no JOB\/spec-review\.md yet.*factory night park 001-one/, 3, "approve", "001-one", "--night", "x");
});

test("--human works as today and is not recorded", async () => {
  const s = await inRun(held("spec check", { specCheckChanges: ["test lines"] }), { review: null });
  const r = await s.run("approve", "001-one", "--human");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.job("001-one").approvedCheckChanges, ["test lines"]);
  assert.deepEqual(s.board().night.decisions, []);
});

test("a plain shell is the human and needs no flag; without a run nothing changes", async () => {
  const s = await inRun(held("spec check"));
  s.env = {};
  assert.equal((await s.run("approve", "001-one")).code, 0);
  const day = await nightRepo();
  day.setBoard((b) => { b.jobs = [{ id: "001-one", feature: "One", branch: "x", stage: "needs-human", waitingFor: "spec check", lead: "lead-x001" }]; });
  await refused(day, /no night run is on/, 3, "approve", "001-one", "--night", "x");
  assert.equal((await day.run("approve", "001-one", "--human")).code, 0, "--human does nothing without a run");
});

test("--night outside the scope and after --until is refused", async () => {
  const s = await inRun(held("spec check"), { start: ["cap-a", "--until", "23:59"] });
  s.setBoard((b) => { b.jobs.push({ ...b.jobs[0], id: "002-side" }); });
  await refused(s, /002-side is not in the scope/, 3, "approve", "002-side", "--night", "x");
  assert.equal((await s.run("approve", "002-side")).code, 0, "outside the scope no flag is needed");
  s.now = new Date(s.now.getTime() + 24 * 3600e3);
  const r = await s.run("approve", "001-one", "--night", "x");
  assert.equal(r.code, 3);
  assert.match(r.err, /no night run is on/);
  assert.equal(s.job("001-one").waitingFor, "spec check");
  assert.ok(s.board().night.ended);
});

test("a run that expires before the board is locked decides nothing", async () => {
  const s = await inRun(held("spec check"), { start: ["cap-a", "--until", "23:59"] });
  const until = Date.parse(s.board().night.until);
  let n = 0;
  const { updateBoard } = await import("../src/board.js");
  const { answerAs } = await import("../src/night-run.js");
  const c = s.ctx({ now: () => new Date(n++ ? until : until - 1) });
  const values = { night: "x" };
  assert.equal(answerAs(s.board(), s.job("001-one"), values, c), "manager");
  await assert.rejects(updateBoard(s.repo, (b) => { answerAs(b, b.jobs[0], values, c); b.jobs[0].stage = "spec"; }), /no night run is on/);
  assert.equal(s.job("001-one").stage, "needs-human");
});

test("the manual check at night queues the merge; the gate's own APPROVE needs no flag", async () => {
  const s = await inRun(held("manual check"));
  // Only the human's yes stands above the gate.
  passGate(s);
  s.setBoard((b) => { delete b.jobs[0].gatePassed; });
  await refused(s, /the gate has not passed at .*: the lead runs factory gate 001-one/, 3, "approve", "001-one", "--night", "steps go on the list");
  passGate(s);
  assert.equal((await s.run("approve", "001-one", "--night", "steps go on the list")).code, 0);
  assert.equal(s.job("001-one").stage, "merging");
  assert.equal(s.board().night.decisions[0].check, "manual check");
  const g = await inRun({ stage: "review" });
  passGate(g);
  assert.equal((await g.run("approve", "001-one")).code, 0);
  assert.equal(g.job("001-one").stage, "merging");
});

test("an ESCALATE and a findings check are never approved at night", async () => {
  for (const why of ["escalate", "findings check", "something else"]) {
    const s = await inRun(held(why));
    await refused(s, /factory night park 001-one "<question>"/, 3, "approve", "001-one", "--night", "x");
  }
});

test("rework --night: spec again in the spec check, twice after an ESCALATE, nowhere else", async () => {
  const s = await inRun(held("spec check"));
  await refused(s, /--night takes no --design/, 2, "rework", "001-one", "note.md", "--design", "A", "--night", "x");
  const r = await s.run("rework", "001-one", "note.md", "--night", "Q1 says 1000");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.job("001-one").specApproved, undefined);
  assert.match(sentText(r), /spec again – apply /);
  assert.match(s.board().night.decisions[0].choice, /^rework .*note\.md$/);
  for (const n of [1, 2]) {
    s.setBoard((b) => Object.assign(b.jobs[0], held("escalate")));
    const e = await s.run("rework", "001-one", "note.md", "--night", `try ${n}`);
    assert.equal(e.code, 0, e.err);
    assert.equal(s.job("001-one").stage, "review");
  }
  s.setBoard((b) => Object.assign(b.jobs[0], held("escalate")));
  await refused(s, /already sent back twice.*factory night park/, 3, "rework", "001-one", "note.md", "--night", "x");
  for (const why of ["manual check", "findings check"]) {
    s.setBoard((b) => Object.assign(b.jobs[0], held(why)));
    await refused(s, /factory night park/, 3, "rework", "001-one", "note.md", "--night", "x");
  }
});

test("a design pick at night needs the review and an artboard, never none", async () => {
  const s = await designJob(await inRun(held("design check", { design: true })), "001-one");
  await refused(s, /never without a design/, 3, "approve", "001-one", "--design", "none", "--night", "x");
  const r = await s.run("answer", "001-one:design", "A", "--night", "closest to the list");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.job("001-one").designPick, "A");
  assert.deepEqual(s.board().night.decisions.map((/** @type {any} */ d) => [d.check, d.choice]), [["design check", "approve --design A"]]);
  const no = await designJob(await inRun(held("design check", { design: true }), { review: null }), "001-one");
  await refused(no, /no JOB\/spec-review\.md yet/, 3, "approve", "001-one", "--design", "A", "--night", "x");
});

const ask = (/** @type {string|null} */ job, id = "q1") => ({ id, job, from: "lead-x001", text: "Which?", options: ["A", "B"], links: [], asked: "2026-12-10T11:00:00Z", answer: null, answeredAt: null, delivered: null });

test("a lead's question at night is answered by the manager and says so", async () => {
  const s = await inRun({});
  s.setBoard((b) => { b.questions = [ask("001-one"), ask(null, "q2")]; });
  await refused(s, /001-one is in the night run/, 3, "answer", "q1", "A");
  const r = await s.run("answer", "q1", "A", "--night", "as the capability says");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.board().questions[0].answeredBy, "manager");
  assert.match(sentText(r), /answer to q1 from the manager at night: A/);
  assert.deepEqual(s.board().night.decisions.map((/** @type {any} */ d) => [d.job, d.check, d.choice, d.why]), [["001-one", "question q1: Which?", "A", "as the capability says"]]);
  assert.equal((await s.run("answer", "q2", "A")).code, 0, "the manager's own question needs no flag");
});

test("park in a check keeps the check: the human's approve starts the plan", async () => {
  const s = await inRun(held("spec check"));
  const p = await s.run("night", "park", "001-one", "Delete old files?");
  assert.equal(p.code, 0, p.err);
  assert.deepEqual(s.job("001-one").parked, { why: "Delete old files?", at: s.now.toISOString(), stage: "needs-human", waitingFor: "spec check" });
  await refused(s, /001-one is parked for the human/, 3, "approve", "001-one", "--night", "x");
  const q = (await s.run("questions")).data.questions;
  assert.match(q[0].body, /^Delete old files\?/);
  // Also after the run.
  assert.equal((await s.run("night", "stop")).code, 0);
  const r = await s.run("approve", "001-one");
  assert.equal(r.code, 0, r.err);
  const j = s.job("001-one");
  assert.deepEqual([j.stage, j.specApproved, j.parked, s.board().mergeQueue], ["spec", true, undefined, []]);
});

test("a job parked while it worked goes back to its stage and never to the merge queue", async () => {
  const s = await inRun({});
  assert.equal((await s.run("night", "park", "001-one", "Which provider?")).code, 0);
  const j = s.job("001-one");
  assert.deepEqual([j.stage, j.waitingFor, j.parked.stage], ["needs-human", "parked", "plan"]);
  await refused(s, /nothing to approve.*factory rework 001-one/, 3, "approve", "001-one", "--human");
  const q = (await s.run("questions")).data.questions[0];
  assert.deepEqual([q.id, q.options.map((/** @type {any} */ o) => o.label)], ["001-one:parked", ["Rework"]]);
  const r = await s.run("answer", "001-one:parked", "Rework", "--note", "Provider X", "--human");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([s.job("001-one").stage, s.job("001-one").waitingFor, s.job("001-one").parked], ["plan", null, undefined]);
  assert.match(sentText(r), /go on – apply JOB\/rework-1\.md/);
});

test("the answer to its last open question brings a parked job back", async () => {
  const s = await inRun({ stage: "review" });
  s.setBoard((b) => { b.questions = [ask("001-one"), ask("001-one", "q2")]; });
  await s.run("night", "park", "001-one", "q1 and q2");
  assert.deepEqual((await s.run("questions")).data.questions.find((/** @type {any} */ q) => q.id === "001-one:parked").options, []);
  await refused(s, /001-one is parked for the human/, 3, "answer", "q1", "A", "--night", "x");
  await s.run("answer", "q1", "A", "--human");
  assert.equal(s.job("001-one").stage, "needs-human");
  await s.run("answer", "q2", "B", "--human");
  assert.deepEqual([s.job("001-one").stage, s.job("001-one").parked], ["review", undefined]);
});

test("park refuses without a run, outside the scope, in the merge and while queued", async () => {
  const s = await inRun({ stage: "merging" });
  await refused(s, /factory hold 001-one escalate/, 3, "night", "park", "001-one", "x");
  s.setBoard((b) => { b.jobs[0].stage = "queued"; });
  await refused(s, /is queued/, 3, "night", "park", "001-one", "x");
  s.setBoard((b) => { b.jobs[0].stage = "plan"; b.jobs.push({ ...b.jobs[0], id: "002-side" }); });
  await refused(s, /002-side is not in the scope/, 3, "night", "park", "002-side", "x");
  await refused(s, /usage/, 2, "night", "park", "001-one");
  await s.run("night", "stop");
  await refused(s, /no night run is on/, 3, "night", "park", "001-one", "x");
});

test("a parked job that reports on keeps its question: no hold opens the way for the manager", async () => {
  const s = await inRun({ stage: "review" });
  await s.run("night", "park", "001-one", "Delete old rows?");
  for (const why of [["manual", "check"], ["escalate"]]) {
    assert.equal((await s.run("hold", "001-one", ...why)).code, 0);
    assert.equal(s.job("001-one").parked.why, "Delete old rows?");
    assert.equal(s.job("001-one").waitingFor, why.join(" "));
    await refused(s, /is parked for the human: Delete old rows\?/, 3, "approve", "001-one", "--night", "on the list");
  }
  s.files({ "note.md": "x" });
  await refused(s, /is parked for the human/, 3, "rework", "001-one", "note.md", "--night", "x");
  assert.match((await s.run("night", "report")).data.report, /- 001-one \(escalate\): Delete old rows\?/);
  await s.run("hold", "001-one", "manual", "check");
  assert.equal((await s.run("approve", "001-one", "--human")).code, 0);
  assert.equal(s.job("001-one").parked, undefined);
});

test("the run's job is merged before waiting fill jobs; a fill job goes last", async () => {
  const s = await inRun({ stage: "merging" });
  s.setBoard((b) => {
    for (const [id, o] of [["002-f", { stage: "merge-queue", fill: true }], ["003-f", { stage: "merge-queue", fill: true }], ["004-r", {}], ["005-f", { fill: true }]])
      b.jobs.push({ ...b.jobs[0], id, feature: id, branch: `factory/${id}`, lead: `lead-x${String(id).slice(0, 3)}`, stage: "review", ...Object(o) });
    b.mergeQueue = ["001-one", "002-f", "003-f"];
    b.night.jobs = b.jobs.map((/** @type {any} */ j) => j.id);
  });
  passGate(s, "004-r");
  assert.equal((await s.run("approve", "004-r")).code, 0);
  assert.deepEqual(s.board().mergeQueue, ["001-one", "004-r", "002-f", "003-f"]);
  // A job of another day has no right of way: that fill job is a normal job by then.
  s.setBoard((b) => { b.jobs.push({ ...b.jobs[3], id: "006-day", feature: "006-day", branch: "factory/006-day", lead: "lead-x006", stage: "review", night: "2026-01-01" }); });
  passGate(s, "006-day");
  assert.equal((await s.run("approve", "006-day")).code, 0);
  assert.equal(s.board().mergeQueue.at(-1), "006-day");
  s.setBoard((b) => { b.mergeQueue.pop(); });
  passGate(s, "005-f");
  assert.equal((await s.run("approve", "005-f")).code, 0);
  assert.deepEqual(s.board().mergeQueue, ["001-one", "004-r", "002-f", "003-f", "005-f"]);
});
