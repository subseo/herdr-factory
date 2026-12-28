// The design check's files in JOB/design/: artboards (<v>.html, <v>.md, <v>.png) and render.json.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isPlainFile, isRegularFile, readJson } from "./files.js";
import { irregularJobDir } from "./repo.js";

/**
 * @typedef {object} ArtboardRender
 * @property {string} sha256 hex of `<v>.html` as rendered (taken before the command ran)
 * @property {number} code the render command's exit code
 * @property {number} width
 * @property {number} height
 * @property {boolean} ok exit 0 and a non-empty `<v>.png` afterwards
 */
/** @typedef {{command: string, renderedAt: string, artboards: Record<string, ArtboardRender>}} RenderFile */

/** REPO/factory/jobs/<id>/design @param {string} repo @param {string} id */
export const designDir = (repo, id) => join(repo, "factory/jobs", id, "design");

/** The reason text after the folder's name in every message. */
export const NOT_A_FOLDER = "is not a real folder (a symlink, file or FIFO)";

/**
 * The first of REPO/factory/jobs, JOB and JOB/design that exists but is not a real folder (lstat:
 * a symlink, even to a folder; a file; a FIFO), as "factory/jobs", "JOB" or "JOB/design"; null
 * when all are real folders or missing. A linked folder would make every lstat of a file in it pass.
 * @param {string} repo @param {string} id @returns {Promise<"factory/jobs"|"JOB"|"JOB/design"|null>}
 */
export async function irregularDesignDir(repo, id) {
  const folder = await irregularJobDir(repo, id);
  if (folder) return folder;
  const st = await lstat(designDir(repo, id)).catch(() => null);
  return st && !st.isDirectory() ? "JOB/design" : null;
}

/** An artboard letter: one or more capitals. "chosen", "canvas", "b" never match. */
export const ARTBOARD = /^[A-Z]+$/;

/** The `--design` usage error text. */
export const DESIGN_VALUE = "--design takes an artboard letter (A, B, …) or none";

/**
 * The letters v with a file <dir>/<v>.html, in letter order (shorter first, then A–Z: A … Z, AA …);
 * [] when dir is missing.
 * @param {string} dir @returns {Promise<string[]>}
 */
export async function listArtboards(dir) {
  const names = await readdir(dir).catch(() => /** @type {string[]} */ ([]));
  return names.filter((n) => n.endsWith(".html")).map((n) => n.slice(0, -".html".length))
    .filter((v) => ARTBOARD.test(v))
    .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
}

/** sha256 hex of a file's bytes. @param {string} path @returns {Promise<string>} */
export async function sha256File(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** The parsed render.json, or null when missing or not JSON. @param {string} dir @returns {Promise<RenderFile|null>} */
export async function readRender(dir) {
  const r = await readJson(join(dir, "render.json"), null);
  return r && typeof r === "object" && !Array.isArray(r) && r.artboards && typeof r.artboards === "object" ? r : null;
}

/**
 * The names in dir that exist but are not plain files (symlink, hard link, folder, FIFO …), in the given order.
 * A hard link counts: a pick copies the artboard into fresh chosen.* files, which would pass the merge's check.
 * @param {string} dir @param {string[]} names @returns {Promise<string[]>}
 */
export async function irregularFiles(dir, names) {
  /** @type {string[]} */
  const out = [];
  for (const name of names) {
    const st = await lstat(join(dir, name)).catch(() => null);
    if (st && !isPlainFile(st)) out.push(name);
  }
  return out;
}

/**
 * True when v.html, v.md and v.png are regular files and render.json has artboards[v] with ok: true and a
 * sha256 equal to v.html's now.
 * @param {string} dir @param {string} v @returns {Promise<boolean>}
 */
export async function hasCurrentRender(dir, v) {
  for (const ext of ["html", "md", "png"]) if (!(await isRegularFile(join(dir, `${v}.${ext}`)))) return false;
  const artboards = (await readRender(dir))?.artboards;
  const entry = artboards && Object.hasOwn(artboards, v) ? artboards[v] : undefined;
  return entry?.ok === true && entry.sha256 === (await sha256File(join(dir, `${v}.html`)));
}
