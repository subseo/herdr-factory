import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { withLock } from "../src/lock.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, writeFiles, git } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";

const BACKLOG = "# Backlog\n\n- [ ] Export – CSV\n\n## Triage\n\n- [?] later\n";

/** @param {string} [backlog] */
async function setup(backlog = BACKLOG) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify({ version: 1, components: {} }), "factory/backlog.md": backlog });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {string[]} args */
  const run = async (...args) => { const c = fakeCtx({ cwd: repo, home }); const code = await main([...args, "--json"], c); return { code, data: lastJson(c), c }; };
  const backlogText = () => readFileSync(join(repo, "factory/backlog.md"), "utf8");
  const doc = (/** @type {string} */ id) => readFileSync(join(repo, `factory/capabilities/${id}.md`), "utf8");
  return { repo, run, backlogText, doc };
}

/** @param {[string, string, string?][]} features title, line, after */
const docText = (features, status = "proposed") => `# X\n\nStatus: ${status}\nOrigin: /factory capability\n\n## Goal\ng\n\n## Features\n${
  features.map(([t, l, a], i) => `### ${t}${i === features.length - 1 ? " (last)" : ""}\n${l ? `Line: ${l}\n` : ""}${a ? `After: ${a}\n` : ""}`).join("")}\n## Out of scope\n`;
const ABC = /** @type {[string, string, string?][]} */ ([["A", "line a"], ["B", "line b", "A"], ["C", "line c", "A & B"]]);

test("new writes a proposed skeleton; the same title gets -2", async () => {
  const { run, doc } = await setup();
  const r = await run("capability", "new", "Auth and login");
  assert.equal(r.code, 0);
  assert.equal(r.data.id, "cap-auth-and-login");
  assert.match(r.data.path, /factory\/capabilities\/cap-auth-and-login\.md$/);
  assert.match(doc("cap-auth-and-login"), /^# Auth and login\n\nStatus: proposed\nOrigin: \/factory capability\n/);
  assert.equal((await run("capability", "new", "Auth and login")).data.id, "cap-auth-and-login-2");
});

test("add inserts one [~] line per feature after the last open line, before Triage", async () => {
  const { repo, run, backlogText } = await setup();
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText(ABC) });
  const r = await run("capability", "add", "cap-x");
  assert.equal(r.code, 0);
  assert.equal(backlogText(), "# Backlog\n\n- [ ] Export – CSV\n- [~] A – line a (cap: cap-x)\n- [~] B – line b (cap: cap-x, after: A)\n- [~] C – line c (cap: cap-x, after: A & B)\n\n## Triage\n\n- [?] later\n");
  assert.equal(r.data.lines.length, 3);
});

/** @param {string} name @param {string} text @param {RegExp} message */
const refuses = (name, text, message) => test(`add refuses: ${name}`, async () => {
  const { repo, run, backlogText } = await setup();
  writeFiles(repo, { "factory/capabilities/cap-x.md": text });
  const r = await run("capability", "add", "cap-x");
  assert.equal(r.code, 3);
  assert.match(r.data.error, message);
  assert.equal(backlogText(), BACKLOG);
});
refuses("1 feature", docText([["A", "a"]]), /- 1 features in ## Features: a capability has 2–6 features$/);
refuses("7 features", docText("ABCDEFG".split("").map((t) => [t, "x"])), /- 7 features in ## Features: a capability has 2–6 features/);
refuses("6-word title", docText([["A", "a"], ["one two three four five six", "b", "A"]]), /feature "one two three four five six": the title has 6 words, use 1–5/);
refuses("duplicate title", docText([["A", "a"], ["export", "b", "A"]]), /feature "export": a backlog line has this title already/);
refuses("unknown After", docText([["A", "a", "Nope"], ["B", "b", "A"]]), /feature "A": After "Nope" matches no feature of this capability and no backlog line/);
refuses("cycle", docText([["A", "a", "B"], ["B", "b", "A"], ["C", "c", "A & B"]]), /cycle in After: A → B → A/);
refuses("missing Line", docText([["A", ""], ["B", "b", "A"]]), /feature "A": no "Line: <one sentence>" under its heading/);
refuses("title with an en dash", docText([["A – x", "a"], ["B", "b", "A – x"]]), /feature "A – x": the title must not contain " – "/);
refuses("title with parentheses", docText([["A (x)", "a"], ["B", "b", "A (x)"]]), /feature "A \(x\)": the title must not contain "\(", "\)"/);
test("add refuses an After that names a backlog line with parentheses: the tag bracket could not be read back", async () => {
  const backlog = "# Backlog\n\n- [ ] Export (CSV) – rows\n";
  const { repo, run, backlogText } = await setup(backlog);
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText([["A", "a", "Export (CSV)"], ["B", "b", "A"]]) });
  const r = await run("capability", "add", "cap-x");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /feature "A": After "Export \(CSV\)" names a title with "\(", "\)": rename that backlog line first/);
  assert.equal(backlogText(), backlog);
});
refuses("last not after all", docText([["A", "a"], ["B", "b", "A"], ["C", "c", "A"]]), /last feature "C" must come after "B" \(After: …\)/);

test("add lists every problem", async () => {
  const { repo, run } = await setup();
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText([["A", "a", "Nope"]]) });
  const r = await run("capability", "add", "cap-x");
  assert.match(r.data.error, /2–6 features/);
  assert.match(r.data.error, /Nope/);
});

test("rework replaces the [~] lines in place and keeps [x] lines byte for byte", async () => {
  const bl = "# Backlog\n\n- [ ] Other\n- [x] A – line a (cap: cap-x) → 004-a\n- [~] B – line b (cap: cap-x, after: A)\n- [~] C – line c (cap: cap-x, after: A & B)\n- [ ] Tail\n\n## Triage\n";
  const { repo, run, backlogText } = await setup(bl);
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText([["A", "line a"], ["B2", "line b2", "A"], ["C", "line c", "A & B2"]]) });
  const r = await run("capability", "add", "cap-x");
  assert.equal(r.code, 0);
  assert.equal(backlogText(), "# Backlog\n\n- [ ] Other\n- [x] A – line a (cap: cap-x) → 004-a\n- [~] B2 – line b2 (cap: cap-x, after: A)\n- [~] C – line c (cap: cap-x, after: A & B2)\n- [ ] Tail\n\n## Triage\n");
});

test("rework errors when a started feature is missing from the document", async () => {
  const bl = "- [x] A – line a (cap: cap-x) → 004-a\n- [~] B – b (cap: cap-x, after: A)\n\n## Triage\n";
  const { repo, run, backlogText } = await setup(bl);
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText([["B", "b"], ["C", "c", "B"]]) });
  const r = await run("capability", "add", "cap-x");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /started feature "A" is missing/);
  assert.equal(backlogText(), bl);
});

test("split origin: the lines go directly after the split line", async () => {
  const bl = "- [ ] First\n- [-] Big – x (split into cap-x)\n- [ ] Last\n\n## Triage\n";
  const { repo, run, backlogText } = await setup(bl);
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText([["A", "a"], ["B", "b", "A"]]) });
  assert.equal((await run("capability", "add", "cap-x")).code, 0);
  assert.equal(backlogText(), "- [ ] First\n- [-] Big – x (split into cap-x)\n- [~] A – a (cap: cap-x)\n- [~] B – b (cap: cap-x, after: A)\n- [ ] Last\n\n## Triage\n");
});

/** Repo with a committed document. */
/** A file outside the repo holding a fake key. */
function secretFile() {
  const path = join(mkdtempSync(join(tmpdir(), "fx-out-")), "id_key");
  writeFileSync(path, "PRIVATE KEY\n");
  return path;
}
const NOT_PLAIN = (/** @type {string} */ name) => `${name} is not a plain file (a symlink, hard link, folder or FIFO): make it a plain file in REPO, then run the command again`;

test("add refuses a symlinked backlog or document: exit 3, the link stays, nothing written", async () => {
  const { repo, run } = await setup();
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText(ABC) });
  rmSync(join(repo, "factory/backlog.md"));
  symlinkSync(secretFile(), join(repo, "factory/backlog.md"));
  const r = await run("capability", "add", "cap-x");
  assert.equal(r.code, 3);
  assert.equal(r.data.error, NOT_PLAIN("factory/backlog.md"));
  assert.ok(lstatSync(join(repo, "factory/backlog.md")).isSymbolicLink());

  const t = await setup();
  mkdirSync(join(t.repo, "factory/capabilities"));
  symlinkSync(secretFile(), join(t.repo, "factory/capabilities/cap-y.md"));
  const rt = await t.run("capability", "add", "cap-y");
  assert.equal(rt.code, 3);
  assert.equal(rt.data.error, NOT_PLAIN("factory/capabilities/cap-y.md"));
  assert.equal(t.backlogText(), BACKLOG);
});

async function approvable() {
  const s = await setup("- [~] A – a (cap: cap-x)\n- [~] B – b (cap: cap-y)\n\n## Triage\n");
  writeFiles(s.repo, { "factory/capabilities/cap-x.md": docText(ABC) });
  git(s.repo, "add", "-A");
  git(s.repo, "commit", "-q", "-m", "doc");
  return s;
}

test("approve flips cap-x only, sets Status and commits just the two files", async () => {
  const { repo, run, backlogText, doc } = await approvable();
  writeFiles(repo, { "other.txt": "o" });
  git(repo, "add", "other.txt");
  const before = git(repo, "rev-list", "--count", "HEAD");
  const r = await run("capability", "approve", "cap-x");
  assert.equal(r.code, 0);
  assert.equal(backlogText(), "- [ ] A – a (cap: cap-x)\n- [~] B – b (cap: cap-y)\n\n## Triage\n");
  assert.match(doc("cap-x"), /^Status: approved$/m);
  assert.equal(git(repo, "rev-list", "--count", "HEAD"), String(Number(before) + 1));
  assert.deepEqual(git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["factory/backlog.md", "factory/capabilities/cap-x.md"]);
  assert.equal(git(repo, "diff", "--cached", "--name-only"), "other.txt");
  assert.equal(r.data.sha, git(repo, "rev-parse", "HEAD"));
});

test("approve refuses a hard-linked document: exit 3, no commit, the backlog unchanged", async () => {
  const { repo, run, backlogText } = await approvable();
  const before = git(repo, "rev-parse", "HEAD");
  const text = backlogText();
  rmSync(join(repo, "factory/capabilities/cap-x.md"));
  linkSync(secretFile(), join(repo, "factory/capabilities/cap-x.md"));
  const r = await run("capability", "approve", "cap-x");
  assert.equal(r.code, 3);
  assert.equal(r.data.error, NOT_PLAIN("factory/capabilities/cap-x.md"));
  assert.equal(git(repo, "rev-parse", "HEAD"), before);
  assert.equal(backlogText(), text);
});

test("approve refuses off main and without waiting lines", async () => {
  const { repo, run } = await approvable();
  git(repo, "checkout", "-q", "-b", "side");
  assert.equal((await run("capability", "approve", "cap-x")).code, 3);
  git(repo, "checkout", "-q", "main");
  const r = await run("capability", "approve", "cap-z");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /cap-z has nothing waiting for the check/);
});

test("list counts total, merged, started, waiting, dropped", async () => {
  const bl = "- [x] A – a (cap: cap-x) → 004-a\n- [~] B – b (cap: cap-x, after: A)\n- [~] C – c (cap: cap-x, after: B)\n\n## Triage\n";
  const { repo, run } = await setup(bl);
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText(ABC), "factory/history/004-a/spec.md": "s" });
  const r = await run("capability", "list");
  assert.equal(r.code, 0);
  assert.deepEqual(r.data.capabilities, [{ id: "cap-x", title: "X", status: "proposed", total: 3, merged: 1, started: 1, waiting: 2, dropped: 0, done: false }]);
});

test("add works for a backlog without ## Triage", async () => {
  const { repo, run, backlogText } = await setup("# Backlog\n\n- [ ] Export – CSV\n");
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText([["A", "a"], ["B", "b", "A"]]) });
  assert.equal((await run("capability", "add", "cap-x")).code, 0);
  assert.equal(backlogText(), "# Backlog\n\n- [ ] Export – CSV\n- [~] A – a (cap: cap-x)\n- [~] B – b (cap: cap-x, after: A)\n");
});

test("rework sets Status back to proposed", async () => {
  const { repo, run, doc } = await setup("- [~] A – a (cap: cap-x)\n- [~] B – b (cap: cap-x, after: A)\n\n## Triage\n");
  writeFiles(repo, { "factory/capabilities/cap-x.md": docText([["A", "a"], ["B", "b2", "A"]], "approved") });
  assert.equal((await run("capability", "add", "cap-x")).code, 0);
  assert.match(doc("cap-x"), /^Status: proposed$/m);
});

test("approve puts backlog and document back when the commit fails", async () => {
  const { repo, run, backlogText, doc } = await approvable();
  const before = { b: backlogText(), d: doc("cap-x") };
  writeFiles(repo, { ".git/hooks/pre-commit": "#!/bin/sh\nexit 1\n" });
  chmodSync(join(repo, ".git/hooks/pre-commit"), 0o755);
  const r = await run("capability", "approve", "cap-x");
  assert.notEqual(r.code, 0);
  assert.equal(backlogText(), before.b);
  assert.equal(doc("cap-x"), before.d);
  assert.equal(git(repo, "status", "--porcelain"), "");
});

// --- split ---
import { existsSync } from "node:fs";
import { CONFIG, startedJob } from "./helpers/job-setup.js";

/** A started job 001-export with its backlog line, and a second open line. */
async function splitSetup() {
  const s = await startedJob({ live: [{ address: "t40", name: "lead-001", state: "live", status: "idle" }], config: { ...CONFIG, maxParallel: 1 }, files: { "factory/backlog.md": "# Backlog\n\n- [x] export → 001-export\n- [ ] other – o\n" } });
  const run = async (/** @type {string[]} */ ...args) => { const c = s.ctx(); const code = await main([...args, "--json"], c); return { code, data: lastJson(c), c }; };
  const backlog = () => readFileSync(join(s.repo, "factory/backlog.md"), "utf8");
  return { ...s, run, backlog };
}

test("split ends the job, writes a capability and rewrites the backlog line", async () => {
  const s = await splitSetup();
  const r = await s.run("split", "001-export");
  assert.equal(r.code, 0);
  assert.equal(r.data.id, "001-export");
  assert.equal(r.data.capability, "cap-export");
  assert.equal(s.board().jobs[0].stage, "split");
  assert.deepEqual([s.board().queue, s.board().mergeQueue], [[], []]);
  assert.match(readFileSync(join(s.repo, "factory/capabilities/cap-export.md"), "utf8"), /^# export\n\nStatus: proposed\nOrigin: split of 001-export\n/);
  assert.match(s.backlog(), /- \[-\] export \(split into cap-export\)\n/);
  assert.ok(r.c.calls.some((c) => c.cmd === "hc" && c.args.join(" ") === "kill lead-001"));
  assert.equal(existsSync(s.jobWt), false);
});

test("split keeps the tag bracket and uses the title before the en dash", async () => {
  const s = await startedJob({ files: { "factory/backlog.md": "# Backlog\n\n- [x] Export – CSV (cap: cap-a, after: B) → 001-export\n" } });
  const c = s.ctx();
  assert.equal(await main(["split", "001-export", "--json"], c), 0);
  assert.equal(lastJson(c).capability, "cap-export");
  assert.equal(readFileSync(join(s.repo, "factory/backlog.md"), "utf8"), "# Backlog\n\n- [-] Export – CSV (cap: cap-a, after: B) (split into cap-export)\n");
});

test("split refuses a symlinked backlog before it changes anything", async () => {
  const s = await splitSetup();
  rmSync(join(s.repo, "factory/backlog.md"));
  symlinkSync(secretFile(), join(s.repo, "factory/backlog.md"));
  const r = await s.run("split", "001-export");
  assert.equal(r.code, 3);
  assert.equal(r.data.error, NOT_PLAIN("factory/backlog.md"));
  assert.notEqual(s.board().jobs[0].stage, "split");
  assert.ok(lstatSync(join(s.repo, "factory/backlog.md")).isSymbolicLink());
  assert.ok(!r.c.calls.some((c) => c.cmd === "hc" && c.args[0] === "kill"));
  assert.ok(!existsSync(join(s.repo, "factory/capabilities/cap-export.md")));
});

test("split of a merged job exits 3, of an unknown id exits 2", async () => {
  const s = await splitSetup();
  const b = s.board(); b.jobs[0].stage = "merged";
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
  assert.equal((await s.run("split", "001-export")).code, 3);
  assert.equal((await s.run("split", "009-x")).code, 2);
});

test("a split job holds no slot: next starts the next line", async () => {
  const s = await splitSetup();
  await s.run("auto", "on");
  assert.equal((await s.run("next", "--auto")).data.started, false); // the slot is taken before the split
  await s.run("split", "001-export");
  const r = await s.run("next", "--auto");
  assert.equal(r.code, 0);
  assert.equal(r.data.id, "002-other");
});

test("AC7 capability add waits for another command that changes the backlog, and keeps its change", async () => {
  const s = await setup("# Backlog\n\n- [ ] Mine\n");
  writeFiles(s.repo, { "factory/capabilities/cap-x.md": docText(ABC) });
  const path = join(s.repo, "factory/backlog.md");
  /** @type {Promise<{code: number}>|undefined} */
  let adding;
  await withLock(`${path}.lock`, async () => {
    adding = s.run("capability", "add", "cap-x");
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(s.backlogText(), /\[~\]/, "it has written nothing yet");
    writeFileSync(path, readFileSync(path, "utf8").replace("- [ ] Mine", "- [x] Mine → 009-mine"));
  }, "busy");
  assert.equal((await adding)?.code, 0);
  const text = readFileSync(path, "utf8");
  assert.match(text, /^- \[x\] Mine → 009-mine$/m);
  assert.match(text, /^- \[~\] .*cap: cap-x/m);
});
