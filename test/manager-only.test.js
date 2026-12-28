// Job 024 (Manager-only commands), through main() with fakeCtx: approve, rework, hold,
// capability approve and findings with decisions refuse a herdr terminal that is not the board's
// managerAddress (exit 3, before anything is read or changed); the manager and a plain shell
// keep working; collecting findings and other commands are not guarded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, reviewRepo, sends } from "./helpers/job-setup.js";

const AGENT = { HC_TERMINAL_ID: "t9zz" };
const MANAGER = { HC_TERMINAL_ID: "t1c0" };
const msgA = (/** @type {string} */ cmd) =>
  `${cmd} is for the manager: this terminal (t9zz) is not managerAddress t1c0 in factory/board.json – report to the manager instead (the manager's own terminal: factory manager claim)`;
const msgB = (/** @type {string} */ cmd) =>
  `${cmd} is for the manager: factory/board.json has no managerAddress – run /factory in the manager's terminal first`;

const BACKLOG = "# Backlog\n\n- [~] Sync A (cap: cap-sync)\n- [~] Sync B (cap: cap-sync)\n\n## Triage\n";
const CAP = "# Sync\n\nStatus: proposed\nOrigin: /factory capability\n\n## Goal\ng\n\n## Features\n### A\nLine: Sync A\n### B (last)\nLine: Sync B\n\n## Out of scope\n";
const CHECKED = "## Checked\n- src – read every file\n";
const SKIP_UI = "VERDICT: SKIPPED – no changed file matches ui/**\n";
const AUDITS = {
  "audit/review-security.md": `VERDICT: FINDINGS\n\n${CHECKED}\n## CHANGES\n- src/a.js:12 – no check of x → add a check\n`,
  "audit/review-ux.md": SKIP_UI,
  "audit/review-ui.md": SKIP_UI,
  "audit/review-code.md": `VERDICT: CLEAN\n\nRead src.\n\n${CHECKED}`,
  "audit/review-architecture.md": `VERDICT: CLEAN\n\nRead src.\n\n${CHECKED}`,
};
const findingsMd = (/** @type {string} */ decision) => "# Findings – 002-audit\n\nTarget: src\n"
  + "Lanes: security, code, architecture · skipped: ux (x), ui (x)\n\n"
  + `## F1 – src/a.js:12\nSeverity: changes · Lanes: security · Decision: ${decision}\nno check of x → add a check\n`;

/**
 * The shared setup: managerAddress t1c0, job 001-login in the spec check, review job 002-audit
 * started, the AC4 backlog and capability document committed on main.
 */
async function setup() {
  const s = await reviewRepo({ review: null });
  writeFiles(s.repo, { "factory/backlog.md": BACKLOG, "factory/capabilities/cap-sync.md": CAP });
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "backlog");
  assert.equal(await main(["job", "new", "login"], s.ctx()), 0);
  assert.equal(await main(["job", "new", "--review", "src", "audit"], s.ctx()), 0);
  assert.equal(await main(["job", "start", "002-audit"], s.ctx()), 0);
  s.setBoard((b) => {
    b.managerAddress = "t1c0";
    Object.assign(b.jobs[0], { stage: "needs-human", waitingFor: "spec check" });
  });
  const boardFile = join(s.repo, "factory/board.json");
  const audit = join(s.repo, "factory/jobs/002-audit");
  return {
    ...s, audit,
    login: () => s.board().jobs.find((/** @type {any} */ j) => j.id === "001-login"),
    auditJob: () => s.board().jobs.find((/** @type {any} */ j) => j.id === "002-audit"),
    boardText: () => readFileSync(boardFile, "utf8"),
    read: (/** @type {string} */ path) => readFileSync(join(s.repo, path), "utf8"),
    /** Runs a command in a terminal with `env`. @param {Record<string, string|undefined>} env @param {...string} args */
    as: async (env, ...args) => {
      const c = s.ctx({ env });
      const code = await main(args, c);
      return { code, c, err: c.errors.join("\n") };
    },
  };
}

/** Exit 3 with `message`, board byte-identical, no hc send. */
async function refused(/** @type {Awaited<ReturnType<typeof setup>>} */ s, /** @type {string} */ message, /** @type {string[]} */ args, env = AGENT) {
  const before = s.boardText();
  const r = await s.as(env, ...args);
  assert.equal(r.code, 3, r.err);
  assert.equal(r.err, message);
  assert.equal(s.boardText(), before);
  assert.deepEqual(sends(r.c), []);
  return r;
}

// AC1 – approve

test("AC1: factory approve in an agent terminal exits 3 with message A, board unchanged, no hc send", async () => {
  const s = await setup();
  await refused(s, msgA("factory approve"), ["approve", "001-login"]);
  assert.deepEqual([s.login().stage, s.login().waitingFor], ["needs-human", "spec check"]);
});

test("AC1: factory approve --design B in an agent terminal sets no designPick and writes no chosen.md", async () => {
  const s = await setup();
  writeFiles(join(s.repo, "factory/jobs/001-login"), { "design/B.html": "<p>B</p>\n", "design/B.md": "# B · Small\n\nViewport: 390x844\n", "design/B.png": "png" });
  s.setBoard((b) => Object.assign(b.jobs[0], { design: true, waitingFor: "design check" }));
  await refused(s, msgA("factory approve"), ["approve", "001-login", "--design", "B"]);
  assert.equal("designPick" in s.login(), false);
  assert.equal(existsSync(join(s.repo, "factory/jobs/001-login/design/chosen.md")), false);
});

test("AC1: factory approve of a review job at the findings check in an agent terminal stores no approvedFix", async () => {
  const s = await setup();
  writeFiles(s.audit, { ...AUDITS, "findings.md": findingsMd("fix") });
  assert.equal((await s.as(MANAGER, "hold", "002-audit", "findings", "check")).code, 0);
  await refused(s, msgA("factory approve"), ["approve", "002-audit"]);
  assert.equal("approvedFix" in s.auditJob(), false);
  assert.deepEqual([s.auditJob().stage, s.auditJob().waitingFor], ["needs-human", "findings check"]);
});

// AC2 – rework

test("AC2: factory rework in an agent terminal exits 3 with message A, board unchanged, no hc send", async () => {
  const s = await setup();
  writeFiles(s.repo, { "factory/jobs/001-login/rework-1.md": "- use OAuth\n" });
  await refused(s, msgA("factory rework"), ["rework", "001-login", "factory/jobs/001-login/rework-1.md"]);
});

test("AC2: factory rework F1=drop in an agent terminal leaves findings.md and approvedFix as they were", async () => {
  const s = await setup();
  writeFiles(s.audit, { ...AUDITS, "findings.md": findingsMd("fix"), "rework-1.md": "- drop F1\n" });
  s.setBoard((b) => Object.assign(b.jobs[1], { stage: "build", waitingFor: null, approvedFix: ["F1"] }));
  const findings = s.read("factory/jobs/002-audit/findings.md");
  await refused(s, msgA("factory rework"), ["rework", "002-audit", "factory/jobs/002-audit/rework-1.md", "F1=drop"]);
  assert.equal(s.read("factory/jobs/002-audit/findings.md"), findings);
  assert.deepEqual(s.auditJob().approvedFix, ["F1"]);
});

// AC3 – hold

test("AC3: factory hold in an agent terminal leaves stage, waitingFor and mergeQueue as they were", async () => {
  const s = await setup();
  s.setBoard((b) => Object.assign(b.jobs[0], { stage: "build", waitingFor: null }));
  const queue = s.board().mergeQueue;
  await refused(s, msgA("factory hold"), ["hold", "001-login", "findings", "check"]);
  assert.deepEqual([s.login().stage, s.login().waitingFor, s.board().mergeQueue], ["build", null, queue]);
});

// AC4 – capability approve

test("AC4: factory capability approve in an agent terminal keeps the [~] lines, the status and HEAD", async () => {
  const s = await setup();
  const head = git(s.repo, "rev-parse", "HEAD");
  await refused(s, msgA("factory capability approve"), ["capability", "approve", "cap-sync"]);
  assert.equal(s.read("factory/backlog.md"), BACKLOG);
  assert.equal(s.read("factory/capabilities/cap-sync.md"), CAP);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
});

// AC5 – findings

test("AC5: factory findings with a decision in an agent terminal exits 3, findings.md byte-identical", async () => {
  const s = await setup();
  writeFiles(s.audit, { ...AUDITS, "findings.md": findingsMd("backlog") });
  assert.equal((await s.as(MANAGER, "hold", "002-audit", "findings", "check")).code, 0);
  const before = s.read("factory/jobs/002-audit/findings.md");
  await refused(s, msgA("factory findings with decisions"), ["findings", "002-audit", "F1=fix"]);
  assert.equal(s.read("factory/jobs/002-audit/findings.md"), before);
});

test("AC5: factory findings without decisions still collects in an agent terminal", async () => {
  const s = await setup();
  writeFiles(s.audit, AUDITS);
  s.setBoard((b) => Object.assign(b.jobs[1], { stage: "audit", waitingFor: null }));
  const r = await s.as(AGENT, "findings", "002-audit");
  assert.equal(r.code, 0, r.err);
  assert.match(s.read("factory/jobs/002-audit/findings.md"), /^## F1 – src\/a\.js:12$/m);
});

// AC6 – the manager

test("AC6: the manager terminal approves the spec check: stage spec, the lead gets go", async () => {
  const s = await setup();
  const r = await s.as(MANAGER, "approve", "001-login");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([s.login().stage, s.login().waitingFor], ["spec", null]);
  assert.deepEqual(sends(r.c), [["send", "lead-001", "go"]]);
});

test("AC6: the manager terminal holds a job", async () => {
  const s = await setup();
  s.setBoard((b) => Object.assign(b.jobs[0], { stage: "build", waitingFor: null }));
  const r = await s.as(MANAGER, "hold", "001-login", "escalate");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([s.login().stage, s.login().waitingFor], ["needs-human", "escalate"]);
});

// AC7 – a plain shell

test("AC7: approve works with HC_TERMINAL_ID unset", async () => {
  const s = await setup();
  const r = await s.as({}, "approve", "001-login");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.login().stage, "spec");
});

test("AC7: approve works with HC_TERMINAL_ID empty", async () => {
  const s = await setup();
  const r = await s.as({ HC_TERMINAL_ID: "" }, "approve", "001-login");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.login().stage, "spec");
});

test("AC7: capability approve works with HC_TERMINAL_ID unset", async () => {
  const s = await setup();
  const r = await s.as({}, "capability", "approve", "cap-sync");
  assert.equal(r.code, 0, r.err);
  assert.equal(s.read("factory/backlog.md"), BACKLOG.replaceAll("[~]", "[ ]"));
});

// AC8 – no manager on the board

test("AC8: managerAddress null refuses with message B", async () => {
  const s = await setup();
  s.setBoard((b) => { b.managerAddress = null; });
  await refused(s, msgB("factory approve"), ["approve", "001-login"]);
});

test("AC8: no board file refuses capability approve with message B", async () => {
  const s = await setup();
  rmSync(join(s.repo, "factory/board.json"));
  const r = await s.as(AGENT, "capability", "approve", "cap-sync");
  assert.equal(r.code, 3, r.err);
  assert.equal(r.err, msgB("factory capability approve"));
  assert.equal(s.read("factory/backlog.md"), BACKLOG);
});

test("AC8: a missing or non-string managerAddress counts as none", async () => {
  const s = await setup();
  for (const value of [undefined, "", 7]) {
    s.setBoard((b) => { if (value === undefined) delete b.managerAddress; else b.managerAddress = value; });
    const c = s.ctx({ env: AGENT });
    assert.equal(await main(["hold", "001-login", "escalate", "--json"], c), 3);
    assert.deepEqual(lastJson(c), { error: msgB("factory hold"), terminal: "t9zz", managerAddress: null });
  }
});

test("factory codex-off in an agent terminal exits 3 with message A", async () => {
  const s = await setup();
  await refused(s, msgA("factory codex-off"), ["codex-off", "001-login"]);
});

// AC9 – the refusal comes first

test("AC9: an unknown job gets message A, not the job lookup's error", async () => {
  const s = await setup();
  await refused(s, msgA("factory approve"), ["approve", "no-such-job"]);
});

test("AC9: --json prints one object with error, terminal and managerAddress", async () => {
  const s = await setup();
  const before = s.boardText();
  const c = s.ctx({ env: AGENT });
  assert.equal(await main(["hold", "001-login", "escalate", "--json"], c), 3);
  assert.equal(c.output.length, 1);
  assert.deepEqual(JSON.parse(c.output[0]), { error: msgA("factory hold"), terminal: "t9zz", managerAddress: "t1c0" });
  assert.equal(s.boardText(), before);
});

test("AC9: a held board lock does not delay the refusal", async () => {
  const s = await setup();
  const lock = join(s.repo, "factory/board.json.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), "someone-else");
  const start = Date.now();
  await refused(s, msgA("factory approve"), ["approve", "001-login"]);
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  assert.equal(readFileSync(join(lock, "owner"), "utf8"), "someone-else");
});

// AC10 – other commands

test("AC10: report and status are not guarded", async () => {
  const s = await setup();
  s.setBoard((b) => Object.assign(b.jobs[0], { stage: "build", waitingFor: null }));
  const r = await s.as(AGENT, "report", "001-login", "001-login spec ready (M)");
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /is for the manager/);
  const st = await s.as(AGENT, "status", "--json");
  assert.equal(st.code, 0, st.err);
  assert.equal(lastJson(st.c).managerAddress, "t1c0");
});
