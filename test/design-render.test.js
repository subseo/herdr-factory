import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { CANVAS_ON } from "../src/commands/design.js";
import { ARTBOARD, DESIGN_VALUE, designDir, hasCurrentRender, irregularDesignDir, irregularFiles, listArtboards, readRender, sha256File } from "../src/design.js";
import { isRegularFile } from "../src/files.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, writeFiles } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-render.mjs", import.meta.url));
const sha = (/** @type {string} */ path) => createHash("sha256").update(readFileSync(path)).digest("hex");

const A = { "design/A.html": "<p>A</p>\n", "design/A.md": "# A · Big digits\n\nViewport: 1280x800\n" };
const B = { "design/B.html": "<p>B</p>\n", "design/B.md": "# B · Small\n\nViewport: 390x844\n" };

/**
 * A repo with job 001-x and design.render running the fake renderer (argv logged to `log`).
 * @param {{name?: string, design?: object|null, render?: string}} [opts]
 */
async function setup({ name = "my repo", design, render } = {}) {
  const log = join(mkdtempSync(join(tmpdir(), "fx-render-")), "argv.log");
  const command = render ?? `FAKE_RENDER_LOG='${log}' node '${FIXTURE}' "{html}" "{png}" {width} {height}`;
  const config = { version: 1, ...(design === null ? {} : { design: design ?? { render: command } }) };
  const repo = await makeRepo(name, { "factory/project.json": JSON.stringify(config) });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = () => fakeCtx({ cwd: repo, home });
  assert.equal(await main(["job", "new", "x"], ctx()), 0);
  const jobDir = join(repo, "factory/jobs/001-x");
  const dir = join(jobDir, "design");
  const argv = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  /** @param {string[]} args */
  const run = async (...args) => { const c = ctx(); const code = await main(args, c); return { c, code }; };
  /** @param {string} f */
  const read = (f) => readFileSync(join(dir, f), "utf8");
  return { repo, home, jobDir, dir, log, argv, run, read, files: (/** @type {Record<string,string>} */ f) => writeFiles(jobDir, f) };
}

/** A folder entry without following or opening it: a link's target, "dir", "fifo" or the file's bytes. @param {string} path */
function entry(path) {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return `link -> ${readlinkSync(path)}`;
  if (st.isDirectory()) return "dir";
  if (st.isFIFO()) return "fifo";
  return readFileSync(path, "utf8");
}

/** Every entry in a folder, to show that nothing changed. @param {string} dir */
const snapshot = (dir) => existsSync(dir)
  ? Object.fromEntries(readdirSync(dir).sort().map((f) => [f, entry(join(dir, f))])) : null;

/** Replaces dir/name by a symlink to a copy with the same bytes in the same temp dir. @param {string} dir @param {string} name */
function linkToCopy(dir, name) {
  const copy = join(dir, "..", `copy-${name}`);
  copyFileSync(join(dir, name), copy);
  rmSync(join(dir, name));
  symlinkSync(copy, join(dir, name));
}

test("AC3 design render runs the command per artboard and writes render.json", async () => {
  const s = await setup();
  s.files({ ...B, ...A });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 0, c.errors.join("\n"));
  assert.deepEqual(s.argv(), [
    [join(s.dir, "A.html"), join(s.dir, "A.png"), "1280", "800"],
    [join(s.dir, "B.html"), join(s.dir, "B.png"), "390", "844"],
  ]);
  assert.ok(existsSync(join(s.dir, "A.png")) && existsSync(join(s.dir, "B.png")));
  const render = JSON.parse(s.read("render.json"));
  assert.deepEqual(render.artboards.A, { sha256: sha(join(s.dir, "A.html")), code: 0, width: 1280, height: 800, ok: true });
  assert.deepEqual(render.artboards.B, { sha256: sha(join(s.dir, "B.html")), code: 0, width: 390, height: 844, ok: true });
  assert.equal(render.renderedAt, "2026-12-10T12:00:00.000Z");
  assert.match(render.command, /fake-render\.mjs/);
  assert.equal(c.output.at(-1), `rendered A (1280x800), B (390x844) – ${join(s.dir, "canvas.html")}`);
});

test("AC3 the placeholders reach the command as literal values: a repo named 'my repo $HOME'", async () => {
  const s = await setup({ name: "my repo $HOME" });
  s.files(A);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 0, c.output.join("\n"));
  assert.ok(s.dir.includes("my repo $HOME"));
  assert.deepEqual(s.argv(), [[join(s.dir, "A.html"), join(s.dir, "A.png"), "1280", "800"]]);
  assert.ok(existsSync(join(s.dir, "A.png")));
});

test("AC3 every occurrence of a placeholder is replaced and the values come from the environment", async () => {
  const s = await setup({ render: `printf '%s|' "{width}" "{width}x{height}" "$FACTORY_DESIGN_PNG" > "{png}"` });
  s.files(A);
  const { code } = await s.run("design", "render", "001-x");
  assert.equal(code, 0);
  assert.equal(s.read("A.png"), `1280|1280x800|${join(s.dir, "A.png")}|`);
});

test("AC3 render.log has a header line per artboard and is new for each run", async () => {
  const s = await setup();
  s.files({ ...A, ...B });
  await s.run("design", "render", "001-x");
  await s.run("design", "render", "001-x");
  const log = s.read("render.log");
  assert.equal(log.match(/^== A ==$/gm)?.length, 1);
  assert.match(log, /^== A ==\nwrote .*A\.png\n== B ==\nwrote .*B\.png\n$/);
});

test("AC3 canvas.html shows the artboards in letter order with escaped titles", async () => {
  const s = await setup();
  s.files({ ...A, ...B, "design/B.md": "# B · <b> & \"q\"\n\nViewport: 390x844\n" });
  const { code } = await s.run("design", "render", "001-x");
  assert.equal(code, 0);
  const html = s.read("canvas.html");
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<title>001-x – design check<\/title>/);
  const a = html.indexOf('<img src="A.png"'), b = html.indexOf('<img src="B.png"');
  assert.ok(a > 0 && b > a, "A before B");
  assert.match(html, /<img src="A.png" width="1280"/);
  assert.match(html, /A · Big digits/);
  assert.match(html, /B · &lt;b&gt; &amp; &quot;q&quot;/);
  assert.doesNotMatch(html, /<b>/);
  assert.match(html, /390x844/);
  assert.doesNotMatch(html, /https?:\/\//, "no external resources");
});

test("AC3 chosen.html and canvas.html are never artboards", async () => {
  const s = await setup();
  s.files({ ...A, ...B, "design/C.html": "<p>C</p>", "design/C.md": "# C\nViewport: 800x600\n",
    "design/chosen.html": "x", "design/canvas.html": "y", "design/ab.html": "z" });
  const { code } = await s.run("design", "render", "001-x", "--json");
  assert.equal(code, 0);
  assert.equal(s.argv().length, 3);
  assert.equal(existsSync(join(s.dir, "chosen.png")), false);
});

test("listArtboards: capital letters only, shorter first, then A–Z; [] without a folder", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "fx-art-")), "design");
  assert.deepEqual(await listArtboards(dir), []);
  writeFiles(dir, Object.fromEntries(["AA", "Z", "B", "A", "chosen", "canvas", "ab", "A1"].map((v) => [`${v}.html`, ""])));
  writeFiles(dir, { "C.md": "", "D.png": "" });
  assert.deepEqual(await listArtboards(dir), ["A", "B", "Z", "AA"]);
  assert.ok(ARTBOARD.test("AB") && !ARTBOARD.test("chosen") && !ARTBOARD.test("b"));
  assert.equal(DESIGN_VALUE, "--design takes an artboard letter (A, B, …) or none");
  assert.equal(designDir("/r", "001-x"), "/r/factory/jobs/001-x/design");
});

test("hasCurrentRender: only a rendered, ok and unchanged artboard counts", async () => {
  const s = await setup();
  s.files({ ...A, ...B });
  assert.equal(await readRender(s.dir), null, "no render.json");
  assert.equal(await hasCurrentRender(s.dir, "A"), false);
  await s.run("design", "render", "001-x");
  assert.equal(await sha256File(join(s.dir, "A.html")), sha(join(s.dir, "A.html")));
  assert.equal((await readRender(s.dir))?.artboards.A.ok, true);
  assert.equal(await hasCurrentRender(s.dir, "A"), true);
  assert.equal(await hasCurrentRender(s.dir, "C"), false, "not an artboard");
  writeFileSync(join(s.dir, "B.html"), "<p>B, bigger</p>\n");
  assert.equal(await hasCurrentRender(s.dir, "B"), false, "changed after its render");
  rmSync(join(s.dir, "A.png"));
  assert.equal(await hasCurrentRender(s.dir, "A"), false, "no PNG");
  writeFileSync(join(s.dir, "render.json"), "not json");
  assert.equal(await readRender(s.dir), null);
});

test("hasCurrentRender: an artboard whose render failed is not current", async () => {
  const s = await setup();
  s.files({ ...A, "design/A.html": "FAIL" });
  await s.run("design", "render", "001-x");
  writeFileSync(join(s.dir, "A.png"), "old");
  assert.equal(await hasCurrentRender(s.dir, "A"), false);
});

test("AC4 without design.render: exit 3 names the placeholders and an example, nothing written", async () => {
  const s = await setup({ design: null });
  s.files({ ...A, ...B });
  const before = snapshot(s.dir);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  const msg = c.errors.join("\n");
  assert.match(msg, /^factory\/project\.json has no design\.render:/);
  for (const p of ["{html}", "{png}", "{width}", "{height}", "e.g. pnpm exec playwright screenshot"]) assert.ok(msg.includes(p), p);
  assert.deepEqual(snapshot(s.dir), before);
  const empty = await setup({ design: { render: null } });
  assert.equal((await empty.run("design", "render", "001-x")).code, 3);
  assert.equal(existsSync(empty.dir), false);
});

test("AC4 without artboards: exit 3, also with an empty design folder", async () => {
  const s = await setup();
  const want = `no artboards in ${s.dir}: the designer writes A.html and A.md first`;
  let r = await s.run("design", "render", "001-x");
  assert.equal(r.code, 3);
  assert.equal(r.c.errors.join("\n"), want);
  s.files({ "design/A.md": "# A\nViewport: 1x1\n", "design/chosen.html": "x" });
  r = await s.run("design", "render", "001-x");
  assert.equal(r.code, 3);
  assert.equal(r.c.errors.join("\n"), want);
  assert.deepEqual(s.argv(), []);
});

test("AC4 a missing .md or Viewport line: exit 3 names the file, nothing ran, nothing changed", async () => {
  const s = await setup();
  s.files({ ...A, ...B });
  await s.run("design", "render", "001-x");
  rmSync(s.log);
  const before = snapshot(s.dir);
  for (const [md, want] of [[null, "B.md is missing"], ["# B\nViewport: wide\n", 'B.md has no line "Viewport: <w>x<h>"'],
    ["# B\nViewport: 0x800\n", 'B.md has no line "Viewport: <w>x<h>"'], ["# B\nViewport: 390x10001\n", 'B.md has no line "Viewport: <w>x<h>"']]) {
    if (md === null) rmSync(join(s.dir, "B.md"), { force: true }); else writeFileSync(join(s.dir, "B.md"), md);
    const { c, code } = await s.run("design", "render", "001-x");
    assert.equal(code, 3);
    assert.equal(c.errors.join("\n"), `${want}: the designer adds it, then factory design render 001-x`);
    assert.deepEqual(s.argv(), [], "no command ran");
    const now = snapshot(s.dir);
    for (const f of ["render.json", "canvas.html", "render.log", "A.png", "B.png"]) assert.equal(now?.[f], before?.[f], f);
  }
});

test("AC4 a Viewport line with spaces around it counts; every problem is listed", async () => {
  const s = await setup();
  s.files({ ...A, "design/A.md": "# A\n\nViewport:  1280x800  \n", "design/B.html": "b", "design/C.html": "c", "design/C.md": "# C\n" });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.deepEqual(c.errors.join("\n").split("\n"), ["B.md is missing",
    'C.md has no line "Viewport: <w>x<h>": the designer adds it, then factory design render 001-x']);
});

test("AC4 a wrong design config fails when the command loads it (exit 1)", async () => {
  const s = await setup({ design: { render: 5 } });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 1);
  assert.match(c.errors.join("\n"), /factory\/project\.json has problems:\n {2}design\.render: must be a string or null/);
});

test("AC4 an unknown job is exit 2, no job id is a usage error", async () => {
  const s = await setup();
  let r = await s.run("design", "render", "009-x");
  assert.equal(r.code, 2);
  assert.equal(r.c.errors.join("\n"), "no job 009-x in factory/board.json");
  r = await s.run("design", "render");
  assert.equal(r.code, 2);
  assert.match(r.c.errors.join("\n"), /usage: factory design render <job>/);
});

test("AC5 a failed render is listed with its log tail, the others still render", async () => {
  const s = await setup();
  s.files({ ...A, ...B, "design/B.html": "FAIL" });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  const render = JSON.parse(s.read("render.json"));
  assert.equal(render.artboards.A.ok, true);
  assert.equal(render.artboards.B.code, 1);
  assert.equal(render.artboards.B.ok, false);
  const msg = c.output.join("\n");
  assert.match(msg, /render failed for B: exit 1\n/);
  assert.match(msg, /chromium not found/);
  assert.ok(msg.endsWith(`fix the artboard or design.render, then factory design render 001-x (log: ${join(s.dir, "render.log")})`));
  assert.ok(existsSync(join(s.dir, "A.png")));
  assert.match(s.read("render.log"), /== B ==\nchromium not found/);
  const canvas = s.read("canvas.html");
  assert.match(canvas, /<img src="A.png"/);
  assert.doesNotMatch(canvas, /<img src="B.png"/);
  assert.match(canvas, /B – render failed \(exit 1\)/);
});

test("AC34 every artboard failing the same way names the setup once", async () => {
  const s = await setup({ render: "echo playwright not found >&2; exit 7" });
  s.files({ ...A, ...B });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  const msg = c.output.join("\n");
  assert.match(msg, /fails for every artboard \(exit 7\).*the manager runs factory prepare, then factory design render 001-x again/s);
  assert.doesNotMatch(msg, /never install/);
  assert.match(msg, /playwright not found/);
  assert.doesNotMatch(msg, /render failed for/);
  assert.equal(JSON.parse(s.read("render.json")).artboards.B.code, 7);
});

test("AC34 one artboard that fails names the setup too", async () => {
  const s = await setup({ render: "exit 7" });
  s.files({ ...A });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.match(c.output.join("\n"), /fails for every artboard \(exit 7\)/);
});

test("AC34 different exit codes keep the per artboard text", async () => {
  const s = await setup({ render: `if grep -q B "{html}"; then exit 7; else exit 8; fi` });
  s.files({ ...A, ...B });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.match(c.output.join("\n"), /render failed for A: exit 8/);
  assert.doesNotMatch(c.output.join("\n"), /fails for every artboard/);
});

test("AC5 --json returns the artboards, the failed ones and the paths with exit 3", async () => {
  const s = await setup();
  s.files({ ...A, ...B, "design/A.html": "FAIL" });
  const { c, code } = await s.run("design", "render", "001-x", "--json");
  assert.equal(code, 3);
  const data = lastJson(c);
  assert.deepEqual(data.failed, ["A"]);
  assert.equal(data.artboards.B.ok, true);
  assert.equal(data.canvas, join(s.dir, "canvas.html"));
  assert.equal(data.render, join(s.dir, "render.json"));
});

test("AC5 exit 0 without a PNG (or with an empty one) is a failed render", async () => {
  const s = await setup();
  s.files({ ...A, ...B, "design/B.html": "NOPNG", "design/A.html": "EMPTYPNG" });
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  const render = JSON.parse(s.read("render.json"));
  assert.deepEqual([render.artboards.A.ok, render.artboards.A.code, render.artboards.B.ok], [false, 0, false]);
  const msg = c.output.join("\n");
  assert.match(msg, /render failed for B: exit 0 but no B\.png/);
  assert.match(msg, /render failed for A: exit 0 but no A\.png/);
  assert.match(s.read("canvas.html"), /B – render failed \(no PNG\)/);
});

test("AC5 an old PNG is removed before the render, so a failed one leaves none", async () => {
  const s = await setup();
  s.files({ ...A, ...B });
  await s.run("design", "render", "001-x");
  assert.ok(statSync(join(s.dir, "B.png")).size > 0);
  writeFileSync(join(s.dir, "B.html"), "FAIL");
  assert.equal((await s.run("design", "render", "001-x")).code, 3);
  assert.equal(existsSync(join(s.dir, "B.png")), false);
});

test("AC5 the message shows only the last 20 lines of a failed render's output", async () => {
  const s = await setup();
  s.files({ ...A, ...B, "design/A.html": "NOISY FAIL" });
  const { c } = await s.run("design", "render", "001-x");
  const msg = c.output.join("\n");
  assert.match(msg, /line 25\n/);
  assert.match(msg, /line 7\n/);
  assert.doesNotMatch(msg, /line 6\n/);
  assert.match(msg, /chromium not found/);
});

// Job 019: artboard files must be regular files.

const SUFFIX = ": the designer adds it, then factory design render 001-x";

test("019 AC4 a symlinked .html is refused before any command ran, nothing changed", async () => {
  const s = await setup();
  s.files({ ...A, ...B });
  await s.run("design", "render", "001-x");
  rmSync(s.log);
  linkToCopy(s.dir, "A.html");
  const before = snapshot(s.dir);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.equal(c.errors.join("\n"), `A.html is not a plain file${SUFFIX}`);
  assert.deepEqual(s.argv(), [], "no command ran");
  assert.deepEqual(snapshot(s.dir), before);
});

test("019 AC4 a folder and a symlink as .md are both listed, one per line", async () => {
  const s = await setup();
  s.files({ "design/A.html": A["design/A.html"], "design/B.html": B["design/B.html"] });
  writeFileSync(join(s.jobDir, "A-real.md"), A["design/A.md"]);
  symlinkSync(join(s.jobDir, "A-real.md"), join(s.dir, "A.md"));
  mkdirSync(join(s.dir, "B.md"));
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.deepEqual(c.errors.join("\n").split("\n"), ["A.md is not a plain file", `B.md is not a plain file${SUFFIX}`]);
  assert.deepEqual(s.argv(), []);
});

test("019 AC4 a FIFO as .md is refused without opening it", async () => {
  const s = await setup();
  s.files({ "design/A.html": A["design/A.html"] });
  execFileSync("mkfifo", [join(s.dir, "A.md")]);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.equal(c.errors.join("\n"), `A.md is not a plain file${SUFFIX}`);
});

test("019 AC7 isRegularFile: only a regular file itself is true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-reg-"));
  writeFileSync(join(dir, "f"), "x");
  symlinkSync(join(dir, "f"), join(dir, "link"));
  mkdirSync(join(dir, "folder"));
  assert.deepEqual(await Promise.all(["f", "link", "folder", "missing"].map((n) => isRegularFile(join(dir, n)))),
    [true, false, false, false]);
  linkSync(join(dir, "f"), join(dir, "hard"));
  assert.deepEqual(await irregularFiles(dir, ["missing", "folder", "f", "link", "hard"]), ["folder", "f", "link", "hard"]);
});

test("019 AC7 hasCurrentRender is false when an artboard file is a symlink, even with a matching sha256", async () => {
  for (const f of ["B.html", "B.md", "B.png"]) {
    const s = await setup();
    s.files({ ...A, ...B });
    await s.run("design", "render", "001-x");
    assert.equal(await hasCurrentRender(s.dir, "B"), true);
    linkToCopy(s.dir, f);
    assert.equal(await sha256File(join(s.dir, "B.html")), JSON.parse(s.read("render.json")).artboards.B.sha256);
    assert.equal(await hasCurrentRender(s.dir, "B"), false, f);
  }
});

test("019 AC7 a render that leaves the PNG as a symlink or a folder is a failed render", async () => {
  for (const marker of ["SYMLINKPNG", "DIRPNG"]) {
    const s = await setup();
    s.files({ ...A, ...B, "design/B.html": marker });
    const { code } = await s.run("design", "render", "001-x");
    assert.equal(code, 3, marker);
    const render = JSON.parse(s.read("render.json"));
    assert.deepEqual([render.artboards.A.ok, render.artboards.B.ok, render.artboards.B.code], [true, false, 0], marker);
  }
});

test("019 polish a planted render.log symlink is replaced by a regular file, its target untouched", async () => {
  const s = await setup();
  s.files({ ...A });
  const target = join(s.jobDir, "outside.log");
  writeFileSync(target, "keep");
  mkdirSync(s.dir, { recursive: true });
  symlinkSync(target, join(s.dir, "render.log"));
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 0, c.errors.join("\n"));
  assert.equal(readFileSync(target, "utf8"), "keep");
  assert.ok(lstatSync(join(s.dir, "render.log")).isFile());
  assert.match(s.read("render.log"), /^== A ==\n/);
});

test("019 polish a PNG left as a folder by an earlier render is replaced by the next render", async () => {
  const s = await setup();
  s.files({ ...A, "design/A.html": "DIRPNG" });
  assert.equal((await s.run("design", "render", "001-x")).code, 3);
  assert.ok(lstatSync(join(s.dir, "A.png")).isDirectory());
  writeFileSync(join(s.dir, "A.html"), "<p>A</p>\n");
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 0, c.errors.join("\n"));
  assert.ok(lstatSync(join(s.dir, "A.png")).isFile());
});

// 022: JOB and JOB/design must be real folders.

/** REPO with JOB = factory/jobs/001-export holding a real design/ folder, and OUT outside REPO. */
function folders() {
  const repo = mkdtempSync(join(tmpdir(), "fx-repo-"));
  const job = join(repo, "factory/jobs/001-export");
  mkdirSync(join(job, "design"), { recursive: true });
  return { repo, job, design: join(job, "design"), out: mkdtempSync(join(tmpdir(), "fx-out-")) };
}

test("022 AC1 irregularDesignDir: real folders are fine", async () => {
  const f = folders();
  assert.equal(await irregularDesignDir(f.repo, "001-export"), null);
});

test("022 AC1 irregularDesignDir: a linked, file or FIFO JOB/design is named", async () => {
  const link = folders();
  rmSync(link.design, { recursive: true });
  symlinkSync(link.out, link.design);
  assert.equal(await irregularDesignDir(link.repo, "001-export"), "JOB/design");
  const file = folders();
  rmSync(file.design, { recursive: true });
  writeFileSync(file.design, "x");
  assert.equal(await irregularDesignDir(file.repo, "001-export"), "JOB/design");
  const fifo = folders();
  rmSync(fifo.design, { recursive: true });
  execFileSync("mkfifo", [fifo.design]);
  assert.equal(await irregularDesignDir(fifo.repo, "001-export"), "JOB/design");
});

test("022 AC1 irregularDesignDir: a linked JOB is named before its design folder", async () => {
  const f = folders();
  renameSync(f.job, join(f.out, "job"));
  symlinkSync(join(f.out, "job"), f.job);
  assert.ok(lstatSync(join(f.out, "job/design")).isDirectory());
  assert.equal(await irregularDesignDir(f.repo, "001-export"), "JOB");
});

test("022 AC1 irregularDesignDir: a missing JOB/design or JOB is fine", async () => {
  const f = folders();
  rmSync(f.design, { recursive: true });
  assert.equal(await irregularDesignDir(f.repo, "001-export"), null);
  assert.equal(await irregularDesignDir(f.repo, "002-gone"), null);
});

const RENDER_FOLDER = "is not a real folder (a symlink, file or FIFO): replace it with a real folder, "
  + "the designer writes the artboards into it, then factory design render 001-x";
const OUT_FILES = ["A.png", "render.json", "render.log", "canvas.html"];

test("022 AC2 render refuses a linked JOB/design before listing or running anything", async () => {
  const s = await setup();
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  writeFileSync(join(out, "A.html"), "<p>A</p>\n");
  writeFileSync(join(out, "A.md"), "# A\n\nViewport: 390x844\n");
  mkdirSync(s.jobDir, { recursive: true });
  symlinkSync(out, s.dir);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.equal(c.errors.join("\n"), `JOB/design ${RENDER_FOLDER}`);
  assert.deepEqual(s.argv(), [], "the render command never ran");
  for (const f of OUT_FILES) assert.equal(existsSync(join(out, f)), false, f);
});

test("022 AC2 render refuses a linked JOB, nothing written in its design folder", async () => {
  const s = await setup();
  s.files(A);
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  renameSync(s.jobDir, join(out, "job"));
  symlinkSync(join(out, "job"), s.jobDir);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.equal(c.errors.join("\n"), `JOB ${RENDER_FOLDER}`);
  assert.deepEqual(s.argv(), []);
  for (const f of OUT_FILES) assert.equal(existsSync(join(out, "job/design", f)), false, f);
});

test("022 AC2 render with JOB/design missing still says no artboards", async () => {
  const s = await setup();
  assert.equal(existsSync(s.dir), false);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.equal(c.errors.join("\n"), `no artboards in ${s.dir}: the designer writes A.html and A.md first`);
});

// 026: factory/jobs must be a real folder too.

test("026 AC1 irregularDesignDir: a linked factory/jobs is named before JOB and JOB/design", async () => {
  const f = folders();
  const jobs = join(f.repo, "factory/jobs");
  renameSync(jobs, join(f.out, "jobs"));
  symlinkSync(join(f.out, "jobs"), jobs);
  assert.ok(lstatSync(join(f.out, "jobs/001-export")).isDirectory());
  assert.equal(await irregularDesignDir(f.repo, "001-export"), "factory/jobs");
});

test("026 AC1 irregularDesignDir: a real JOB with a linked JOB/design is still JOB/design", async () => {
  const f = folders();
  rmSync(f.design, { recursive: true });
  symlinkSync(f.out, f.design);
  assert.equal(await irregularDesignDir(f.repo, "001-export"), "JOB/design");
});

test("026 AC5 render refuses a linked factory/jobs before running anything", async () => {
  const s = await setup();
  s.files({ ...A });
  const jobs = join(s.repo, "factory/jobs");
  const out = mkdtempSync(join(tmpdir(), "fx-out-"));
  renameSync(jobs, join(out, "jobs"));
  symlinkSync(join(out, "jobs"), jobs);
  const { c, code } = await s.run("design", "render", "001-x");
  assert.equal(code, 3);
  assert.equal(c.errors.join("\n"), `factory/jobs ${RENDER_FOLDER}`);
  assert.ok(c.errors.join("\n").startsWith("factory/jobs is not a real folder (a symlink, file or FIFO): replace it with a real folder"));
  assert.deepEqual(s.argv(), [], "the render command never ran");
  for (const f of OUT_FILES) assert.equal(existsSync(join(out, "jobs/001-x/design", f)), false, f);
});

test("render says publishCanvas: false by default and true after factory settings --design-canvas on", async () => {
  const s = await setup();
  s.files(A);
  const first = await s.run("design", "render", "001-x", "--json");
  assert.equal(first.code, 0);
  assert.equal(lastJson(first.c).publishCanvas, false);
  const home = /** @type {string} */ (first.c.home);
  const set = fakeCtx({ cwd: s.repo, home });
  assert.equal(await main(["settings", "--design-canvas", "on"], set), 0);
  const second = await s.run("design", "render", "001-x", "--json");
  assert.equal(lastJson(second.c).publishCanvas, true);
});

test("render text names the design canvas only when it is on (the designer reads the text, not --json)", async () => {
  const s = await setup();
  s.files(A);
  const first = await s.run("design", "render", "001-x");
  assert.equal(first.code, 0);
  assert.ok(!first.c.output.join("\n").includes(CANVAS_ON), first.c.output.join("\n"));
  const set = fakeCtx({ cwd: s.repo, home: /** @type {string} */ (first.c.home) });
  assert.equal(await main(["settings", "--design-canvas", "on"], set), 0);
  const second = await s.run("design", "render", "001-x");
  assert.equal(second.code, 0);
  assert.ok(second.c.output.join("\n").endsWith(CANVAS_ON), second.c.output.join("\n"));
});

test("AC12 a render that hangs is ended at the time limit of mid; the others still render", { timeout: 60_000 }, async () => {
  const s = await setup({ render: "case \"{html}\" in *A.html) sleep 300;; *) echo x > \"{png}\";; esac" });
  s.files({ ...A, ...B });
  const c = fakeCtx({ cwd: s.repo, home: s.home }), sh = c.sh;
  /** @type {(number|undefined)[]} */
  const limits = [];
  c.sh = (command, opts) => { limits.push(opts.timeoutMs); return sh(command, { ...opts, timeoutMs: 1000 }); };
  assert.equal(await main(["design", "render", "001-x"], c), 3);
  assert.deepEqual(limits, [1_200_000, 1_200_000]);
  assert.match(c.output.join("\n"), /^render failed for A: stopped after 20 min$/m);
  assert.doesNotMatch(c.output.join("\n"), /failed for B/);
});
