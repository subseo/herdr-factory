// A review job with fix findings, end to end through the CLI: audit, findings check, spec and
// plan, the fix, check, review round, gate, merge queue, rebase, full check and merge. The fake
// agents are test code that writes their files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { parseFindings } from "../src/findings.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { lastJson, setManager } from "./helpers/job-setup.js";

const CONFIG = { version: 1, components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], test: "true" } },
  reviewers: { security: { paths: ["src/**"] }, ux: { paths: ["ui/**"] }, ui: { paths: ["ui/**"] },
    code: { always: true }, architecture: { always: true } } };
const CHECKED = "## Checked\n- src – read every file\n";

test("AC7: a review job with a fix finding goes from audit to merge through the CLI", async () => {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(CONFIG), "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n",
    "src/a.js": "a\n", "src/b.js": "b\n", "ui/x.css": "x\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = () => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  const id = "001-audit";
  const jobDir = join(repo, "factory/jobs", id);
  const jobWt = join(home, ".herdr/worktrees/my repo", `factory-${id}`);
  /** Runs one step; it must exit 0. @param {...string} args */
  const step = async (...args) => {
    const c = ctx();
    const code = await main([...args, "--json"], c);
    assert.equal(code, 0, `${args.join(" ")}: ${c.output.at(-1) ?? ""}${c.errors.join("")}`);
    return { json: lastJson(c), sends: c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args.slice(2).join(" ")) };
  };
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));

  await step("job", "new", "--review", "src", "audit");
  setManager(repo);
  await step("job", "start", id);
  const audit = await step("reviewers", id, "audit");
  assert.deepEqual(audit.json.picked.map((/** @type {{key: string}} */ p) => p.key), ["security", "code", "architecture"]);
  // The follow-up comes from the architecture lane: lanes are numbered in reviewer order, so it is F3.
  writeFiles(jobDir, {
    "audit/review-security.md": `VERDICT: CLEAN\n\n${CHECKED}`,
    "audit/review-code.md": `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/a.js:1 – no check of x → add a check\n\n`
      + "## Polish\n- src/b.js:2 – long name → shorten it\n",
    "audit/review-architecture.md": `VERDICT: FINDINGS\n\n${CHECKED}\n## Follow-ups\n- src/b.js:9 – no limit → add a limit\n`,
  });
  const found = await step("findings", id);
  assert.deepEqual(found.json.findings.map((/** @type {{n: number, decision: string}} */ f) => [f.n, f.decision]),
    [[1, "fix"], [2, "fix"], [3, "backlog"]]);
  await step("findings", id, "F2=drop");
  await step("hold", id, "findings", "check");
  assert.deepEqual((await step("approve", id)).sends, ["go"]);

  writeFiles(jobDir, { "spec.md": "# Spec\n\nAC1 [unit] src/a.js checks x (F1)\n",
    "plan.md": "## Tasks\n- t1-fix | core | after: - | src/a.js\n" });
  await step("go", id, "--self");
  commit(jobWt, { "src/a.js": "a with a check of x\n" }, "fix(a): check x");
  await step("check", id);
  const round = await step("reviewers", id, "1");
  assert.deepEqual(round.json.picked.map((/** @type {{key: string}} */ p) => p.key), ["security", "code", "architecture"]);
  assert.deepEqual(round.json.fix, ["F1"]);
  const text = ctx();
  await main(["reviewers", id, "1"], text);
  assert.match(text.output.join("\n"), /^ {2}fix findings: F1 – name them in every reviewer's message as "fix findings: F1 \(JOB\/findings\.md\)"$/m);
  writeFiles(jobDir, {
    "round-1/review-security.md": "VERDICT: PASS\n",
    "round-1/review-code.md": "VERDICT: PASS\n\n## Spot check\n- AC1: removed the check, the test failed\n\n"
      + "## Findings\n- F1 closed – src/a.js checks x now\n",
    "round-1/review-architecture.md": "VERDICT: PASS\n",
    "lessons.md": "None.\n",
  });
  await step("followups", id);
  await step("gate", id);
  assert.match(readFileSync(join(jobDir, "decision.md"), "utf8"), /; fix findings closed: F1\.\n$/);
  const queued = await step("approve", id);
  assert.ok(queued.sends.some((m) => m.startsWith("rebase onto main")), queued.sends.join(" | "));
  await step("job", "rebase", id);
  await step("check", id, "--full");
  await step("merge", id);

  assert.equal(board().jobs[0].stage, "merged");
  const backlog = readFileSync(join(repo, "factory/backlog.md"), "utf8");
  assert.ok(backlog.includes("## Triage\n\n- [?] F3 src/b.js:9 – no limit → add a limit (finding F3, architecture audit) (from 001-audit)\n"), backlog);
  for (const file of git(repo, "ls-files").split("\n").filter((f) => !f.startsWith("factory/history/"))) {
    const body = readFileSync(join(repo, file), "utf8");
    assert.ok(!body.includes("long name") && !body.includes("F1 src/a.js"), file);
  }
  const merged = git(repo, "show", "--name-only", "--format=", "HEAD").split("\n");
  assert.ok(merged.includes("factory/history/001-audit/findings.md"), merged.join(" "));
  assert.deepEqual(parseFindings(git(repo, "show", "HEAD:factory/history/001-audit/findings.md")).map((f) => [f.n, f.decision]),
    [[1, "fix"], [2, "drop"], [3, "backlog"]]);
  assert.equal(git(repo, "show", "HEAD:src/a.js"), "a with a check of x");
});
