import { test } from "node:test";
import assert from "node:assert/strict";
import { autopilotStall, EVERY_MS, REPEAT_MS, STALL_MS, stallStep, withOwnTurn } from "../src/stall.js";

const min = 60_000;
/** @param {Partial<import("../src/stall.js").WatchJob>} [over] @returns {import("../src/stall.js").WatchJob} */
const job = (over) => ({ id: "001-export", stage: "review", waitingFor: null, lead: "done", leadName: "lead-001", working: false, updated: 1, blocked: [], turns: 1, asked: false, pendingReport: null, mainBranch: "main", ...over });

/** Runs the watch's rounds: [minute, jobs][] → the lines per round. @param {[number, import("../src/stall.js").WatchJob[]][]} rounds */
function rounds(rounds) {
  let state = new Map();
  return rounds.map(([m, jobs]) => { const r = stallStep(state, jobs, m * min); state = r.state; return r.lines.map((l) => l.text); });
}
const LINE = "stalled: 001-export – the lead ended its turn, for 15 min. Run: hc read lead-001, then hc send lead-001 'go on from your files'";

test("watch AC5 the times", () => { assert.deepEqual([STALL_MS, REPEAT_MS, EVERY_MS], [15 * min, 60 * min, 5 * min]); });

test("watch AC5 a lead that ended its turn is stalled after 15 min, also while another job works", () => {
  const other = job({ id: "002-x", working: true });
  assert.deepEqual(rounds([[0, [job(), other]], [10, [job(), other]], [15, [job(), other]]]), [[], [], [LINE]]);
});

test("watch AC5 the time counts from the last round something worked, not from the status file", () => {
  assert.deepEqual(rounds([[0, [job({ working: true })]], [30, [job({ working: true })]], [35, [job()]], [45, [job()]]]).at(-1), [LINE]);
  assert.deepEqual(rounds([[0, [job({ working: true })]], [30, [job({ working: true })]], [35, [job()]]]).at(-1), []);
});

test("watch AC5 no stall: working, a fresh status file, needs-human, waiting, queued, behind a merging job", () => {
  const quiet = [job({ working: true }), job({ stage: "needs-human" }), job({ stage: "waiting", waitingFor: "002" }), job({ stage: "queued" }), job({ asked: true })];
  for (const j of quiet) assert.deepEqual(rounds([[0, [j]], [40, [j]]])[1], [], j.stage);
  assert.deepEqual(rounds([[0, [job()]], [20, [job({ updated: 2 })]], [30, [job({ updated: 2 })]]]).flat(), []);
  const both = [job({ stage: "merge-queue" }), job({ id: "002-x", stage: "merging", working: true })];
  assert.deepEqual(rounds([[0, both], [40, both]]).flat(), []);
});

test("watch AC5 the reasons", () => {
  const reason = (/** @type {object} */ over) => /– (.*), for/.exec(rounds([[0, [job(over)]], [20, [job(over)]]])[1][0])?.[1];
  assert.equal(reason({ lead: "not running" }), "the lead is not running");
  assert.equal(reason({ lead: "blocked", blocked: ["lead-001"] }), "lead-001 shows a dialog");
  assert.equal(reason({ pendingReport: "lead" }), "a report to you was not delivered");
  assert.equal(reason({ lead: "error" }), "the lead is error");
  assert.equal(reason({ stage: "merge-queue" }), "it is in the merge queue and nobody acts");
  assert.equal(reason({ stage: "merging" }), "it is merging and nobody acts");
  const run = (/** @type {object} */ over) => rounds([[0, [job(over)]], [20, [job(over)]]])[1][0].split(". Run: ")[1];
  assert.equal(run({ lead: "not running" }), "factory job start 001-export");
  assert.equal(run({ lead: "not running", pendingReport: "lead", stage: "merging", blocked: ["dev-001-t1"] }), "factory job start 001-export");
  assert.match(run({ pendingReport: "developer" }), /hc send lead-001 'go on from your files'/);
  assert.equal(run({ stage: "merging" }), "hc read lead-001: ready: factory merge 001-export; no rebase yet: hc send lead-001 'rebase onto main and rerun what changed'");
  assert.equal(run({ blocked: ["dev-001-t1"] }), "hc read dev-001-t1, and tell the human");
});

test("watch AC6 one message per stall, again after 60 min, and again after movement and a new stall", () => {
  const seen = rounds([[0, [job()]], [15, [job()]], [20, [job()]], [70, [job()]], [75, [job()]], [80, [job({ working: true })]], [90, [job()]], [95, [job()]]]);
  assert.deepEqual(seen.map((l) => l.length), [0, 1, 0, 0, 1, 0, 0, 1]);
  assert.match(seen[4][0], /for 75 min/);
});

test("watch AC5 a short turn between two rounds is movement", () => {
  assert.deepEqual(rounds([[0, [job()]], [10, [job({ turns: 2 })]], [20, [job({ turns: 3 })]], [30, [job({ turns: 3 })]]]).flat(), []);
});

test("watch: in a night run a check and an open question are the manager's step", () => {
  const RUN = 'Run: factory status, then answer it with --night "<why>" or factory night park 001-export "<question>"';
  const held = job({ stage: "needs-human", waitingFor: "spec check", night: true });
  assert.deepEqual(rounds([[0, [held]], [15, [held]], [40, [held]], [75, [held]]]),
    [[], [`stalled: 001-export – it waits in the spec check and nobody decided, for 15 min. ${RUN}`], [], [`stalled: 001-export – it waits in the spec check and nobody decided, for 75 min. ${RUN}`]]);
  const asked = job({ asked: true, question: "q3", night: true });
  assert.deepEqual(rounds([[0, [asked]], [15, [asked]]])[1], [`stalled: 001-export – its question q3 is open, for 15 min. ${RUN}`]);
  for (const j of [{ ...held, night: false }, { ...asked, night: false }, job({ stage: "waiting", waitingFor: "002", night: true })])
    assert.deepEqual(rounds([[0, [j]], [40, [j]]])[1], []);
});

const STEP = { why: "2 follow-ups wait for triage", run: "factory triage" };
/**
 * A round of the watch every 5 min while the autopilot's step waits for the manager; returns the minutes in which its line comes.
 * @param {{turn: number, sent?: boolean, working?: boolean, step?: typeof STEP}[]} rounds `turn`: the manager's counter when the round looks;
 *   `sent`: at its end a message with nothing but lines about checks was delivered
 */
function told(rounds) {
  /** @type {import("../src/stall.js").SeenStep|null} */
  let state = null;
  return rounds.flatMap(({ turn, sent = false, working = false, step = STEP }, i) => {
    const r = autopilotStall(state, step, { working, turn }, i * EVERY_MS);
    state = sent ? withOwnTurn(r.state) : r.state;
    return r.line ? [i * 5] : [];
  });
}

test("watch autopilot: the turn that a message about checks causes does not start the 15 minutes again", () => {
  const sent = true;
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 4 }, { turn: 4, sent }, { turn: 5 }, { turn: 5 }]), [15], "cases 10 min apart");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 4, sent }, { turn: 5, sent }, { turn: 6 }]), [15], "a case in every round");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 3 }, { turn: 4 }, { turn: 4 }]), [15], "the turn shows a round later");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 3, sent }, { turn: 5 }, { turn: 5 }]), [15], "two turns at once, for two messages");
  assert.deepEqual(told([{ turn: 0, sent }, { turn: 0, sent }, { turn: 0 }, { turn: 0 }]), [15], "a manager without a turn counter");
});

test("watch autopilot: every other turn of the manager, and a working one, starts the 15 minutes again", () => {
  const sent = true;
  assert.deepEqual(told([{ turn: 3 }, { turn: 4 }, { turn: 4 }, { turn: 4 }, { turn: 4 }]), [20], "a turn without a message");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 5 }, { turn: 5 }, { turn: 5 }, { turn: 5 }]), [20], "one of its own beside the message's");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 4 }, { turn: 5 }, { turn: 5 }, { turn: 5 }, { turn: 5 }]), [25], "one message is good for one turn");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 5 }, { turn: 6 }, { turn: 6 }, { turn: 6 }, { turn: 6 }]), [25], "and for none after a turn of its own");
  assert.deepEqual(told([{ turn: 9, sent }, { turn: 1 }, { turn: 1 }, { turn: 1 }, { turn: 1 }]), [20], "another manager, whose counter is lower");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 3, working: true }, { turn: 4 }, { turn: 4 }, { turn: 4 }]), [20], "it works on the message: only that round counts");
  const other = { ...STEP, why: "x can start" };
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 3, step: other }, { turn: 4, step: other }, { turn: 4, step: other }, { turn: 4, step: other }]), [20], "another step, before the turn shows");
  assert.deepEqual(told([{ turn: 3, sent }, { turn: 4, step: other }, { turn: 5, step: other }, { turn: 5, step: other }, { turn: 5, step: other }, { turn: 5, step: other }]), [25],
    "another step, when the turn has shown: the next one is the manager's own");
});

test("watch autopilot: without a step there is nothing to remember a message for", () => { assert.equal(withOwnTurn(null), null); });

test("AC11 a job that waits for one that is merged is stalled after 15 min", () => {
  const j = job({ stage: "waiting", waitingFor: "002-x", deadWait: { why: "002-x is merged", run: "factory go 001-export" } });
  assert.deepEqual(rounds([[0, [j]], [10, [j]], [15, [j]]]),
    [[], [], ["stalled: 001-export – it waits, but 002-x is merged, for 15 min. Run: factory go 001-export"]]);
});
