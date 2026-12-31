// factory design render: screenshots every artboard in JOB/design/ with the project's design.render
// command, writes render.json (what was rendered), render.log and canvas.html (all side by side).
import { appendFile, lstat, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { jobVm, loadConfig } from "../config.js";
import { NOT_A_FOLDER, designDir, irregularDesignDir, irregularFiles, listArtboards, sha256File } from "../design.js";
import { FactoryError } from "../errors.js";
import { readText, writeJsonAtomic, writeTextAtomic } from "../files.js";
import { repoRoot } from "../repo.js";
import { readUserSettings } from "../user-settings.js";
import { limitedRun } from "../prepare.js";
import { renderInVm } from "../vm-design.js";

/** @typedef {import("../design.js").RenderFile} RenderFile */

const USAGE = "factory design render <job>";
const EXAMPLE = 'pnpm exec playwright screenshot --full-page --viewport-size "{width},{height}" "file://{html}" "{png}"';
const VIEWPORT = /^Viewport:[ \t]*(\d+)x(\d+)[ \t]*$/m;
const TAIL = 20;

/** Placeholder → the environment variable whose value the command gets. */
const PLACEHOLDERS = { html: "FACTORY_DESIGN_HTML", png: "FACTORY_DESIGN_PNG", width: "FACTORY_DESIGN_WIDTH", height: "FACTORY_DESIGN_HEIGHT" };

/** The template with every `{name}` turned into `${FACTORY_DESIGN_…}`: values never become shell code. @param {string} template */
export const renderCommand = (template) =>
  template.replace(/\{(html|png|width|height)\}/g, (_, /** @type {keyof typeof PLACEHOLDERS} */ name) => `\${${PLACEHOLDERS[name]}}`);

/** @param {string} text */
const escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** @typedef {{v: string, title: string, width: number, height: number}} Artboard */

/**
 * Every artboard's viewport and title from its `.md`, or exit 3 listing every problem. A `.html`
 * or `.md` that is not a plain file is a problem, and that artboard's `.md` is not read (a
 * symlink could point anywhere, a FIFO would block).
 * @param {string} dir @param {string[]} letters @param {string} id @returns {Promise<Artboard[]>}
 */
async function readArtboards(dir, letters, id) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Artboard[]} */
  const out = [];
  for (const v of letters) {
    const irregular = await irregularFiles(dir, [`${v}.html`, `${v}.md`]);
    if (irregular.length) { problems.push(...irregular.map((f) => `${f} is not a plain file`)); continue; }
    const md = await readText(join(dir, `${v}.md`));
    if (md === null) { problems.push(`${v}.md is missing`); continue; }
    const m = md.match(VIEWPORT);
    const [width, height] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
    if (!m || [width, height].some((n) => n < 1 || n > 10000)) { problems.push(`${v}.md has no line "Viewport: <w>x<h>"`); continue; }
    out.push({ v, title: (md.split("\n")[0] ?? "").replace(/^#+\s*/, "").trim() || v, width, height });
  }
  if (problems.length) throw new FactoryError(`${problems.join("\n")}: the designer adds it, then factory design render ${id}`, 3);
  return out;
}

/** @param {string} id @param {Artboard[]} artboards @param {RenderFile["artboards"]} results */
function canvasHtml(id, artboards, results) {
  const figures = artboards.map(({ v, title, width, height }) => {
    const r = results[v];
    const caption = `${escapeHtml(title)} <span>${width}x${height}</span>`;
    if (r.ok) return `<figure><img src="${v}.png" width="${width}" alt="${escapeHtml(title)}"><figcaption>${caption}</figcaption></figure>`;
    const why = r.code === 0 ? "no PNG" : `exit ${r.code}`;
    return `<figure class="failed"><figcaption>${v} – render failed (${why})<br>${caption}</figcaption></figure>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(id)} – design check</title>
<style>
body { margin: 24px; font: 14px/1.4 system-ui, sans-serif; background: #f4f4f5; color: #18181b; }
main { display: flex; flex-wrap: wrap; gap: 32px; align-items: flex-start; }
figure { margin: 0; }
img { display: block; max-width: 100%; height: auto; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.2); }
figcaption { margin-top: 8px; font-weight: 600; }
figcaption span { font-weight: 400; color: #71717a; }
.failed figcaption { color: #b91c1c; }
</style>
</head>
<body>
<h1>${escapeHtml(id)} – design check</h1>
<main>
${figures.join("\n")}
</main>
</body>
</html>
`;
}

/** The render's text ends with this when the human turned the claude.ai canvas on: the designer reads the text, not --json. */
export const CANVAS_ON = "design canvas on: publish it to claude.ai";

register("design render", {
  summary: "Screenshot every artboard in JOB/design/ with design.render; writes render.json, render.log and canvas.html",
  usage: USAGE,
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError(`usage: ${USAGE}`, 2);
    const repo = await repoRoot(ctx);
    findJob(await readBoard(repo), id);
    const config = await loadConfig(repo);
    const template = config.design.render;
    if (template === null) throw new FactoryError("factory/project.json has no design.render: set it to a command that " +
      `screenshots one HTML file, with {html}, {png}, {width}, {height}, e.g. ${EXAMPLE}`, 3);
    // A linked folder would make every file check below pass and the render write outside JOB.
    const folder = await irregularDesignDir(repo, id);
    if (folder) throw new FactoryError(`${folder} ${NOT_A_FOLDER}: replace it with a real folder, the designer writes the artboards into it, `
      + `then factory design render ${id}`, 3);
    const dir = designDir(repo, id);
    const letters = await listArtboards(dir);
    if (!letters.length) throw new FactoryError(`no artboards in ${dir}: the designer writes A.html and A.md first`, 3);
    const artboards = await readArtboards(dir, letters, id);

    const command = renderCommand(template);
    const log = join(dir, "render.log");
    // Remove first: writeFile would write through a planted symlink.
    await rm(log, { force: true });
    await writeFile(log, "");
    /** @type {RenderFile["artboards"]} */
    const results = {};
    /** @type {string[]} */
    const blocks = [];
    /** @type {string[]} */
    const tails = [];
    /** @param {import("../vm-design.js").Render} render */
    const renderAll = async (render) => {
      for (const { v, width, height } of artboards) {
        const html = join(dir, `${v}.html`), png = join(dir, `${v}.png`);
        const sha256 = await sha256File(html);
        // recursive: an earlier render may have left the PNG as a folder (rm never follows a link).
        await rm(png, { force: true, recursive: true });
        await appendFile(log, `== ${v} ==\n`);
        const env = { FACTORY_DESIGN_HTML: html, FACTORY_DESIGN_PNG: png, FACTORY_DESIGN_WIDTH: String(width), FACTORY_DESIGN_HEIGHT: String(height) };
        const r = await render(env, png);
        // lstat: a PNG left as a symlink or a folder is no render.
        const st = await lstat(png).catch(() => null);
        const wrote = !!st?.isFile() && st.size > 0;
        results[v] = { sha256, code: r.code, width, height, ok: r.code === 0 && wrote };
        if (results[v].ok) continue;
        const tail = (r.stdout + r.stderr).trimEnd().split("\n").slice(-TAIL).join("\n");
        tails.push(tail);
        blocks.push(`render failed for ${v}: ${r.code === 0 ? `exit 0 but no ${v}.png` : r.why ?? `exit ${r.code}`}${tail ? `\n${tail}` : ""}`);
      }
    };
    const vm = jobVm(config, config);
    if (vm) await renderInVm(ctx, { repo, config, vm, job: id, dir, command, log }, renderAll);
    else await renderAll((env) => limitedRun(ctx, config, command, { cwd: repo, log, env }));
    const renderPath = join(dir, "render.json"), canvas = join(dir, "canvas.html");
    await writeJsonAtomic(renderPath, { command: template, renderedAt: ctx.now().toISOString(), artboards: results });
    await writeTextAtomic(canvas, canvasHtml(id, artboards, results));

    const failed = artboards.map((a) => a.v).filter((v) => !results[v].ok);
    const publishCanvas = (await readUserSettings(ctx)).designCanvas === true;
    const data = { artboards: results, failed, canvas, render: renderPath, publishCanvas };
    // The same non-zero exit everywhere points at the setup (no browser, no install), not at an artboard.
    const codes = new Set(failed.map((v) => results[v].code));
    if (failed.length === artboards.length && codes.size === 1 && !codes.has(0)) {
      const last = tails[tails.length - 1].split("\n").filter(Boolean).slice(-3).join(" / ");
      return { code: 3, data, text: `the render command fails for every artboard (exit ${[...codes][0]}): it may need a setup in `
        + `${repo}${last ? ` (${last})` : ""} – the manager runs factory prepare, then factory design render ${id} again (log: ${log})` };
    }
    if (failed.length) return { code: 3, data,
      text: `${blocks.join("\n\n")}\n\nfix the artboard or design.render, then factory design render ${id} (log: ${log})` };
    return { data, text: `rendered ${artboards.map((a) => `${a.v} (${a.width}x${a.height})`).join(", ")} – ${canvas}${publishCanvas ? `; ${CANVAS_ON}` : ""}` };
  },
});
