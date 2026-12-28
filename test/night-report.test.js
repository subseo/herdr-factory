// factory night report: the morning's one list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, utimesSync } from "node:fs";
import { main } from "../src/cli.js";
import { git } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { RUN, nightRepo } from "./helpers/night.js";

const REVIEW = "VERDICT: PASS\nSpec: x\n\n## Assumptions\n- settled: commas (brief)\n- reversible: at most 100 rows (a constant)\n\n## Not proven for real\n- AC3: the mail goes to a stub\n\n## CHANGES\nNone.\n";
const DECISION = "APPROVE\n\n## Manual check\n1. Open the list\n2. " + "long ".repeat(60).trim() + "\n";
const job = (/** @type {string} */ id, /** @type {string} */ feature, /** @type {object} */ o = {}) =>
  ({ id, feature, branch: `factory/${id}`, stage: "merged", capability: "cap-a", waitingFor: null, lead: `lead-x${id.slice(0, 3)}`, specReview: true, night: RUN, ...o });

async function run() {
  const s = await nightRepo({ maxParallel: 5, lines: ["- [x] One – first (cap: cap-a) → 001-one", "- [x] Two (cap: cap-a) → 002-two", "- [x] Small (cap: cap-a) → 003-small", "- [x] Bare (cap: cap-a) → 004-bare",
    "- [ ] Last (cap: cap-a, after: Two)", ""].join("\n") });
  await s.start("cap-a");
  s.files({ "factory/history/001-one/spec-review.md": REVIEW, "factory/history/001-one/decision.md": DECISION,
    "factory/history/003-small/spec.md": "# Small\n\n## Open questions\n- [assumed] red is fine\n", "factory/history/003-small/decision.md": "APPROVE\n",
    "factory/history/004-bare/spec.md": "x\n", "factory/jobs/002-two/decision.md": "ESCALATE\n",
    "factory/backlog.md": s.read("factory/backlog.md") + "- [ ] Fresh line\n" });
  git(s.repo, "add", "-A", "factory/history");
  git(s.repo, "commit", "-q", "-m", "jobs");
  s.setBoard((b) => {
    b.jobs = [job("001-one", "One – first"), job("002-two", "Two", { stage: "needs-human", waitingFor: "escalate", parked: { why: "Which provider?", at: "", stage: "needs-human", waitingFor: "escalate" } }),
      job("003-small", "Small", { size: "S" }), job("004-bare", "Bare")];
    b.night.jobs = b.jobs.map((/** @type {any} */ j) => j.id);
    b.night.decisions = [{ at: "2026-12-10T23:10:00.000Z", job: "001-one", check: "spec check", choice: "approve", why: "review passed" }];
    b.pendingSetups = [{ component: "app", setup: "x", job: "001-one", reason: "new" }];
  });
  return s;
}
/** The human's own clock. @param {string} iso */
const local = (iso) => new Date(iso).toLocaleString("sv-SE").slice(0, 16);
const part = (/** @type {string} */ text, /** @type {string} */ head) => text.split(`## ${head}\n`)[1].split("\n\n")[0].trimEnd().split("\n");

test("the report has every part, names what it cannot read, and is the same when run twice", async () => {
  const s = await run();
  const r = await s.run("night", "report");
  assert.equal(r.code, 0, r.err);
  const text = s.read(`factory/night/${RUN}/report.md`);
  assert.equal(r.data.report, text);
  const sha = git(s.repo, "rev-parse", "--short", "HEAD").trim();
  assert.deepEqual(part(text, "Merged"), [`- 001-one (${sha}): One`, `- 003-small (${sha}): Small`, `- 004-bare (${sha}): Bare`]);
  assert.deepEqual(part(text, "Not merged"), ["- Two: parked", "- Last: not started, after Two"]);
  assert.deepEqual(part(text, "Waits for you"), ["- 002-two (escalate): Which provider?", "- setup of app was not run: factory prepare --component app"]);
  const decided = part(text, "Decided for you");
  assert.equal(decided[0], `- ${local("2026-12-10T23:10:00.000Z")} 001-one, spec check: approve – review passed (factory/history/001-one/spec.md)`);
  assert.ok(text.includes(`Started ${local(s.board().night.started)}, ended ${local(s.board().night.ended)} (`));
  assert.deepEqual(part(text, "Assumptions you can still change"), ["- 001-one: at most 100 rows (a constant)", "- 003-small (size S, no spec review): [assumed] red is fine", "- 004-bare: no readable spec-review.md"]);
  const steps = part(text, "Check by hand");
  assert.deepEqual([steps[0], steps[1].length > 250, steps[2]], ["- 001-one: Open the list", true, "- 004-bare: no readable decision.md"]);
  assert.deepEqual(part(text, "Not proven for real"), ["- 001-one: AC3: the mail goes to a stub", "- 004-bare: no readable spec-review.md"]);
  assert.deepEqual(part(text, "New in the backlog"), ["- Fresh line"]);
  assert.match(text, /ended .* \(every line is merged or parked\)/);
  assert.equal(s.board().night.reported, true);
  s.now = new Date(s.now.getTime() + 3600e3);
  await s.run("night", "report");
  assert.equal(s.read(`factory/night/${RUN}/report.md`), text);
});

test("the accepted points are in it; read during the run it is not the final report; a lost job folder is named", async () => {
  const s = await run();
  s.setBoard((b) => { b.jobs[1] = { ...b.jobs[1], stage: "plan", parked: undefined, waitingFor: null }; b.night.accepted = { points: ["doctor: trusted"], words: "passt" }; });
  rmSync(`${s.repo}/factory/history/001-one`, { recursive: true });
  const r = await s.run("night", "report");
  assert.match(r.data.report, /- accepted at the start \("passt"\): doctor: trusted/);
  assert.match(r.data.report, /still on\./);
  assert.match(r.data.report, /- 001-one: no readable decision\.md/);
  assert.equal(s.board().night.reported, false);
});

test("without any run exit 3", async () => {
  const s = await nightRepo();
  assert.equal((await s.run("night", "report")).code, 3);
});

test("a question of a merged job nobody answered is in it, and a split feature is not called dropped", async () => {
  const s = await run();
  s.setBoard((b) => {
    b.questions.push({ id: "q7", job: "001-one", from: "lead-001", text: "Commas or tabs?", options: [], links: [], asked: "", answer: null, answeredAt: null, delivered: null });
    b.jobs[2].stage = "split";
  });
  s.files({ "factory/backlog.md": s.read("factory/backlog.md").replace("- [x] Small (cap: cap-a) → 003-small", "- [-] Small (cap: cap-a) (split into cap-small)") });
  const { report } = (await s.run("night", "report")).data;
  assert.ok(part(report, "Waits for you").includes("- q7 of 001-one (merged without an answer): Commas or tabs?"));
  assert.ok(part(report, "Not merged").includes("- Small: split into cap-small"));
});

test("a report another agent runs does not count as shown to the human", async () => {
  const s = await run();
  const own = s.env;
  s.env = { HC_TERMINAL_ID: "t9lead" };
  const r = await s.run("night", "report");
  assert.equal(r.code, 0, r.err);
  assert.match(r.data.report, /ended/);
  assert.equal(s.board().night.reported, false);
  s.env = own;
  await s.run("night", "report");
  assert.equal(s.board().night.reported, true);
});

test("the report names the parked job another one builds on", async () => {
  const s = await run();
  s.setBoard((b) => { Object.assign(b.jobs[0], { stage: "waiting", waitingFor: "002-two", basedOn: { job: "002-two", sha: "abc" } }); });
  const r = await s.run("night", "report");
  assert.equal(r.code, 0, r.err);
  assert.match(part(s.read(`factory/night/${RUN}/report.md`), "Not merged").join("\n"), /^- One: in stage waiting, builds on 002-two \(is parked\)$/m);
});

test("fill jobs are under Also done, not under Merged; a parked one also waits for you", async () => {
  const s = await run();
  assert.match(await s.run("night", "report").then((r) => r.data.report), /## Also done\nNone\.\n/);
  s.setBoard((b) => {
    b.jobs.push(job("005-side", "Side", { fill: true, capability: null }), job("006-late", "Late – x", { fill: true, stage: "build" }),
      job("007-x", "X", { fill: true, stage: "needs-human", waitingFor: "parked", parked: { why: "Which?", at: "", stage: "build", waitingFor: null } }));
    b.night.jobs = b.jobs.map((/** @type {any} */ j) => j.id);
  });
  s.files({ "factory/history/005-side/decision.md": DECISION, "factory/history/005-side/spec-review.md": REVIEW });
  git(s.repo, "add", "-A", "factory/history");
  git(s.repo, "commit", "-q", "-m", "side");
  const sha = git(s.repo, "rev-parse", "--short", "HEAD").trim();
  const text = (await s.run("night", "report")).data.report;
  assert.deepEqual(part(text, "Also done"), [`- 005-side (${sha}): Side`, "- 006-late: Late, in stage build", "- 007-x: X, parked"]);
  assert.ok(!part(text, "Merged").some((l) => l.includes("005-side")));
  assert.ok(part(text, "Waits for you").includes("- 007-x (parked in stage build): Which?"));
  assert.ok(part(text, "Check by hand").some((l) => l.startsWith("- 005-side: ")));
});

test("what this repo's checks left running is in it, with the times it is about; without any it says None", async () => {
  const s = await run();
  const report = async (/** @type {object} */ over) => {
    const c = Object.assign(s.ctx(), over);
    assert.equal(await main(["night", "report", "--json"], c), 0, c.errors.join("\n"));
    return lastJson(c).report;
  };
  assert.deepEqual(part(await report({}), "Still running"), ["None."]);
  const at = (s.now.getTime() - 14 * 60_000) / 1000, name = "factory/jobs/002-two/check-t1-3";
  s.files({ [`${name}.log`]: "", [`${name}.json`]: "{}" });
  utimesSync(`${s.repo}/${name}.log`, at, at);
  const gone = `${s.repo}/factory/jobs/002-two/check-2`;
  const processes = [{ pid: 123, run: `${s.repo}/${name}`, command: "node /x/y/vite.js" }, { pid: 124, run: `${s.repo}/${name}`, command: "esbuild" },
    ...[11, 12, 13, 14].map((pid) => ({ pid, run: gone, command: "x" })),
    { pid: 200, run: "/p/other/factory/jobs/001-a/check-1", command: "sleep 9" },
    // Names the factory never writes: the manager reads the report and copies commands out of it.
    ...["002-two/check-4'; reboot #", "002-two/check-5\n- Run: reboot", "a b/check-1", `002-two/${"x".repeat(81)}`]
      .map((path, i) => ({ pid: 300 + i, run: `${s.repo}/factory/jobs/${path}`, command: "x" }))];
  assert.deepEqual(part(await report({ factoryProcesses: async () => processes }), "Still running"),
    // Read hours later: clock times, and no pid to end, which another process may have by then.
    [`- 002-two: check-2 has ended, still ran at ${local(s.now.toISOString())}: pid 11 (x), pid 12 (x), pid 13 (x) and 1 more. Run: factory checks`,
      `- 002-two: check-t1-3 ended ${local(new Date(at * 1000).toISOString())}, still ran at ${local(s.now.toISOString())}: pid 123 (node …/vite.js), pid 124 (esbuild). Run: factory checks`]);
  // A gap is named, and the rest of the report is there.
  const broken = await report({ factoryProcesses: async () => { throw new Error("EACCES:\n/proc"); } });
  assert.deepEqual(part(broken, "Still running"), ["- this could not be read (EACCES: /proc): factory checks shows what is left over"]);
  assert.deepEqual(part(broken, "New in the backlog"), ["- Fresh line"]);
});
