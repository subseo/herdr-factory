// Bug jobs end to end through the CLI: asking for a diagnosis, going on by itself or asking the human, their answers, ending without a
// fix, the band's question, the night.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { nightRepo } from "./helpers/night.js";
import { reviewRepo, run, sends, setManager } from "./helpers/job-setup.js";

const doc = (verdict = "PROVEN", fix = "1. Move the edge, S") => `# Diagnosis: table\nVERDICT: ${verdict}\n\n## Report\nbroken\n\n## Reproduced\n3 of 3\n\n## Cause\nsrc/a.js:3 takes \`>\`.\n\n## Fix\n${fix}\n`;
const TWO = "1. Move the edge, S\n2. A new reader, L";
const leadMessage = (/** @type {{calls: {cmd: string, args: string[]}[]}} */ c) => c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args.at(-1) ?? "";
const told = (/** @type {any} */ c) => sends(c).filter((a) => a[1]?.startsWith("lead-")).map((a) => a[2]);

/** Job 001-table, started. @param {{diagnosis?: string|null, only?: boolean, held?: boolean}} [o] */
async function bugJob({ diagnosis = doc(), only = false, held = false } = {}) {
  const s = await reviewRepo({ review: null, feature: "table" });
  assert.equal((await run(s, "job", "new", only ? "--diagnose-only" : "--diagnose", "table")).code, 0);
  setManager(s.repo);
  const start = await run(s, "job", "start", s.id);
  assert.equal(start.code, 0, start.err);
  writeFiles(s.jobDir, { "plan.md": "## Tasks\n- t1-edge | core | after: - | src/a.js\n" });
  if (diagnosis !== null) writeFiles(s.jobDir, { "diagnosis.md": diagnosis });
  if (held) assert.equal((await run(s, "hold", s.id, "diagnosis", "check")).code, 0);
  const job = () => s.board().jobs[0];
  /** A refusal changes nothing and tells nobody. @param {RegExp} why @param {number} code @param {...string} args */
  const refused = async (why, code, ...args) => {
    const before = readFileSync(join(s.repo, "factory/board.json"), "utf8");
    const r = await run(s, ...args);
    assert.equal(r.code, code, `${args.join(" ")}: ${r.err}`);
    assert.match(r.err, why);
    assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), before);
    assert.deepEqual(told(r.c), []);
  };
  return Object.assign(s, { job, refused, start });
}

test("AC1/AC3 job new --diagnose: a bug job with its type; the lead hears it; not together with --review", async () => {
  const s = await bugJob({ diagnosis: null });
  assert.deepEqual([s.job().type, s.job().diagnose, s.job().stage], ["bugfix", "fix", "spec"]);
  assert.match(leadMessage(s.start.c), / Diagnosis: first \("Bug job" in your agent file\)\. /);
  assert.ok(s.start.c.calls.some((x) => x.args[1] === "space.rename" && x.args[2].includes('"bug 001-table"')));
  await s.refused(/001-table is a bug job: its type stays bugfix/, 3, "status", "set", s.id, "lead", "type=feature");
  const only = await bugJob({ diagnosis: null, only: true });
  assert.equal(only.job().diagnose, "only");
  assert.match(leadMessage(only.start.c), /Diagnosis: only \(the human asked for nothing else\)/);
  await s.refused(/a bug job or a review job, not both/, 2, "job", "new", "--diagnose", "--review", "src", "x");
  const c = s.ctx();
  assert.equal(await main(["job", "new", "--diagnose-only", "why"], c), 0);
  assert.equal(c.output.at(-1), "queued 002-why (bug: only the diagnosis)");
});

test("AC4 factory go: a proven cause with one way goes on, everything else waits for the diagnosis or the human", async () => {
  const s = await bugJob({ diagnosis: null });
  const again = (/** @type {string} */ text) => writeFiles(s.jobDir, { "diagnosis.md": text });
  await s.refused(/without a readable JOB\/diagnosis\.md: the lead runs the factory-debugger/, 3, "go", s.id, "--self");
  for (const [text, why] of /** @type {[string, RegExp][]} */ ([["VERDICT: PROVEN\n", /## Reproduced is missing.*the lead runs the factory-debugger/], [doc("NOT PROVEN"), /the verdict is NOT PROVEN.*report "001-table diagnosis ready/],
    [doc("NO BUG", "None."), /NO BUG/], [doc("PROVEN", TWO), /names 2 ways/], [doc("PROVEN", "None."), /no way to fix it/]])) {
    again(text);
    await s.refused(why, 3, "go", s.id, "--self");
  }
  // A link is not read, whatever stands behind it.
  writeFileSync(join(s.repo, "elsewhere.md"), doc());
  rmSync(join(s.jobDir, "diagnosis.md"));
  symlinkSync(join(s.repo, "elsewhere.md"), join(s.jobDir, "diagnosis.md"));
  await s.refused(/without a readable/, 3, "go", s.id, "--self");
  rmSync(join(s.jobDir, "diagnosis.md"));
  again(doc());
  const r = await run(s, "go", s.id, "--self");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.job().stage, "plan");
  const only = await bugJob({ only: true });
  await only.refused(/only for the analysis/, 3, "go", only.id, "--self");
});

test("AC4 the size L spec check stays, and a job without a diagnosis is not asked for one", async () => {
  const s = await bugJob();
  s.setBoard((b) => { b.jobs[0].size = "L"; });
  await s.refused(/waits for the spec check/, 3, "go", s.id, "--self");
  s.setBoard((b) => { delete b.jobs[0].size; delete b.jobs[0].diagnose; });
  rmSync(join(s.jobDir, "diagnosis.md"));
  assert.equal((await run(s, "go", s.id, "--self")).code, 0);
});

test("AC5 the diagnosis check: hold shows the result, approve takes the only way or the picked one", async () => {
  const s = await bugJob({ diagnosis: doc("NOT PROVEN") });
  const h = await run(s, "hold", s.id, "diagnosis", "check");
  assert.deepEqual(h.json.diagnosis, ["diagnosis: NOT PROVEN", "cause: src/a.js:3 takes `>`.", "fix 1: Move the edge, S"]);
  await s.refused(/waits for the human/, 3, "go", s.id, "--self");
  await s.refused(/waits for the human \(diagnosis check\)/, 3, "task", "start", s.id, "t1-edge");
  const one = await run(s, "approve", s.id);
  assert.equal(one.code, 0, one.err);
  assert.deepEqual([s.job().stage, s.job().waitingFor, s.job().fixPick, told(one.c)], ["spec", null, "1", ["go – fix 1 of JOB/diagnosis.md"]]);
  assert.equal((await run(s, "go", s.id, "--self")).code, 0);

  const two = await bugJob({ diagnosis: doc("PROVEN", TWO), held: true });
  await two.refused(/names several ways – factory approve 001-table --fix <1\|2\|none>.*fix 1: Move the edge, S\nfix 2: A new reader, L/s, 3, "approve", two.id);
  await two.refused(/has no fix 3/, 3, "approve", two.id, "--fix", "3");
  await two.refused(/--fix takes the number/, 2, "approve", two.id, "--fix", "x");
  await two.refused(/answer different checks/, 2, "approve", two.id, "--fix", "1", "--design", "A");
  const r = await run(two, "approve", two.id, "--fix", "2");
  assert.deepEqual([r.json.fix, two.job().fixPick, told(r.c)], ["2", "2", ["go – fix 2 of JOB/diagnosis.md"]]);
  // The picked way is gone: nobody builds a number.
  writeFiles(two.jobDir, { "diagnosis.md": doc() });
  await two.refused(/changed since the human picked fix 2/, 3, "go", two.id, "--self");
  // The same number of ways in another order: the human saw something else.
  writeFiles(two.jobDir, { "diagnosis.md": doc("PROVEN", "1. A new reader, L\n2. Move the edge, S") });
  await two.refused(/changed since the human picked fix 2/, 3, "go", two.id, "--self");
  await run(two, "hold", two.id, "diagnosis", "check");
  writeFiles(two.jobDir, { "diagnosis.md": doc("PROVEN", TWO) });
  await two.refused(/changed since the human saw them – factory hold 001-table diagnosis check again/, 3, "approve", two.id, "--fix", "2");
});

test("AC5 rework: the debugger looks again, and the next check asks anew", async () => {
  const s = await bugJob({ diagnosis: doc("PROVEN", TWO), held: true });
  writeFiles(s.jobDir, { "rework-1.md": "it also happens on Mondays\n" });
  const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"));
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([s.job().stage, s.job().waitingFor, s.job().fixPick, told(r.c)], ["spec", null, undefined, ["diagnose again – details in JOB/rework-1.md"]]);
  await s.refused(/names 2 ways/, 3, "go", s.id, "--self");
});

test("AC4/AC5 a rework before the diagnosis is answered goes to the debugger, whatever the job waits for, and lets nothing build", async () => {
  const again = async (/** @type {Awaited<ReturnType<typeof bugJob>>} */ s) => {
    writeFiles(s.jobDir, { "rework-1.md": "it also happens on Mondays\n" });
    const r = await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"));
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([s.job().stage, s.job().waitingFor, s.job().fixPick, s.job().gatePassed, told(r.c)], ["spec", null, undefined, undefined, ["diagnose again – details in JOB/rework-1.md"]]);
  };
  const early = await bugJob({ diagnosis: null });
  await again(early);
  await early.refused(/without a readable/, 3, "go", early.id, "--self");
  const only = await bugJob({ diagnosis: doc("NOT PROVEN"), only: true });
  await run(only, "hold", only.id, "which", "account?");
  await again(only);
  await only.refused(/only for the analysis/, 3, "go", only.id, "--self");
  // Whatever stage it got to: no gate without the answer.
  only.setBoard((b) => { b.jobs[0].stage = "review"; });
  await only.refused(/only for the analysis/, 3, "go", only.id, "--self");
  await only.refused(/only for the analysis/, 3, "gate", only.id);
  // The human changes their mind after "no fix", even in the merge queue.
  const none = await bugJob({ diagnosis: doc("PROVEN", TWO), held: true });
  for (const args of [["approve", none.id, "--fix", "none"], ["gate", none.id], ["approve", none.id]]) assert.equal((await run(none, ...args)).code, 0, args.join(" "));
  assert.equal(none.job().stage, "merging");
  await again(none);
  assert.deepEqual(none.board().mergeQueue, []);
  // Diagnosed and built: a rework like any other.
  const built = await bugJob();
  assert.equal((await run(built, "go", built.id, "--self")).code, 0);
  built.setBoard((b) => { b.jobs[0].stage = "review"; });
  writeFiles(built.jobDir, { "rework-1.md": "x\n" });
  assert.deepEqual(told((await run(built, "rework", built.id, join(built.jobDir, "rework-1.md"))).c), ["rework – details in JOB/rework-1.md"]);
  assert.equal((await run(built, "go", built.id, "--self")).code, 0);
});

test("AC6 a gate that passed for no fix is worth nothing for a fix, and nothing gets into main after it", async () => {
  const s = await bugJob({ held: true });
  await run(s, "approve", s.id, "--fix", "none");
  assert.equal((await run(s, "gate", s.id)).code, 0);
  await run(s, "hold", s.id, "diagnosis", "check");
  assert.equal(s.job().gatePassed, undefined);
  assert.equal((await run(s, "approve", s.id, "--fix", "1")).code, 0);
  await s.refused(/gate/, 3, "approve", s.id);
  await run(s, "hold", s.id, "diagnosis", "check");
  await run(s, "approve", s.id, "--fix", "none");
  // Taken back with a revert, the file would still be in main's history.
  commit(s.jobWt, { "debug.log": "secret\n" });
  git(s.jobWt, "revert", "--no-edit", "HEAD");
  assert.match((await run(s, "gate", s.id)).json.problems.join(), /2 commits of its own/);
  git(s.jobWt, "reset", "-q", "--hard", "HEAD~2");
  writeFiles(s.jobDir, { "follow-ups.md": "- [bug] src/a.js:9 – same fault there (proof: x)\n" });
  assert.equal((await run(s, "gate", s.id)).code, 0);
  assert.equal((await run(s, "approve", s.id)).code, 0);
  commit(s.jobWt, { "src/a.js": "late\n" });
  await s.refused(/wants no fix, but factory\/001-table has commits of its own – factory hold 001-table diagnosis check/, 3, "merge", s.id);
  git(s.jobWt, "reset", "-q", "--hard", "HEAD^");
  const m = await run(s, "merge", s.id);
  assert.equal(m.code, 0, m.err);
  for (const f of ["backlog.md", "later.md"]) assert.ok(!existsSync(join(s.repo, "factory", f)) || !readFileSync(join(s.repo, "factory", f), "utf8").includes("same fault"), f);
});

test("AC5 a new diagnosis starts clean: no spec approval, no check key and no built code of the old one counts", async () => {
  const s = await bugJob({ diagnosis: doc("PROVEN", TWO), held: true });
  const old = () => s.setBoard((b) => { Object.assign(b.jobs[0], { size: "L", specApproved: true, approvedCheckChanges: ["components.core.test"], built: "a".repeat(40), designPick: "A" }); });
  const clean = () => assert.deepEqual(["specApproved", "approvedCheckChanges", "built", "designPick"].filter((k) => k in s.job()), []);
  await run(s, "approve", s.id, "--fix", "1");
  old();
  await run(s, "hold", s.id, "diagnosis", "check");
  clean();
  assert.equal((await run(s, "approve", s.id, "--fix", "2")).code, 0);
  await s.refused(/waits for the spec check/, 3, "go", s.id, "--self");
  // News before it builds, though the diagnosis is answered: the debugger, not a way around the spec check.
  old();
  writeFiles(s.jobDir, { "rework-1.md": "it also happens on Mondays\n" });
  assert.deepEqual(told((await run(s, "rework", s.id, join(s.jobDir, "rework-1.md"))).c), ["diagnose again – details in JOB/rework-1.md"]);
  clean();
  assert.equal(s.job().fixPick, undefined);
  s.setBoard((b) => { b.jobs[0].stage = "merged"; });
  rmSync(join(s.jobDir, "diagnosis.md"));
  await s.refused(/is merged/, 3, "go", s.id, "--self");
});

test("AC2/AC9 a lead started again during the diagnosis: the same names, and it hears that the diagnosis comes first", async () => {
  const s = await bugJob({ diagnosis: null });
  await run(s, "status", "set", s.id, "lead", "stage=diagnose");
  for (const hold of [false, true]) {
    if (hold) await run(s, "hold", s.id, "diagnosis", "check");
    const r = await run(s, "job", "start", s.id);
    assert.equal(r.code, 0, r.err);
    assert.match(leadMessage(r.c), / Diagnosis: first .*Resume this job from its files\./);
    const names = r.c.calls.filter((x) => /rename$/.test(x.args[1] ?? "")).map((x) => JSON.parse(x.args[2]).name);
    assert.deepEqual(names.slice(0, 2), ["bug 001-table", names[1]]);
    assert.match(names[1], /^Bug Job \w+001$/);
    if (hold) assert.equal(s.job().waitingFor, "diagnosis check");
  }
});

test("AC5 only in the check, only for a bug job, only the manager; a new hold takes the pick back", async () => {
  const s = await bugJob();
  await s.refused(/not in the diagnosis check \(now: spec\)/, 3, "approve", s.id, "--fix", "1");
  await run(s, "hold", s.id, "diagnosis", "check");
  const c = s.ctx({ env: { HC_TERMINAL_ID: "t9" } });
  assert.equal(await main(["approve", s.id, "--fix", "1"], c), 3);
  assert.equal(s.job().fixPick, undefined);
  assert.equal((await run(s, "approve", s.id, "--fix", "none")).code, 0);
  assert.equal(s.job().fixPick, "none");
  await run(s, "hold", s.id, "diagnosis", "check");
  assert.equal(s.job().fixPick, undefined);
  s.setBoard((b) => { delete b.jobs[0].diagnose; });
  await s.refused(/is no bug job/, 3, "hold", s.id, "diagnosis", "check");
  const broken = await bugJob({ diagnosis: null });
  const h = await run(broken, "hold", broken.id, "diagnosis", "check");
  assert.match(h.json.warning, /diagnosis\.md is missing/);
  await broken.refused(/without a readable JOB\/diagnosis\.md: factory rework 001-table <note-file>/, 3, "approve", broken.id);
});

test("AC6/AC7 no fix: nothing may be built, the gate passes without a check, the merge keeps the diagnosis and queues nothing", async () => {
  const s = await bugJob({ diagnosis: doc("NO BUG", "None."), held: true });
  writeFiles(s.repo, { "factory/backlog.md": `# Backlog\n\n- [x] table → ${s.id}\n` });
  git(s.repo, "add", "factory/backlog.md");
  git(s.repo, "commit", "-qm", "backlog");
  const r = await run(s, "approve", s.id, "--fix", "none");
  assert.deepEqual([r.json.go, told(r.c)], [false, ["go – no fix"]]);
  await s.refused(/wants no fix, nothing is built – factory gate/, 3, "go", s.id, "--self");
  writeFiles(s.jobWt, { "src/a.js": "half a fix\n" });
  assert.match((await run(s, "gate", s.id)).json.problems.join(), /src\/a\.js/);
  commit(s.jobWt, { "src/a.js": "a fix\n" });
  const committed = await run(s, "gate", s.id);
  assert.equal(committed.code, 3);
  assert.match(committed.json.problems.join(), /wants no fix, but the branch changes src\/a\.js: .*factory hold 001-table diagnosis check/);
  git(s.jobWt, "reset", "-q", "--hard", "HEAD^");
  const gate = await run(s, "gate", s.id);
  assert.equal(gate.code, 0, JSON.stringify(gate.json));
  assert.match(gate.json.decision, /^VERDICT: APPROVE[^]*the human wants no fix/);
  commit(s.repo, { "README.md": "news\n" }, "main moved on");
  assert.equal((await run(s, "approve", s.id)).code, 0);
  const m = await run(s, "merge", s.id);
  assert.equal(m.code, 0, m.err);
  assert.equal(s.job().stage, "merged");
  assert.ok(readFileSync(join(s.repo, "factory/history", s.id, "diagnosis.md"), "utf8").includes("NO BUG"));
  assert.equal(readFileSync(join(s.repo, "factory/backlog.md"), "utf8"), `# Backlog\n\n- [x] table → ${s.id}\n`);
  assert.equal(existsSync(join(s.repo, "factory/later.md")), false);
});

test("AC10 the band: verdict and ways first, an option per way, and the same command behind each", async () => {
  const s = await bugJob({ diagnosis: doc("PROVEN", TWO), held: true });
  const ask = async () => (await run(s, "questions")).json.questions[0];
  const q = await ask();
  assert.deepEqual([q.id, q.kind, q.options.map((/** @type {any} */ o) => `${o.label}:${o.note}`)], ["001-table:diagnosis", "Diagnosis check", ["Fix 1:none", "Fix 2:none", "No fix:none", "Rework:required"]]);
  assert.equal(q.body, "PROVEN: src/a.js:3 takes `>`.\nfix 1: Move the edge, S\nfix 2: A new reader, L\ntable");
  assert.equal(q.links[0].target, join(s.jobDir, "diagnosis.md"));
  const a = await run(s, "answer", "001-table:diagnosis", "Fix 2");
  assert.equal(a.code, 0, a.err);
  assert.deepEqual([a.json.ran, s.job().fixPick], ["factory approve 001-table --fix 2", "2"]);
  await run(s, "hold", s.id, "diagnosis", "check");
  assert.equal((await run(s, "answer", "001-table:diagnosis", "Rework")).code, 2);
  const again = await run(s, "answer", "001-table:diagnosis", "Rework", "--note", "look at the cache");
  assert.deepEqual(told(again.c), ["diagnose again – details in JOB/rework-1.md"]);
  // A file nobody can pick from offers no way.
  writeFiles(s.jobDir, { "diagnosis.md": "VERDICT: PROVEN\n\n## Fix\n1. x\n" });
  await run(s, "hold", s.id, "diagnosis", "check");
  const incomplete = await ask();
  assert.deepEqual(incomplete.options.map((/** @type {any} */ o) => o.label), ["No fix", "Rework"]);
  assert.match(incomplete.body, /not complete: ## Reproduced is missing or empty; ## Cause is missing/);
  const none = await run(s, "answer", "001-table:diagnosis", "No", "fix");
  assert.deepEqual([none.code, s.job().fixPick], [0, "none"]);
});

test("at night: a proven way with a reason, everything else is parked", async () => {
  /** @param {string} diagnosis @param {object} [fields] */
  const inRun = async (diagnosis, fields = {}) => {
    const s = await nightRepo({ lines: "- [x] One (cap: cap-a) → 001-one\n- [ ] Two (cap: cap-a, after: One)\n" });
    s.setBoard((b) => { b.jobs = [{ id: "001-one", feature: "One", branch: "factory/001-one", stage: "needs-human", waitingFor: "diagnosis check", capability: "cap-a", lead: "lead-x001",
      space: "sp", type: "bugfix", diagnose: "fix", ...fields }]; });
    s.files({ "factory/jobs/001-one/diagnosis.md": diagnosis, "note.md": "x\n" });
    await s.start("cap-a");
    return s;
  };
  const s = await inRun(doc("PROVEN", TWO));
  assert.equal(s.job("001-one").specReview, true, "its spec still gets the review");
  assert.match((await s.run("approve", "001-one", "--fix", "1")).err, /--night "<why>"/);
  assert.match((await s.run("approve", "001-one", "--fix", "none", "--night", "x")).err, /never left without a fix: .*factory night park/);
  assert.match((await s.run("rework", "001-one", "note.md", "--night", "x")).err, /not sent back at night/);
  const r = await s.run("approve", "001-one", "--fix", "1", "--night", "recommended");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(s.board().night.decisions.map((/** @type {any} */ d) => [d.check, d.choice, d.why]), [["diagnosis check", "approve --fix 1", "recommended"]]);
  for (const [diagnosis, fields, why] of /** @type {[string, object, RegExp][]} */ ([[doc("NOT PROVEN"), {}, /the verdict is NOT PROVEN/], [doc("NO BUG"), {}, /NO BUG/], [doc(), { diagnose: "only" }, /only for the analysis/]])) {
    const other = await inRun(diagnosis, fields);
    const no = await other.run("approve", "001-one", "--night", "x");
    assert.equal(no.code, 3);
    assert.match(no.err, why);
    assert.equal(other.job("001-one").stage, "needs-human");
    assert.equal((await other.run("approve", "001-one", "--fix", "1", "--human")).code, 0, "the human may");
  }
});
