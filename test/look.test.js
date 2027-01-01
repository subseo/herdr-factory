// The look: while the human is there, a job that changed what somebody sees does not merge before they have looked at it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../src/config.js";
import { visibleFiles } from "../src/look.js";
import { releaseText } from "../src/release-report.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, patchJob, setManager, startedJob } from "./helpers/job-setup.js";
import { patchBoard, run } from "./helpers/staging-setup.js";

const ID = "001-export", UI = { reviewers: { ui: { paths: ["ui/**"] }, code: { always: true } } };

/** A job with these changes whose gate has passed, in a project without staging. @param {{files?: Record<string, string>, mode?: string, auto?: object, job?: object, decision?: string}} [opts] */
async function gated({ files = { "ui/a.ts": "a\n" }, mode = "supervised", auto = { on: true, left: null, mode: "supervised" }, job = {}, decision = "VERDICT: APPROVE\n" } = {}) {
  const s = await startedJob({ config: { ...CONFIG, ...UI } });
  setManager(s.repo);
  commit(s.jobWt, files);
  writeFiles(s.jobDir, { "decision.md": decision });
  const tip = git(s.jobWt, "rev-parse", "HEAD");
  patchJob(s, (j) => Object.assign(j, { stage: "review", mode, gatePassed: tip, ...job }));
  patchBoard(s, (b) => { b.auto = auto; });
  const j = () => s.board().jobs[0];
  return { ...s, tip, j, state: () => [j().stage, j().waitingFor] };
}

test("what somebody sees: the paths of the ui and ux reviewers, without tests", () => {
  const config = validateConfig({ version: 1, reviewers: { ui: { paths: ["ui/**"] }, ux: { paths: ["app/views/**"] }, code: { paths: ["src/**"] } } });
  assert.deepEqual(visibleFiles(config, ["ui/a.ts", "ui/a.test.ts", "ui/e2e/b.spec.ts", "app/views/x.html", "src/a.ts"]), ["ui/a.ts", "app/views/x.html"]);
  assert.deepEqual(visibleFiles(validateConfig({ version: 1, reviewers: { ui: { always: true } } }), ["ui/a.ts"]), [], "without paths nobody knows");
});

test("AC13 supervised and manual: approve refuses before the look and names the command; the human's approve there lets it merge", async () => {
  for (const auto of [{ on: true, left: null, mode: "supervised" }, { on: false, left: null }]) {
    const s = await gated({ auto });
    const no = await run(s, "approve", ID);
    assert.equal(no.code, 3);
    assert.match(no.data.error, /^001-export changed what the human sees \(ui\/a\.ts\), .*: run factory hold 001-export manual check/);
    const held = await run(s, "hold", ID, "manual", "check");
    assert.deepEqual([held.code, held.data.look, s.state(), s.j().lookDue], [0, ["ui/a.ts"], ["needs-human", "manual check"], true]);
    const yes = await run(s, "approve", ID);
    assert.equal(yes.code, 0, yes.data.error);
    assert.deepEqual([s.state()[0], s.j().lookedAt, s.j().lookDue], ["merging", s.tip, undefined]);
  }
});

test("AC13 nobody has to look in the standard mode, at a job started in it, one from before there were modes, or one without a visible change", async () => {
  const standard = { on: true, left: null, mode: "standard" };
  /** @type {Parameters<typeof gated>[0][]} */
  const none = [{ auto: standard }, { mode: "standard" }, { job: { mode: undefined } }, { files: { "src/types.ts": "b\n" } }, { files: { "ui/a.test.ts": "t\n" } }];
  for (const opts of none) {
    const s = await gated(opts);
    assert.equal((await run(s, "approve", ID)).code, 0, JSON.stringify(opts));
  }
});

test("AC13 a rework takes the look back; its files cannot say that somebody has looked", async () => {
  const s = await gated({ job: { lookedAt: "x", stage: "merge-queue" } });
  writeFiles(s.repo, { "note.md": "bigger\n" });
  assert.equal((await run(s, "rework", ID, "note.md")).code, 0);
  assert.equal(s.j().lookedAt, undefined);
  patchJob(s, (j) => { j.gatePassed = s.tip; });
  writeFiles(s.jobDir, { "decision.md": "VERDICT: APPROVE\nlookedAt: yes\n", "status/lead.json": JSON.stringify({ lookedAt: s.tip }) });
  assert.equal((await run(s, "approve", ID)).code, 3);
});

test("AC13 the human's yes to an escalate counts, and the job goes on to the look", async () => {
  const s = await gated({ job: { stage: "needs-human", waitingFor: "escalate" } });
  const r = await run(s, "approve", ID);
  assert.deepEqual([r.code, r.data.waitingFor, s.state(), s.board().mergeQueue], [0, "manual check", ["needs-human", "manual check"], []]);
  assert.equal((await run(s, "approve", ID)).code, 0);
  assert.equal(s.state()[0], "merging");
});

test("AC13 the switch to standard lets the jobs go that wait only for the look", async () => {
  const held = { stage: "needs-human", waitingFor: "manual check", lookDue: true };
  const s = await gated({ job: held });
  const r = await run(s, "auto", "standard");
  assert.deepEqual([r.code, r.data.gone, s.state(), s.j().lookDue, s.j().lookedAt], [0, [ID], ["merging", null], true, undefined]);
  const night = await gated({ job: held });
  writeFiles(night.repo, { "factory/backlog.md": "# Backlog\n\n- [ ] Something\n", "factory/night/2026-12-10/questions.md": "# Questions\n\n## Features read\n- Something\n" });
  const n = await run(night, "night", "start", "1", "--decide", "--anyway", "ok");
  assert.deepEqual([n.data.error, n.data.gone], [undefined, [ID]]);
  /** @type {[string, Parameters<typeof gated>[0]][]} */
  const stays = [...["- Press it\n", "Press it\n"].map((t) => /** @type {[string, Parameters<typeof gated>[0]]} */ (["steps nobody numbered", { job: held, decision: `VERDICT: APPROVE\n\n## Manual check (2 min)\n${t}` }])),
    ["steps of the approver", { job: held, decision: "VERDICT: APPROVE\n\n## Manual check\n1. Press it\n" }], ["the gate is older", { job: { ...held, gatePassed: "b".repeat(40) } }], ["no look", { job: { ...held, lookDue: undefined } }],
    ["another check", { job: { ...held, waitingFor: "escalate" } }], ["parked", { job: { ...held, parked: { why: "x", at: "", stage: "review", waitingFor: null } } }]];
  for (const [what, opts] of stays) {
    const t = await gated(opts);
    assert.deepEqual([(await run(t, "auto", "standard")).data.gone, t.state()[0]], [undefined, "needs-human"], what);
  }
  const same = await gated({ job: held });
  assert.equal((await run(same, "auto", "supervised", "--jobs", "2")).data.gone, undefined, "the human is still there");
});

test("AC13 the human's yes is about what they saw: what changed after it asks again", async () => {
  const s = await gated();
  await run(s, "hold", ID, "manual", "check");
  assert.equal(s.j().lookAt, s.tip);
  commit(s.jobWt, { "src/b.ts": "nothing to see\n" });
  commit(s.jobWt, { "ui/other.ts": "new\n" });
  const no = await run(s, "approve", ID);
  assert.deepEqual([no.code, no.data.look, s.state()], [3, ["ui/other.ts"], ["needs-human", "manual check"]]);
  assert.equal((await run(s, "hold", ID, "manual", "check")).code, 0);
  assert.equal((await run(s, "approve", ID)).code, 0);
  assert.deepEqual([s.state()[0], s.j().lookedAt, s.j().lookAt], ["merging", git(s.jobWt, "rev-parse", "HEAD"), undefined]);
  // Seen, and then the lead changes it once more before an escalate lets it go on.
  const tip = commit(s.jobWt, { "ui/a.ts": "again\n" });
  patchJob(s, (j) => Object.assign(j, { stage: "review", gatePassed: git(s.jobWt, "rev-parse", "HEAD") }));
  assert.deepEqual([(await run(s, "approve", ID)).data.look, tip === null], [["ui/a.ts"], false]);
});

test("AC15 the release names what went on without the look, and nothing of a job the human has looked at", async () => {
  const s = await startedJob(), base = git(s.repo, "rev-parse", "HEAD"), dir = "factory/history/001-export", AC = "# Export\n- **AC1** [manual] print it\n", STEPS = "APPROVE\n\n## Manual check\n1. Press it\n";
  const byHand = async (/** @type {object} */ job, decision = STEPS) => {
    commit(s.repo, { [`${dir}/spec.md`]: `${AC}<!-- ${Math.random()} -->\n`, [`${dir}/decision.md`]: decision });
    const text = await releaseText(s.ctx(), s.repo, /** @type {any} */ ({ jobs: [{ id: ID, feature: "Export", ...job }] }), /** @type {any} */ ({ version: "1.0.0", try: 1, sha: git(s.repo, "rev-parse", "HEAD"), base, state: "checked", at: "", check: "check-1" }));
    return /## Look at by hand\n((?:- .*\n)+)/.exec(text)?.[1].trim().split("\n").map((l) => l.replace(/^- 001-export: /, "")) ?? [];
  };
  assert.deepEqual(await byHand({ lookDue: true }), ["AC1\\*\\* \\[manual\\] print it", "what it changed in the app, which nobody has looked at", "Press it"]);
  assert.deepEqual(await byHand({ lookedAt: "a" }), []);
  assert.equal((await byHand({ lookedAt: "a" }, "APPROVE\n")).length, 1, "nobody showed them the manual criterion");
  assert.equal((await byHand({})).length, 2);
});
