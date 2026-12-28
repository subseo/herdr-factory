// The brief of a backlog line: tag, job field, Brief: line, (B<n>) check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, mkdtempSync, readFileSync, linkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { parseBacklog, resolveBacklog, withTags } from "../src/backlog.js";
import { briefAcs } from "../src/briefs.js";
import { createJob } from "../src/commands/job.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, writeFiles } from "./helpers/git-repo.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

const NOTHING = { merged: () => false, capDone: () => false };
/** @param {string} line */
const one = (line) => parseBacklog(`# Backlog\n\n${line}\n`)[0];

/** @param {{backlog?: string, files?: Record<string, string>}} [opts] */
async function setup({ backlog = "# Backlog\n\n- [ ] Login – x (brief: x)\n", files = {} } = {}) {
  const config = { version: 1, maxParallel: 2, components: { app: { paths: ["**"], test: "true" } } };
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(config), "factory/backlog.md": backlog, ...files });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = () => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  const backlogText = () => readFileSync(join(repo, "factory/backlog.md"), "utf8");
  return { repo, ctx, board, backlogText };
}

test("next creates the job with the brief of its line", async () => {
  const { ctx, board, backlogText } = await setup({ files: { "factory/briefs/x.md": "# Brief: X\n" } });
  assert.equal(await main(["next", "--json"], ctx()), 0);
  assert.equal(board().jobs[0].brief, "x");
  assert.equal(board().jobs[0].feature, "Login – x");
  assert.match(backlogText(), /- \[x\] Login – x \(brief: x\) → 001-login/);
});

test("next refuses a line whose brief is missing or not a plain file, nothing changes", async () => {
  for (const kind of ["missing", "symlink", "hard link"]) {
    const link = kind !== "missing";
    /** @type {Record<string, string>} */ const files = link ? { "other.md": "x\n" } : {};
    const { repo, ctx, board, backlogText } = await setup({ files });
    if (link) { mkdirSync(join(repo, "factory/briefs"), { recursive: true }); (kind === "symlink" ? symlinkSync : linkSync)(join(repo, "other.md"), join(repo, "factory/briefs/x.md")); }
    const before = backlogText();
    const c = ctx();
    assert.equal(await main(["next", "--json"], c), 3);
    assert.match([...c.errors, ...c.output].join("\n"), /Login: factory\/briefs\/x\.md is/);
    assert.ok(!existsSync(join(repo, "factory/board.json")) || board().jobs.length === 0);
    assert.equal(backlogText(), before);
  }
});

test("job start gives the lead the Brief: line", async () => {
  const { repo, ctx } = await setup({ files: { "factory/briefs/x.md": "# Brief: X\n" } });
  await createJob(repo, "Login – x", { brief: "x" });
  const c = ctx();
  assert.equal(await main(["job", "start", "001-login", "--json"], c), 0);
  const msg = c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args.at(-1) ?? "";
  assert.ok(msg.includes(`Brief: ${join(repo, "factory/briefs/x.md")}.`));
  const { repo: r2, ctx: ctx2 } = await setup();
  await createJob(r2, "Plain", {});
  const c2 = ctx2();
  assert.equal(await main(["job", "start", "001-plain", "--json"], c2), 0);
  assert.ok(!(c2.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")?.args.at(-1) ?? "").includes("Brief:"));
});

test("status shows the brief per job", async () => {
  const { repo, ctx } = await setup();
  await createJob(repo, "Login – x", { brief: "x" });
  await createJob(repo, "Plain", {});
  const c = ctx();
  assert.equal(await main(["status", "--json"], c), 0);
  assert.deepEqual(lastJson(c).jobs.map((/** @type {any} */ j) => j.brief), ["x", null]);
});

test("briefAcs lists the B numbers under ## Acceptance", () => {
  assert.deepEqual(briefAcs("# Brief: A\n\n## Acceptance\n- B1 [unit]: …\n- B3 [e2e]: …\n- B1 again\n\n## Code\n- B9 not an AC\n"), [1, 3]);
  assert.deepEqual(briefAcs("# Brief: A\n\n## Code\n- B9\n"), []);
});

test("parseBacklog reads brief: <slug> after after: and before design and spec check", () => {
  const a = one("- [ ] Login – x (brief: login-flow)");
  assert.deepEqual([a.brief, a.after, a.feature, a.badTag], ["login-flow", [], "Login – x", null]);
  const b = one("- [ ] Login – x (after: A & B, brief: x, design, spec check)");
  assert.deepEqual([b.brief, b.after, b.design, b.specCheck, b.feature, b.badTag], ["x", ["A", "B"], true, true, "Login – x", null]);
  assert.equal(one("- [ ] Login – x").brief, null);
});

test("a started line keeps its brief", () => {
  const l = one("- [x] Login – x (brief: login) → 001-login");
  assert.deepEqual([l.brief, l.jobId], ["login", "001-login"]);
});

test("a brief bracket in another form is an error", () => {
  for (const bracket of ["(brief: Login Flow)", "(brief:x)", "(cap: cap-x, brief: x)", "(brief: x, after: A)", "(design, brief: x)"]) {
    const r = resolveBacklog(parseBacklog(`# Backlog\n\n- [ ] Login – x ${bracket}\n`), NOTHING);
    assert.deepEqual(r.errors, [`line 3: tag bracket not understood: ${bracket}`], bracket);
  }
});

test("withTags writes after, brief, design, spec check in this order", () => {
  assert.equal(withTags("A – a", { after: ["B"], brief: "x", design: true, specCheck: true }), "A – a (after: B, brief: x, design, spec check)");
  assert.equal(withTags("A – a", { brief: "x" }), "A – a (brief: x)");
});

/** A started job at stage spec with the board fields `fields`, size M, spec.md `spec`, and a brief x. @param {string} spec @param {Record<string, unknown>} [fields] @param {string|null} [brief] */
async function atSpec(spec, fields = { brief: "x" }, brief = "# Brief: X\n\n## Acceptance\n- B1 one\n- B2 two\n") {
  const s = await startedJob();
  const b = s.board();
  Object.assign(b.jobs[0], { stage: "spec", ...fields });
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b), "factory/jobs/001-export/spec.md": spec });
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "M" }) });
  if (brief !== null) writeFiles(s.repo, { "factory/briefs/x.md": brief });
  return s;
}

test("go refuses a job whose spec misses a brief AC, the board unchanged", async () => {
  const s = await atSpec("AC1 (B1) one\n");
  const before = s.board();
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.equal(c.errors.join("\n"), "spec.md does not name every brief AC: B2 – name each in an AC as (B<n>), then run factory go again");
  assert.deepEqual(s.board(), before);
});

test("go goes on once every brief AC is named", async () => {
  const s = await atSpec("AC1 (B1) one\nAC2 (CAP-AC1, B2) two\n");
  assert.equal(await main(["go", "001-export", "--self"], s.ctx()), 0);
  assert.equal(s.board().jobs[0].stage, "plan");
});

test("(B12) does not name B1 or B2", async () => {
  const s = await atSpec("AC1 (B12) one\n");
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.match(c.errors.join("\n"), /brief AC: B1, B2 /);
});

test("a brief without ACs and a job without a brief are not checked", async () => {
  const a = await atSpec("AC1 one\n", { brief: "x" }, "# Brief: X\n");
  assert.equal(await main(["go", "001-export", "--self"], a.ctx()), 0);
  const b = await atSpec("AC1 one\n", {}, null);
  assert.equal(await main(["go", "001-export", "--self"], b.ctx()), 0);
});

test("go refuses when the brief is gone", async () => {
  const s = await atSpec("AC1 (B1) (B2)\n");
  rmSync(join(s.repo, "factory/briefs/x.md"));
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.match(c.errors.join("\n"), /factory\/briefs\/x\.md is missing/);
});

test("go refuses a brief that is a symlink or a hard link, the board unchanged", async () => {
  for (const kind of ["symlink", "hard link"]) {
    const s = await atSpec("AC1 (B1) (B2)\n", { brief: "x" }, null);
    writeFiles(s.repo, { "other.md": "# Brief: X\n\n## Acceptance\n- B1 one\n- B2 two\n" });
    mkdirSync(join(s.repo, "factory/briefs"), { recursive: true });
    (kind === "symlink" ? symlinkSync : linkSync)(join(s.repo, "other.md"), join(s.repo, "factory/briefs/x.md"));
    const before = s.board();
    const c = s.ctx();
    assert.equal(await main(["go", "001-export", "--self"], c), 3, kind);
    assert.match(c.errors.join("\n"), /factory\/briefs\/x\.md is not a plain file/);
    assert.deepEqual(s.board(), before);
  }
});

test("an L job at stage spec: the brief check comes before the spec check wait", async () => {
  const s = await atSpec("AC1 (B1) one\n");
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ size: "L" }) });
  const before = s.board();
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.equal(c.errors.join("\n"), "spec.md does not name every brief AC: B2 – name each in an AC as (B<n>), then run factory go again");
  assert.deepEqual(s.board(), before);
  const named = await atSpec("AC1 (B1) one\nAC2 (B2) two\n");
  writeFiles(named.jobDir, { "status/lead.json": JSON.stringify({ size: "L" }) });
  const n = named.ctx();
  assert.equal(await main(["go", "001-export", "--self"], n), 3);
  assert.match(n.errors.join("\n"), /waits for the spec check: the human has not approved the spec yet/);
});

test("go's message for a missing brief says to restore it; next keeps its own", async () => {
  const s = await atSpec("AC1 (B1) (B2)\n");
  rmSync(join(s.repo, "factory/briefs/x.md"));
  const c = s.ctx();
  assert.equal(await main(["go", "001-export", "--self"], c), 3);
  assert.equal(c.errors.join("\n"), "factory/briefs/x.md is missing: restore it (git restore factory/briefs/x.md), then run factory go again");
  const n = await setup();
  const nc = n.ctx();
  assert.equal(await main(["next"], nc), 3);
  assert.equal(nc.errors.join("\n"), "Login: factory/briefs/x.md is missing: write the brief or remove (brief: x) from the line");
});

test("a linked or file factory/briefs: next and go exit 3 and name the folder, nothing changes", async () => {
  for (const kind of ["symlink", "file"]) {
    const { repo, ctx, board, backlogText } = await setup({ files: { "elsewhere/x.md": "# Brief: X\n" } });
    if (kind === "symlink") symlinkSync(join(repo, "elsewhere"), join(repo, "factory/briefs"));
    else writeFileSync(join(repo, "factory/briefs"), "x\n");
    const before = backlogText();
    const c = ctx();
    assert.equal(await main(["next", "--json"], c), 3, kind);
    assert.match([...c.errors, ...c.output].join("\n"), /factory\/briefs is not a real folder/);
    assert.ok(!existsSync(join(repo, "factory/board.json")) || board().jobs.length === 0);
    assert.equal(backlogText(), before);

    const s = await atSpec("AC1 (B1) (B2)\n", { brief: "x" }, null);
    writeFiles(s.repo, { "elsewhere/x.md": "# Brief: X\n\n## Acceptance\n- B1 one\n- B2 two\n" });
    if (kind === "symlink") symlinkSync(join(s.repo, "elsewhere"), join(s.repo, "factory/briefs"));
    else writeFileSync(join(s.repo, "factory/briefs"), "x\n");
    const b = s.board();
    const g = s.ctx();
    assert.equal(await main(["go", "001-export", "--self"], g), 3, kind);
    assert.match(g.errors.join("\n"), /factory\/briefs is not a real folder \(a symlink, file or FIFO\): make it a real folder/);
    assert.deepEqual(s.board(), b);
  }
});
