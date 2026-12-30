// The rules of a night run (src/night.js) and the evening's questions (src/night-questions.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBacklog } from "../src/backlog.js";
import { activeNight, canFill, inScope, nextNightLine, nightDone, parseUntil, scopeLines, slotRank } from "../src/night.js";
import { fillAnswers, parseNightQuestions } from "../src/night-questions.js";

const NOW = new Date("2026-12-22T22:00:00Z");
/** @param {object} [o] @returns {any} */
const night = (o = {}) => ({ run: "2026-12-22", cap: null, titles: [], decide: false, jobs: [], started: NOW.toISOString(), until: null, ended: null, why: null,
  autoBefore: { on: false, left: null }, linesBefore: [], accepted: null, decisions: [], reported: false, ...o });
/** @param {any} n @param {any[]} [jobs] @returns {any} */
const board = (n, jobs = []) => ({ night: n, jobs, queue: [], mergeQueue: [], questions: [], auto: { on: true, left: null } });

test("activeNight: not without a run, not after its end or until", () => {
  assert.equal(activeNight(board(undefined), NOW), null);
  assert.ok(activeNight(board(night()), NOW));
  assert.equal(activeNight(board(night({ ended: "2026-12-22T23:00:00Z" })), NOW), null);
  assert.ok(activeNight(board(night({ until: "2026-12-22T22:00:01Z" })), NOW));
  assert.equal(activeNight(board(night({ until: "2026-12-22T22:00:00Z" })), NOW), null);
});

const LINES = parseBacklog(`- [ ] Side job
- [x] Base → 001-base (cap: cap-a)
- [ ] One – text (cap: cap-a, after: Helper)
- [ ] Two (cap: cap-a, after: one)
- [ ] Helper – needed (after: Deep)
- [ ] Deep
- [ ] Untagged new
## Triage
- [?] Later
`.replace("Base → 001-base (cap: cap-a)", "Base (cap: cap-a) → 001-base"));

test("scopeLines: the capability or the fixed titles, plus every line they wait for", () => {
  assert.deepEqual(scopeLines(night({ cap: "cap-a" }), LINES).map((l) => l.title), ["Base", "One", "Two", "Helper", "Deep"]);
  assert.deepEqual(scopeLines(night({ titles: ["side JOB", "Two"] }), LINES).map((l) => l.title), ["Side job", "One", "Two", "Helper", "Deep"]);
});

test("inScope goes by the run's job ids", () => {
  assert.equal(inScope(night({ jobs: ["001-base"] }), /** @type {any} */ ({ id: "001-base" })), true);
  assert.equal(inScope(night({ cap: "cap-a" }), /** @type {any} */ ({ id: "009-x", capability: "cap-a" })), false);
});

const parked = { why: "?", at: "", stage: "needs-human", waitingFor: "spec check" };
/** @param {string} text @param {any[]} jobs @param {string[]} [merged] @param {number} [max] */
const done = (text, jobs, merged = [], max = 3) =>
  nightDone(board(night({ cap: "cap-a", jobs: jobs.map((j) => j.id) }), jobs), parseBacklog(text), (id) => merged.includes(id), max);

test("nightDone: every line merged, dropped, parked or behind such a line", () => {
  assert.match(done("- [x] A (cap: cap-a) → 001-a\n", [{ id: "001-a", stage: "merged" }], ["001-a"]) ?? "", /merged or parked/);
  const text = "- [x] A (cap: cap-a) → 001-a\n- [ ] B (cap: cap-a, after: A)\n- [ ] C (cap: cap-a, after: B)\n";
  assert.match(done(text, [{ id: "001-a", stage: "needs-human", parked }]) ?? "", /merged or parked/);
  assert.equal(done(text, [{ id: "001-a", stage: "merged" }], ["001-a"]), null, "B can start");
  assert.equal(done(text, [{ id: "001-a", stage: "build" }]), null);
  assert.equal(done(text, [{ id: "001-a", stage: "needs-human", waitingFor: "spec check" }]), null, "a check nobody answered");
  assert.match(done("- [-] A (cap: cap-a) (dropped: no)\n- [ ] B (cap: cap-a, after: A)\n", []) ?? "", /merged or parked/);
});

test("nightDone: a job that waits for a parked one, also through another job, does not keep the run open", () => {
  const text = "- [x] A (cap: cap-a) → 001-a\n- [x] B (cap: cap-a) → 002-b\n- [x] C (cap: cap-a) → 003-c\n";
  const a = { id: "001-a", stage: "needs-human", parked }, b = { id: "002-b", stage: "waiting", waitingFor: "001-a", basedOn: { job: "001-a", sha: "x" } };
  const c = { id: "003-c", stage: "waiting", waitingFor: "002-b" };
  assert.match(done(text, [a, b, c]) ?? "", /merged or parked/);
  assert.equal(done(text, [a, { ...b, stage: "build", waitingFor: null }, c]), null, "it still builds");
  assert.equal(done(text, [{ ...a, parked: undefined, stage: "review" }, b, c]), null);
});

test("canFill: only a plain open line", () => {
  const can = (/** @type {string} */ text) => canFill(parseBacklog(text)[0]);
  assert.equal(can("- [ ] A – text\n"), true);
  assert.equal(can("- [ ] A (after: B)\n"), true);
  for (const t of ["- [ ] A (cap: cap-a)\n", "- [ ] A (design)\n", "- [ ] A (spec check)\n", "- [ ] A (diagnose)\n", "- [ ] A – x (diagnose) (from 003-a)\n", "- [~] A\n", "- [x] A → 001-a\n", "## Triage\n- [ ] A\n",
    // A tag that is not the last bracket does not count as one, but the human meant it.
    "- [ ] A – x (spec check) (from 003-a)\n", "- [ ] A – x (design) (finding F1)\n", "- [ ] A (cap: cap-a) – x\n", "- [ ] A – x (after: B, spec check) (from 003-a)\n"]) assert.equal(can(t), false, t);
});

test("nextNightLine: the run's line first; else a fill line with two free slots", () => {
  const [side, one] = parseBacklog("- [ ] Side\n- [ ] One (cap: cap-a)\n");
  const holds = (/** @type {string} */ stage) => stage === "build";
  const next = (/** @type {any[]} */ ready, /** @type {any[]} */ jobs, o = {}) => {
    const n = night({ cap: "cap-a", ...o });
    return nextNightLine(board(n, jobs), n, ready, [one], 3, holds);
  };
  const run = { id: "001", stage: "build" }, human = { stage: "needs-human", fill: true };
  assert.deepEqual(next([side, one], []), { line: one, fill: false });
  assert.deepEqual(next([side], [run]), { line: side, fill: true });
  assert.equal(next([side], [run, run]), null);
  assert.equal(next([side], [run, { stage: "waiting", fill: true }]), null, "a waiting fill job comes back to its slot");
  assert.equal(next([side], [run], { only: true }), null);
  assert.equal(next([side], [run, human, human, human]), null);
  assert.equal(next([side], [run, human]), null, "it comes back with the human's answer");
  assert.deepEqual(next([side], [run, { ...human, parked }, { ...human, parked }]), { line: side, fill: true });
  assert.deepEqual(next([side, one], [human, human, human]), { line: one, fill: false });
});

test("nightDone: fill jobs neither keep a run open nor end it", () => {
  const text = "- [x] A (cap: cap-a) → 001-a\n";
  for (const stage of ["build", "queued", "waiting"])
    assert.match(done(text, [{ id: "001-a", stage: "merged" }, { id: "002-b", stage, fill: true }], ["001-a"]) ?? "", /merged or parked/, stage);
  // A line of the run that comes after a fill job's line makes that job part of the run.
  assert.equal(done(`${text}- [x] Side → 002-b\n- [ ] Late (cap: cap-a, after: Side)\n`, [{ id: "001-a", stage: "merged" }, { id: "002-b", stage: "spec", fill: true }], ["001-a"]), null);
  const full = [1, 2, 3].map((n) => ({ id: `00${n + 1}-f`, stage: "needs-human", parked, fill: true }));
  for (const stage of ["build", "queued"]) assert.equal(done(text, [{ id: "001-a", stage }, ...full]), null, stage);
});

test("nightDone: an active job without a line keeps the run open; as many parked jobs as slots end it once nothing runs", () => {
  const all = "- [x] A (cap: cap-a) → 001-a\n- [ ] B (cap: cap-a)\n";
  assert.equal(done("- [x] A (cap: cap-a) → 001-a\n", [{ id: "001-a", stage: "merged" }, { id: "002-old", stage: "review" }], ["001-a"]), null);
  assert.equal(done(all, [{ id: "001-a", stage: "needs-human", parked }], [], 2), null);
  assert.equal(done(all, [{ id: "001-a", stage: "needs-human", parked }, { id: "002-x", stage: "plan" }], [], 1), null);
  assert.match(done(all, [{ id: "001-a", stage: "needs-human", parked }], [], 1) ?? "", /1 job is parked/);
});

test("parseUntil: the next time it is that late, local time", () => {
  const at = (/** @type {number} */ d, /** @type {number} */ h, m = 0) => new Date(2026, 11, d, h, m);
  assert.deepEqual(parseUntil("07:00", at(22, 23)), at(23, 7));
  assert.deepEqual(parseUntil("07:00", at(23, 6)), at(23, 7));
  assert.deepEqual(parseUntil("7:30", at(23, 7, 30)), at(24, 7, 30));
  for (const bad of ["25:00", "07:60", "7", "", "07:00x"]) assert.equal(parseUntil(bad, NOW), null, bad);
});

const Q = `# Questions

### Q1
How many rows at most?
More text.
- 100
- 1000
Recommended: 100 – fast enough
Features: One, Two
Answer: 1000

### Q2
Which look?
- A
- B
Recommended: A – as the list
Features: Two
Answer:

## Settled
- CSV (brief B2)
`;

test("parseNightQuestions reads the questions; an empty answer is no problem of the format", () => {
  for (const text of [Q, Q.replaceAll("\n", "\r\n")]) {
    const r = parseNightQuestions(text);
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.questions.map((q) => [q.id, q.text, q.options, q.recommended, q.features, q.answer]),
      [["Q1", "How many rows at most? More text.", ["100", "1000"], "100 – fast enough", "One, Two", "1000"], ["Q2", "Which look?", ["A", "B"], "A – as the list", "Two", ""]]);
  }
  assert.deepEqual(parseNightQuestions("# Questions\nNone.\n\n## Settled\n"), { questions: [], problems: [] });
});

test("parseNightQuestions names the line of each problem", () => {
  const p = (/** @type {string} */ t) => parseNightQuestions(t).problems;
  assert.deepEqual(p(Q.replace("Recommended: A – as the list\n", "")), ["line 12: Q2 has no Recommended: line"]);
  assert.deepEqual(p(Q.replace("Features: Two\n", "")), ["line 12: Q2 has no Features: line"]);
  assert.deepEqual(p(Q.replace("Answer:\n", "")), ["line 12: Q2 has no Answer: line"]);
  assert.deepEqual(p(Q.replace("### Q2", "### Q1")), ["line 12: Q1 is there twice"]);
  assert.deepEqual(p(Q.replace("- B\n", "")), ["line 12: Q2 needs 2 to 4 options, it has 1"]);
  assert.deepEqual(p(Q.replace("Which look?\n", "")), ["line 12: Q2 has no question text"]);
  assert.deepEqual(p(Q.replace("### Q2", "### Two")), ['line 12: "Two" is no Q<n>']);
  const eleven = Array.from({ length: 11 }, (_, i) => `### Q${i + 1}\nx?\n- a\n- b\nRecommended: a\nFeatures: x\nAnswer: a\n`).join("");
  assert.deepEqual(p(eleven), ["line 71: more than 10 questions: the rest belongs under ## Assumed"]);
});

test("fillAnswers writes the recommendation into each empty answer, nothing else", () => {
  const r = fillAnswers(Q);
  assert.deepEqual(r.filled, [{ id: "Q2", answer: "as recommended: A – as the list", text: "Which look?" }]);
  assert.equal(r.text, Q.replace("Answer:\n", "Answer: as recommended: A – as the list\n"));
});

test("slotRank: merging first, a fill job last while its run is on", () => {
  const rank = (/** @type {any} */ job, n = night({ run: "r" })) => slotRank(board(n, [job]), job, NOW);
  const fill = { stage: "build", fill: true, night: "r" };
  assert.equal(rank({ stage: "merging" }), 1);
  assert.equal(rank({ ...fill, stage: "merging" }), 1);
  assert.equal(rank({ stage: "build", night: "r" }), 2);
  assert.equal(rank(fill), 3);
  assert.equal(rank({ ...fill, night: "old" }), 2);
  assert.equal(rank(fill, night({ run: "r", ended: NOW.toISOString() })), 2);
  assert.equal(rank(fill, night({ run: "r", until: "2026-12-22T21:00:00Z" })), 2, "its time is over, nobody closed it");
  assert.equal(slotRank(board(undefined), /** @type {any} */ (fill), NOW), 2);
});
