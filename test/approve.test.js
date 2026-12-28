import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, passGate, startedJob, lastJson } from "./helpers/job-setup.js";

/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const sends = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args);

/** Job 001 at `stage`, plus job 002 at `other` (when given). @param {string} stage @param {string} [other] */
async function setup(stage, other) {
  const s = await startedJob();
  const b = s.board();
  b.jobs[0].stage = stage;
  if (other) b.jobs.push({ id: "002-import", feature: "import", branch: "factory/002-import", stage: other, round: 0, plan: null,
    waitingFor: null, tasks: {}, reviews: {}, lead: "lead-002", space: null });
  if (other === "merging") b.mergeQueue = ["002-import"];
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  return s;
}

test("approve after APPROVE queues and starts the rebase", async () => {
  const s = await setup("review");
  passGate(s);
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { queued: true, merging: "001-export" });
  const t = s.ctx();
  await main(["hold", "001-export", "escalate"], t);
  assert.equal(await main(["approve", "001-export"], t), 0);
  assert.equal(t.output.at(-1), "001-export: in the merge queue\n001-export: merging – rebase sent to its lead");
  const b = s.board();
  assert.deepEqual([b.jobs[0].stage, b.jobs[0].waitingFor, b.mergeQueue], ["merging", null, ["001-export"]]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "rebase onto main and rerun what changed"]]);
});

test("approve while another job merges only queues", async () => {
  const s = await setup("review", "merging");
  passGate(s);
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { queued: true, merging: null });
  const b = s.board();
  assert.deepEqual([b.jobs[0].stage, b.jobs[1].stage, b.mergeQueue], ["merge-queue", "merging", ["002-import", "001-export"]]);
  assert.deepEqual(sends(c), []);
});

test("approve in the spec check sends go", async () => {
  const s = await setup("spec");
  assert.equal(await main(["hold", "001-export", "spec", "check"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { go: true, merging: null });
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor, s.board().mergeQueue], ["spec", null, []]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go"]]);

  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  writeFiles(s.jobDir, { "spec-notes.md": "- drop the CSV option\n" });
  const c2 = s.ctx();
  assert.equal(await main(["approve", "001-export"], c2), 0);
  assert.deepEqual(sends(c2), [["send", "lead-mr001", "go – apply JOB/spec-notes.md"]]);
});

const CHECK_SPEC = "# Spec\n## Check changes\n- `components.core.test` – faster\n- `gitattributes:x/.gitattributes` – binary\n## ACs\n- `gate` – not a check change\n";

test("hold spec check shows and stores the spec's check changes; approve stores them", async () => {
  const s = await setup("spec");
  writeFiles(s.jobDir, { "spec.md": CHECK_SPEC });
  const h = s.ctx();
  assert.equal(await main(["hold", "001-export", "spec check"], h), 0);
  assert.equal(h.output.at(-1), ["001-export: waits for the human (spec check)",
    "check changes for the human: components.core.test – faster", "check changes for the human: gitattributes:x/.gitattributes – binary"].join("\n"));
  assert.deepEqual(s.board().jobs[0].specCheckChanges, ["components.core.test", "gitattributes:x/.gitattributes"]);
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).approvedCheckChanges, ["components.core.test", "gitattributes:x/.gitattributes"]);
  assert.deepEqual([s.board().jobs[0].approvedCheckChanges, s.board().jobs[0].specCheckChanges],
    [["components.core.test", "gitattributes:x/.gitattributes"], undefined]);
  // A new spec check needs a new answer; a spec without the section approves none.
  writeFiles(s.jobDir, { "spec.md": "# Spec\n" });
  const t = s.ctx();
  assert.equal(await main(["hold", "001-export", "spec check", "--json"], t), 0);
  assert.equal(lastJson(t).checkChanges, undefined);
  assert.deepEqual([s.board().jobs[0].approvedCheckChanges, s.board().jobs[0].specCheckChanges], [undefined, []]);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.deepEqual(s.board().jobs[0].approvedCheckChanges, []);
});

test("a key added to spec.md after the spec check hold is not approved", async () => {
  const s = await setup("spec");
  writeFiles(s.jobDir, { "spec.md": CHECK_SPEC });
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  writeFiles(s.jobDir, { "spec.md": CHECK_SPEC.replace("## ACs", "- `factory/project.json` – gone\n## ACs") });
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.deepEqual(s.board().jobs[0].approvedCheckChanges, ["components.core.test", "gitattributes:x/.gitattributes"]);
});

test("an approve in the spec check without the hold's keys stores none", async () => {
  const s = await setup("spec");
  writeFiles(s.jobDir, { "spec.md": CHECK_SPEC });
  const b = s.board();
  Object.assign(b.jobs[0], { stage: "needs-human", waitingFor: "spec check" });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).approvedCheckChanges, undefined);
  assert.deepEqual([s.board().jobs[0].approvedCheckChanges, s.board().jobs[0].specApproved], [undefined, true]);
});

test("hold spec check without a readable spec.md warns and stores no keys", async () => {
  const s = await setup("spec");
  rmSync(join(s.jobDir, "spec.md"), { force: true });
  const h = s.ctx();
  assert.equal(await main(["hold", "001-export", "spec check", "--json"], h), 0);
  assert.match(lastJson(h).warning, /JOB\/spec\.md is missing or not a plain file: no check changes stored for the human/);
  assert.deepEqual(s.board().jobs[0].specCheckChanges, []);
});

test("a rework that ends the spec check approves no check change; another hold drops the shown keys", async () => {
  const s = await setup("spec");
  writeFiles(s.jobDir, { "spec.md": CHECK_SPEC });
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  writeFiles(s.repo, { [NOTE]: "- keep the full test command\n" });
  const r = s.ctx();
  assert.equal(await main(["rework", "001-export", NOTE, "--json"], r), 0);
  assert.equal(lastJson(r).approvedCheckChanges, undefined);
  const j = s.board().jobs[0];
  assert.deepEqual([j.specApproved, j.approvedCheckChanges, j.specCheckChanges], [true, undefined, undefined]);
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  assert.equal(await main(["hold", "001-export", "manual check"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].specCheckChanges, undefined);
});

const FASTER = JSON.stringify({ ...CONFIG, components: { ...CONFIG.components, core: { ...CONFIG.components.core, test: "true; true" } } });
const ESCALATED = ["components.core.test", "gitattributes:factory/.gitattributes"];
const SHOWN = ['`components.core.test`: "true" → "true; true"', "`gitattributes:factory/.gitattributes`: none → added"];

/** Puts job 001 back to review, out of the queue, with `approved` as approvedCheckChanges (undefined: none). */
function backToReview(/** @type {Awaited<ReturnType<typeof setup>>} */ s, /** @type {string[]|undefined} */ approved) {
  const b = s.board();
  b.jobs[0].stage = "review";
  if (approved) b.jobs[0].approvedCheckChanges = approved;
  else delete b.jobs[0].approvedCheckChanges;
  b.mergeQueue = [];
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
}

test("hold escalate shows and stores the job's check changes; approve records them", async () => {
  const s = await setup("review");
  commit(s.jobWt, { "factory/project.json": FASTER, "factory/.gitattributes": "*.md -diff\n" }, "checks");
  // Not held for escalate: nothing recorded.
  assert.equal(await main(["hold", "001-export", "manual check"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].escalatedCheckChanges, undefined);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].approvedCheckChanges, undefined);
  backToReview(s, undefined);
  passGate(s);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].approvedCheckChanges, undefined);
  // Held for escalate: the hold shows the keys, approve adds them to the ones approved earlier.
  backToReview(s, ["gate"]);
  const h = s.ctx();
  assert.equal(await main(["hold", "001-export", "escalate", "--json"], h), 0);
  assert.deepEqual(lastJson(h).checkChanges, SHOWN);
  assert.deepEqual(s.board().jobs[0].escalatedCheckChanges, ESCALATED);
  const t = s.ctx();
  backToReview(s, ["gate"]);
  assert.equal(await main(["hold", "001-export", "escalate"], t), 0);
  assert.equal(t.output.at(-1), ["001-export: waits for the human (escalate)", ...SHOWN.map((l) => `check changes for the human: ${l}`)].join("\n"));
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { queued: true, merging: "001-export", approvedCheckChanges: ["gate", ...ESCALATED] });
  const j = s.board().jobs[0];
  assert.deepEqual([j.approvedCheckChanges, j.escalatedCheckChanges], [["gate", ...ESCALATED], undefined]);
  assert.deepEqual([j.stage, s.board().mergeQueue], ["merging", ["001-export"]]);
  // A hold for another reason removes the shown keys.
  assert.equal(await main(["hold", "001-export", "escalate"], s.ctx()), 0);
  assert.equal(await main(["hold", "001-export", "manual check"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].escalatedCheckChanges, undefined);
  // So does a rework that answers the escalation.
  assert.equal(await main(["hold", "001-export", "escalate"], s.ctx()), 0);
  writeFiles(s.repo, { "factory/jobs/001-export/rework-1.md": "- revert the test command\n" });
  assert.equal(await main(["rework", "001-export", "factory/jobs/001-export/rework-1.md"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].escalatedCheckChanges, undefined);
});

test("approve after an escalate hold records only the keys the hold showed", async () => {
  const s = await setup("review");
  commit(s.jobWt, { "factory/project.json": FASTER }, "faster");
  assert.equal(await main(["hold", "001-export", "escalate"], s.ctx()), 0);
  commit(s.jobWt, { "factory/.gitattributes": "*.md -diff\n" }, "attributes");
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.deepEqual(s.board().jobs[0].approvedCheckChanges, ["components.core.test"]);
  // A shown key the branch no longer weakens is not recorded either.
  backToReview(s, undefined);
  assert.equal(await main(["hold", "001-export", "escalate"], s.ctx()), 0);
  commit(s.jobWt, { "factory/project.json": JSON.stringify(CONFIG) }, "back");
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.deepEqual(s.board().jobs[0].approvedCheckChanges, ["gitattributes:factory/.gitattributes"]);
});

test("an escalate approve without weakened checks records nothing", async () => {
  const s = await setup("review");
  commit(s.jobWt, { "src/types.ts": "b\n" }, "types");
  const h = s.ctx();
  assert.equal(await main(["hold", "001-export", "escalate", "--json"], h), 0);
  assert.equal(lastJson(h).checkChanges, undefined);
  assert.deepEqual(s.board().jobs[0].escalatedCheckChanges, []);
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { queued: true, merging: "001-export" });
  assert.deepEqual([s.board().jobs[0].approvedCheckChanges, s.board().jobs[0].escalatedCheckChanges], [undefined, undefined]);
});

test("hold escalate with a broken config on the branch still holds, with a warning and no keys", async () => {
  const s = await setup("review");
  commit(s.jobWt, { "factory/project.json": "{ not json" }, "broken");
  const h = s.ctx();
  assert.equal(await main(["hold", "001-export", "escalate", "--json"], h), 0);
  assert.match(lastJson(h).warning, /factory\/project\.json at factory\/001-export is not valid/);
  const j = s.board().jobs[0];
  assert.deepEqual([j.stage, j.waitingFor, j.escalatedCheckChanges], ["needs-human", "escalate", undefined]);
});

test("AC4 (012): a spec check job (specCheck: true) goes through hold and approve like any size", async () => {
  const s = await setup("spec");
  const b = s.board();
  b.jobs[0].specCheck = true;
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal(await main(["hold", "001-export", "spec", "check"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export"], c), 0);
  const j = s.board().jobs[0];
  assert.deepEqual([j.stage, j.waitingFor, j.specCheck], ["spec", null, true]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go"]]);

  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  writeFiles(s.repo, { [NOTE]: "- answer: use OAuth\n" });
  const r = s.ctx();
  assert.equal(await main(["rework", "001-export", NOTE], r), 0);
  const k = s.board().jobs[0];
  assert.deepEqual([k.stage, k.waitingFor, k.specCheck], ["spec", null, true]);
  assert.deepEqual(sends(r), [["send", "lead-mr001", "go – apply JOB/rework-1.md"]]);
});

test("hold sets needs-human", async () => {
  const s = await setup("review");
  const c = s.ctx();
  assert.equal(await main(["hold", "001-export", "manual", "check", "--json"], c), 0);
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["needs-human", "manual check"]);
  assert.deepEqual(sends(c), []);
});

test("hold of the merging job takes it out of the queue and starts the next", async () => {
  const s = await setup("merging", "merge-queue");
  const b = s.board();
  b.mergeQueue = ["001-export", "002-import"];
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  const c = s.ctx();
  assert.equal(await main(["hold", "001-export", "escalate"], c), 0);
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[1].stage, s.board().mergeQueue], ["needs-human", "merging", ["002-import"]]);
  assert.deepEqual(sends(c), [["send", "lead-002", "rebase onto main and rerun what changed"]]);
});

test("approve refuses merge-queue, merging and merged; hold needs a reason", async () => {
  for (const stage of ["merge-queue", "merging", "merged"]) {
    const s = await setup(stage);
    const c = s.ctx();
    assert.equal(await main(["approve", "001-export"], c), 3, stage);
    assert.equal(s.board().jobs[0].stage, stage);
  }
  const s = await setup("review");
  assert.equal(await main(["hold", "001-export"], s.ctx()), 2);
});

const NOTE = "factory/jobs/001-export/rework-1.md";

test("rework in the spec check: go with the note file", async () => {
  const s = await setup("spec");
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  writeFiles(s.repo, { [NOTE]: "- drop the CSV option\n" });
  const c = s.ctx();
  assert.equal(await main(["rework", "001-export", NOTE, "--json"], c), 0);
  assert.deepEqual(lastJson(c), { go: true, file: "JOB/rework-1.md", merging: null });
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["spec", null]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go – apply JOB/rework-1.md"]]);
});

test("rework after a manual check: back to review, the lead gets the note", async () => {
  const s = await setup("approve");
  assert.equal(await main(["hold", "001-export", "manual check"], s.ctx()), 0);
  writeFiles(s.repo, { [NOTE]: "- the button is grey\n" });
  const c = s.ctx();
  assert.equal(await main(["rework", "001-export", NOTE], c), 0);
  assert.equal(c.output.at(-1), "001-export: back to review, sent rework – details in JOB/rework-1.md");
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["review", null]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "rework – details in JOB/rework-1.md"]]);
});

test("rework of the merging job takes it out of the queue and starts the next", async () => {
  const s = await setup("merging", "merge-queue");
  const b = s.board();
  b.mergeQueue = ["001-export", "002-import"];
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b), [NOTE]: "- x\n" });
  const c = s.ctx();
  assert.equal(await main(["rework", "001-export", NOTE, "--json"], c), 0);
  assert.deepEqual(lastJson(c), { go: false, file: "JOB/rework-1.md", merging: "002-import" });
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[1].stage, s.board().mergeQueue], ["review", "merging", ["002-import"]]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "rework – details in JOB/rework-1.md"],
    ["send", "lead-002", "rebase onto main and rerun what changed"]]);
});

test("rework needs an existing note file and an active job", async () => {
  const s = await setup("review");
  assert.equal(await main(["rework", "001-export"], s.ctx()), 2);
  const c = s.ctx();
  assert.equal(await main(["rework", "001-export", NOTE], c), 2);
  assert.match(c.errors.join(""), /no note file/);
  const m = await setup("merged");
  writeFiles(m.repo, { [NOTE]: "- x\n" });
  assert.equal(await main(["rework", "001-export", NOTE], m.ctx()), 3);
  assert.equal(m.board().jobs[0].stage, "merged");
  assert.deepEqual(sends(c), []);
});

const PENDING = { text: "001-export APPROVE – details in JOB/decision.md", to: "t9", since: "2026-12-10T11:00:00.000Z", tries: 6, error: "x" };
/** @param {string} dir */
const readLead = (dir) => JSON.parse(readFileSync(join(dir, "status/lead.json"), "utf8"));

for (const [name, args] of /** @type {const} */ ([["hold", ["hold", "001-export", "escalate"]], ["approve", ["approve", "001-export"]],
  ["rework", ["rework", "001-export", NOTE]]])) {
  test(`AC4 ${name} clears the pending report and keeps the other fields`, async () => {
    const s = await setup("approve");
    passGate(s);
    writeFiles(s.jobDir, { "rework-1.md": "- x\n", "status/lead.json": JSON.stringify({ stage: "approve", size: "M", pendingReport: PENDING }) });
    assert.equal(await main([...args], s.ctx()), 0);
    const lead = readLead(s.jobDir);
    assert.deepEqual([lead.pendingReport, lead.stage, lead.size], [null, "approve", "M"]);
    if (name === "approve") assert.deepEqual(s.board().mergeQueue, ["001-export"]);
  });
}

test("AC4 hold without lead.json creates none; without pendingReport lead.json is not rewritten", async () => {
  const s = await setup("approve");
  assert.equal(await main(["hold", "001-export", "escalate"], s.ctx()), 0);
  assert.equal(existsSync(join(s.jobDir, "status/lead.json")), false);
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "approve", updated: "before" }) });
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  assert.deepEqual(readLead(s.jobDir), { stage: "approve", updated: "before" });
});

/** hc send refuses the first try of every message, then delivers it. */
const refuseOnce = () => {
  const seen = new Set();
  return (/** @type {string[]} */ args) => {
    const key = `${args[1]}\n${args[2]}`;
    if (seen.has(key)) return { code: 0, stdout: "", stderr: "" };
    seen.add(key);
    return { code: 1, stdout: "", stderr: `${args[1]} is blocked (question)` };
  };
};

test("AC4 approve, hold and rework send each message again after 3 s", async () => {
  const REBASE = "rebase onto main and rerun what changed";
  /** @type {{name: string, stage: string, other?: string, queue?: string[], before?: string[], args: string[], to: string, text: string}[]} */
  const cases = [
    { name: "approve in the spec check", stage: "spec", before: ["hold", "001-export", "spec check"], args: ["approve", "001-export"], to: "lead-mr001", text: "go" },
    { name: "approve into the merge queue", stage: "review", args: ["approve", "001-export"], to: "lead-mr001", text: REBASE },
    { name: "hold of the merging job", stage: "merging", other: "merge-queue", queue: ["001-export", "002-import"],
      args: ["hold", "001-export", "escalate"], to: "lead-002", text: REBASE },
    { name: "rework in the spec check", stage: "spec", before: ["hold", "001-export", "spec check"], args: ["rework", "001-export", NOTE],
      to: "lead-mr001", text: "go – apply JOB/rework-1.md" },
    { name: "rework after a manual check", stage: "approve", args: ["rework", "001-export", NOTE], to: "lead-mr001", text: "rework – details in JOB/rework-1.md" },
  ];
  for (const k of cases) {
    const s = await setup(k.stage, k.other);
    passGate(s);
    if (k.queue) writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), mergeQueue: k.queue }) });
    writeFiles(s.repo, { [NOTE]: "- x\n" });
    if (k.before) assert.equal(await main(k.before, s.ctx()), 0, k.name);
    const c = s.ctx({ responses: { hc: { send: refuseOnce() } } });
    assert.equal(await main([...k.args, "--json"], c), 0, k.name);
    assert.deepEqual(sends(c), [["send", k.to, k.text], ["send", k.to, k.text]], k.name);
    assert.deepEqual(c.slept, [3000], k.name);
    assert.equal(lastJson(c).warning, undefined, k.name);
    assert.equal(c.errors[0], `message to ${k.to} not delivered (try 1: hc send ${k.to}: ${k.to} is blocked (question)), next try in 3 s`, k.name);
  }
});

test("AC3 a message that still fails is a warning with the hc send to run", async () => {
  const s = await setup("merging", "merge-queue");
  writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), mergeQueue: ["001-export", "002-import"] }), [NOTE]: "- x\n" });
  const c = s.ctx({ responses: { hc: { send: { code: 1, stdout: "", stderr: "no such terminal" } } } });
  assert.equal(await main(["rework", "001-export", NOTE, "--json"], c), 0);
  assert.equal(sends(c).length, 6);
  assert.deepEqual(c.slept, [3000, 10000, 3000, 10000]);
  assert.equal(lastJson(c).warning, [
    "hc send lead-mr001: no such terminal (3 tries) – when the lead is free, send it again: hc send lead-mr001 'rework – details in JOB/rework-1.md'",
    "hc send lead-002: no such terminal (3 tries) – when the lead is free, send it again: hc send lead-002 'rebase onto main and rerun what changed'",
  ].join("\n"));
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[1].stage], ["review", "merging"]);
});

test("approve with a broken lead.json still queues the job and warns", async () => {
  const BROKEN = '{"stage":"approve" "size":"M"}';
  const WARNING = "warning: status/lead.json of 001-export is not valid JSON: left as it is";
  /** @param {string[]} args @param {string} stage the board's stage afterwards @param {string} [waitingFor] */
  const run = async (args, stage, waitingFor = "manual check") => {
    const s = await setup("approve");
    assert.equal(await main(["hold", "001-export", waitingFor], s.ctx()), 0);
    writeFiles(s.jobDir, { "status/lead.json": BROKEN });
    writeFiles(s.repo, { [NOTE]: "- the button is grey\n" });
    const c = s.ctx();
    assert.equal(await main(args, c), 0, args.join(" "));
    assert.equal(s.board().jobs[0].stage, stage, args.join(" "));
    assert.ok(c.output.at(-1)?.split("\n").includes(WARNING), c.output.join("\n"));
    assert.equal(readFileSync(join(s.jobDir, "status/lead.json"), "utf8"), BROKEN);
    const j = s.ctx();
    writeFiles(s.repo, { "factory/board.json": JSON.stringify({ ...s.board(), jobs: [{ ...s.board().jobs[0], stage: "needs-human", waitingFor }] }) });
    assert.equal(await main([...args, "--json"], j), 0);
    assert.match(lastJson(j).warning, /status\/lead\.json of 001-export is not valid JSON: left as it is/);
  };
  await run(["approve", "001-export"], "merging");
  await run(["approve", "001-export"], "spec", "spec check");
  await run(["hold", "001-export", "escalate"], "needs-human");
  await run(["rework", "001-export", NOTE], "review");
  await run(["rework", "001-export", NOTE], "spec", "spec check");
});

test("approve with a folder as lead.json still queues the job and warns", async () => {
  const s = await setup("approve");
  assert.equal(await main(["hold", "001-export", "manual check"], s.ctx()), 0);
  rmSync(join(s.jobDir, "status/lead.json"), { force: true });
  mkdirSync(join(s.jobDir, "status/lead.json"));
  const c = s.ctx();
  assert.equal(await main(["approve", "001-export"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].stage, "merging");
  assert.ok(c.output.at(-1)?.split("\n").includes("warning: status/lead.json of 001-export is not valid JSON: left as it is"), c.output.join("\n"));
});

const SETUPS = { version: 1, components: {
  core: { paths: ["src/**"], setup: "touch .prep-core", test: "true" },
  ui: { paths: ["ui/**"], setup: "touch .prep-ui", test: "true" } } };

test("less-waiting AC7 hold manual check prepares the job worktree for every component", async () => {
  const s = await startedJob({ config: SETUPS });
  const c = s.ctx();
  assert.equal(await main(["hold", "001-export", "manual", "check", "--json"], c), 0);
  assert.deepEqual(lastJson(c).prepared, ["core", "ui"]);
  assert.ok(existsSync(join(s.jobWt, ".prep-core")) && existsSync(join(s.jobWt, ".prep-ui")));
  assert.ok(!existsSync(join(s.repo, ".prep-core")));
});

test("less-waiting AC7 hold manual check: a failing setup is a warning, the job is held", async () => {
  const s = await startedJob({ config: { ...SETUPS, components: { ...SETUPS.components, core: { ...SETUPS.components.core, setup: "exit 5" } } } });
  const c = s.ctx();
  assert.equal(await main(["hold", "001-export", "manual", "check"], c), 0);
  assert.match(c.output.join("\n"), /^warning: prepare core failed \(exit 5\)/m);
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["needs-human", "manual check"]);
});

test("less-waiting AC7 other holds prepare nothing", async () => {
  const s = await startedJob({ config: SETUPS });
  const c = s.ctx();
  assert.equal(await main(["hold", "001-export", "escalate", "--json"], c), 0);
  assert.equal(lastJson(c).prepared, undefined);
  assert.ok(!existsSync(join(s.jobWt, ".prep-core")));
});

test("delivery AC4 (rework) a lead that does not start on the message (started: false) is a warning with the hc send to run", async () => {
  const s = await setup("merging", "merge-queue");
  writeFiles(s.repo, { [NOTE]: "- x\n" });
  const c = s.ctx({ responses: { hc: { send: { code: 0, stdout: '{"started":false,"status":"done","turn":1}', stderr: "" } } } });
  assert.equal(await main(["rework", "001-export", NOTE, "--json"], c), 0);
  assert.match(lastJson(c).warning, /did not start working .*send it again: hc send lead-mr001 'rework – details in JOB\/rework-1\.md'/);
});

test("rework --again sends a spec back without approving it, in the spec and the design check", async () => {
  for (const [check, refusal] of /** @type {[string, RegExp][]} */ ([["spec check", /waits for the spec check/], ["design check", /artboard/]])) {
    const s = await setup("spec");
    const file = join(s.repo, "factory/board.json"), b = s.board();
    Object.assign(b.jobs[0], { size: "L" });
    writeFileSync(file, JSON.stringify(b));
    assert.equal(await main(["hold", "001-export", check], s.ctx()), 0);
    writeFiles(s.repo, { [NOTE]: "- the limit is wrong\n" });
    const c = s.ctx();
    assert.equal(await main(["rework", "001-export", NOTE, "--again", "--json"], c), 0, c.errors.join("\n"));
    assert.deepEqual(lastJson(c), { go: false, again: true, file: "JOB/rework-1.md", merging: null });
    assert.deepEqual(sends(c), [["send", "lead-mr001", "spec again – apply JOB/rework-1.md"]]);
    const job = s.board().jobs[0];
    assert.deepEqual([job.stage, job.waitingFor, job.specApproved, job.designPick, job.specCheckChanges], ["spec", null, undefined, undefined, undefined]);
    const go = s.ctx();
    assert.equal(await main(["go", "001-export"], go), 3, check);
    assert.match(go.errors.join("\n"), refusal);
  }
});

test("rework --again anywhere else, or with a pick or decisions, changes nothing", async () => {
  const s = await setup("spec");
  writeFiles(s.repo, { [NOTE]: "- x\n" });
  /** @param {number} code @param {RegExp} why @param {string[]} more */
  const refused = async (code, why, ...more) => {
    const before = JSON.stringify(s.board()), c = s.ctx();
    assert.equal(await main(["rework", "001-export", NOTE, "--again", ...more], c), code);
    assert.match(c.errors.join("\n"), why);
    assert.equal(JSON.stringify(s.board()), before);
    assert.deepEqual(sends(c), []);
  };
  await refused(3, /--again is for the spec or design check/);
  assert.equal(await main(["hold", "001-export", "manual check"], s.ctx()), 0);
  await refused(3, /--again is for the spec or design check/);
  assert.equal(await main(["hold", "001-export", "design check"], s.ctx()), 0);
  await refused(2, /--again takes no --design/, "--design", "A");
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  await refused(2, /F<n>=/, "F1=fix");
});

test("an M job whose spec review needs the human builds after the human's approve", async () => {
  const s = await setup("spec");
  const b = s.board();
  Object.assign(b.jobs[0], { specReview: true, size: "M" });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b), "factory/jobs/001-export/spec.md": "# Export\n- AC1 [unit] a\n",
    "factory/jobs/001-export/spec-review.md": "VERDICT: HUMAN\n\n## Assumptions\n- human: Delete old files?\n" });
  assert.equal(await main(["go", "001-export"], s.ctx()), 3);
  assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["go", "001-export"], c), 0, c.errors.join("\n"));
});

test("after rework --again no go passes before the human's next answer: an M job, also with a passed review, and a job with an old pick", async () => {
  for (const extra of [{ size: "M" }, { size: "M", specReview: true }, { size: "M", design: true, designPick: "A", specReview: true }]) {
    const s = await setup("spec"), b = s.board();
    Object.assign(b.jobs[0], extra);
    const spec = "# Export\n- AC1 [unit] a\n";
    writeFiles(s.repo, { "factory/board.json": JSON.stringify(b), [NOTE]: "- x\n", "factory/jobs/001-export/spec.md": spec,
      "factory/jobs/001-export/spec-review.md": `VERDICT: PASS\nSpec: ${createHash("sha256").update(spec).digest("hex")}\n## Coverage\n## Assumptions\nNone.\n## CHANGES\nNone.\n` });
    assert.equal(await main(["hold", "001-export", "spec check"], s.ctx()), 0);
    assert.equal(await main(["rework", "001-export", NOTE, "--again"], s.ctx()), 0);
    assert.equal(await main(["go", "001-export"], s.ctx()), 3, JSON.stringify(extra));
    assert.equal(s.board().jobs[0].stage, "spec");
  }
});

test("hold shows the human what the spec review left open; a pass or a job without specReview shows nothing", async () => {
  const s = await setup("spec"), b = s.board();
  Object.assign(b.jobs[0], { specReview: true, size: "M" });
  const review = "factory/jobs/001-export/spec-review.md";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b), "factory/jobs/001-export/spec.md": "# Export\n",
    [review]: "VERDICT: HUMAN\nSpec: x\n## Coverage\n## Assumptions\n- settled: a (b)\n- human: Delete old files?\n## CHANGES\n- AC2 is missing\n" });
  for (const check of ["spec check", "design check"]) {
    const c = s.ctx();
    assert.equal(await main(["hold", "001-export", check, "--json"], c), 0);
    assert.deepEqual(lastJson(c).specReview, ["a human must decide: Delete old files?", "open change: AC2 is missing"]);
  }
  const t = s.ctx();
  assert.equal(await main(["hold", "001-export", "spec check"], t), 0);
  assert.match(t.output.join("\n"), /spec review for the human: a human must decide: Delete old files\?/);
  rmSync(join(s.repo, review));
  const none = s.ctx();
  assert.equal(await main(["hold", "001-export", "spec check", "--json"], none), 0);
  assert.match(lastJson(none).specReview[0], /no JOB\/spec-review\.md yet/);
  const plain = await setup("spec"), p = plain.ctx();
  assert.equal(await main(["hold", "001-export", "spec check", "--json"], p), 0);
  assert.equal(lastJson(p).specReview, undefined);
});

test("AC8 approve without a passed gate, or after a later commit: exit 3, nothing changes", async () => {
  const s = await setup("review");
  const refused = async () => {
    const before = readFileSync(join(s.repo, "factory/board.json"), "utf8");
    const c = s.ctx();
    assert.equal(await main(["approve", "001-export"], c), 3);
    const tip = git(s.jobWt, "rev-parse", "HEAD").slice(0, 7);
    assert.deepEqual(c.errors, [`the gate has not passed at ${tip}: the lead runs factory gate 001-export, then approve again (hc send lead-mr001 'run factory gate 001-export, then report')`]);
    assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), before);
    assert.deepEqual(sends(c), []);
  };
  await refused();
  passGate(s);
  commit(s.jobWt, { "src/late.ts": "x" });
  await refused();
  passGate(s);
  assert.equal(await main(["approve", "001-export"], s.ctx()), 0);
});

test("AC8 the human's yes to an escalate or a manual check needs no passed gate; another hold does", async () => {
  for (const [reason, code] of /** @type {[string, number][]} */ ([["escalate", 0], ["manual check", 0], ["wait for the customer", 3]])) {
    const s = await setup("review");
    assert.equal(await main(["hold", "001-export", reason], s.ctx()), 0);
    assert.equal(await main(["approve", "001-export"], s.ctx()), code, reason);
    assert.equal(s.board().jobs[0].stage, code ? "needs-human" : "merging");
  }
});
