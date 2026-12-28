// The whole design stage in one flow (job 023, CAP-AC7): job new --design, the design check, the
// render, the pick, go, the build, the ui review, the gate, the merge queue and the history copy.
// Every step runs through main([...]); the fake agents are test code that writes their files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, PLAN, setManager } from "./helpers/job-setup.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-render.mjs", import.meta.url));
const RENDER = { render: `node '${FIXTURE}' "{html}" "{png}" {width} {height}` };
const REVIEWERS = { security: { paths: ["src/**"] }, ux: { paths: ["ui/**"] }, ui: { paths: ["ui/**"] },
  code: { always: true }, architecture: { always: true } };
const ARTBOARDS = { "design/A.html": "<p>A</p>\n", "design/A.md": "# A · Big digits\n\nViewport: 1280x800\n",
  "design/B.html": "<p>B</p>\n", "design/B.md": "# B · Small\n\nViewport: 390x844\n" };

test("AC7 (CAP-AC7) the whole design stage from job new --design to the artboard in the history", async () => {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify({ ...CONFIG, reviewers: REVIEWERS, design: RENDER }),
    "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n", "src/types.ts": "a\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = () => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  const id = "001-clocks";
  const jobDir = join(repo, "factory/jobs", id);
  const jobWt = join(home, ".herdr/worktrees/my repo", `factory-${id}`);
  /** Runs one step with --json. @param {...string} args */
  const run = async (...args) => {
    const c = ctx();
    const code = await main([...args, "--json"], c);
    return { code, json: lastJson(c), error: c.errors.join("").trim(), out: `${c.output.at(-1) ?? ""}${c.errors.join("")}`,
      sends: c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args.slice(1)) };
  };
  /** A step that must exit 0. @param {...string} args */
  const step = async (...args) => {
    const r = await run(...args);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.out}`);
    return r;
  };
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));

  await step("job", "new", "--design", "Clocks");
  setManager(repo);
  assert.equal(board().jobs[0].design, true);
  await step("job", "start", id);
  writeFiles(jobDir, { "spec.md": "# Spec\n\n## Design brief\nBig or small digits.\n" });
  await step("hold", id, "design", "check");

  // The refusal on the way: no pick, no go.
  const early = await run("go", id, "--self");
  assert.equal(early.code, 3);
  assert.equal(early.json.error, `${id} is a design job: the human has not picked an artboard yet`);

  writeFiles(jobDir, ARTBOARDS);
  await step("design", "render", id);
  const picked = await step("approve", id, "--design", "B");
  assert.deepEqual(picked.sends, [[board().jobs[0].lead, "go – design JOB/design/chosen.md"]]);
  assert.match(readFileSync(join(jobDir, "design/chosen.md"), "utf8"), /^Picked: B\n/);

  writeFiles(jobDir, { "plan.md": PLAN });
  await step("go", id, "--self");
  commit(jobWt, { "src/types.ts": "b\n" }, "feat: big digits");
  await step("check", id, "--full");
  const round = await step("reviewers", id, "1");
  assert.ok(round.json.picked.some((/** @type {{key: string}} */ p) => p.key === "ui"), JSON.stringify(round.json.picked));
  assert.equal(round.json.design, "picked");

  writeFiles(jobDir, {
    "round-1/review-security.md": "VERDICT: PASS\n",
    "round-1/review-ux.md": "VERDICT: SKIPPED – no changed file matches ui/**\n",
    "round-1/review-ui.md": "VERDICT: PASS\n\nThe screenshots match JOB/design/chosen.png.\n",
    "round-1/review-code.md": "VERDICT: PASS\n\n## Spot check\n- AC1: broke it, the test failed\n",
    "round-1/review-architecture.md": "VERDICT: PASS\n",
    "follow-ups.md": "None.\n",
  });
  await step("gate", id);
  assert.match(readFileSync(join(jobDir, "decision.md"), "utf8"), /^VERDICT: APPROVE\n/);

  const queued = await step("approve", id);
  assert.ok(board().mergeQueue.includes(id));
  assert.ok(queued.sends.some((m) => m[1].startsWith("rebase onto main")), JSON.stringify(queued.sends));
  await step("merge", id);

  assert.equal(board().jobs[0].stage, "merged");
  const merged = git(repo, "show", "--name-only", "--format=", "HEAD").split("\n");
  for (const f of ["chosen.html", "chosen.png", "chosen.md"])
    assert.ok(merged.includes(`factory/history/${id}/design/${f}`), `${f} in ${merged.join(" ")}`);
  assert.match(git(repo, "show", `HEAD:factory/history/${id}/design/chosen.md`), /^Picked: B\n/);
  assert.equal(git(repo, "rev-list", "--count", "--merges", "HEAD"), "1");
});
