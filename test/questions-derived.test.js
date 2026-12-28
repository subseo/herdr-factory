// Derived questions (factory band spec, table B): one per decision the board already waits for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, startedJob } from "./helpers/job-setup.js";

const ID = "001-export";
const FIXTURE = fileURLToPath(new URL("./fixtures/fake-render.mjs", import.meta.url));
const RENDER = { render: `node '${FIXTURE}' "{html}" "{png}" {width} {height}` };
const A = { "design/A.html": "<p>A</p>\n", "design/A.md": "# A\n\nViewport: 1280x800\n" };
const B = { "design/B.html": "<p>B</p>\n", "design/B.md": "# B\n\nViewport: 390x844\n" };

/** @typedef {{id: string, kind: string, tab: string, options: {label: string, note: string}[], links: {label: string, kind: string, target: string}[], steps?: string[], code?: string, chatOnly?: boolean}} Q */

/** The open questions of `factory questions --json`. @param {Awaited<ReturnType<typeof startedJob>>} s @returns {Promise<Q[]>} */
async function questions(s) {
  const c = s.ctx();
  assert.equal(await main(["questions", "--json"], c), 0, c.errors.join("\n"));
  return lastJson(c).questions;
}

/** @param {Q[]} qs @param {string} id */
const one = (qs, id) => {
  const q = qs.find((x) => x.id === id);
  assert.ok(q, `${id} in ${qs.map((x) => x.id).join(", ")}`);
  return /** @type {Q} */ (q);
};
/** @param {Q} q */
const labels = (q) => q.options.map((o) => o.label);

/** Job 001-export held for `why` (a hold run as the manager). @param {string} why @param {object} [opts] */
async function held(why, opts = {}) {
  const s = await startedJob(opts);
  assert.equal(await main(["hold", ID, ...why.split(" ")], s.ctx()), 0);
  return s;
}

test("AC3 spec check: <job>:spec with Approve and Rework (note required), links spec.md, the brief, decisions.md, the lead terminal", async () => {
  const s = await startedJob({ files: { "factory/decisions.md": "# Decisions\n", "factory/briefs/clocks.md": "# Brief\n" } });
  writeFiles(s.jobDir, { "spec.md": "# Spec\n" });
  const b = s.board();
  b.jobs[0].brief = "clocks";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  assert.equal(await main(["hold", ID, "spec", "check"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:spec`);
  assert.equal(q.kind, "Spec check");
  assert.equal(q.tab, `lead-${ID}`);
  assert.deepEqual(q.options, [{ label: "Approve", note: "none" }, { label: "Rework", note: "required" }]);
  assert.deepEqual(q.links.map((l) => [l.kind, l.target]), [
    ["file", join(s.jobDir, "spec.md")], ["file", join(s.repo, "factory/briefs/clocks.md")],
    ["file", join(s.repo, "factory/decisions.md")], ["terminal", "lead-mr001"]]);
  assert.ok(!q.chatOnly);
});

test("AC3 design check: one option per rendered artboard, then Change and Rework (note required); links canvas, PNGs, brief", async () => {
  const s = await startedJob({ config: { ...CONFIG, design: RENDER } });
  writeFiles(s.jobDir, { ...A, ...B });
  assert.equal(await main(["design", "render", ID], s.ctx()), 0);
  assert.equal(await main(["hold", ID, "design", "check"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:design`);
  assert.equal(q.kind, "Design pick");
  assert.deepEqual(q.options, [{ label: "A", note: "none" }, { label: "B", note: "none" },
    { label: "Change", note: "required" }, { label: "Rework", note: "required" }]);
  const targets = q.links.map((l) => l.target);
  assert.ok(targets.includes(join(s.jobDir, "design/canvas.html")), targets.join(" "));
  assert.ok(targets.includes(join(s.jobDir, "design/A.png")) && targets.includes(join(s.jobDir, "design/B.png")));
});

test("AC3 design check before the first render: only Change", async () => {
  const s = await startedJob({ config: { ...CONFIG, design: RENDER } });
  writeFiles(s.jobDir, { ...A });
  assert.equal(await main(["hold", ID, "design", "check"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:design`);
  assert.deepEqual(q.options, [{ label: "Change", note: "required" }]);
});

test("AC3 manual check: steps from decision.md's ## Manual check, Approve/Rework, the start link with main's start command", async () => {
  const s = await startedJob({ config: { ...CONFIG, app: { start: "pnpm dev --data {dataDir}" } } });
  writeFiles(s.jobDir, { "decision.md": "VERDICT: APPROVE\n\n## Manual check\n1. Start the app\n2. Open /clock\n3. Check the digits\n\n## Other\n4. not a step\n" });
  assert.equal(await main(["hold", ID, "manual", "check"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:manual`);
  assert.equal(q.kind, "Manual check");
  assert.deepEqual(q.steps, ["Start the app", "Open /clock", "Check the digits"]);
  assert.deepEqual(labels(q), ["Approve", "Rework"]);
  assert.deepEqual(q.links[0], { label: "start the app", kind: "run", target: `factory app ${ID}` });
  assert.equal(q.code, "pnpm dev --data {dataDir}");
  assert.ok(q.links.some((l) => l.target === join(s.jobDir, "decision.md")));
  assert.ok(q.links.some((l) => l.target === s.jobWt));
});

test("AC3 manual check without app.start in main's project.json: steps, no start link, no code", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "decision.md": "VERDICT: APPROVE\n\n## Manual check\n1. Open /clock\n" });
  assert.equal(await main(["hold", ID, "manual", "check"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:manual`);
  assert.deepEqual(q.steps, ["Open /clock"]);
  assert.ok(!q.links.some((l) => l.kind === "run"), JSON.stringify(q.links));
  assert.equal(q.code, undefined);
});

test("AC3 manual check steps: at most 12 lines of 200", async () => {
  const s = await startedJob();
  const steps = Array.from({ length: 15 }, (_, i) => `${i + 1}. ${"x".repeat(250)}`).join("\n");
  writeFiles(s.jobDir, { "decision.md": `VERDICT: APPROVE\n\n## Manual check\n${steps}\n` });
  assert.equal(await main(["hold", ID, "manual", "check"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:manual`);
  assert.equal(q.steps?.length, 12);
  assert.ok(q.steps?.every((l) => l.length <= 200));
});

test("AC3 escalate: Approve/Rework, decision.md linked", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "decision.md": "VERDICT: ESCALATE\n\nThe tests are flaky.\n" });
  assert.equal(await main(["hold", ID, "escalate"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:escalate`);
  assert.equal(q.kind, "Escalate");
  assert.deepEqual(labels(q), ["Approve", "Rework"]);
  assert.ok(!q.chatOnly);
  assert.ok(q.links.some((l) => l.target === join(s.jobDir, "decision.md")));
});

test("AC3 escalate with an F2 open line in decision.md is answered in the chat", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "decision.md": "VERDICT: ESCALATE\n\n- F2 open – the fix is missing\n" });
  assert.equal(await main(["hold", ID, "escalate"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:escalate`);
  assert.equal(q.chatOnly, true);
  assert.deepEqual(q.options, []);
});

test("a review job's escalate is answered in the chat, also the gate's drift escalate without F<n> open lines", async () => {
  const s = await startedJob();
  const b = s.board();
  b.jobs[0].review = ["src/**"];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  writeFiles(s.jobDir, { "decision.md": "VERDICT: ESCALATE\n\nGate (size M): findings.md no longer matches the fix findings the human approved "
    + "at the findings check (approved: F1):\n- F1 was approved as fix at the findings check and is now drop\n\n"
    + `The human decides: factory rework ${ID} <note-file> F<n>=fix|backlog|drop.\n` });
  assert.equal(await main(["hold", ID, "escalate"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:escalate`);
  assert.equal(q.chatOnly, true);
  assert.deepEqual(q.options, []);
  const c = s.ctx();
  assert.equal(await main(["answer", `${ID}:escalate`, "Approve", "--json"], c), 3);
  assert.equal(s.board().jobs[0].waitingFor, "escalate");
});

test("AC3 findings check, capability check and a free hold have no options (answer in the chat)", async () => {
  for (const [why, id] of [["findings check", "findings"], ["capability check", "capability"], ["waits for the API key", "hold"]]) {
    const s = await held(why);
    const q = one(await questions(s), `${ID}:${id}`);
    assert.equal(q.chatOnly, true, why);
    assert.deepEqual(q.options, [], why);
  }
});

test("AC3 a merge's notRun setup is setup:<c> with Run / Not now and the setup as code", async () => {
  const s = await startedJob();
  const b = s.board();
  b.pendingSetups = [{ component: "web", setup: "pnpm install", job: ID, reason: "new" }];
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const q = one(await questions(s), "setup:web");
  assert.equal(q.kind, "Setup");
  assert.equal(q.code, "pnpm install");
  assert.equal(q.tab, "manager");
  assert.deepEqual(labels(q), ["Run", "Not now"]);
  assert.ok(q.links.some((l) => l.target === join(s.repo, "factory/project.json")));
});

test("questions --job keeps the derived questions of that job; a job not waiting has none", async () => {
  const s = await held("escalate");
  const c = s.ctx();
  await main(["questions", "--job", ID, "--json"], c);
  assert.deepEqual(lastJson(c).questions.map((/** @type {Q} */ q) => q.id), [`${ID}:escalate`]);
  await main(["questions", "--job", "002-x", "--json"], c);
  assert.deepEqual(lastJson(c).questions, []);
  await main(["questions", `${ID}:escalate`, "--json"], c);
  assert.equal(lastJson(c).question.id, `${ID}:escalate`);
  assert.equal(JSON.parse(readFileSync(join(s.repo, "factory/board.json"), "utf8")).jobs[0].waitingFor, "escalate");
});

test("review: a JOB file that is a symlink is no link; an escalate whose decision.md is not a plain file is answered in the chat", async () => {
  const s = await startedJob();
  writeFiles(s.repo, { "outside.md": "VERDICT: ESCALATE\n\n- F2 open – hidden\n" });
  symlinkSync(join(s.repo, "outside.md"), join(s.jobDir, "decision.md"));
  assert.equal(await main(["hold", ID, "escalate"], s.ctx()), 0);
  const q = one(await questions(s), `${ID}:escalate`);
  assert.equal(q.chatOnly, true);
  assert.deepEqual(q.options, []);
  assert.ok(!q.links.some((l) => l.target === join(s.jobDir, "decision.md")), JSON.stringify(q.links));
  const t = await startedJob();
  symlinkSync(join(s.repo, "outside.md"), join(t.jobDir, "spec.md"));
  assert.equal(await main(["hold", ID, "spec", "check"], t.ctx()), 0);
  const spec = one(await questions(t), `${ID}:spec`);
  assert.ok(!spec.links.some((l) => l.target === join(t.jobDir, "spec.md")), JSON.stringify(spec.links));
});
