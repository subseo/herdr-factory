// What a step leaves in its VM for the factory, brought out as one archive: the folder /fx/out, and the screenshots. Project code wrote all of it, so
// this module reads the archive itself: only plain files, only below the target, and only up to a size. Links and devices are left out.
import { chmod, lstat, mkdir, open, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { copyPlainFile, filesBelow, oneLine } from "./files.js";
import { freePlace } from "./rerun.js";
import { shWord } from "./send.js";
import { GUEST, fileFromVm, runInVm } from "./vm.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

const MAX_BYTES = 1_000_000_000, MAX_FILES = 20_000;
const BLOCK = 512;
/** A long name or a pax header; more is none. */
const MAX_HEADER = 1_000_000;

/** @param {Buffer} h @param {number} at @param {number} length */
const text = (h, at, length) => { const part = h.subarray(at, at + length), end = part.indexOf(0); return part.subarray(0, end < 0 ? length : end).toString("utf8"); };
/** An octal number, or GNU's binary one for large files. @param {Buffer} h @param {number} at @param {number} length */
const number = (h, at, length) => h[at] & 0x80 ? Number(BigInt.asUintN(63, BigInt(`0x${h.subarray(at + 1, at + length).toString("hex")}`))) : Number.parseInt(text(h, at, length).trim() || "0", 8);
/** The path and size a pax header gives the next entry. @param {string} body @returns {{path?: string, size?: number}} */
function paxOf(body) {
  /** @type {{path?: string, size?: number}} */
  const out = {};
  const bytes = Buffer.from(body, "latin1");
  for (let at = 0; at < bytes.length;) {
    const length = Number.parseInt(bytes.subarray(at, at + 20).toString("latin1"), 10);
    if (!(length > 0)) break;
    const line = bytes.subarray(at, at + length).toString("utf8").replace(/^\d+ /, "").replace(/\n$/, ""), eq = line.indexOf("=");
    if (line.slice(0, eq) === "path") out.path = line.slice(eq + 1);
    if (line.slice(0, eq) === "size") out.size = Number(line.slice(eq + 1));
    at += length;
  }
  return out;
}

/** The path of an entry below the target; null: it leads out of it, or is none. @param {string} name */
function placeOf(name) {
  const path = normalize(name);
  return !name || isAbsolute(name) || path === "." || path === ".." || path.startsWith("../") || path.endsWith("/") || path.includes("\0") ? null : path;
}

/**
 * Unpacks the plain files of an archive below `to`, a folder nobody else writes to. @param {string} tar @param {string} to
 * @param {{maxBytes?: number, maxFiles?: number}} [limits] @returns {Promise<string|null>} why not everything is there; null: it is
 */
export async function unpack(tar, to, { maxBytes = MAX_BYTES, maxFiles = MAX_FILES } = {}) {
  await mkdir(to, { recursive: true });
  const file = await open(tar, "r");
  try {
    const { size: end } = await file.stat();
    const read = async (/** @type {number} */ at, /** @type {number} */ length) => (await file.read(Buffer.alloc(length), 0, length, at)).buffer;
    let bytes = 0, count = 0;
    /** What a header before the entry says about it. @type {{path?: string, size?: number}} */
    let more = {};
    for (let at = 0; ;) {
      if (at + BLOCK > end) return "the archive of its files is cut off";
      const h = await read(at, BLOCK);
      if (h.every((b) => b === 0)) return null;
      const type = String.fromCharCode(h[156]), size = more.size ?? number(h, 124, 12), body = at + BLOCK;
      if (!Number.isSafeInteger(size) || size < 0 || body + size > end) return "the archive of its files is cut off";
      at = body + Math.ceil(size / BLOCK) * BLOCK;
      if (type === "L" || type === "x") {
        if (size > MAX_HEADER) return "the archive of its files is cut off";
        const said = await read(body, size);
        more = { ...more, ...type === "L" ? { path: text(said, 0, size) } : paxOf(said.toString("latin1")) };
        continue;
      }
      const prefix = h.subarray(257, 263).toString("latin1") === "ustar\0" ? text(h, 345, 155) : "";
      const path = placeOf(more.path ?? (prefix ? `${prefix}/${text(h, 0, 100)}` : text(h, 0, 100)));
      more = {};
      if ((type !== "0" && type !== "\0") || path === null) continue;
      bytes += size;
      count += 1;
      if (bytes > maxBytes) return `it left more than ${Math.round(maxBytes / 1_000_000)} MB of files`;
      if (count > maxFiles) return `it left more than ${maxFiles} files`;
      const target = join(to, path);
      try {
        await mkdir(dirname(target), { recursive: true });
        // Never over something: a second entry of a name is none a tool writes.
        await writeFile(target, size ? await read(body, size) : "", { flag: "wx" });
        const time = number(h, 136, 12);
        await utimes(target, time, time);
      } catch { /* a file where a folder should be */ }
    }
  } finally { await file.close(); }
}

/**
 * Brings the files of a step out of its VM: /fx/out, and below `work/` the plain files the project's `glob` can mean, by their folder and ending.
 * @param {Ctx} ctx @param {string} vm @param {string} to a new folder @param {{glob: string|null, paths?: string[]}} what `paths`: files or folders of the repo
 * @returns {Promise<string|null>} why not everything is there; null: it is
 */
export async function bringOut(ctx, vm, to, { glob, paths = [] }) {
  const parts = glob?.split("/") ?? [], literal = parts.findIndex((part) => /[*?]/.test(part));
  const start = parts.slice(0, literal < 0 ? undefined : literal).join("/"), [ending] = /\.\w+$/.exec(glob ?? "") ?? [""];
  const copy = `-exec sh -c 'for f; do d="${GUEST.out}/work/\${f%/*}"; mkdir -p "$d" && cp -p "$f" "$d/"; done' sh {} +`;
  const finds = [...glob === null ? [] : [`find ${shWord(`./${start}`)} -type f${ending ? ` -name ${shWord(`*${ending}`)}` : ""} ${copy}`],
    ...paths.map((p) => `find ${shWord(`./${p}`)} -type f ${copy}`)];
  if (finds.length) await runInVm(ctx, vm, `${finds.map((f) => `${f} 2>/dev/null`).join("\n")}\n:`, { root: true, timeoutMs: 5 * 60_000 });
  const tar = `${to}.tar`;
  try {
    await fileFromVm(ctx, vm, `tar -cf - -C ${GUEST.out} .`, tar, MAX_BYTES + 100_000_000);
    if ((await stat(tar)).size === 0) return "its files did not come out of the VM";
    return await unpack(tar, to);
  } finally { await rm(tar, { force: true }); }
}

/** Can --bring take it: a path below the repo, and nothing of any git repo's own? git runs commands that its config names. @param {string} path */
export const isBringable = (path) => { const at = placeOf(path); return at !== null && !at.split("/").some((part) => part.toLowerCase() === ".git"); };

/**
 * Copies files that came out of a VM into the worktree, in place of the old ones, whose mode they keep. Never through a link: what is one there is
 * replaced, and a folder that is one is left alone.
 * @param {string} from the folder of bringOut @param {string} dir the worktree @param {string[]} paths what was asked for
 * @returns {Promise<{brought: string[], problems: string[]}>} sorted
 */
export async function bringBack(from, dir, paths) {
  const root = join(from, "work"), asked = paths.map((p) => normalize(p).replace(/\/$/, ""));
  const names = (await filesBelow(root)).map((f) => relative(root, f)).sort();
  /** @type {string[]} */
  const brought = [];
  const problems = asked.filter((p) => !names.some((n) => n === p || n.startsWith(`${p}/`))).map((p) => `${oneLine(p)} is no file and no folder with files in the VM`);
  const wanted = names.filter((n) => asked.some((p) => n === p || n.startsWith(`${p}/`))), own = wanted.filter((n) => !isBringable(n)).length;
  if (own) problems.push(`${own} ${own === 1 ? "file" : "files"} in a .git folder stayed in the VM`);
  for (const name of wanted.filter(isBringable)) {
    const to = join(dir, name);
    try {
      const mode = await lstat(to).then((s) => s.isFile() ? s.mode : null, () => null);
      await freePlace(dir, to);
      if (!await copyPlainFile(join(root, name), to)) throw new Error("it cannot be read");
      if (mode !== null) await chmod(to, mode & 0o777);
      brought.push(name);
    } catch (e) { problems.push(`${oneLine(name)} was not copied: ${oneLine(/** @type {Error} */ (e).message)}`); }
  }
  return { brought, problems };
}
