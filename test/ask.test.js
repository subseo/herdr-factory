import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";
import { validLink } from "../src/questions.js";

const LEAD = { address: "t9l", name: "lead-mr001", state: "live" };
const OTHER = { address: "t8o", name: "lead-002", state: "live" };
/** @param {Awaited<ReturnType<typeof startedJob>>} s @param {string|undefined} term */
const as = (s, term = "t9l") => s.ctx({ env: { HC_TERMINAL_ID: term },
  responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [LEAD, OTHER] }), stderr: "" } } } });
/** @param {Awaited<ReturnType<typeof startedJob>>} s @param {string[]} args */
async function code(s, args) {
  const c = as(s);
  const r = await main([...args, "--json"], c);
  return { r, c };
}

test("AC1 ask stores q1 with from, options, links; a second ask gets q2", async () => {
  const s = await startedJob();
  const { r, c } = await code(s, ["ask", "001-export", "B or C?", "--option", "B", "--option", "C", "--link", "src/types.ts:3", "--link", "https://x.dev/a"]);
  assert.equal(r, 0);
  assert.equal(lastJson(c).id, "q1");
  const q = s.board().questions[0];
  assert.equal(q.from, "lead-mr001");
  assert.equal(q.answer, null);
  assert.deepEqual(q.options, ["B", "C"]);
  assert.equal(q.job, "001-export");
  const c2 = as(s);
  await main(["ask", "001-export", "again", "--json"], c2);
  assert.equal(lastJson(c2).id, "q2");
  assert.equal(s.board().nextQuestion, 3);
});

test("AC1 ask refuses a text over 2000, 7 options, an option over 80, a link outside REPO and the worktree (../x, /etc/passwd, ftp://x)", async () => {
  const s = await startedJob();
  const cases = [
    ["x".repeat(2001)],
    ["q", ...Array.from({ length: 7 }, (_, i) => ["--option", `o${i}`]).flat()],
    ["q", "--option", "x".repeat(81)],
    ["q", "--link", "../x"],
    ["q", "--link", "/etc/passwd"],
    ["q", "--link", "ftp://x"],
    ["q", "--link", "src/../../x"],
  ];
  for (const rest of cases) {
    const before = JSON.stringify(s.board());
    const { r } = await code(s, ["ask", "001-export", ...rest]);
    assert.equal(r, 2, rest.join(" ").slice(0, 40));
    assert.equal(JSON.stringify(s.board()), before);
  }
});

test("ask accepts a path inside the job worktree", async () => {
  const s = await startedJob();
  const { r } = await code(s, ["ask", "001-export", "q", "--link", `${s.jobWt}/a.png:4`]);
  assert.equal(r, 0);
  assert.ok(validLink("/r", null, "a.js:12"));
  assert.ok(!validLink("/r", null, "file:///etc/passwd"));
});

test("ask - from the manager stores job null; unknown job exits 3", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["ask", "-", "which one?", "--json"], c), 0);
  assert.equal(s.board().questions[0].job, null);
  assert.equal(s.board().questions[0].from, "human");
  const { r } = await code(s, ["ask", "999-x", "q"]);
  assert.equal(r, 3);
});

test("questions lists open q<n> oldest first; one by id; an answered one is not listed", async () => {
  const s = await startedJob();
  await code(s, ["ask", "001-export", "first"]);
  assert.equal(await main(["ask", "-", "second", "--json"], s.ctx()), 0);
  const c = s.ctx();
  await main(["questions", "--json"], c);
  assert.deepEqual(lastJson(c).questions.map((/** @type {{id: string}} */ q) => q.id), ["q1", "q2"]);
  assert.equal(lastJson(c).questions[0].tab, "lead-001-export");
  assert.equal(lastJson(c).questions[1].tab, "manager");
  await main(["questions", "--job", "001-export", "--json"], c);
  assert.equal(lastJson(c).questions.length, 1);
  await main(["questions", "q1", "--json"], c);
  assert.equal(lastJson(c).question.body, "first");
  const file = `${s.repo}/factory/board.json`;
  const { readFileSync, writeFileSync } = await import("node:fs");
  const b = JSON.parse(readFileSync(file, "utf8"));
  b.questions[0].answer = "B";
  writeFileSync(file, JSON.stringify(b));
  await main(["questions", "--json"], c);
  assert.deepEqual(lastJson(c).questions.map((/** @type {{id: string}} */ q) => q.id), ["q2"]);
  assert.equal(await main(["questions", "q9", "--json"], c), 3);
});

test("ask refuses an empty or whitespace text and an empty option (exit 2); duplicate options are dropped", async () => {
  const s = await startedJob();
  for (const rest of [["   "], ["q", "--option", " "], ["q", "--option", ""]]) {
    const { r } = await code(s, ["ask", "001-export", ...rest]);
    assert.equal(r, 2, JSON.stringify(rest));
  }
  assert.deepEqual(s.board().questions, []);
  const { r } = await code(s, ["ask", "001-export", "q", "--option", "Ja", "--option", "ja", "--option", "Nein", "--option", "Ja"]);
  assert.equal(r, 0);
  assert.deepEqual(s.board().questions[0].options, ["Ja", "Nein"]);
});

test("the band offers Other with a note beside a question's options, once, and not without options", async () => {
  const { fromBoardQuestion } = await import("../src/questions.js");
  /** @param {string[]} options */
  const q = (options) => fromBoardQuestion({ id: "q1", job: null, from: "human", text: "t", options, links: [], asked: "x",
    answer: null, answeredAt: null, delivered: null }, new Date()).options;
  assert.deepEqual(q(["Ja", "Nein"]), [{ label: "Ja", note: "none" }, { label: "Nein", note: "none" }, { label: "Other", note: "required" }]);
  assert.deepEqual(q(["Ja", "other"]), [{ label: "Ja", note: "none" }, { label: "other", note: "none" }]);
  assert.deepEqual(q([]), []);
});

test("a link that ends in / keeps a label", async () => {
  const { fromBoardQuestion } = await import("../src/questions.js");
  const q = fromBoardQuestion({ id: "q1", job: null, from: "human", text: "t", options: [], links: ["src/"], asked: "x",
    answer: null, answeredAt: null, delivered: null }, new Date());
  assert.equal(q.links[0].label, "src/");
});

test("ask - is for the manager: a lead's terminal exits 3 and the board is unchanged", async () => {
  const s = await startedJob();
  const before = JSON.stringify(s.board());
  const { r, c } = await code(s, ["ask", "-", "Which one?"]);
  assert.equal(r, 3);
  assert.match(lastJson(c).error, /factory ask - is for the manager/);
  assert.equal(JSON.stringify(s.board()), before);
});

test("ask <job> is for that job's lead or the manager: another lead or an unknown terminal exits 3; a plain shell may ask", async () => {
  const s = await startedJob();
  const before = JSON.stringify(s.board());
  for (const term of ["t8o", "t7x"]) {
    const c = as(s, term);
    assert.equal(await main(["ask", "001-export", "q", "--json"], c), 3, term);
    assert.match(lastJson(c).error, /for the lead of 001-export \(lead-mr001\) or the manager/);
  }
  assert.equal(JSON.stringify(s.board()), before);
  assert.equal(await main(["ask", "001-export", "from the manager", "--json"], s.ctx()), 0);
  assert.equal(await main(["ask", "001-export", "from a shell", "--json"], s.ctx({ env: {} })), 0);
  assert.equal(s.board().questions.length, 2);
});

// ---------- a codex manager has no band: a lead's question is sent to it ----------

/** @param {Awaited<ReturnType<typeof startedJob>>} s @param {Record<string, unknown>} fields */
const boardWith = (s, fields) => {
  const file = join(s.repo, "factory/board.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...fields }));
};
/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const sends = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send");
/** @param {Awaited<ReturnType<typeof startedJob>>} s @param {string} term @param {object} [send] */
const asWithSend = (s, term, send) => s.ctx({ env: { HC_TERMINAL_ID: term },
  responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [LEAD, OTHER] }), stderr: "" },
    ...(send ? { send } : {}) } } });

test("codex manager: a lead's question is sent to the manager in one line", async () => {
  const s = await startedJob();
  boardWith(s, { managerAddress: "t2m", managerHarness: "codex" });
  const c = asWithSend(s, "t9l");
  assert.equal(await main(["ask", "001-export", "B or C?\nmore text", "--option", "B", "--json"], c), 0);
  const [send] = sends(c);
  assert.ok(send, "no hc send");
  assert.ok(send.args.includes("t2m"), send.args.join(" "));
  const text = send.args.at(-1) ?? "";
  assert.match(text, /^question q1 from 001-export: B or C\? – show it to the human in the chat/);
  assert.ok(!text.includes("more text"));
  assert.equal(sends(c).length, 1);
  const e = asWithSend(s, "t9l");
  assert.equal(await main(["ask", "001-export", "a\u001b[2Jb\rc\td", "--json"], e), 0);
  assert.match(sends(e)[0].args.at(-1) ?? "", /from 001-export: a\[2Jbc\td – /);
});

test("claude manager, no harness field, or the manager's own ask: nothing is sent", async () => {
  for (const fields of [{ managerAddress: "t2m", managerHarness: "claude" }, { managerAddress: "t2m" }]) {
    const s = await startedJob();
    boardWith(s, fields);
    const c = asWithSend(s, "t9l");
    assert.equal(await main(["ask", "001-export", "q?", "--json"], c), 0);
    assert.deepEqual(sends(c), []);
  }
  const s = await startedJob();
  boardWith(s, { managerAddress: "t2m", managerHarness: "codex" });
  const m = asWithSend(s, "t2m");
  assert.equal(await main(["ask", "-", "mine?", "--json"], m), 0);
  assert.equal(await main(["ask", "001-export", "also mine?", "--json"], m), 0);
  assert.deepEqual(sends(m), []);
});

test("codex manager not reachable: a warning, exit 0, the question stays", async () => {
  const s = await startedJob();
  boardWith(s, { managerAddress: "t2m", managerHarness: "codex" });
  const c = asWithSend(s, "t9l", { code: 1, stdout: "", stderr: "no such terminal" });
  assert.equal(await main(["ask", "001-export", "q?", "--json"], c), 0);
  assert.equal(s.board().questions.length, 1);
  assert.match(lastJson(c).warning, /the manager did not get q1/);
});
