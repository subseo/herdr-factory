import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const sends = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args);

/** Job 001 with the board's managerAddress set. @param {string|null} [address] */
async function setup(address = "t9") {
  const s = await startedJob();
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), managerAddress: address }) });
  const leadJson = () => JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"));
  /** Sets the board's managerAddress. @param {string|null} to */
  const setManager = (to) => writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), managerAddress: to }) });
  return { ...s, leadJson, setManager };
}

/** hc send fails with "<to> is blocked (question)" `fails` times, then answers exit 0. @param {number} fails @param {() => void} [each] */
const sendFails = (fails, each) => {
  let n = 0;
  return (/** @type {string[]} */ args) => {
    each?.();
    n++;
    return n <= fails ? { code: 1, stdout: "", stderr: `${args[1]} is blocked (question)\n` } : { code: 0, stdout: "", stderr: "" };
  };
};

const LINE = "001-export APPROVE – details in JOB/decision.md";
const NOT_DELIVERED = " – it stays in status/lead.json (pendingReport), factory status shows it to the manager; end your turn";

test("AC1 report sends the line to managerAddress", async () => {
  const s = await setup();
  const c = s.ctx({ responses: { hc: { send: sendFails(0) } } });
  assert.equal(await main(["report", "001-export", LINE, "--json"], c), 0);
  assert.deepEqual(lastJson(c), { sent: true, to: "t9", tries: 1 });
  assert.deepEqual(sends(c), [["send", "t9", LINE]]);
  assert.deepEqual(c.slept, []);

  const t = s.ctx({ responses: { hc: { send: sendFails(0) } } });
  assert.equal(await main(["report", "001-export", "001-export", "APPROVE"], t), 0);
  assert.equal(t.output.at(-1), "sent to t9");
  assert.deepEqual(sends(t), [["send", "t9", "001-export APPROVE"]]);
});

test("AC1 a delivered report clears an old pendingReport and keeps the other fields", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "approve", size: "M",
    pendingReport: { text: "old", to: "t9", since: "2026-12-10T11:00:00.000Z", tries: 6, error: "x" } }) });
  assert.equal(await main(["report", "001-export", LINE], s.ctx({ responses: { hc: { send: sendFails(0) } } })), 0);
  const lead = s.leadJson();
  assert.deepEqual([lead.pendingReport, lead.stage, lead.size], [null, "approve", "M"]);
});

test("AC1 a delivered report without a pendingReport does not write lead.json", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "approve", updated: "before" }) });
  assert.equal(await main(["report", "001-export", LINE], s.ctx({ responses: { hc: { send: sendFails(0) } } })), 0);
  assert.deepEqual(s.leadJson(), { stage: "approve", updated: "before" });
});

test("AC1 usage and unknown job", async () => {
  const s = await setup();
  const c = s.ctx();
  assert.equal(await main(["report", "001-export"], c), 2);
  assert.equal(c.errors.at(-1), "usage: factory report <job> [--task <task>] <text...>");
  assert.equal(await main(["report", "001-export", "  "], c), 2);
  assert.equal(await main(["report"], c), 2);
  assert.equal(await main(["report", "999-x", "x"], c), 2);
  assert.equal(c.errors.at(-1), "no job 999-x in factory/board.json");
  assert.deepEqual(sends(c), []);
});

test("AC2 a failed send is retried with backoff", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "approve" }) });
  /** @type {any[]} */
  const seen = [];
  const c = s.ctx({ responses: { hc: { send: sendFails(2, () => seen.push(s.leadJson().pendingReport ?? null)) } } });
  assert.equal(await main(["report", "001-export", "x"], c), 0);
  assert.equal(sends(c).length, 3);
  assert.deepEqual(c.slept, [15000, 30000]);
  assert.equal(c.output.at(-1), "sent to t9 after 3 tries");
  assert.equal(c.errors[0], "report not delivered (try 1: hc send t9: t9 is blocked (question)), next try in 15 s");
  assert.equal(c.errors[1], "report not delivered (try 2: hc send t9: t9 is blocked (question)), next try in 30 s");
  // pendingReport is written after the first failed try, before the next send
  assert.deepEqual(seen[1], { text: "x", to: "t9", since: "2026-12-10T12:00:00.000Z", tries: 1, error: "hc send t9: t9 is blocked (question)" });
  assert.equal(seen[2].tries, 2);
  assert.deepEqual([s.leadJson().pendingReport, s.leadJson().stage], [null, "approve"]);
});

test("AC2 managerAddress is read again before every try", async () => {
  const s = await setup();
  const c = s.ctx({ responses: { hc: { send: sendFails(1, () => s.setManager("t5")) } } });
  assert.equal(await main(["report", "001-export", "x", "--json"], c), 0);
  assert.deepEqual(sends(c), [["send", "t9", "x"], ["send", "t5", "x"]]);
  assert.deepEqual(lastJson(c), { sent: true, to: "t5", tries: 2 });
});

test("AC2 no managerAddress counts as a failed try without hc send", async () => {
  const s = await setup(null);
  const c = s.ctx({ responses: { hc: { send: sendFails(0) } } });
  c.sleep = async (ms) => { c.slept.push(ms); s.setManager("t9"); };
  assert.equal(await main(["report", "001-export", "x", "--json"], c), 0);
  assert.equal(c.errors[0], "report not delivered (try 1: no managerAddress in factory/board.json), next try in 15 s");
  assert.deepEqual(sends(c), [["send", "t9", "x"]]);
  assert.deepEqual(lastJson(c), { sent: true, to: "t9", tries: 2 });
});

test("AC3 every send fails: 6 tries, exit 3, the line stays in lead.json", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "approve", size: "M", tasks: { "t1-x": "merged" } }) });
  const c = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  assert.equal(await main(["report", "001-export", "x"], c), 3);
  assert.equal(sends(c).length, 6);
  assert.deepEqual(c.slept, [15000, 30000, 60000, 120000, 240000]);
  assert.equal(c.errors.at(-1), `report not delivered to t9 after 6 tries: hc send t9: t9 is blocked (question)${NOT_DELIVERED}`);
  const lead = s.leadJson();
  assert.deepEqual(lead.pendingReport,
    { text: "x", to: "t9", since: "2026-12-10T12:00:00.000Z", tries: 6, error: "hc send t9: t9 is blocked (question)" });
  assert.deepEqual([lead.stage, lead.size, lead.tasks], ["approve", "M", { "t1-x": "merged" }]);

  const j = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  assert.equal(await main(["report", "001-export", "x", "--json"], j), 3);
  // The contract's data `{sent, to, tries, error}`: in --json `error` is the last try's error.
  assert.deepEqual(lastJson(j), { error: "hc send t9: t9 is blocked (question)", sent: false, to: "t9", tries: 6 });
});

test("AC3 no wait ends more than 480 s after the start", async () => {
  const s = await setup();
  let t = Date.parse("2026-12-10T12:00:00Z");
  const c = s.ctx({ now: () => new Date(t), responses: { hc: { send: sendFails(99, () => { t += 100_000; }) } } });
  assert.equal(await main(["report", "001-export", "x"], c), 3);
  assert.equal(sends(c).length, 4);
  assert.deepEqual(c.slept, [15000, 30000, 60000]);
  const pending = s.leadJson().pendingReport;
  assert.deepEqual([pending.since, pending.tries], ["2026-12-10T12:00:00.000Z", 4]);
});

test("AC3 no managerAddress on every try names no manager", async () => {
  const s = await setup(null);
  const c = s.ctx();
  assert.equal(await main(["report", "001-export", "x"], c), 3);
  assert.deepEqual(sends(c), []);
  assert.equal(c.errors.at(-1), `report not delivered to (no manager) after 6 tries: no managerAddress in factory/board.json${NOT_DELIVERED}`);
  assert.equal(s.leadJson().pendingReport.to, null);
});

test("AC2 a pendingReport the manager already answered is not sent again", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "approve" }) });
  const c = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  // The manager answers from factory status while the lead waits: hold/approve/rework clear it.
  c.sleep = async (ms) => {
    c.slept.push(ms);
    writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ ...s.leadJson(), pendingReport: null }) });
  };
  assert.equal(await main(["report", "001-export", "x", "--json"], c), 0);
  assert.equal(sends(c).length, 1);
  assert.deepEqual(lastJson(c), { sent: false, answered: true, to: "t9", tries: 1 });
  const t = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  t.sleep = c.sleep;
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "approve" }) });
  assert.equal(await main(["report", "001-export", "x"], t), 0);
  assert.equal(t.output.at(-1), "the manager already answered it from factory status; not sent again");
});

test("AC2 a failed lead.json write does not stop the retries", async () => {
  const s = await setup();
  // status/ is a file, so every write of status/lead.json fails.
  rmSync(join(s.jobDir, "status"), { recursive: true, force: true });
  writeFiles(s.jobDir, { status: "not a folder" });
  const c = s.ctx({ responses: { hc: { send: sendFails(2) } } });
  assert.equal(await main(["report", "001-export", "x"], c), 0);
  assert.equal(sends(c).length, 3);
  assert.equal(c.output.at(-1), "sent to t9 after 3 tries");
  assert.ok(c.errors.some((e) => e.startsWith("warning: could not write pendingReport")), c.errors.join("\n"));
});

// --- a developer's report to its lead (--task) ---

const DEV_PLAN = "## Tasks\n- t1-api | core | after: - | src/api/*\n- t2-ui | ui | after: t1 | ui/*\n";
const DONE = "t1-api done – details in JOB/tasks/t1-api.md";
const DEV_NOT_DELIVERED = " – it stays in status/developer-t1-api.json (pendingReport), your lead reads it there; end your turn";
const BLOCKED = "hc send lead-001: lead-001 is blocked (question)";

/** Job 001 whose plan has t1-api and whose board names its lead. @param {string} [leadName] */
async function devSetup(leadName = "lead-001") {
  const s = await startedJob({ plan: DEV_PLAN });
  /** @param {string} name */
  const setLead = (name) => {
    const b = s.board();
    writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...b, jobs: b.jobs.map((/** @type {{id: string}} */ j) => (j.id === "001-export" ? { ...j, lead: name } : j)) }) });
  };
  setLead(leadName);
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "build", tasks: { "t1-api": "working" } }) });
  const devFile = join(s.jobDir, "status/developer-t1-api.json");
  const devJson = () => JSON.parse(readFileSync(devFile, "utf8"));
  const leadJson = () => JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"));
  return { ...s, setLead, devFile, devJson, leadJson };
}

test("AC5 report --task sends the line to the job's lead", async () => {
  const s = await devSetup();
  const before = readFileSync(join(s.jobDir, "status/lead.json"), "utf8");
  const c = s.ctx({ responses: { hc: { send: sendFails(0) } } });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", DONE, "--json"], c), 0);
  assert.deepEqual(sends(c), [["send", "lead-001", DONE]]);
  assert.deepEqual(lastJson(c), { sent: true, to: "lead-001", tries: 1, task: "t1-api" });
  assert.deepEqual(c.slept, []);
  assert.equal(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"), before);

  const t = s.ctx({ responses: { hc: { send: sendFails(0) } } });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "t1-api", "done"], t), 0);
  assert.equal(t.output.at(-1), "sent to lead-001");
  assert.deepEqual(sends(t), [["send", "lead-001", "t1-api done"]]);
});

test("AC5 report --task: without a lead on the board it goes to the default lead name", async () => {
  const s = await devSetup();
  const b = s.board();
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...b, jobs: b.jobs.map((/** @type {{lead?: string}} */ j) => { const { lead: _, ...rest } = j; return rest; }) }) });
  const c = s.ctx({ responses: { hc: { send: sendFails(0) } } });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x", "--json"], c), 0);
  assert.deepEqual(sends(c), [["send", "lead-001", "x"]]);
});

test("AC5 report --task reads the lead again before every try", async () => {
  const s = await devSetup();
  const c = s.ctx({ responses: { hc: { send: sendFails(1, () => s.setLead("lead-001b")) } } });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x", "--json"], c), 0);
  assert.deepEqual(sends(c), [["send", "lead-001", "x"], ["send", "lead-001b", "x"]]);
  assert.deepEqual(lastJson(c), { sent: true, to: "lead-001b", tries: 2, task: "t1-api" });
});

test("AC5 report --task retries like the lead's report", async () => {
  const s = await devSetup();
  writeFiles(s.jobDir, { "status/developer-t1-api.json": JSON.stringify({ state: "done", task: "t1-api" }) });
  /** @type {any[]} */
  const seen = [];
  const c = s.ctx({ responses: { hc: { send: sendFails(2, () => seen.push(existsSync(s.devFile) ? s.devJson().pendingReport ?? null : null)) } } });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x"], c), 0);
  assert.deepEqual(c.slept, [15000, 30000]);
  assert.equal(c.errors[0], `report not delivered (try 1: ${BLOCKED}), next try in 15 s`);
  assert.equal(c.output.at(-1), "sent to lead-001 after 3 tries");
  assert.deepEqual(seen[1], { text: "x", to: "lead-001", since: "2026-12-10T12:00:00.000Z", tries: 1, error: BLOCKED });
  assert.deepEqual([s.devJson().pendingReport, s.devJson().state], [null, "done"]);
});

test("AC6 an undelivered developer report stays in the developer's status file", async () => {
  const s = await devSetup();
  writeFiles(s.jobDir, { "status/developer-t1-api.json": JSON.stringify({ state: "done", task: "t1-api" }) });
  const c = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x"], c), 3);
  assert.equal(sends(c).length, 6);
  assert.deepEqual(c.slept, [15000, 30000, 60000, 120000, 240000]);
  assert.equal(c.errors.at(-1), `report not delivered to lead-001 after 6 tries: ${BLOCKED}${DEV_NOT_DELIVERED}`);
  const dev = s.devJson();
  assert.deepEqual([dev.state, dev.task], ["done", "t1-api"]);
  assert.deepEqual(dev.pendingReport, { text: "x", to: "lead-001", since: "2026-12-10T12:00:00.000Z", tries: 6, error: BLOCKED });
  assert.equal(s.leadJson().pendingReport, undefined);

  const j = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x", "--json"], j), 3);
  assert.deepEqual(lastJson(j), { sent: false, to: "lead-001", tries: 6, error: BLOCKED, task: "t1-api" });
});

test("AC6 a later delivered report clears the developer's pendingReport", async () => {
  const s = await devSetup();
  writeFiles(s.jobDir, { "status/developer-t1-api.json": JSON.stringify({ state: "done", task: "t1-api",
    pendingReport: { text: "x", to: "lead-001", since: "2026-12-10T11:00:00.000Z", tries: 6, error: "e" } }) });
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "y"], s.ctx({ responses: { hc: { send: sendFails(0) } } })), 0);
  const dev = s.devJson();
  assert.deepEqual([dev.pendingReport, dev.state, dev.task], [null, "done", "t1-api"]);
});

test("AC7 a developer report the lead already answered is not sent again", async () => {
  const s = await devSetup();
  writeFiles(s.jobDir, { "status/developer-t1-api.json": JSON.stringify({ state: "done", task: "t1-api" }) });
  const c = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  // The lead runs factory task merge while the developer waits: it clears the pendingReport.
  c.sleep = async (ms) => {
    c.slept.push(ms);
    writeFiles(s.jobDir, { "status/developer-t1-api.json": JSON.stringify({ ...s.devJson(), pendingReport: null }) });
  };
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x", "--json"], c), 0);
  assert.equal(sends(c).length, 1);
  assert.deepEqual(lastJson(c), { sent: false, answered: true, to: "lead-001", tries: 1, task: "t1-api" });

  writeFiles(s.jobDir, { "status/developer-t1-api.json": JSON.stringify({ state: "done" }) });
  const t = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  t.sleep = c.sleep;
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x"], t), 0);
  assert.equal(t.output.at(-1), "the lead already answered it; not sent again");
});

test("AC8 --task names a task of the plan, nothing else", async () => {
  const s = await devSetup();
  const files = () => readdirSync(join(s.jobDir, "status")).sort();
  const before = files();
  const c = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  assert.equal(await main(["report", "001-export", "--task", "t9-x", "x"], c), 2);
  assert.equal(c.errors.at(-1), "no task t9-x in JOB/plan.md");
  assert.equal(await main(["report", "001-export", "--task", "../lead", "x"], c), 2);
  assert.equal(c.errors.at(-1), "no task ../lead in JOB/plan.md");
  assert.equal(await main(["report", "001-export", "--task", "t1", "x"], c), 2);
  assert.equal(c.errors.at(-1), "no task t1 in JOB/plan.md");
  assert.equal(await main(["report", "001-export", "--task", "t1-api"], c), 2);
  assert.equal(c.errors.at(-1), "usage: factory report <job> [--task <task>] <text...>");
  assert.deepEqual(sends(c), []);
  assert.deepEqual(c.slept, []);
  assert.deepEqual(files(), before);
  assert.ok(!existsSync(join(s.jobDir, "lead.json")));
});

test("AC8 --task without a plan.md is no task", async () => {
  const s = await devSetup();
  rmSync(join(s.jobDir, "plan.md"));
  const c = s.ctx();
  assert.equal(await main(["report", "001-export", "--task", "t1-api", "x"], c), 2);
  assert.equal(c.errors.at(-1), "no task t1-api in JOB/plan.md");
  assert.deepEqual(sends(c), []);
});

test("a report that cannot be sent and cannot be kept says so", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": '{"stage":"approve"' });
  const c = s.ctx({ responses: { hc: { send: sendFails(99) } } });
  assert.equal(await main(["report", "001-export", "x"], c), 3);
  assert.equal(sends(c).length, 6);
  assert.equal(c.errors.at(-1), "report not delivered to t9 after 6 tries: hc send t9: t9 is blocked (question) – it could not be kept: "
    + "JOB/status/lead.json is not valid JSON: factory status set 001-export lead --reset <key>=<value>… (then set stage, round, size, type again)");
  assert.equal(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"), '{"stage":"approve"');
});

test("a delivered report with a broken status file warns and leaves the file", async () => {
  const s = await setup();
  writeFiles(s.jobDir, { "status/lead.json": "[]" });
  const c = s.ctx({ responses: { hc: { send: sendFails(0) } } });
  assert.equal(await main(["report", "001-export", "x"], c), 0);
  assert.equal(c.output.at(-1), "sent to t9");
  assert.ok(c.errors.includes("warning: status/lead.json of 001-export is not valid JSON: left as it is"), c.errors.join("\n"));
  assert.equal(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"), "[]");
});

test("report in the sandbox: exit 3, pendingReport kept", async () => {
  const s = await setup();
  const denied = { code: 1, stdout: "", stderr: "cannot open core start lock: Read-only file system (os error 30)" };
  const c = s.ctx({ responses: { hc: { send: denied } } });
  assert.equal(await main(["report", "001-export", "x"], c), 3);
  assert.equal(sends(c).length, 1);
  assert.deepEqual(c.slept, []);
  assert.match(c.errors.at(-1) ?? "", /rerun factory report with escalated permissions/);
  assert.equal(s.leadJson().pendingReport.text, "x");
});

test("delivery AC2 a receiver that does not start (started: false): retries, exit 3, the report is kept", async () => {
  const s = await setup();
  const c = s.ctx({ responses: { hc: { send: { code: 0, stdout: '{"started":false,"status":"done","turn":2}', stderr: "" } } } });
  assert.equal(await main(["report", "001-export", "x"], c), 3);
  assert.equal(sends(c).length, 6);
  assert.match(s.leadJson().pendingReport.error, /did not start working/);
});
