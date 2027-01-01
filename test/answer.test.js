// factory answer: the human's answer to a q<n> question or to a decision the board waits for
// (factory band spec, A and B; AC2, AC4, AC5, 11a, 11b).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main, registry } from "../src/cli.js";
import "../src/commands/index.js";
import { writeFiles } from "./helpers/git-repo.js";
import { createNumbered } from "../src/files.js";
import { CONFIG, lastJson, sends, startedJob } from "./helpers/job-setup.js";

const ID = "001-export";
const LEAD = { address: "t9l", name: "lead-mr001", state: "live" };
const FIXTURE = fileURLToPath(new URL("./fixtures/fake-render.mjs", import.meta.url));
const RENDER = { render: `node '${FIXTURE}' "{html}" "{png}" {width} {height}` };
const ARTBOARDS = { "design/A.html": "<p>A</p>\n", "design/A.md": "# A\n\nViewport: 1280x800\n",
  "design/B.html": "<p>B</p>\n", "design/B.md": "# B\n\nViewport: 390x844\n" };

/** @typedef {Awaited<ReturnType<typeof startedJob>>} S */

/** The lead's context (terminal t9l, live as lead-mr001). @param {S} s */
const asLead = (s) => s.ctx({ env: { HC_TERMINAL_ID: "t9l" },
  responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [LEAD] }), stderr: "" } } } });

/** Runs a command as the manager (or with `c`). @param {S} s @param {string[]} args @param {ReturnType<S["ctx"]>} [c] */
async function run(s, args, c = s.ctx()) {
  const code = await main([...args, "--json"], c);
  return { code, c, data: lastJson(c) };
}

/** @param {S} s @param {(b: any) => void} fn */
function editBoard(s, fn) {
  const b = s.board();
  fn(b);
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
}

/** A job with q1 from its lead ("Ja or Nein?"). */
async function asked(options = ["--option", "Ja", "--option", "Nein"]) {
  const s = await startedJob();
  assert.equal((await run(s, ["ask", ID, "Ja or Nein?", ...options], asLead(s))).code, 0);
  return s;
}

// AC2, 11b

test("AC2 answer q1 stores the answer, sends it to the asker, delivered true", async () => {
  const s = await asked();
  const r = await run(s, ["answer", "q1", "ja"]);
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.deepEqual(r.data, { id: "q1", answer: "Ja", ran: null, managerTurn: false, delivered: true });
  const q = s.board().questions[0];
  assert.deepEqual([q.answer, q.answeredAt, q.delivered], ["Ja", "2026-12-10T12:00:00.000Z", true]);
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "answer to q1 from the human: Ja"]]);
});

test("AC2 answer is for the manager: from a lead's terminal exit 3 and nothing changes", async () => {
  const s = await asked();
  const before = JSON.stringify(s.board());
  const r = await run(s, ["answer", "q1", "Ja"], asLead(s));
  assert.equal(r.code, 3);
  assert.equal(JSON.stringify(s.board()), before);
  assert.deepEqual(sends(r.c), []);
});

test("AC2 a second answer is exit 3 (already answered) and sends nothing", async () => {
  const s = await asked();
  assert.equal((await run(s, ["answer", "q1", "Ja"])).code, 0);
  const r = await run(s, ["answer", "q1", "Nein"]);
  assert.equal(r.code, 3);
  assert.match(r.data.error, /already answered: q1/);
  assert.equal(s.board().questions[0].answer, "Ja");
  assert.deepEqual(sends(r.c), []);
});

test("answer: an unknown q<n> is exit 3; an answer that is no option exit 2 naming them; no answer exit 2", async () => {
  const s = await asked();
  assert.equal((await run(s, ["answer", "q9", "Ja"])).code, 3);
  const r = await run(s, ["answer", "q1", "Vielleicht"]);
  assert.equal(r.code, 2);
  assert.match(r.data.error, /Ja, Nein/);
  assert.equal((await run(s, ["answer", "q1"])).code, 2);
  assert.equal(s.board().questions[0].answer, null);
});

test("answer: a question without options takes any text, --note is added", async () => {
  const s = await asked([]);
  const r = await run(s, ["answer", "q1", "Nimm", "die", "rote", "--note", "und schnell"]);
  assert.equal(r.code, 0);
  assert.equal(s.board().questions[0].answer, "Nimm die rote – und schnell");
});

test("11b an undelivered answer stays with delivered false and a warning; --resend sends it again", async () => {
  const s = await asked();
  const blocked = s.ctx({ responses: { hc: { send: { code: 1, stdout: "", stderr: "is blocked (question)" } } } });
  const r = await run(s, ["answer", "q1", "Ja"], blocked);
  assert.equal(r.code, 0);
  assert.equal(r.data.delivered, false);
  assert.match(r.data.warning, /hc send lead-mr001/);
  assert.deepEqual([s.board().questions[0].answer, s.board().questions[0].delivered], ["Ja", false]);
  const again = await run(s, ["answer", "q1", "--resend"]);
  assert.equal(again.code, 0, again.c.errors.join("\n"));
  assert.equal(again.data.delivered, true);
  assert.equal(s.board().questions[0].delivered, true);
  assert.deepEqual(sends(again.c), [["send", "lead-mr001", "answer to q1 from the human: Ja"]]);
  // Delivered now: nothing to send again.
  assert.equal((await run(s, ["answer", "q1", "--resend"])).code, 3);
});

test("a q<n> of a merged or split job leaves the open and the undelivered lists; answer and --resend refuse it (exit 3)", async () => {
  const s = await asked();
  assert.equal((await run(s, ["ask", ID, "second?"], asLead(s))).code, 0);
  const blocked = s.ctx({ responses: { hc: { send: { code: 1, stdout: "", stderr: "is blocked (question)" } } } });
  assert.equal((await run(s, ["answer", "q1", "Ja"], blocked)).data.delivered, false);
  assert.deepEqual((await run(s, ["status"])).data.undelivered, ["q1"]);
  for (const stage of ["merged", "split"]) {
    editBoard(s, (b) => { b.jobs[0].stage = stage; });
    const open = await run(s, ["questions"]);
    assert.deepEqual(open.data.questions.map((/** @type {{id: string}} */ q) => q.id), [], stage);
    assert.deepEqual((await run(s, ["status"])).data.undelivered, [], stage);
    const again = await run(s, ["answer", "q1", "--resend"]);
    assert.equal(again.code, 3, stage);
    assert.match(again.data.error, new RegExp(`${ID} is ${stage}`));
    const late = await run(s, ["answer", "q2", "yes"]);
    assert.equal(late.code, 3, stage);
    assert.deepEqual([...sends(again.c), ...sends(late.c)], []);
  }
  assert.equal(s.board().questions[1].answer, null);
});

// 11a

test("11a managerTurn: true with the autopilot on, true for a - question, false for a lead question with auto off", async () => {
  const s = await asked();
  assert.equal(await main(["ask", "-", "Which one?", "--json"], s.ctx()), 0);
  const manager = await run(s, ["answer", "q2", "the", "red", "one"]);
  assert.deepEqual([manager.data.managerTurn, manager.data.delivered], [true, null]);
  assert.deepEqual(sends(manager.c), []);
  editBoard(s, (b) => { b.auto = { on: true, left: null }; });
  assert.equal((await run(s, ["answer", "q1", "Ja"])).data.managerTurn, true);
  const t = await asked();
  assert.equal((await run(t, ["answer", "q1", "Ja"])).data.managerTurn, false);
});

// AC4: a derived answer leaves the board as the manager's command does

/** Two repos with job 001 held for `why`, files in JOB first. @param {string} why @param {Record<string,string>} [files] @param {object} [opts] */
async function twins(why, files = {}, opts = {}) {
  const make = async () => {
    const s = await startedJob(opts);
    writeFiles(s.jobDir, files);
    if (/** @type {any} */ (opts).config?.design) assert.equal(await main(["design", "render", ID], s.ctx()), 0);
    assert.equal(await main(["hold", ID, ...why.split(" ")], s.ctx()), 0);
    return s;
  };
  return [await make(), await make()];
}

/** The board minus the herdr space (named after the repo path, so it differs between the twins). @param {S} s */
const boardOf = (s) => {
  const b = s.board();
  for (const j of b.jobs) {
    delete j.space;
    // A commit of the twin's own repo.
    if (j.lookedAt) j.lookedAt = "the tip";
  }
  return b;
};

test("AC4 answer 001-x:spec Approve leaves the board like factory approve; a second answer sends no second go", async () => {
  const [a, b] = await twins("spec check", { "spec.md": "# Spec\n" });
  const typed = await run(a, ["approve", ID]);
  const clicked = await run(b, ["answer", `${ID}:spec`, "Approve"]);
  assert.equal(clicked.code, 0, clicked.c.errors.join("\n"));
  assert.deepEqual(boardOf(b), boardOf(a));
  assert.deepEqual(sends(clicked.c), sends(typed.c));
  assert.deepEqual([clicked.data.answer, clicked.data.ran, clicked.data.managerTurn], ["Approve", `factory approve ${ID}`, false]);
  const second = await run(b, ["answer", `${ID}:spec`, "Approve"]);
  assert.equal(second.code, 3);
  assert.deepEqual(sends(second.c), []);
  assert.deepEqual(boardOf(b), boardOf(a));
});

test("a second answer that raced past the first check is refused inside the board lock (approve and rework never queue a moved job)", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "spec.md": "# Spec\n", "rework-1.md": "x\n" });
  assert.equal(await main(["hold", ID, "spec", "check"], s.ctx()), 0);
  assert.equal((await run(s, ["approve", ID])).code, 0);
  const before = JSON.stringify(s.board());
  /** @type {[string, string[]][]} */
  const calls = [["approve", [ID]], ["rework", [ID, join(s.jobDir, "rework-1.md")]]];
  for (const [name, positionals] of calls) {
    const c = s.ctx();
    await assert.rejects(/** @type {NonNullable<ReturnType<typeof registry.get>>} */ (registry.get(name)).run(c,
      { positionals, values: { expectWaiting: "spec check" }, json: true }),
      (/** @type {any} */ e) => e.code === 3 && /already answered/.test(e.message));
    assert.deepEqual(sends(c), []);
  }
  assert.equal(JSON.stringify(s.board()), before);
});

test("AC4 Rework --note writes JOB/rework-1.md and acts like factory rework <job> <file>; without a note exit 2", async () => {
  const [a, b] = await twins("spec check", { "spec.md": "# Spec\n" });
  assert.equal((await run(b, ["answer", `${ID}:spec`, "Rework"])).code, 2);
  assert.ok(!existsSync(join(b.jobDir, "rework-1.md")));
  writeFiles(a.jobDir, { "rework-1.md": "drop the CSV option\n" });
  const typed = await run(a, ["rework", ID, join(a.jobDir, "rework-1.md")]);
  const clicked = await run(b, ["answer", `${ID}:spec`, "rework", "--note", "drop the CSV option"]);
  assert.equal(clicked.code, 0, clicked.c.errors.join("\n"));
  assert.equal(readFileSync(join(b.jobDir, "rework-1.md"), "utf8"), "drop the CSV option\n");
  assert.deepEqual(boardOf(b), boardOf(a));
  assert.deepEqual(sends(clicked.c), sends(typed.c));
  assert.equal(clicked.data.ran, `factory rework ${ID} JOB/rework-1.md`);
});

test("AC4 the next rework note takes the next free n", async () => {
  const [, b] = await twins("escalate", { "rework-1.md": "old\n", "decision.md": "VERDICT: ESCALATE\n" });
  const r = await run(b, ["answer", `${ID}:escalate`, "Rework", "--note", "again"]);
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(readFileSync(join(b.jobDir, "rework-2.md"), "utf8"), "again\n");
  assert.equal(readFileSync(join(b.jobDir, "rework-1.md"), "utf8"), "old\n");
});

test("AC4 design B is factory approve --design B", async () => {
  const opts = { config: { ...CONFIG, design: RENDER } };
  const [a, b] = await twins("design check", ARTBOARDS, opts);
  const typed = await run(a, ["approve", ID, "--design", "B"]);
  assert.equal(typed.code, 0, typed.c.errors.join("\n"));
  const clicked = await run(b, ["answer", `${ID}:design`, "b"]);
  assert.equal(clicked.code, 0, clicked.c.errors.join("\n"));
  assert.deepEqual(boardOf(b), boardOf(a));
  assert.equal(b.board().jobs[0].designPick, "B");
  assert.deepEqual(sends(clicked.c), sends(typed.c));
  assert.equal(clicked.data.ran, `factory approve ${ID} --design B`);
});

test("AC4 design Rework B --note is factory rework <job> <file> --design B; Rework without an artboard exit 2", async () => {
  const opts = { config: { ...CONFIG, design: RENDER } };
  const [a, b] = await twins("design check", ARTBOARDS, opts);
  assert.equal((await run(b, ["answer", `${ID}:design`, "Rework", "--note", "x"])).code, 2);
  writeFiles(a.jobDir, { "rework-1.md": "bigger\n" });
  const typed = await run(a, ["rework", ID, join(a.jobDir, "rework-1.md"), "--design", "B"]);
  const clicked = await run(b, ["answer", `${ID}:design`, "Rework", "B", "--note", "bigger"]);
  assert.equal(clicked.code, 0, clicked.c.errors.join("\n"));
  assert.deepEqual(boardOf(b), boardOf(a));
  assert.deepEqual(sends(clicked.c), sends(typed.c));
});

test("11a design Change --note writes JOB/design/notes-1.md, the job stays in the design check without designPick, managerTurn true", async () => {
  const s = await startedJob({ config: { ...CONFIG, design: RENDER } });
  writeFiles(s.jobDir, ARTBOARDS);
  assert.equal(await main(["design", "render", ID], s.ctx()), 0);
  assert.equal(await main(["hold", ID, "design", "check"], s.ctx()), 0);
  const before = JSON.stringify(s.board());
  assert.equal((await run(s, ["answer", `${ID}:design`, "Change"])).code, 2);
  const r = await run(s, ["answer", `${ID}:design`, "Change", "--note", "B, aber größer"]);
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.equal(readFileSync(join(s.jobDir, "design/notes-1.md"), "utf8"), "B, aber größer\n");
  assert.equal(JSON.stringify(s.board()), before);
  const j = s.board().jobs[0];
  assert.deepEqual([j.stage, j.waitingFor, "designPick" in j], ["needs-human", "design check", false]);
  assert.equal(r.data.managerTurn, true);
  assert.deepEqual(sends(r.c), []);
  assert.equal((await run(s, ["answer", `${ID}:design`, "Change", "--note", "smaller"])).code, 0);
  assert.ok(existsSync(join(s.jobDir, "design/notes-2.md")));
});

test("AC4 manual check Approve and escalate Approve are factory approve", async () => {
  for (const [why, kind] of [["manual check", "manual"], ["escalate", "escalate"]]) {
    const [a, b] = await twins(why, { "decision.md": "VERDICT: APPROVE\n\n## Manual check\n1. look\n" });
    const typed = await run(a, ["approve", ID]);
    const clicked = await run(b, ["answer", `${ID}:${kind}`, "Approve"]);
    assert.equal(clicked.code, 0, clicked.c.errors.join("\n"));
    assert.deepEqual(boardOf(b), boardOf(a), why);
    assert.deepEqual(sends(clicked.c), sends(typed.c), why);
  }
});

test("answer: an option the question does not offer is exit 2; Approve with a note exit 2; a chat-only question exit 3", async () => {
  const s = await startedJob();
  assert.equal(await main(["hold", ID, "findings", "check"], s.ctx()), 0);
  const chat = await run(s, ["answer", `${ID}:findings`, "Approve"]);
  assert.equal(chat.code, 3);
  assert.match(chat.data.error, /chat/);
  const t = await startedJob();
  assert.equal(await main(["hold", ID, "escalate"], t.ctx()), 0);
  assert.equal((await run(t, ["answer", `${ID}:escalate`, "Change", "--note", "x"])).code, 2);
  assert.equal((await run(t, ["answer", `${ID}:escalate`, "Approve", "--note", "x"])).code, 2);
  assert.equal((await run(t, ["answer", `${ID}:spec`, "Approve"])).code, 3);
  assert.equal(t.board().jobs[0].waitingFor, "escalate");
});

// AC5

const SETUP = { version: 1, components: { ...CONFIG.components, web: { paths: ["web/**"], setup: "touch .prep-web", test: "true" } } };

test("AC5 setup:web Run runs the setup like prepare --component web and removes the entry", async () => {
  const s = await startedJob({ config: SETUP });
  editBoard(s, (b) => { b.pendingSetups = [{ component: "web", setup: "touch .prep-web", job: ID, reason: "new" }]; });
  const r = await run(s, ["answer", "setup:web", "Run"]);
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.ok(existsSync(join(s.repo, ".prep-web")));
  assert.deepEqual(s.board().pendingSetups, []);
  assert.equal(r.data.ran, "factory prepare --component web");
  assert.equal((await run(s, ["answer", "setup:web", "Run"])).code, 3);
});

test("AC5 setup:web Not now removes the entry without running it", async () => {
  const s = await startedJob({ config: SETUP });
  editBoard(s, (b) => { b.pendingSetups = [{ component: "web", setup: "touch .prep-web", job: ID, reason: "new" }]; });
  const r = await run(s, ["answer", "setup:web", "not", "now"]);
  assert.equal(r.code, 0, r.c.errors.join("\n"));
  assert.ok(!existsSync(join(s.repo, ".prep-web")));
  assert.deepEqual(s.board().pendingSetups, []);
  assert.equal(r.data.ran, null);
});

// Review fixes

test("review: createNumbered never replaces an entry: two at once get 1 and 2, an existing symlink is skipped", async () => {
  const s = await startedJob();
  const dir = join(s.jobDir, "notes");
  const [a, b] = await Promise.all([createNumbered(dir, "rework-", "a\n"), createNumbered(dir, "rework-", "b\n")]);
  assert.deepEqual([a, b].map((p) => p.split("/").pop()).sort(), ["rework-1.md", "rework-2.md"]);
  assert.deepEqual([readFileSync(a, "utf8"), readFileSync(b, "utf8")], ["a\n", "b\n"]);
  const { symlinkSync } = await import("node:fs");
  symlinkSync(join(s.repo, "elsewhere.md"), join(dir, "rework-3.md"));
  const c = await createNumbered(dir, "rework-", "c\n");
  assert.equal(c.split("/").pop(), "rework-4.md");
  assert.ok(!existsSync(join(s.repo, "elsewhere.md")));
});

test("review: two design Changes at once write notes-1.md and notes-2.md, neither replaces the other", async () => {
  const s = await startedJob({ config: { ...CONFIG, design: RENDER } });
  writeFiles(s.jobDir, ARTBOARDS);
  assert.equal(await main(["design", "render", ID], s.ctx()), 0);
  assert.equal(await main(["hold", ID, "design", "check"], s.ctx()), 0);
  const [a, b] = await Promise.all([run(s, ["answer", `${ID}:design`, "Change", "--note", "bigger"]),
    run(s, ["answer", `${ID}:design`, "Change", "--note", "smaller"])]);
  assert.deepEqual([a.code, b.code], [0, 0]);
  const notes = readdirSync(join(s.jobDir, "design")).filter((f) => f.startsWith("notes-")).sort();
  assert.deepEqual(notes, ["notes-1.md", "notes-2.md"]);
  assert.deepEqual(notes.map((f) => readFileSync(join(s.jobDir, "design", f), "utf8")).sort(), ["bigger\n", "smaller\n"]);
});

test("review: two Reworks at once: the lead's rework file stays as the winner wrote it, the loser's own file is removed", async () => {
  const s = await startedJob();
  writeFiles(s.jobDir, { "spec.md": "# Spec\n" });
  assert.equal(await main(["hold", ID, "spec", "check"], s.ctx()), 0);
  const notes = ["first note", "second note"];
  const rs = await Promise.all(notes.map((n) => run(s, ["answer", `${ID}:spec`, "Rework", "--note", n])));
  const won = rs.findIndex((r) => r.code === 0);
  assert.ok(won >= 0);
  assert.equal(rs[1 - won].code, 3);
  const go = sends(rs[won].c).find((x) => x[2].startsWith("go – apply "));
  assert.ok(go, JSON.stringify(sends(rs[won].c)));
  const file = go[2].slice("go – apply JOB/".length);
  assert.equal(readFileSync(join(s.jobDir, file), "utf8"), `${notes[won]}\n`);
  assert.deepEqual(readdirSync(s.jobDir).filter((f) => f.startsWith("rework-")), [file]);
});

test("review: expectWaiting is checked before approve and rework pick their branch (a job that moved to the design check)", async () => {
  const s = await startedJob({ config: { ...CONFIG, design: RENDER } });
  writeFiles(s.jobDir, { ...ARTBOARDS, "rework-1.md": "x\n" });
  assert.equal(await main(["design", "render", ID], s.ctx()), 0);
  assert.equal(await main(["hold", ID, "design", "check"], s.ctx()), 0);
  const before = JSON.stringify(s.board());
  /** @type {[string, string[]][]} */
  const calls = [["approve", [ID]], ["rework", [ID, join(s.jobDir, "rework-1.md")]]];
  for (const [name, positionals] of calls) {
    const c = s.ctx();
    await assert.rejects(/** @type {NonNullable<ReturnType<typeof registry.get>>} */ (registry.get(name)).run(c,
      { positionals, values: { design: "B", expectWaiting: "escalate" }, json: true }),
      (/** @type {any} */ e) => e.code === 3 && /already answered/.test(e.message), name);
    assert.deepEqual(sends(c), []);
  }
  assert.equal(JSON.stringify(s.board()), before);
  assert.ok(!existsSync(join(s.jobDir, "design/chosen.md")));
});

test("answer: Other with a note answers a question with options in free text, sent to the asker", async () => {
  const s = await asked();
  const r = await run(s, ["answer", "q1", "other", "--note", "erst nächste Woche"]);
  assert.equal(r.code, 0);
  assert.equal(s.board().questions[0].answer, "Other – erst nächste Woche");
  assert.deepEqual(sends(r.c), [["send", "lead-mr001", "answer to q1 from the human: Other – erst nächste Woche"]]);
});

test("answer: Other without a note is exit 2 and stores nothing", async () => {
  const s = await asked();
  const r = await run(s, ["answer", "q1", "Other"]);
  assert.equal(r.code, 2);
  assert.match(r.data.error, /Other needs a note/);
  assert.equal(s.board().questions[0].answer, null);
});
