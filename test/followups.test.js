import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { treeId } from "../src/code-state.js";
import { commit, writeFiles } from "./helpers/git-repo.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

test("collects every Follow-ups item once, with where it came from, keeping lines already there", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, {
    "review-plan.md": "VERDICT: PASS\n\n## Follow-ups\n- db.rs – no index → add one\n",
    "round-1/review-code.md": "VERDICT: CHANGES\n\n## Follow-ups\n- db.rs – no index → add one\n- api.rs – retries → add backoff\n",
    "round-1/review-ux.md": "VERDICT: PASS\n\n## Follow-ups\nNone.\n",
    "round-2/review-architecture.md": "VERDICT: PASS\n\n## Follow-ups\n- ui/ – one big store → split\n",
    "follow-ups.md": "- theme.css: dark mode tokens → later (polish, too big)\n",
  });
  const c = s.ctx();
  assert.equal(await main(["followups", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).count, 4);
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), [
    "- theme.css: dark mode tokens → later (polish, too big)",
    "- db.rs – no index → add one (review-plan)",
    "- api.rs – retries → add backoff (review-code, round 1)",
    "- ui/ – one big store → split (review-architecture, round 2)", ""].join("\n"));
});

test("nothing to follow up: the file says None.", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\n\n## Follow-ups\nNone.\n" });
  await main(["followups", "001-export"], s.ctx());
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), "None.\n");
});

test("flaky steps become one follow-up per command", async () => {
  const s = await startedJob();
  const step = { component: "ui", kind: "test", command: "pnpm test:ui", code: 0, flaky: { code: 1 } };
  writeFiles(s.jobDir, {
    "check-1.json": JSON.stringify({ steps: [step], flaky: [step.command] }),
    "check-2.json": JSON.stringify({ steps: [step], flaky: [step.command] }),
  });
  await main(["followups", "001-export"], s.ctx());
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"),
    "- [later] Flaky: `pnpm test:ui` [ui test] failed once and passed on rerun (check-1)\n");
});

test("running it again adds only what is new (the full check's flaky steps after the rebase)", async () => {
  const s = await startedJob();
  const step = { component: "ui", kind: "test", command: "pnpm test:ui", code: 0, flaky: { code: 1 } };
  writeFiles(s.jobDir, {
    "round-1/review-code.md": "VERDICT: PASS\n\n## Follow-ups\n- api.rs – retries → add backoff\n",
    "check-1.json": JSON.stringify({ steps: [step] }),
  });
  await main(["followups", "001-export"], s.ctx());
  const first = readFileSync(join(s.jobDir, "follow-ups.md"), "utf8");
  await main(["followups", "001-export"], s.ctx());
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), first);
  writeFiles(s.jobDir, { "check-2.json": JSON.stringify({ full: true, steps: [step, { ...step, kind: "e2e", command: "pnpm e2e" }] }) });
  await main(["followups", "001-export"], s.ctx());
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"),
    `${first}- [later] Flaky: \`pnpm e2e\` [ui e2e] failed once and passed on rerun (check-2)\n`);
});

test("an item over several lines becomes one line of follow-ups.md (AC2)", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, {
    "round-1/review-architecture.md": "VERDICT: PASS\n\n## Follow-ups\n- Aus Runde 3/5 (offen): der e2e-Mock schneidet\n  nach Index statt nach Zeit → zeitbasiert schneiden.\n",
  });
  await main(["followups", "001-export"], s.ctx());
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"),
    "- Aus Runde 3/5 (offen): der e2e-Mock schneidet nach Index statt nach Zeit → zeitbasiert schneiden. (review-architecture, round 1)\n");
});

test("a repeat in nearly the same words is kept once, with the first origin (AC4)", async () => {
  const s = await startedJob();
  const a = "In den Chart-Screenshots (auch denen vor diesem Job) passen Zeitachse und gezeichnete Kerzen nicht zusammen: die Achsenbeschriftung steht bis zu zwei Stunden früher als die Kerzen. Ursache ist der Mock der Historie, nicht der Job-Code. → Einen Mock verwenden, der die Seiten an der Zeit schneidet.";
  const b = a.replace("auch denen vor", "auch den vor").replace("Mock der Historie", "Mock der Historie im e2e");
  const step = { component: "ui", kind: "test", command: "pnpm test:ui", code: 0, flaky: { code: 1 } };
  writeFiles(s.jobDir, {
    "round-3/review-ui.md": `VERDICT: PASS\n\n## Follow-ups\n- ${a}\n`,
    "round-4/review-ui.md": `VERDICT: PASS\n\n## Follow-ups\n- ${b}\n`,
    "check-2.json": JSON.stringify({ steps: [step, { ...step, kind: "e2e", command: "pnpm e2e" }] }),
  });
  await main(["followups", "001-export"], s.ctx());
  const first = readFileSync(join(s.jobDir, "follow-ups.md"), "utf8");
  assert.equal(first, [
    `- ${a} (review-ui, round 3)`,
    "- [later] Flaky: `pnpm test:ui` [ui test] failed once and passed on rerun (check-2)",
    "- [later] Flaky: `pnpm e2e` [ui e2e] failed once and passed on rerun (check-2)", ""].join("\n"));
  await main(["followups", "001-export"], s.ctx());
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), first);
});

test("an item the lead lists in built.md (the job built it in a later round) stays out", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, {
    "round-1/review-code.md": "VERDICT: CHANGES\n\n## Follow-ups\n- api.rs – retries → add backoff\n- db.rs – no index → add one\n",
    "round-2/review-code.md": "VERDICT: PASS\n\n## Follow-ups\n- api.rs – retries → add backoff\n",
    "follow-ups.md": "- api.rs – retries → add backoff (review-code, round 1)\n",
    "built.md": "- api.rs – retries → add backoff\n",
  });
  const c = s.ctx();
  assert.equal(await main(["followups", "001-export", "--json"], c), 0);
  assert.equal(readFileSync(join(s.jobDir, "follow-ups.md"), "utf8"), "- db.rs – no index → add one (review-code, round 1)\n");
  assert.deepEqual(lastJson(c).built, 1);
});

test("a flaky step of a check that was ended comes in once, through the check that reuses it", async () => {
  const s = await startedJob();
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const step = { component: "core", kind: "test", command: "true", code: 0, seconds: 1, flaky: { code: 1 }, treeId: await treeId(s.ctx(), s.jobWt), componentKeys: {}, shots: null };
  writeFiles(s.jobDir, { "partial-check-1.json": JSON.stringify({ n: 1, dir: s.jobWt, left: [], steps: [step] }) });
  const followUps = async () => {
    assert.equal(await main(["followups", "001-export"], s.ctx()), 0);
    return readFileSync(join(s.jobDir, "follow-ups.md"), "utf8");
  };
  assert.equal(await followUps(), "None.\n");
  for (const n of [1, 2]) {
    assert.equal(await main(["check", "001-export"], s.ctx()), 0);
    assert.equal(await followUps(), "- [later] Flaky: `true` [core test] failed once and passed on rerun (check-1)\n", `after check ${n}`);
  }
});

/** @param {Awaited<ReturnType<typeof startedJob>>} s */
async function collect(s) {
  const c = s.ctx();
  assert.equal(await main(["followups", "001-export", "--json"], c), 0);
  return { ...lastJson(c), lines: readFileSync(join(s.jobDir, "follow-ups.md"), "utf8").trimEnd().split("\n") };
}

test("AC2 tags stay, and a bug without a proof, an item without a file or a tag is named", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": ["VERDICT: PASS", "", "## Follow-ups", "- [bug] src/types.ts:1 – loops (proof: `t` hangs)", "- [bug] src/types.ts:1 – maybe wrong",
    "- [later] the dialog could be calmer", "- src/types.ts – old kit", ""].join("\n") });
  const r = await collect(s);
  assert.equal(r.lines[0], "- [bug] src/types.ts:1 – loops (proof: `t` hangs) (review-code, round 1)");
  assert.deepEqual([r.count, r.unproven, r.noFile, r.untagged], [4, ["[bug] src/types.ts:1 – maybe wrong (review-code, round 1)"],
    ["[later] the dialog could be calmer (review-code, round 1)"], ["src/types.ts – old kit (review-code, round 1)"]]);
  const c = s.ctx();
  await main(["followups", "001-export"], c);
  const text = c.output.join("\n");
  assert.match(text, /^no proof: \[bug\] src\/types\.ts:1 – maybe wrong .* → show it and add \(proof: …\) to its line in follow-ups\.md, else it waits in factory\/later\.md$/m);
  assert.match(text, /^no file: \[later\] the dialog could be calmer .* → it goes to the triage$/m);
  assert.match(text, /^no tag: src\/types\.ts – old kit .* → begin its line with \[bug\], \[security\] or \[later\]$/m);
});

test("AC2 the lead adds a proof or a tag to a line: a rerun keeps it and does not bring the item back", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\n\n## Follow-ups\n- [bug] src/types.ts:1 – maybe wrong\n- src/types.ts – old kit\n" });
  await collect(s);
  const mine = ["- [bug] src/types.ts:1 – maybe wrong (proof: `pnpm test` → 1 red (AC3)) (review-code, round 1)", "- [later] src/types.ts – old kit (review-code, round 1)"];
  writeFiles(s.jobDir, { "follow-ups.md": `${mine.join("\n")}\n` });
  const r = await collect(s);
  assert.deepEqual([r.lines, r.unproven, r.untagged], [mine, [], []]);
});

test("AC2 two reviewers name the same thing: the proven bug wins over [later]", async () => {
  const s = await startedJob();
  const proven = "[bug] src/types.ts:1 – retries never stop (proof: `t` hangs)";
  writeFiles(s.jobDir, { "round-1/review-architecture.md": "VERDICT: PASS\n\n## Follow-ups\n- [later] src/types.ts:1 – retries never stop\n",
    "round-1/review-code.md": `VERDICT: PASS\n\n## Follow-ups\n- ${proven}\n` });
  for (let i = 0; i < 2; i++) assert.deepEqual((await collect(s)).lines, [`- ${proven} (review-code, round 1)`]);
  // And [security] over a bug, whoever came first.
  writeFiles(s.jobDir, { "round-1/review-security.md": "VERDICT: PASS\n\n## Follow-ups\n- [security] src/types.ts:1 – retries never stop\n" });
  assert.deepEqual((await collect(s)).lines, ["- [security] src/types.ts:1 – retries never stop (review-security, round 1)"]);
});

test("a flaky line of an older kit is not written twice", async () => {
  const s = await startedJob();
  const old = "Flaky: `pnpm e2e` [ui e2e] failed once and passed on rerun (check-1)";
  writeFiles(s.jobDir, { "follow-ups.md": `- ${old}\n`,
    "check-1.json": JSON.stringify({ steps: [{ component: "ui", kind: "e2e", command: "pnpm e2e", code: 0, flaky: { code: 1 } }] }) });
  const r = await collect(s);
  assert.deepEqual([r.lines, r.untagged], [[`- [later] ${old}`], []]);
});

test("a built.md line that is no follow-up and waits nowhere is named: factory merge would take nothing out", async () => {
  const s = await startedJob();
  writeFiles(s.repo, { "factory/later.md": "# Later\n\n- src/types.ts – name the port (from 000-a)\n" });
  writeFiles(s.jobDir, { "built.md": "- src/types.ts – name the port (from 000-a)\n- src/types.ts – something else entirely\n" });
  assert.deepEqual((await collect(s)).unknownBuilt, ["src/types.ts – something else entirely"]);
});

test("a proof added at the end of the line, as the hint says: the item does not come back, and built.md still takes it out", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\n\n## Follow-ups\n- [bug] src/types.ts:1 – maybe wrong\n" });
  const first = await collect(s), proven = `${first.lines[0]} (proof: \`pnpm test\` → 1 red (AC3))`;
  writeFiles(s.jobDir, { "follow-ups.md": `${proven}\n` });
  const r = await collect(s);
  assert.deepEqual([r.lines, r.unproven], [[proven], []]);
  writeFiles(s.jobDir, { "built.md": "- [bug] src/types.ts:1 – maybe wrong\n" });
  assert.deepEqual((await collect(s)).lines, ["None."]);
});

test("CRLF files lose no item, and control characters do not reach the terminal", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "round-1/review-code.md": "VERDICT: PASS\r\n\r\n## Follow-ups\r\n- [security] src/types.ts – a\r\n- [bug] src/types.ts – b \u001b[2J\r\n",
    "follow-ups.md": "- [later] src/types.ts – polish\r\n" });
  assert.deepEqual((await collect(s)).lines.map((/** @type {string} */ l) => l.slice(0, 28)), ["- [later] src/types.ts – pol", "- [security] src/types.ts – ", "- [bug] src/types.ts – b \u001b[2"]);
  const c = s.ctx();
  await main(["followups", "001-export"], c);
  assert.equal(c.output.join("\n").includes("\u001b"), false);
});
