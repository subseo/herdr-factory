// factory agent start: the reviewers and the approver of a mixed preset, each in its own codex terminal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { CODEX_NOTE } from "../src/harness.js";
import { ROLES } from "../src/presets.js";
import { tomlString } from "../src/toml.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { REVIEW_CONFIG, lastJson, reviewRepo, startedJob, useMixed } from "./helpers/job-setup.js";
import { hcRunOutput, programOf } from "./helpers/fixtures.js";

const AGENTS = Object.fromEntries(ROLES.map((r) => [`.claude/agents/factory-${r}.md`,
  `---\nname: factory-${r}\ndescription: the ${r}\nmodel: opus\ntools: Read\n---\nYou are the ${r}.\n`]));

/** A started job on the mixed preset with a commit in src and ui, and round 1 picked. */
async function round1() {
  const s = await startedJob({ config: REVIEW_CONFIG, files: AGENTS });
  useMixed(s);
  commit(s.jobWt, { "src/types.ts": "b\n", "ui/a.css": "x\n" });
  assert.equal(await main(["reviewers", "001-export", "1"], s.ctx()), 0);
  return s;
}
/** @param {{repo: string}} s @param {(job: any) => void} fn */
function patchJob(s, fn) {
  const file = join(s.repo, "factory/board.json");
  const b = JSON.parse(readFileSync(file, "utf8"));
  fn(b.jobs[0]);
  writeFileSync(file, JSON.stringify(b, null, 2));
}
/** As a factory gate that passed at the job branch's HEAD. @param {{repo: string, jobWt: string}} s */
const passGate = (s) => patchJob(s, (j) => { j.gatePassed = git(s.jobWt, "rev-parse", "HEAD").trim(); });
/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const runs = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run").map((x) => x.args);
/** @param {string[]} run @param {string} flag */
const after = (run, flag) => run[run.indexOf(flag) + 1];
/** @param {any} s @param {object[]} live @returns {ReturnType<typeof import("./helpers/fake-ctx.js").fakeCtx>} */
const withLive = (s, live) => s.ctx({ responses: { hc: {
  run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
  ls: { code: 0, stdout: JSON.stringify({ terminals: live }), stderr: "" } } } });
/** Exit `code` with `message` and no terminal started. @param {any} s @param {string[]} args @param {number} code @param {RegExp} message @param {any} [c] */
async function refused(s, args, code, message, c = s.ctx()) {
  assert.equal(await main(["agent", "start", "001-export", ...args], c), code, c.output.join("\n"));
  assert.match(c.errors.join("\n"), message);
  assert.deepEqual(runs(c), []);
}

test("two reviewers start in the job's worktree and space, each in its own tab, with model, effort and body", async () => {
  const s = await round1();
  const c = s.ctx();
  assert.equal(await main(["agent", "start", "001-export", "security-reviewer", "code-reviewer", "--round", "1", "--json"], c), 0, c.output.join("\n"));
  const [a, b, ...more] = runs(c);
  assert.deepEqual(more, []);
  assert.deepEqual([after(a, "--name"), after(b, "--name")], ["rev-mr001-security", "rev-mr001-code"]);
  for (const run of [a, b]) {
    assert.equal(after(run, "--cwd"), s.jobWt);
    assert.ok(run.includes(`herdr.space=${s.space}`));
    assert.ok(!run.includes("--outlive-parent"));
  }
  const tab = (/** @type {string[]} */ run) => run.find((x) => x.startsWith("herdr.tab="));
  assert.notEqual(tab(a), tab(b));
  const argv = programOf(b);
  assert.deepEqual(argv.slice(0, 6), ["codex", "--no-daemon", "--model", "gpt-6.3-astra", "-c", 'model_reasoning_effort="high"']);
  assert.ok(argv.includes(`developer_instructions=${tomlString(`You are the code-reviewer.\n\n${CODEX_NOTE}`)}`));
  assert.deepEqual(lastJson(c).started.map((/** @type {any} */ x) => [x.role, x.terminal]),
    [["security-reviewer", "rev-mr001-security"], ["code-reviewer", "rev-mr001-code"]]);
  // No subagent roles: a reviewer starts none.
  assert.ok(!existsSync(join(s.jobWt, ".codex/agents")));
  assert.equal(git(s.jobWt, "status", "--porcelain"), "");
  const message = argv.at(-1) ?? "";
  assert.match(message, /^Job 001-export\. REPO=.*my repo\. JOB=.*factory\/jobs\/001-export\. Job worktree: .*factory-001-export\. Lead: lead-mr001\. Review round 1\./);
  assert.doesNotMatch(message, /extra lanes|fix findings|chosen\.png|mode:/);
});

test("the message names extra lanes, fix findings and the design comparison only where they apply", async () => {
  const s = await round1();
  patchJob(s, (j) => { j.reviewerNotes["1"] = { lanes: ["perf", "migrations"], fix: ["F1", "F2"], design: true }; });
  const c = s.ctx();
  assert.equal(await main(["agent", "start", "001-export", "ui-reviewer", "architecture-reviewer", "--round", "1"], c), 0, c.errors.join("\n"));
  const [ui, arch] = runs(c).map((r) => r.at(-1) ?? "");
  for (const m of [ui, arch]) {
    assert.ok(m.includes("extra lanes: perf, migrations (in addition to your own lane)"), m);
    assert.ok(m.includes("fix findings: F1, F2 (JOB/findings.md)"), m);
  }
  assert.match(ui, /compare JOB\/screenshots\/ with JOB\/design\/chosen\.png/);
  assert.doesNotMatch(arch, /chosen\.png/);
  assert.match(arch, /mode: Review round 1/);
  assert.match(arch, /round-1\/review-architecture\.md/);
  const run = runs(c)[1];
  assert.equal(after(run, "--name"), "rev-mr001-architecture");
  assert.ok(run.some((x) => x.startsWith("developer_instructions=") && x.includes("You are the architect.")));
});

test("an audit reviewer gets the audit and its targets file", async () => {
  const s = await reviewRepo();
  useMixed(s);
  writeFiles(s.jobWt, AGENTS);
  assert.equal(await main(["reviewers", s.id, "audit"], s.ctx()), 0);
  const c = s.ctx();
  assert.equal(await main(["agent", "start", s.id, "architecture-reviewer", "--audit"], c), 0, c.errors.join("\n"));
  const m = runs(c)[0].at(-1) ?? "";
  assert.match(m, /Review: audit, targets: JOB\/audit\/targets\.md/);
  assert.match(m, /mode: Audit/);
});

test("all roles are checked before the first start", async () => {
  const s = await round1();
  patchJob(s, (j) => { j.reviewerPicks["1"] = ["security", "code"]; });
  await refused(s, ["code-reviewer", "ux-reviewer", "--round", "1"], 3, /ux-reviewer is not picked for round 1/);
  await refused(s, ["code-reviewer", "--round", "2"], 3, /factory reviewers 001-export 2/);
  const c = withLive(s, [{ address: "t5", name: "rev-mr001-code", cwd: s.jobWt, state: "live", status: "working" }]);
  await refused(s, ["security-reviewer", "code-reviewer", "--round", "1"], 3, /rev-mr001-code is still working/, c);
  assert.ok(!c.calls.some((x) => x.cmd === "hc" && x.args[0] === "kill"));
  patchJob(s, (j) => { j.codexOff = true; });
  await refused(s, ["code-reviewer", "--round", "1"], 3, /start factory-code-reviewer as a subagent/);
});

test("an idle reviewer of an earlier round is ended first", async () => {
  const s = await round1();
  const c = withLive(s, [{ address: "t5", name: "rev-mr001-code", cwd: s.jobWt, state: "live", status: "idle" }]);
  assert.equal(await main(["agent", "start", "001-export", "code-reviewer", "--round", "1"], c), 0, c.errors.join("\n"));
  assert.deepEqual(c.calls.filter((x) => x.cmd === "hc" && x.args[0] !== "ls").map((x) => x.args.slice(0, 2)),
    [["kill", "rev-mr001-code"], ["rm", "rev-mr001-code"], ["run", "--json"]]);
});

test("wrong usage: unknown role, test-writer, no round", async () => {
  const s = await round1();
  await refused(s, ["test-writer"], 2, /factory task start/);
  await refused(s, ["architect", "--round", "1"], 2, /unknown role architect/);
  await refused(s, ["code-reviewer"], 2, /--round <n> or --audit/);
  await refused(s, ["code-reviewer", "--round", "x"], 2, /--round/);
  await refused(s, ["code-reviewer", "--round", "1", "--audit"], 2, /--round <n> or --audit/);
  await refused(s, [], 2, /usage: factory agent start/);
});

test("the approver starts only for a size L job after the gate's APPROVE", async () => {
  const s = await round1();
  const lead = (/** @type {string} */ size) => writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size }) });
  lead("L");
  await refused(s, ["approver"], 3, /factory gate 001-export/);
  // A decision.md alone proves nothing: any agent can write it, and one of an older commit may be left.
  writeFiles(s.jobDir, { "decision.md": "VERDICT: APPROVE\n\nGate\n" });
  await refused(s, ["approver"], 3, /factory gate 001-export/);
  patchJob(s, (j) => { j.gatePassed = "0123456789"; });
  await refused(s, ["approver"], 3, /factory gate 001-export/);
  passGate(s);
  lead("M");
  await refused(s, ["approver"], 3, /only a size L job/);
  lead("L");
  const c = s.ctx();
  assert.equal(await main(["agent", "start", "001-export", "approver"], c), 0, c.errors.join("\n"));
  assert.equal(after(runs(c)[0], "--name"), "rev-mr001-approver");
  assert.match(runs(c)[0].at(-1) ?? "", /JOB\/decision\.md/);
});

test("an approver that stops without deciding leaves no decision.md, and is started again; one that decided is not", async () => {
  const s = await round1();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "L" }), "decision.md": "VERDICT: APPROVE\n\nGate\n" });
  passGate(s);
  const start = async () => {
    const c = s.ctx();
    assert.equal(await main(["agent", "start", "001-export", "approver"], c), 0, c.errors.join("\n"));
    return runs(c)[0].at(-1) ?? "";
  };
  assert.match(await start(), /JOB\/gate-decision\.md/);
  assert.ok(!existsSync(join(s.jobDir, "decision.md")));
  assert.equal(readFileSync(join(s.jobDir, "gate-decision.md"), "utf8"), "VERDICT: APPROVE\n\nGate\n");
  await start();
  writeFiles(s.jobDir, { "decision.md": "VERDICT: ESCALATE\n" });
  await refused(s, ["approver"], 3, /has decided already/);
});

test("a start that fails keeps the gate's decision and the old review", async () => {
  const s = await round1();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "L" }), "decision.md": "VERDICT: APPROVE\n", "round-1/review-code.md": "VERDICT: PASS\n" });
  passGate(s);
  const c = () => s.ctx({ responses: { hc: { ls: { code: 0, stdout: '{"terminals":[]}', stderr: "" }, run: { code: 1, stdout: "", stderr: "boom" } } } });
  assert.equal(await main(["agent", "start", "001-export", "approver"], c()), 1);
  assert.ok(existsSync(join(s.jobDir, "decision.md")));
  assert.equal(await main(["agent", "start", "001-export", "code-reviewer", "--round", "1"], c()), 1);
  assert.ok(existsSync(join(s.jobDir, "round-1/review-code.md")));
});

test("a reviewer that starts again leaves no old review behind that could pass for the new one", async () => {
  const s = await round1();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\n", "round-1/review-security.md": "VERDICT: PASS\n" });
  assert.equal(await main(["agent", "start", "001-export", "code-reviewer", "--round", "1"], s.ctx()), 0);
  assert.ok(!existsSync(join(s.jobDir, "round-1/review-code.md")));
  assert.equal(readFileSync(join(s.jobDir, "round-1/replaced-review-code.md"), "utf8"), "VERDICT: PASS\n");
  assert.ok(existsSync(join(s.jobDir, "round-1/review-security.md")));
});

test("only the latest picked round starts", async () => {
  const s = await round1();
  patchJob(s, (j) => { j.reviewerPicks["2"] = ["code"]; });
  await refused(s, ["code-reviewer", "--round", "1"], 3, /round 2 is the latest/);
});

test("audit again: --note goes into the message and lets a skipped lane audit too", async () => {
  const s = await reviewRepo();
  useMixed(s);
  writeFiles(s.jobWt, AGENTS);
  assert.equal(await main(["reviewers", s.id, "audit"], s.ctx()), 0);
  const jobDir = join(s.repo, "factory/jobs", s.id);
  assert.match(readFileSync(join(jobDir, "audit/review-ux.md"), "utf8"), /SKIPPED/);
  const start = async (/** @type {string[]} */ ...args) => {
    const c = s.ctx();
    return { code: await main(["agent", "start", s.id, "ux-reviewer", ...args], c), c };
  };
  assert.equal((await start("--audit")).code, 3);
  const missing = await start("--audit", "--note", "JOB/rework-1.md");
  assert.equal(missing.code, 2);
  assert.match(missing.c.errors.join("\n"), /rework-1\.md/);
  writeFiles(jobDir, { "rework-1.md": "ux too\n", "secret.md": "x" });
  assert.equal((await start("--audit", "--note", "secret.md")).code, 2);
  assert.equal((await start("--round", "1", "--note", "rework-1.md")).code, 2);
  const { code, c } = await start("--audit", "--note", join(jobDir, "rework-1.md"));
  assert.equal(code, 0, c.errors.join("\n"));
  assert.match(runs(c)[0].at(-1) ?? "", /Audit again: apply the human's note JOB\/rework-1\.md/);
  assert.ok(!existsSync(join(jobDir, "audit/review-ux.md")));
});

test("a missing agent file starts nobody", async () => {
  const s = await round1();
  git(s.jobWt, "rm", "-q", ".claude/agents/factory-code-reviewer.md");
  await refused(s, ["security-reviewer", "code-reviewer", "--round", "1"], 1, /factory-code-reviewer\.md is missing/);
});

test("a start that fails names the reviewers that already run", async () => {
  const s = await round1();
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: '{"terminals":[]}', stderr: "" },
    run: (/** @type {string[]} */ args) => args.includes("rev-mr001-code") ? { code: 1, stdout: "", stderr: "boom" }
      : { code: 0, stdout: hcRunOutput("x"), stderr: "" } } } });
  assert.equal(await main(["agent", "start", "001-export", "security-reviewer", "code-reviewer", "--round", "1"], c), 1);
  assert.match(c.errors.join("\n"), /boom.*already started: security-reviewer/s);
});

test("the lead's first message names the codex roles; without a codex block or after codex-off it is unchanged", async () => {
  const messageOf = async (/** @type {boolean} */ mixed, /** @type {boolean} */ off) => {
    const s = await startedJob({ files: AGENTS });
    if (mixed) useMixed(s);
    if (off) patchJob(s, (j) => { j.codexOff = true; });
    const c = s.ctx();
    assert.equal(await main(["job", "start", "001-export"], c), 0, c.errors.join("\n"));
    return runs(c)[0].at(-1) ?? "";
  };
  assert.ok((await messageOf(true, false)).includes('Codex roles: test-writer, code-reviewer, security-reviewer, ui-reviewer, ux-reviewer, architecture-reviewer, approver, spec-reviewer ("Codex roles" in your agent file).'));
  assert.doesNotMatch(await messageOf(false, false), /Codex/);
  assert.doesNotMatch(await messageOf(true, true), /Codex/);
});

// ---------- the other start paths of a mixed preset ----------

test("job start and task start of a mixed preset check codex before anything changes", async () => {
  for (const kind of ["tracked", "untrusted"]) {
    const s = await startedJob({ files: { ...AGENTS, ...(kind === "tracked" ? { ".codex/config.toml": "model = \"x\"\n" } : {}) } });
    useMixed(s);
    if (kind === "untrusted") {
      mkdirSync(join(s.home, ".codex"));
      writeFileSync(join(s.home, ".codex/config.toml"), `[projects.${tomlString(s.repo)}]\ntrust_level = "untrusted"\n`);
    }
    const message = kind === "tracked" ? /\.codex\/config\.toml is tracked in/ : /says untrusted for/;
    const t = s.ctx();
    assert.equal(await main(["task", "start", "001-export", "t1-contract"], t), 3, kind);
    assert.match(t.errors.join("\n"), message);
    assert.ok(!existsSync(s.taskWt("t1-contract")));
    patchJob(s, (j) => { j.stage = "queued"; });
    const before = readFileSync(join(s.repo, "factory/board.json"), "utf8");
    const c = s.ctx();
    assert.equal(await main(["job", "start", "001-export"], c), 3, kind);
    assert.match(c.errors.join("\n"), message);
    assert.equal(readFileSync(join(s.repo, "factory/board.json"), "utf8"), before);
    assert.deepEqual(runs(c), []);
  }
});

test("status counts a working reviewer as work and names it; cleanup ends only this job's", async () => {
  const s = await round1();
  const live = [{ address: "t5", name: "rev-mr001-code", cwd: s.jobWt, state: "live", status: "working" },
    { address: "t6", name: "rev-mr002-code", cwd: "/elsewhere", state: "live", status: "working" }];
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ stage: "review", updated: "2020-01-01T00:00:00Z" }) });
  const j = withLive(s, live);
  await main(["status", "--json"], j);
  assert.deepEqual(lastJson(j).jobs[0].reviewers, [{ role: "code-reviewer", terminal: "rev-mr001-code", status: "working" }]);
  assert.equal(lastJson(j).idle, null);
  const t = withLive(s, live);
  await main(["status"], t);
  assert.match(t.output.at(-1) ?? "", /\n {4}code-reviewer: working\n/);
  const c = withLive(s, live);
  assert.equal(await main(["cleanup", "001-export", "--json"], c), 0);
  assert.deepEqual(lastJson(c).killed, ["rev-mr001-code"]);
});

/** A started job on the mixed preset with a spec.md. */
async function withSpec() {
  const s = await startedJob({ config: REVIEW_CONFIG, files: AGENTS });
  useMixed(s);
  const dir = join(s.repo, "factory/jobs/001-export");
  writeFiles(s.repo, { "factory/jobs/001-export/spec.md": "# Export\n" });
  return { ...s, dir };
}

test("the spec reviewer starts without a round, on the code reviewer's model, with what was asked; an old review is set aside", async () => {
  const s = await withSpec();
  patchJob(s, (j) => { Object.assign(j, { capability: "cap-1-export", brief: "export" }); });
  writeFileSync(join(s.dir, "spec-review.md"), "old");
  const c = s.ctx();
  assert.equal(await main(["agent", "start", "001-export", "spec-reviewer", "--json"], c), 0, c.errors.join("\n"));
  const [run] = runs(c);
  assert.equal(after(run, "--name"), "rev-mr001-spec");
  assert.equal(after(run, "--cwd"), s.jobWt);
  assert.equal(after(run, "--model"), "gpt-6.3-astra");
  assert.ok(run.some((x) => x.startsWith("developer_instructions=") && x.includes("You are the spec-reviewer.")));
  const m = run.at(-1) ?? "";
  assert.match(m, /Check JOB\/spec\.md and write JOB\/spec-review\.md\./);
  assert.match(m, /Capability: .*cap-1-export.*\. Brief: .*export/);
  assert.doesNotMatch(m, /Review round|audit/);
  assert.deepEqual(lastJson(c).started.map((/** @type {any} */ x) => x.role), ["spec-reviewer"]);
  assert.ok(!existsSync(join(s.dir, "spec-review.md")));
  assert.equal(readFileSync(join(s.dir, "replaced-spec-review.md"), "utf8"), "old");
});

test("the spec reviewer is refused without a plain spec.md and while it works; a failed start keeps the old review", async () => {
  const none = await startedJob({ config: REVIEW_CONFIG, files: AGENTS });
  useMixed(none);
  await refused(none, ["spec-reviewer"], 3, /write JOB\/spec\.md first/);
  const s = await withSpec();
  writeFileSync(join(s.dir, "spec-review.md"), "old");
  const live = { address: "t5", name: "rev-mr001-spec", cwd: s.jobWt, state: "live", status: "working" };
  await refused(s, ["spec-reviewer"], 3, /rev-mr001-spec is still working/, withLive(s, [live]));
  const c = s.ctx({ responses: { hc: { run: { code: 1, stdout: "", stderr: "no" } } } });
  assert.equal(await main(["agent", "start", "001-export", "spec-reviewer"], c), 1);
  assert.equal(readFileSync(join(s.dir, "spec-review.md"), "utf8"), "old");
});

test("factory status and codex-off know the spec reviewer's terminal", async () => {
  const s = await withSpec();
  const live = { address: "t5", name: "rev-mr001-spec", cwd: s.jobWt, state: "live", status: "working" };
  const c = withLive(s, [live]);
  assert.equal(await main(["status", "--json"], c), 0);
  assert.deepEqual(lastJson(c).jobs[0].reviewers, [{ role: "spec-reviewer", terminal: "rev-mr001-spec", status: "working" }]);
  const off = withLive(s, [live]);
  assert.equal(await main(["codex-off", "001-export"], off), 0, off.errors.join("\n"));
  assert.ok(off.calls.some((x) => x.cmd === "hc" && x.args.join(" ") === "kill rev-mr001-spec"));
});
