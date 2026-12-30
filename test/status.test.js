import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { writeFiles } from "./helpers/git-repo.js";
import { patchJob, startedJob, lastJson } from "./helpers/job-setup.js";
import { HC_LS } from "./helpers/fixtures.js";

test("status: stage from lead.json, live state from hc, the doing line, the latest round's verdicts", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, {
    "status/lead.json": JSON.stringify({ stage: "review", round: 1, doing: "waiting for reviews", tasks: { "t1-x": "merged" } }),
    "status/developer-t1-x.json": JSON.stringify({ terminal: "dev-mr001-t1-x", state: "done", doing: "polish" }),
    "round-1/review-code.md": "VERDICT: PASS\n",
    "round-1/review-security.md": "VERDICT: SKIPPED – x\n",
  });
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: HC_LS, stderr: "" } } } });
  assert.equal(await main(["status", "--json"], c), 0);
  const job = lastJson(c).jobs[0];
  assert.deepEqual([job.id, job.stage, job.round, job.doing], ["001-export", "review", 1, "waiting for reviews"]);
  assert.deepEqual(job.lead, { name: "lead-mr001", live: true, status: "working", broken: false });
  assert.deepEqual(job.tasks, [{ id: "t1-x", state: "merged", terminal: "dev-mr001-t1-x", live: true, status: "idle", doing: "polish", broken: false, pendingReport: null }]);
  assert.deepEqual(job.reviews, { security: "SKIPPED", ux: null, ui: null, code: "PASS", architecture: null });
});

test("status as text: one block per job", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.match(c.output.join("\n"), /001-export  plan .*lead-mr001 not running/);
});

/**
 * Rewrites the board's jobs: each [id, stage, waitingFor, lead] on top of job 001's fields.
 * @param {Awaited<ReturnType<typeof startedJob>>} s @param {Array<[string, string, (string|null)?, (string|null)?]>} rows
 */
const withJobs = (s, rows) => {
  const base = s.board().jobs[0];
  const jobs = rows.map(([id, stage, waitingFor = null, lead = null]) =>
    ({ ...base, id, feature: id.replace(/^\d+-/, ""), branch: `factory/${id}`, stage, waitingFor, lead }));
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), jobs }) });
};

test("status --for approve and rework: the jobs waiting for the human, oldest first", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "needs-human", "spec check"], ["002-b", "review"], ["003-c", "needs-human", "manual check"], ["004-d", "merged"]]);
  for (const action of ["approve", "rework"]) {
    const c = s.ctx();
    assert.equal(await main(["status", "--for", action, "--json"], c), 0);
    assert.deepEqual(lastJson(c), { for: action, candidates: [
      { id: "001-export", feature: "export", stage: "needs-human", waitingFor: "spec check", type: null, size: null },
      { id: "003-c", feature: "c", stage: "needs-human", waitingFor: "manual check", type: null, size: null }] });
  }
});

test("status --for resume: active jobs whose lead is not running", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "build", null, "lead-mr001"], ["002-b", "build", null, "lead-002"], ["003-c", "queued"],
    ["004-d", "merged", null, "lead-004"], ["006-f", "split", null, "lead-006"], ["005-e", "needs-human", "escalate", null]]);
  const live = [{ address: "t40", name: "lead-mr001", cwd: s.jobWt, state: "live" }, { address: "t41", name: "lead-002", cwd: "/x", state: "live" }];
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: live }), stderr: "" } } } });
  assert.equal(await main(["status", "--for", "resume", "--json"], c), 0);
  assert.deepEqual(lastJson(c).candidates.map((/** @type {{id: string}} */ j) => j.id), ["002-b", "005-e"]);
});

test("status --for resume fails when hc ls fails, instead of offering every job", async () => {
  const s = await startedJob();
  const c = s.ctx({ responses: { hc: { ls: { code: 1, stdout: "", stderr: "no server" } } } });
  assert.equal(await main(["status", "--for", "resume"], c), 1);
  assert.match(c.errors.join(""), /hc ls failed: no server/);
});

test("status --for: text lines, none, and an unknown action", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "needs-human", "spec check"]]);
  let c = s.ctx();
  assert.equal(await main(["status", "--for", "approve"], c), 0);
  assert.match(c.output.join("\n"), /^001-export  needs-human  waiting for spec check  – export$/m);
  withJobs(s, [["001-export", "review"]]);
  c = s.ctx();
  assert.equal(await main(["status", "--for", "approve"], c), 0);
  assert.ok(c.output.join("\n").includes("no job to approve"));
  c = s.ctx();
  assert.equal(await main(["status", "--for", "merge"], c), 2);
  assert.match(c.errors.join(""), /usage: factory status \[--for approve\|rework\|resume\]/);
});

test("status --for resume: a job without a lead name whose lead-<n> runs in its worktree is not offered", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "build", null, null]]);
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t9", name: "lead-001", cwd: s.jobWt, state: "live" }] }), stderr: "" } } } });
  assert.equal(await main(["status", "--for", "resume", "--json"], c), 0);
  assert.deepEqual(lastJson(c).candidates, []);
});

test("a split job is neither listed under jobs nor offered for resume", async () => {
  const s = await startedJob();
  const b = s.board(); b.jobs[0].stage = "split";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  assert.deepEqual(lastJson(c).jobs, []);
  const r = s.ctx();
  assert.equal(await main(["status", "--for", "resume", "--json"], r), 0);
  assert.deepEqual(lastJson(r).candidates, []);
});

/** @param {Awaited<ReturnType<typeof startedJob>>} s @param {string} backlog */
const withCap = (s, backlog) => writeFiles(s.repo, {
  "factory/capabilities/cap-x.md": "# X\n\nStatus: approved\n\n## Features\n",
  "factory/capabilities/cap-y.md": "# Y\n\nStatus: done\n\n## Features\n",
  "factory/backlog.md": backlog, "factory/history/000-a/spec.md": "s\n" });

test("status lists capabilities that are not done, with progress", async () => {
  const s = await startedJob();
  withCap(s, "- [x] A – a (cap: cap-x) → 000-a\n- [ ] B – b (cap: cap-x)\n");
  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  assert.deepEqual(lastJson(c).capabilities, [{ id: "cap-x", title: "X", status: "approved", total: 2, merged: 1, started: 1, waiting: 0, dropped: 0 }]);
  const t = s.ctx();
  await main(["status"], t);
  assert.match(t.output.join("\n"), /^cap-x  approved  1\/2 merged$/m);
});

test("status --for approve lists a capability with [~] lines after the jobs", async () => {
  const s = await startedJob();
  withCap(s, "- [x] A – a (cap: cap-x) → 000-a\n- [~] B – b (cap: cap-x)\n");
  const b = s.board();
  b.jobs[0].stage = "needs-human";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["status", "--for", "approve", "--json"], c), 0);
  assert.deepEqual(lastJson(c).candidates.map((/** @type {any} */ x) => [x.id, x.stage, x.waitingFor]),
    [["001-export", "needs-human", null], ["cap-x", "capability", "capability check"]]);
  const t = s.ctx();
  await main(["status"], t);
  assert.match(t.output.join("\n"), /^cap-x  approved  1\/2 merged  \(waits for the human check\)$/m);
});

/** `hc ls --json` with a pi lead (working) and a pi developer (done), as herdr lists app pi, in the worktree base `wt`. @param {string} wt */
const piLs = (wt) => JSON.stringify({ terminals: [
  { address: "t60", agent: "pi", cwd: `${wt}/factory-001-export`, name: "lead-mr001", state: "live", status: "working" },
  { address: "t61", agent: "pi", cwd: `${wt}/factory-001-export-t1-x`, name: "dev-mr001-t1-x", state: "live", status: "done" },
] });

test("AC17: status shows the live state of pi terminals like claude ones", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "build", null, "lead-mr001"]]);
  writeFiles(s.jobDir, {
    "status/lead.json": JSON.stringify({ stage: "build", tasks: { "t1-x": "working" } }),
    "status/developer-t1-x.json": JSON.stringify({ terminal: "dev-mr001-t1-x", state: "working" }),
  });
  const ls = { responses: { hc: { ls: { code: 0, stdout: piLs(s.wt), stderr: "" } } } };
  const c = s.ctx(ls);
  assert.equal(await main(["status", "--json"], c), 0);
  const job = lastJson(c).jobs[0];
  assert.deepEqual(job.lead, { name: "lead-mr001", live: true, status: "working", broken: false });
  assert.deepEqual([job.tasks[0].live, job.tasks[0].status], [true, "done"]);
  const t = s.ctx(ls);
  assert.equal(await main(["status"], t), 0);
  const text = t.output.join("\n");
  assert.match(text, /lead-mr001 working/);
  assert.match(text, /t1-x: working, done/);
  const r = s.ctx(ls);
  assert.equal(await main(["status", "--for", "resume", "--json"], r), 0);
  assert.deepEqual(lastJson(r).candidates, []);
});

const PENDING = { text: "001-export spec ready (M) – details in JOB/spec.md", to: "t9", since: "2026-12-10T12:00:00.000Z", tries: 6,
  error: "hc send t9: t9 is blocked (question)" };

test("AC5 status shows the pending report and specCheck", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "spec"], ["002-import", "plan"]]);
  const b = s.board();
  b.jobs[0].specCheck = true;
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "spec", pendingReport: PENDING, tasks: { "t1-x": "working" } }) });
  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  const [one, two] = lastJson(c).jobs;
  assert.deepEqual([one.specCheck, one.pendingReport], [true, PENDING]);
  assert.deepEqual([two.specCheck, two.pendingReport], [false, null]);

  const t = s.ctx();
  assert.equal(await main(["status"], t), 0);
  const lines = t.output.at(-1)?.split("\n") ?? [];
  const i = lines.findIndex((l) => l.startsWith("001-export"));
  assert.match(lines[i], /^001-export {2}spec \(spec check\) {2}/);
  assert.equal(lines[i + 1], "    report not delivered (6 tries): 001-export spec ready (M) – details in JOB/spec.md");
  assert.match(lines[i + 2], /^ {4}t1-x: working/);
  assert.doesNotMatch(lines.find((l) => l.startsWith("002-import")) ?? "", /spec check/);
});

test("AC9 status shows a developer's report that did not reach its lead", async () => {
  const s = await startedJob();
  const dev = { text: "t1-api done – details in JOB/tasks/t1-api.md", to: "lead-001", since: "2026-12-10T12:00:00.000Z", tries: 6,
    error: "hc send lead-001: lead-001 is blocked (question)" };
  writeFiles(s.jobDir, {
    "status/lead.json": JSON.stringify({ stage: "build", tasks: { "t1-api": "working", "t2-ui": "working" } }),
    "status/developer-t1-api.json": JSON.stringify({ state: "done", doing: "report", pendingReport: dev }),
    "status/developer-t2-ui.json": JSON.stringify({ state: "working" }),
  });
  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  const [one, two] = lastJson(c).jobs[0].tasks;
  assert.deepEqual([one.id, one.pendingReport, two.id, two.pendingReport], ["t1-api", dev, "t2-ui", null]);

  const t = s.ctx();
  assert.equal(await main(["status"], t), 0);
  const lines = t.output.at(-1)?.split("\n") ?? [];
  const i = lines.findIndex((l) => l.startsWith("    t1-api: "));
  assert.equal(lines[i + 1], "      report to the lead not delivered (6 tries): t1-api done – details in JOB/tasks/t1-api.md");
  assert.match(lines[i + 2], /^ {4}t2-ui: working/);
  assert.equal(lines.filter((l) => l.includes("not delivered")).length, 1);
});

// Job 019: design jobs are marked before they are held.

test("019 AC8 status marks a design job with (design check), not (spec check), and --json has design and designPick", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "spec"], ["002-both", "spec"], ["003-spec", "spec"], ["004-plain", "spec"], ["005-picked", "plan"]]);
  const b = s.board();
  Object.assign(b.jobs[0], { design: true });
  Object.assign(b.jobs[1], { design: true, specCheck: true });
  Object.assign(b.jobs[2], { specCheck: true });
  Object.assign(b.jobs[4], { design: true, designPick: "none" });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const t = s.ctx();
  assert.equal(await main(["status"], t), 0);
  const lines = t.output.at(-1)?.split("\n") ?? [];
  const line = (/** @type {string} */ id) => lines.find((l) => l.startsWith(id)) ?? "";
  assert.match(line("001-export"), /^001-export {2}spec \(design check\) {2}/);
  assert.match(line("002-both"), /^002-both {2}spec \(design check\) {2}/);
  assert.doesNotMatch(line("002-both"), /spec check/);
  assert.match(line("003-spec"), /^003-spec {2}spec \(spec check\) {2}/);
  assert.doesNotMatch(line("004-plain"), /check\)/);

  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  const jobs = lastJson(c).jobs.map((/** @type {any} */ j) => [j.id, j.specCheck, j.design, j.designPick]);
  assert.deepEqual(jobs, [["001-export", false, true, null], ["002-both", true, true, null], ["003-spec", true, false, null],
    ["004-plain", false, false, null], ["005-picked", false, true, "none"]]);
});

test("status: a lead's stale waiting after the human's go shows the board's stage, without its doing line", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "waiting", doing: "spec check by human" }) });
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: HC_LS, stderr: "" } } } });
  assert.equal(await main(["status", "--json"], c), 0);
  const job = lastJson(c).jobs[0];
  assert.deepEqual([job.stage, job.doing], [s.board().jobs[0].stage, null]);
  const b = s.board();
  b.jobs[0].stage = "waiting";
  b.jobs[0].waitingFor = "002-other";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const d = s.ctx({ responses: { hc: { ls: { code: 0, stdout: HC_LS, stderr: "" } } } });
  assert.equal(await main(["status", "--json"], d), 0);
  assert.deepEqual([lastJson(d).jobs[0].stage, lastJson(d).jobs[0].doing], ["waiting", "spec check by human"]);
});

test("status text: (design check) and (spec check) only while the human has not decided", async () => {
  const s = await startedJob();
  const set = (/** @type {Record<string, unknown>} */ fields) => {
    const b = s.board();
    Object.assign(b.jobs[0], fields);
    writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  };
  const text = async () => {
    const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: HC_LS, stderr: "" } } } });
    await main(["status"], c);
    return c.output.join("\n");
  };
  set({ design: true });
  assert.match(await text(), /\(design check\)/);
  set({ designPick: "none" });
  assert.doesNotMatch(await text(), /\(design check\)/);
  set({ design: false, designPick: undefined, specCheck: true });
  assert.match(await text(), /\(spec check\)/);
  set({ specApproved: true });
  assert.doesNotMatch(await text(), /\(spec check\)/);
});

test("status marks a broken status file", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": '{"round":1 0}' });
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.match(c.output.join("\n"), /\(status file broken: lead\.json\)/);
  const j = s.ctx();
  assert.equal(await main(["status", "--json"], j), 0);
  assert.equal(lastJson(j).jobs[0].lead.broken, true);
});

test("status marks a broken developer status file", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ tasks: { "t1-contract": "working" } }), "status/developer-t1-contract.json": "[]" });
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.match(c.output.join("\n"), /\(status file broken: developer-t1-contract\.json\)/);
  const j = s.ctx();
  assert.equal(await main(["status", "--json"], j), 0);
  assert.equal(lastJson(j).jobs[0].tasks[0].broken, true);
});

test("status does not read a task id from lead.json that is no agent name", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ tasks: { "../../x": "working", "t1-contract": "working" } }),
    "status/x.json": JSON.stringify({ doing: "outside" }) });
  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0, c.errors.join("\n"));
  assert.deepEqual(lastJson(c).jobs[0].tasks.map((/** @type {{id: string}} */ t) => t.id), ["t1-contract"]);
  assert.doesNotMatch(c.output.join("\n"), /outside/);
});

/** hc ls with the helpers' lead lead-mr001 at `status`. @param {string} status */
const leadLs = (status) => JSON.stringify({ terminals: [{ address: "t40", name: "lead-mr001", state: "live", status }] });

test("less-waiting AC9 status --json: idle with reasons when no job terminal works and status files are old", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "build", updated: "2026-12-10T11:40:00.000Z" }) });
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: leadLs("done"), stderr: "" } } } });
  assert.equal(await main(["status", "--json"], c), 0);
  assert.deepEqual(lastJson(c).idle, { minutes: 20, reasons: ["001-export: lead done"] });
  const t = s.ctx({ responses: { hc: { ls: { code: 0, stdout: leadLs("done"), stderr: "" } } } });
  assert.equal(await main(["status"], t), 0);
  assert.match(t.output.join("\n"), /^idle 20 min: no job works – 001-export: lead done$/m);
});

test("less-waiting AC9 status --json: idle null while a terminal works, a status file is fresh, or hc ls fails", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "build", updated: "2026-12-10T11:40:00.000Z" }) });
  const working = s.ctx({ responses: { hc: { ls: { code: 0, stdout: leadLs("working"), stderr: "" } } } });
  assert.equal(await main(["status", "--json"], working), 0);
  assert.equal(lastJson(working).idle, null);
  const failing = s.ctx({ responses: { hc: { ls: { code: 1, stdout: "", stderr: "no server" } } } });
  assert.equal(await main(["status", "--json"], failing), 0);
  assert.equal(lastJson(failing).idle, null);
  // The designer (a background subagent) wrote its status a minute ago: not idle.
  writeFiles(s.jobDir, { "status/factory-designer.json": JSON.stringify({ state: "working", updated: "2026-12-10T11:59:00.000Z" }) });
  const fresh = s.ctx({ responses: { hc: { ls: { code: 0, stdout: leadLs("done"), stderr: "" } } } });
  assert.equal(await main(["status", "--json"], fresh), 0);
  assert.equal(lastJson(fresh).idle, null);
});

test("less-waiting AC11 status shows the designer from factory-designer.json", async () => {
  const s = await startedJob();
  const none = s.ctx();
  assert.equal(await main(["status", "--json"], none), 0);
  assert.equal(lastJson(none).jobs[0].designer, null);
  writeFiles(s.jobDir, { "status/factory-designer.json": JSON.stringify({ state: "working", doing: "drawing B" }) });
  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  assert.deepEqual(lastJson(c).jobs[0].designer, { state: "working", doing: "drawing B" });
  const t = s.ctx();
  assert.equal(await main(["status"], t), 0);
  assert.match(t.output.join("\n"), /^ {4}designer: working – drawing B$/m);
  writeFiles(s.jobDir, { "status/factory-designer.json": JSON.stringify({ state: "done", doing: "drew A, B" }) });
  const done = s.ctx();
  assert.equal(await main(["status"], done), 0);
  assert.doesNotMatch(done.output.join("\n"), /designer:/);
});

test("less-waiting review: a working designer is work, even with an old status file", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "build", updated: "2026-12-10T11:00:00.000Z" }),
    "status/factory-designer.json": JSON.stringify({ state: "working", doing: "rendering", updated: "2026-12-10T11:00:00.000Z" }) });
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: leadLs("done"), stderr: "" } } } });
  assert.equal(await main(["status", "--json"], c), 0);
  assert.equal(lastJson(c).idle, null);
});

test("less-waiting review: the designer's doing is one line in the status text", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "status/factory-designer.json": JSON.stringify({ state: "working", doing: "drawing B\n001-x  merged  fake line" }) });
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.match(c.output.join("\n"), /^ {4}designer: working – drawing B 001-x merged fake line$/m);
});

test("status shows an undelivered answer with the resend command", async () => {
  const s = await startedJob();
  const b = s.board();
  b.questions.push({ id: "q1", job: "001-export", from: "lead-001", text: "x?", options: [], links: [], asked: "2026-12-10T11:00:00.000Z",
    answer: "yes", answeredAt: "2026-12-10T11:30:00.000Z", delivered: false });
  b.nextQuestion = 2;
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.match(c.output.join("\n"), /^q1 answered, not delivered to lead-001: factory answer q1 --resend$/m);
  const j = s.ctx();
  await main(["status", "--json"], j);
  assert.deepEqual(lastJson(j).undelivered, ["q1"]);
});

test("status: one line and one field for the checks on this machine, only while one runs or waits", async () => {
  const s = await startedJob();
  const look = async () => {
    const [c, j] = [s.ctx(), s.ctx()];
    assert.deepEqual([await main(["status"], c), await main(["status", "--json"], j)], [0, 0]);
    return { lines: c.output.join("\n").split("\n"), json: lastJson(j) };
  };
  const quiet = await look();
  const slots = join(s.home, ".cache/factory/slots"), since = (/** @type {number} */ min) => Date.parse("2026-12-10T12:00:00Z") - min * 60_000;
  writeFiles(slots, { "check/.wait/a1.json": JSON.stringify({ pid: process.pid, project: "/p/other", since: since(4), queued: since(4) }) });
  const waits = await look();
  writeFiles(slots, {
    "check/0/owner.json": JSON.stringify({ pid: process.pid, job: "051-x", task: null, project: "/p/other", since: new Date(since(12.5)).toISOString() }),
    "check-mid/0/owner.json": JSON.stringify({ pid: process.pid, job: "052-y", task: null, project: "/p/other", since: new Date(since(1)).toISOString() }),
  });
  const runs = await look();
  assert.equal("checks" in quiet.json, false);
  assert.doesNotMatch(quiet.lines.join("\n"), /^checks:/m);
  assert.deepEqual([waits.json.checks, runs.json.checks], [{ running: 0, waiting: 1, longestMinutes: null }, { running: 2, waiting: 1, longestMinutes: 12 }]);
  const at = quiet.lines.findIndex((l) => l.startsWith("queue: ")) + 1;
  assert.deepEqual(runs.lines, quiet.lines.toSpliced(at, 0, "checks: 2 running, 1 waiting, longest 12 min"), "under the queue line, and nothing else changed");
  const { checks, ...rest } = runs.json;
  assert.deepEqual(rest, quiet.json);
});

test("status answers whatever stands in the slot files of this machine", async () => {
  const s = await startedJob();
  const since = Date.parse("2026-12-10T12:00:00Z") - 180_000, other = { pid: process.pid, job: { toString: null }, task: { a: 1 } };
  writeFiles(join(s.home, ".cache/factory/slots/check"), {
    "0/owner.json": JSON.stringify({ ...other, since: new Date(since).toISOString() }),
    ".wait/a1.json": JSON.stringify({ ...other, since }),
  });
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.match(c.output.join("\n"), /^checks: 1 running, 1 waiting, longest 3 min$/m);
});

test("P4 status --json: each job names its lead and tests terminals", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "build", null, "lead-hm001"], ["002-b", "build", null, "lead-002"], ["003-c", "queued"]]);
  const c = s.ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  const jobs = lastJson(c).jobs;
  assert.deepEqual(jobs.map((/** @type {{terminals: object}} */ j) => j.terminals),
    [{ lead: "lead-hm001", tests: "tests-hm001" }, { lead: "lead-002", tests: "tests-002" }, { lead: null, tests: null }]);
});

test("P4 status --for resume: another project's lead-001 does not count as this job's live lead; its own one does", async () => {
  const s = await startedJob();
  withJobs(s, [["001-export", "build", null, "lead-001"]]);
  const ls = (/** @type {string} */ cwd) => s.ctx({ responses: { hc: { ls: { code: 0,
    stdout: JSON.stringify({ terminals: [{ address: "t9", name: "lead-001", cwd, state: "live" }] }), stderr: "" } } } });
  let c = ls("/other/repo-worktree");
  assert.equal(await main(["status", "--for", "resume", "--json"], c), 0);
  assert.deepEqual(lastJson(c).candidates.map((/** @type {{id: string}} */ j) => j.id), ["001-export"]);
  c = ls(s.jobWt);
  assert.equal(await main(["status", "--for", "resume", "--json"], c), 0);
  assert.deepEqual(lastJson(c).candidates, []);
});

test("AC2 status names a paused job, also in --json, and does not call it idle", async () => {
  const s = await startedJob();
  const old = "2026-12-10T10:00:00Z", herdrRun = { id: "now", at: Date.parse("2026-12-10T11:00:00Z") };
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "spec", updated: old }) });
  const c = s.ctx({ herdrRun });
  assert.equal(await main(["status", "--json"], c), 0);
  assert.equal(lastJson(c).jobs[0].paused, true);
  assert.equal(lastJson(c).idle, null);
  const text = s.ctx({ herdrRun });
  await main(["status"], text);
  assert.match(text.output.join("\n"), /^001-export  spec \(paused since the restart\)  lead-mr001 not running/m);
  assert.doesNotMatch(text.output.join("\n"), /idle/);
  // Not known which herdr runs: as before, without the field.
  const none = s.ctx();
  await main(["status", "--json"], none);
  assert.equal("paused" in lastJson(none).jobs[0], false);
  assert.notEqual(lastJson(none).idle, null);
});

test("AC11 a job that waits for one that is merged, split or gone is named with what wakes it", async () => {
  const s = await startedJob();
  withJobs(s, [["001-a", "merged"], ["002-b", "split"], ["003-c", "review"], ["004-d", "waiting", "001-a"], ["005-e", "waiting", "002-b"],
    ["006-f", "waiting", "009-gone"], ["007-g", "waiting", "003-c"], ["008-h", "needs-human", "001-a"], ["009-i", "waiting", "009-gone"]]);
  patchJob(s, (j) => { j.basedOn = { job: "001-a", sha: "0123456" }; j.lead = "lead-004"; }, "004-d");
  patchJob(s, (j) => { j.basedOn = { job: "009-gone", sha: "0123456" }; }, "009-i");
  const c = s.ctx();
  assert.equal(await main(["status"], c), 0);
  assert.deepEqual(c.output.join("\n").split("\n").filter((l) => l.startsWith("    nobody wakes it")), [
    "    nobody wakes it: 001-a is merged. Run: hc send lead-004 'factory job rebase 004-d first: 001-a is merged'",
    "    nobody wakes it: 002-b is split. Run: factory go 005-e",
    "    nobody wakes it: 009-gone is not on the board. Run: factory go 006-f",
    "    nobody wakes it: 009-gone is not on the board. Run: factory hold 009-i 'its base 009-gone is gone', and ask the human"]);
  const j = s.ctx();
  await main(["status", "--json"], j);
  assert.deepEqual(lastJson(j).jobs.map((/** @type {any} */ x) => !!x.deadWait), [false, true, true, true, false, false, true]);
});
