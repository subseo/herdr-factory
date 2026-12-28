// The design check: job new --design, hold … design check, approve/rework --design, and go's refusal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, startedJob } from "./helpers/job-setup.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-render.mjs", import.meta.url));
const RENDER = { render: `node '${FIXTURE}' "{html}" "{png}" {width} {height}` };
const ID = "001-export";
const A = { "design/A.html": "<p>A</p>\n", "design/A.md": "# A · Big digits\n\nViewport: 1280x800\n" };
const B = { "design/B.html": "<p>B</p>\n", "design/B.md": "# B · Small\n\nViewport: 390x844\n" };
const NOTE = "factory/jobs/001-export/rework-1.md";

/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const sends = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args);
/** @param {{errors: string[]}} c */
const errorOf = (c) => c.errors.join("").trim();

/** A folder entry without following it: a link's target, "dir", "fifo" or the file's bytes. @param {string} path */
function entry(path) {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return `link -> ${readlinkSync(path)}`;
  if (st.isDirectory()) return "dir";
  if (st.isFIFO()) return "fifo";
  return readFileSync(path, "utf8");
}

/** Every entry in a folder (null without the folder). @param {string} dir */
const snapshot = (dir) => existsSync(dir)
  ? Object.fromEntries(readdirSync(dir).sort().map((f) => [f, entry(join(dir, f))])) : null;

/**
 * Job 001-export with design.render set and the given files in JOB/; rendered when `render`,
 * then held in `hold` (null: not held).
 * @param {{files?: Record<string,string>, render?: boolean, hold?: string|null}} [opts]
 */
async function job({ files = { ...A, ...B }, render = true, hold = "design check" } = {}) {
  const s = await startedJob({ config: { ...CONFIG, design: RENDER } });
  writeFiles(s.jobDir, files);
  if (render) assert.equal(await main(["design", "render", ID], s.ctx()), 0);
  if (hold) assert.equal(await main(["hold", ID, ...hold.split(" ")], s.ctx()), 0);
  const dir = join(s.jobDir, "design");
  const boardText = () => readFileSync(join(s.repo, "factory/board.json"), "utf8");
  /** @param {string[]} args */
  const run = async (...args) => { const c = s.ctx(); const code = await main(args, c); return { c, code }; };
  /** Runs a command that must refuse with `code` and change nothing. @param {number} code @param {string[]} args */
  const refused = async (code, ...args) => {
    const before = [boardText(), snapshot(dir)];
    const r = await run(...args);
    assert.equal(r.code, code, errorOf(r.c));
    assert.deepEqual([boardText(), snapshot(dir)], before);
    assert.deepEqual(sends(r.c), []);
    return errorOf(r.c);
  };
  return { ...s, dir, run, refused, read: (/** @type {string} */ f) => readFileSync(join(dir, f)) };
}

// AC1

/** A repo with an empty board. */
async function empty() {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify({ version: 1 }) });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  return { ctx: () => fakeCtx({ cwd: repo, home }), board };
}

test("AC1 job new --design stores design: true and says (design check)", async () => {
  const s = await empty();
  const c = s.ctx();
  assert.equal(await main(["job", "new", "--design", "Nicer clocks"], c), 0);
  assert.equal(c.output.at(-1), "queued 001-nicer-clocks (design check)");
  assert.equal(s.board().jobs[0].design, true);
  const j = s.ctx();
  assert.equal(await main(["job", "new", "--design", "Other", "--json"], j), 0);
  assert.deepEqual(lastJson(j), { id: "002-other", preset: null, specCheck: false, design: true, review: null });
});

test("AC1 job new without --design has no design key, --json says design: false", async () => {
  const s = await empty();
  const c = s.ctx();
  assert.equal(await main(["job", "new", "Nicer clocks", "--json"], c), 0);
  assert.equal(lastJson(c).design, false);
  assert.ok(!("design" in s.board().jobs[0]));
});

test("AC1 job new --design --spec-check stores both, the text says (design check)", async () => {
  const s = await empty();
  const c = s.ctx();
  assert.equal(await main(["job", "new", "--design", "--spec-check", "X"], c), 0);
  assert.equal(c.output.at(-1), "queued 001-x (design check)");
  assert.deepEqual([s.board().jobs[0].design, s.board().jobs[0].specCheck], [true, true]);
});

// AC2

/** Sets fields of job 001-export on the board. @param {{repo: string, board: () => any}} s @param {object} fields */
function setJob(s, fields) {
  const b = s.board();
  Object.assign(b.jobs[0], fields);
  writeFiles(s.repo, { "factory/board.json": JSON.stringify(b) });
}

const NOT_PICKED = `${ID} is a design job: the human has not picked an artboard yet`;

test("AC2 go refuses a design job without chosen.md and changes nothing", async () => {
  const s = await job({ files: {}, render: false, hold: null });
  setJob(s, { design: true });
  assert.equal(await s.refused(3, "go", ID, "--self"), NOT_PICKED);
  assert.equal(await s.refused(3, "go", ID), NOT_PICKED);
});

test("AC2 go refuses a design job held in the design check with the design message", async () => {
  const s = await job({ files: {}, render: false });
  assert.equal(await s.refused(3, "go", ID, "--self"), NOT_PICKED);
});

test("AC2 the design check comes after the inactive-stage check and before the merge queue check", async () => {
  const s = await job({ files: {}, render: false, hold: null });
  setJob(s, { design: true, stage: "merging" });
  assert.equal(await s.refused(3, "go", ID, "--self"), NOT_PICKED);
  setJob(s, { design: true, stage: "merged" });
  assert.equal(await s.refused(3, "go", ID, "--self"), `${ID} is merged: nothing to start`);
});

test("AC2 go passes for a job without design as before", async () => {
  const plain = await job({ files: {}, render: false, hold: null });
  assert.equal((await plain.run("go", ID, "--self")).code, 0);
  assert.equal(plain.board().jobs[0].stage, "plan");
});

// AC6

test("AC6 hold … design check sets design: true, other reasons leave design alone", async () => {
  const s = await job({ files: {}, render: false, hold: null });
  assert.equal((await s.run("hold", ID, "design", "check")).code, 0);
  const j = s.board().jobs[0];
  assert.deepEqual([j.stage, j.waitingFor, j.design], ["needs-human", "design check", true]);
  const other = await job({ files: {}, render: false, hold: null });
  assert.equal((await other.run("hold", ID, "spec", "check")).code, 0);
  assert.ok(!("design" in other.board().jobs[0]));
});

// AC7

test("AC7 approve in the design check without --design names the artboards and changes nothing", async () => {
  const s = await job();
  const msg = await s.refused(3, "approve", ID);
  assert.equal(msg, `${ID} waits for the design check: pick one: factory approve ${ID} --design <A|B> (none only on the human's explicit word)`);
});

test("AC7 approve in the design check without artboards says the designer has not drawn any", async () => {
  const s = await job({ files: {}, render: false });
  const msg = await s.refused(3, "approve", ID);
  assert.equal(msg, `${ID} waits for the design check and JOB/design/ has no artboards yet: run the designer first `
    + `(factory approve ${ID} --design none only on the human's explicit word)`);
});

// AC8

const AGAIN = (/** @type {string} */ v) => `${ID}: ${v} has no current render: render ${v} again: factory design render ${ID}`;

test("AC8 a pick whose HTML changed after its render is refused", async () => {
  const s = await job();
  writeFiles(s.jobDir, { "design/B.html": "<p>B, bigger</p>\n" });
  assert.equal(await s.refused(3, "approve", ID, "--design", "B"), AGAIN("B"));
  assert.ok(!existsSync(join(s.dir, "chosen.md")));
});

test("AC8 a pick never rendered or with a failed render is refused", async () => {
  const s = await job({ render: false });
  assert.equal(await s.refused(3, "approve", ID, "--design", "B"), AGAIN("B"));
  const failed = await job({ render: false, files: { ...A, ...B, "design/B.html": "<p>FAIL</p>\n" } });
  assert.equal((await failed.run("design", "render", ID)).code, 3);
  assert.equal(JSON.parse(failed.read("render.json").toString()).artboards.B.ok, false);
  assert.equal(await failed.refused(3, "approve", ID, "--design", "B"), AGAIN("B"));
});

test("AC8 a pick whose PNG is gone is refused", async () => {
  const s = await job();
  rmSync(join(s.dir, "B.png"));
  assert.equal(await s.refused(3, "approve", ID, "--design", "B"), AGAIN("B"));
});

test("AC8 an unknown letter names the artboards, a lowercase value is a usage error", async () => {
  const s = await job();
  assert.equal(await s.refused(3, "approve", ID, "--design", "C"),
    `${ID} has no artboard C: pick one: factory approve ${ID} --design <A|B>`);
  assert.equal(await s.refused(2, "approve", ID, "--design", "b"), "--design takes an artboard letter (A, B, …) or none");
  assert.equal(await s.refused(2, "approve", ID, "--design", ""), "--design takes an artboard letter (A, B, …) or none");
  writeFiles(s.jobDir, { [NOTE.replace("factory/jobs/001-export/", "")]: "- bigger\n" });
  assert.equal(await s.refused(3, "rework", ID, join(s.repo, NOTE), "--design", "C"),
    `${ID} has no artboard C: pick one: factory rework ${ID} ${join(s.repo, NOTE)} --design <A|B>`);
});

// AC9

test("AC9 approve --design B copies B to chosen.*, sets stage spec and sends the design go", async () => {
  const s = await job();
  const { c, code } = await s.run("approve", ID, "--design", "B");
  assert.equal(code, 0, errorOf(c));
  assert.equal(c.output.at(-1), `${ID}: go – design B`);
  assert.deepEqual(s.read("chosen.png"), s.read("B.png"));
  assert.deepEqual(s.read("chosen.html"), s.read("B.html"));
  assert.equal(s.read("chosen.md").toString(), "Picked: B\n\n# B · Small\n\nViewport: 390x844\n");
  const j = s.board().jobs[0];
  assert.deepEqual([j.stage, j.waitingFor], ["spec", null]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go – design JOB/design/chosen.md"]]);
});

test("AC9 --json says go and the design", async () => {
  const s = await job();
  const { c } = await s.run("approve", ID, "--design", "A", "--json");
  assert.deepEqual(lastJson(c), { go: true, design: "A", merging: null });
});

test("AC9 a second pick replaces all three chosen files", async () => {
  const s = await job();
  assert.equal((await s.run("approve", ID, "--design", "A")).code, 0);
  assert.equal((await s.run("hold", ID, "design", "check")).code, 0);
  assert.equal((await s.run("approve", ID, "--design", "B")).code, 0);
  assert.deepEqual([s.read("chosen.html"), s.read("chosen.png")], [s.read("B.html"), s.read("B.png")]);
  assert.match(s.read("chosen.md").toString(), /^Picked: B\n\n# B ·/);
});

test("AC9 a pending report is cleared by the pick", async () => {
  const s = await job();
  writeFiles(s.jobDir, { "status/lead.json": JSON.stringify({ pendingReport: { text: "x", to: null, since: "", tries: 1, error: "" } }) });
  assert.equal((await s.run("approve", ID, "--design", "B")).code, 0);
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8")).pendingReport, null);
});

// AC10

test("AC10 rework in the design check without --design changes nothing", async () => {
  const s = await job();
  writeFiles(s.repo, { [NOTE]: "- bigger digits\n" });
  const msg = await s.refused(3, "rework", ID, NOTE);
  assert.equal(msg, `${ID} waits for the design check: pick with factory rework ${ID} <file> --design <A|B|none>; `
    + "a change request goes to the designer as JOB/design/notes-<n>.md");
});

test("AC10 rework --design B picks B and sends the design go with the note", async () => {
  const s = await job();
  writeFiles(s.repo, { [NOTE]: "- bigger digits\n" });
  const { c, code } = await s.run("rework", ID, NOTE, "--design", "B", "--json");
  assert.equal(code, 0, errorOf(c));
  assert.deepEqual(lastJson(c), { go: true, design: "B", file: "JOB/rework-1.md", merging: null });
  assert.equal(s.board().jobs[0].stage, "spec");
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go – design JOB/design/chosen.md, apply JOB/rework-1.md"]]);
  assert.match(s.read("chosen.md").toString(), /^Picked: B\n/);
  const t = await job();
  writeFiles(t.repo, { [NOTE]: "- bigger digits\n" });
  const r = await t.run("rework", ID, NOTE, "--design", "B");
  assert.equal(r.c.output.at(-1), `${ID}: sent go – design JOB/design/chosen.md, apply JOB/rework-1.md`);
});

test("AC10 rework --design with a stale render is refused", async () => {
  const s = await job();
  writeFiles(s.repo, { [NOTE]: "- bigger digits\n" });
  writeFiles(s.jobDir, { "design/B.html": "<p>B2</p>\n" });
  assert.equal(await s.refused(3, "rework", ID, NOTE, "--design", "B"), AGAIN("B"));
});

// AC11

test("AC11 approve --design none waives the design and sends the plain go", async () => {
  const s = await job({ files: {}, render: false });
  const { c, code } = await s.run("approve", ID, "--design", "none");
  assert.equal(code, 0, errorOf(c));
  assert.equal(c.output.at(-1), `${ID}: go – design waived`);
  assert.equal(s.read("chosen.md").toString(), "Picked: none (the human waived the design)\n");
  assert.deepEqual([s.board().jobs[0].stage, s.board().jobs[0].waitingFor], ["spec", null]);
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go"]]);
  const { c: g, code: gc } = await s.run("go", ID, "--self");
  assert.equal(gc, 0, errorOf(g));
});

test("AC11 --design none removes an old pick and keeps spec-notes.md's go", async () => {
  const s = await job();
  assert.equal((await s.run("approve", ID, "--design", "A")).code, 0);
  assert.equal((await s.run("hold", ID, "design", "check")).code, 0);
  writeFiles(s.jobDir, { "spec-notes.md": "- x\n" });
  const { c } = await s.run("approve", ID, "--design", "none", "--json");
  assert.deepEqual(lastJson(c), { go: true, design: "none", merging: null });
  assert.ok(!existsSync(join(s.dir, "chosen.html")) && !existsSync(join(s.dir, "chosen.png")));
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go – apply JOB/spec-notes.md"]]);
});

test("AC11 rework --design none sends go with the note", async () => {
  const s = await job({ files: {}, render: false });
  writeFiles(s.repo, { "factory/jobs/001-export/rework-2.md": "- x\n" });
  const { c, code } = await s.run("rework", ID, "factory/jobs/001-export/rework-2.md", "--design", "none");
  assert.equal(code, 0, errorOf(c));
  assert.deepEqual(sends(c), [["send", "lead-mr001", "go – apply JOB/rework-2.md"]]);
  assert.equal(s.read("chosen.md").toString(), "Picked: none (the human waived the design)\n");
  assert.equal((await s.run("go", ID, "--self")).code, 0);
});

// AC12

test("AC12 --design on a job in another check is refused", async () => {
  const s = await job({ hold: "spec check" });
  assert.equal(await s.refused(3, "approve", ID, "--design", "A"),
    `${ID} is not in the design check (waiting for: spec check): run the command without --design`);
  assert.equal(s.board().jobs[0].stage, "needs-human");
});

test("AC12 rework --design on a job in review is refused", async () => {
  const s = await job({ hold: null });
  setJob(s, { stage: "review" });
  writeFiles(s.repo, { [NOTE]: "- x\n" });
  assert.equal(await s.refused(3, "rework", ID, NOTE, "--design", "none"),
    `${ID} is not in the design check (waiting for: nothing): run the command without --design`);
  assert.equal(s.board().jobs[0].stage, "review");
});

// Job 019: the pick on the board, regular files only.

/** The board's job 001-export. @param {{board: () => any}} s */
const boardJob = (s) => s.board().jobs[0];

test("019 AC1 approve --design B records designPick B on the board", async () => {
  const s = await job();
  const { c, code } = await s.run("approve", ID, "--design", "B");
  assert.equal(code, 0, errorOf(c));
  const j = boardJob(s);
  assert.deepEqual([j.designPick, j.stage, j.waitingFor], ["B", "spec", null]);
});

test("019 AC1 rework --design A records A, approve --design none records none", async () => {
  const s = await job();
  writeFiles(s.repo, { [NOTE]: "- bigger digits\n" });
  assert.equal((await s.run("rework", ID, NOTE, "--design", "A")).code, 0);
  assert.equal(boardJob(s).designPick, "A");
  const t = await job();
  assert.equal((await t.run("approve", ID, "--design", "none")).code, 0);
  assert.equal(boardJob(t).designPick, "none");
});

test("019 AC1 a refused pick leaves no designPick on the board", async () => {
  const s = await job();
  await s.refused(3, "approve", ID);
  await s.refused(3, "approve", ID, "--design", "C");
  writeFiles(s.jobDir, { "design/B.html": "<p>B, bigger</p>\n" });
  await s.refused(3, "approve", ID, "--design", "B");
  assert.ok(!("designPick" in boardJob(s)));
});

test("019 AC2 go refuses a design job with a hand-written chosen.md but no designPick", async () => {
  const s = await job({ files: { "design/chosen.md": "Picked: B\n\n# B · Small\n" }, render: false, hold: null });
  setJob(s, { design: true, stage: "spec" });
  assert.equal(await s.refused(3, "go", ID, "--self"), NOT_PICKED);
});

test("019 AC2 go passes for a design job with designPick and no JOB/design/ folder", async () => {
  const s = await job({ files: {}, render: false, hold: null });
  setJob(s, { design: true, designPick: "B" });
  assert.ok(!existsSync(s.dir));
  const { c, code } = await s.run("go", ID, "--self");
  assert.equal(code, 0, errorOf(c));
  assert.equal(boardJob(s).stage, "plan");
  const none = await job({ files: {}, render: false, hold: null });
  setJob(none, { design: true, designPick: "none" });
  assert.equal((await none.run("go", ID, "--self")).code, 0);
});

test("019 AC2 a merged design job without a pick is still 'nothing to start'", async () => {
  const s = await job({ files: {}, render: false, hold: null });
  setJob(s, { design: true, stage: "merged" });
  assert.equal(await s.refused(3, "go", ID, "--self"), `${ID} is merged: nothing to start`);
});

test("019 AC3 hold … design check removes an old pick, the next pick sets it again", async () => {
  const s = await job({ hold: null });
  setJob(s, { design: true, designPick: "B", stage: "plan" });
  assert.equal((await s.run("hold", ID, "design", "check")).code, 0);
  const j = boardJob(s);
  assert.deepEqual([j.waitingFor, j.design], ["design check", true]);
  assert.ok(!("designPick" in j));
  assert.equal((await s.run("approve", ID, "--design", "A")).code, 0);
  assert.equal(boardJob(s).designPick, "A");
});

test("019 AC3 hold for another reason keeps the pick", async () => {
  const s = await job({ files: {}, render: false, hold: null });
  setJob(s, { design: true, designPick: "B" });
  assert.equal((await s.run("hold", ID, "manual", "check")).code, 0);
  assert.equal(boardJob(s).designPick, "B");
});

const IRREGULAR = (/** @type {string} */ f) => `${ID}: ${f} is not a plain file: the designer writes B again, then factory design render ${ID}`;

/** Replaces dir/name by a symlink to a copy with the same bytes (outside JOB/design/). @param {string} dir @param {string} name */
function linkToCopy(dir, name) {
  const copy = join(mkdtempSync(join(tmpdir(), "fx-copy-")), name);
  copyFileSync(join(dir, name), copy);
  rmSync(join(dir, name));
  symlinkSync(copy, join(dir, name));
}

test("019 AC5 a pick whose PNG is a symlink is refused and changes nothing", async () => {
  const s = await job();
  linkToCopy(s.dir, "B.png");
  assert.equal(await s.refused(3, "approve", ID, "--design", "B"), IRREGULAR("B.png"));
});

test("019 AC5 a pick whose HTML or .md is a symlink is refused, also by rework", async () => {
  for (const f of ["B.html", "B.md"]) {
    const s = await job();
    linkToCopy(s.dir, f);
    assert.equal(await s.refused(3, "approve", ID, "--design", "B"), IRREGULAR(f));
    writeFiles(s.repo, { [NOTE]: "- x\n" });
    assert.equal(await s.refused(3, "rework", ID, NOTE, "--design", "B"), IRREGULAR(f));
  }
});

test("a pick whose .md, HTML or PNG is a hard link is refused: its copy would pass the merge's plain-file check", async () => {
  for (const f of ["B.md", "B.html", "B.png"]) {
    const s = await job();
    const out = join(mkdtempSync(join(tmpdir(), "fx-out-")), "id_key");
    copyFileSync(join(s.dir, f), out);
    rmSync(join(s.dir, f));
    linkSync(out, join(s.dir, f));
    assert.equal(await s.refused(3, "approve", ID, "--design", "B"), IRREGULAR(f));
  }
});

test("019 AC5 only the picked artboard's files are checked", async () => {
  const s = await job();
  linkToCopy(s.dir, "A.png");
  const { c, code } = await s.run("approve", ID, "--design", "B");
  assert.equal(code, 0, errorOf(c));
});

/** Makes chosen.<ext> symlinks to outside.<ext> files with "keep". @param {string} dir @param {string[]} exts */
function chosenLinks(dir, exts) {
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  for (const ext of exts) {
    writeFileSync(join(out, `outside.${ext}`), "keep");
    symlinkSync(join(out, `outside.${ext}`), join(dir, `chosen.${ext}`));
  }
  return (/** @type {string} */ ext) => readFileSync(join(out, `outside.${ext}`), "utf8");
}

const regular = (/** @type {string} */ path) => lstatSync(path).isFile();

test("019 AC6 a pick replaces chosen.* symlinks with regular files and leaves their targets alone", async () => {
  const s = await job();
  const outside = chosenLinks(s.dir, ["html", "png", "md"]);
  const { c, code } = await s.run("approve", ID, "--design", "B");
  assert.equal(code, 0, errorOf(c));
  assert.deepEqual(["html", "png", "md"].map(outside), ["keep", "keep", "keep"]);
  assert.ok(["chosen.html", "chosen.png", "chosen.md"].every((f) => regular(join(s.dir, f))));
  assert.deepEqual([s.read("chosen.html"), s.read("chosen.png")], [s.read("B.html"), s.read("B.png")]);
  assert.equal(s.read("chosen.md").toString(), "Picked: B\n\n# B · Small\n\nViewport: 390x844\n");
});

test("019 AC6 --design none removes chosen.* symlinks, not their targets", async () => {
  const s = await job();
  const outside = chosenLinks(s.dir, ["html", "png"]);
  assert.equal((await s.run("approve", ID, "--design", "none")).code, 0);
  assert.ok(!existsSync(join(s.dir, "chosen.html")) && !existsSync(join(s.dir, "chosen.png")));
  assert.throws(() => lstatSync(join(s.dir, "chosen.html")));
  assert.deepEqual(["html", "png"].map(outside), ["keep", "keep"]);
  assert.ok(regular(join(s.dir, "chosen.md")));
  assert.equal(s.read("chosen.md").toString(), "Picked: none (the human waived the design)\n");
});

// 022 AC3: a pick refuses a JOB or JOB/design that is not a real folder.

const PICK_FOLDER = "is not a real folder (a symlink, file or FIFO): replace it with a real folder, "
  + "the designer writes and renders the artboards into it, then pick again";

/** Job held in the design check with a current render of B, its design folder moved to OUT and linked. */
async function linkedDesign() {
  const s = await job({ files: B });
  const out = join(mkdtempSync(join(tmpdir(), "fx-out-")), "design");
  renameSync(s.dir, out);
  writeFileSync(join(out, "chosen.md"), "old");
  symlinkSync(out, s.dir);
  return { ...s, out };
}

test("022 AC3 approve --design B with a linked JOB/design is refused and changes nothing", async () => {
  const s = await linkedDesign();
  const stage = s.board().jobs[0].stage;
  assert.equal(await s.refused(3, "approve", ID, "--design", "B"), `${ID}: JOB/design ${PICK_FOLDER}`);
  const j = s.board().jobs[0];
  assert.deepEqual([j.waitingFor, j.stage, "designPick" in j], ["design check", stage, false]);
  assert.equal(readFileSync(join(s.out, "chosen.md"), "utf8"), "old");
  assert.ok(!existsSync(join(s.out, "chosen.html")) && !existsSync(join(s.out, "chosen.png")));
});

test("022 AC3 --design none, rework --design and both commands without --design refuse a linked JOB/design", async () => {
  const s = await linkedDesign();
  writeFiles(s.repo, { [NOTE]: "- x\n" });
  for (const args of [["approve", ID, "--design", "none"], ["rework", ID, NOTE, "--design", "B"], ["approve", ID], ["rework", ID, NOTE]]) {
    assert.equal(await s.refused(3, ...args), `${ID}: JOB/design ${PICK_FOLDER}`, args.join(" "));
    assert.equal(readFileSync(join(s.out, "chosen.md"), "utf8"), "old");
    assert.ok(!existsSync(join(s.out, "chosen.html")) && !existsSync(join(s.out, "chosen.png")));
  }
  assert.equal("designPick" in s.board().jobs[0], false);
});

test("022 AC3 a pick with a linked JOB is refused naming JOB", async () => {
  const s = await job({ files: B });
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  renameSync(s.jobDir, join(out, "job"));
  symlinkSync(join(out, "job"), s.jobDir);
  assert.equal(await s.refused(3, "approve", ID, "--design", "B"), `${ID}: JOB ${PICK_FOLDER}`);
  assert.equal(existsSync(join(out, "job/design/chosen.md")), false);
});

test("022 AC3 --design none without JOB/design creates a real folder with chosen.md", async () => {
  const s = await job({ files: {}, render: false });
  assert.equal(existsSync(s.dir), false);
  const { c, code } = await s.run("approve", ID, "--design", "none");
  assert.equal(code, 0, errorOf(c));
  assert.ok(lstatSync(s.dir).isDirectory());
  assert.equal(readFileSync(join(s.dir, "chosen.md"), "utf8"), "Picked: none (the human waived the design)\n");
});

test("026 AC5 a pick with a linked factory/jobs is refused naming factory/jobs, the board unchanged", async () => {
  const s = await job({ files: B });
  const jobs = join(s.repo, "factory/jobs");
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  renameSync(jobs, join(out, "jobs"));
  symlinkSync(join(out, "jobs"), jobs);
  const msg = await s.refused(3, "approve", ID, "--design", "B");
  assert.equal(msg, `${ID}: factory/jobs ${PICK_FOLDER}`);
  assert.ok(msg.startsWith(`${ID}: factory/jobs is not a real folder (a symlink, file or FIFO): `));
  assert.equal("designPick" in s.board().jobs[0], false);
  assert.equal(existsSync(join(out, `jobs/${ID}/design/chosen.md`)), false);
});
