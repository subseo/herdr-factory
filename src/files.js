// Small file helpers. JSON and state files are written atomically (tmp + rename).
import { constants } from "node:fs";
import { readFile, readdir, writeFile, rename, mkdir, access, lstat, open } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { FactoryError } from "./errors.js";

/** @param {unknown} v @returns {v is string[]} */
export const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** A plain JSON object, no array and no null. @param {any} v @returns {v is Record<string, any>} */
export const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** @template T @param {string} path @param {T} fallback @returns {Promise<any|T>} */
export async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return fallback; }
}

/** @param {string} path @param {string|Uint8Array} text @param {number} [mode] of the file; without it a new file's usual one */
export async function writeTextAtomic(path, text, mode) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, text, { mode });
  await rename(tmp, path);
}

/**
 * Creates the next free `<prefix><n>.md` in dir (n from 1) with text and returns its path. Each try
 * creates the file exclusively (O_EXCL, which also refuses a symlink), so two callers at once get
 * two files and nothing already there is replaced.
 * @param {string} dir @param {string} prefix @param {string} text @returns {Promise<string>}
 */
export async function createNumbered(dir, prefix, text) {
  await mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const path = join(dir, `${prefix}${n}.md`);
    try {
      await writeFile(path, text, { flag: "wx" });
      return path;
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
    }
  }
}

/** @param {string} path @param {unknown} value @param {number} [mode] */
export const writeJsonAtomic = (path, value, mode) => writeTextAtomic(path, JSON.stringify(value, null, 2) + "\n", mode);

/** @param {string} path */
export const exists = (path) => access(path).then(() => true, () => false);

/**
 * True when path is a regular file itself: a symlink (even to a file), folder, FIFO or missing path is not.
 * @param {string} path @returns {Promise<boolean>}
 */
export const isRegularFile = (path) => lstat(path).then((s) => s.isFile(), () => false);

/**
 * Everything below a folder that is no folder itself, at any depth. A link is an entry and is not followed, except when `root`
 * is one. A folder that is missing or cannot be read has nothing.
 * @param {string} root @returns {Promise<string[]>}
 */
export async function filesBelow(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(entries.map((e) => e.isDirectory() ? filesBelow(join(root, e.name)) : [join(root, e.name)]));
  return nested.flat();
}

/**
 * What lies on the way from the folder `root` down to `path`, itself included, and is no real folder: a link, also to a folder, or a file.
 * null: they are real or missing. Whatever is written or removed below a link happens in the folder it points to.
 * @param {string} root @param {string} path @returns {Promise<string|null>} the first one
 */
export async function blockedAt(root, path) {
  let at = root;
  for (const part of relative(root, path).split(sep)) {
    at = join(at, part);
    const st = await lstat(at).catch(() => null);
    if (st && !st.isDirectory()) return at;
  }
  return null;
}

/** The first `max` names for a message, and how many more there are. @param {string[]} names @param {number} max */
export const someOf = (names, max) => `${names.slice(0, max).join(", ")}${names.length > max ? ` and ${names.length - max} more` : ""}`;

/** A text somebody else wrote (a status or slot file, herdr, a process) on one line: it cannot pose as a line of its own or steer the terminal. @param {unknown} v */
export const oneLine = (v) => String(v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");

/** A time for the human, by their own clock: `2026-12-26 10:36`. @param {string|number} time ISO or epoch ms */
export const localTime = (time) => {
  const d = new Date(time), two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** At most `max` characters of a text; `…` stands for the rest. @param {string} text @param {number} max */
export const cut = (text, max) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** The reason text after a file's name when it is skipped (parallel to NOT_A_FOLDER in design.js). */
export const NOT_A_PLAIN_FILE = "is not a plain file (a symlink, hard link, folder or FIFO)";

/**
 * True when an lstat result is a regular file with no other hard link (nlink 1). What factory merge
 * commits must pass: a hard link to ~/.ssh/id_ed25519 is a regular file to lstat too.
 * @param {import("node:fs").Stats} st @returns {boolean}
 */
export const isPlainFile = (st) => st.isFile() && st.nlink === 1;

/** @param {string} path @returns {Promise<string|null>} */
export const readText = (path) => readFile(path, "utf8").catch(() => null);

/**
 * The bytes of path when it is a plain file: null when missing, false when it is a symlink, hard link,
 * folder or FIFO. The file is opened without following a link (O_NOFOLLOW; O_NONBLOCK so a FIFO does
 * not block) and the open file is checked, so an agent cannot swap in a link between check and read.
 * @param {string} path @returns {Promise<Buffer|null|false>}
 */
export async function readPlainBytes(path) {
  let fh;
  try { fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { return /** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT" ? null : false; }
  try { return isPlainFile(await fh.stat()) ? await fh.readFile() : false; }
  finally { await fh.close(); }
}

/**
 * Copies `from` to the new file `to` only when `from` is a plain file (readPlainBytes); false when it
 * is not or is missing. Never writes through an existing `to` (EEXIST).
 * @param {string} from @param {string} to @returns {Promise<boolean>}
 */
export async function copyPlainFile(from, to) {
  const bytes = await readPlainBytes(from);
  if (!bytes) return false;
  await writeFile(to, bytes, { flag: "wx" });
  return true;
}

/**
 * The text of a file only when it is a plain file (readPlainBytes), else null: a symlink or hard link is never
 * read, so what goes into git never comes from elsewhere on the disk. @param {string} path @returns {Promise<string|null>}
 */
export const readPlainText = async (path) => { const bytes = await readPlainBytes(path); return bytes ? bytes.toString("utf8") : null; };

/**
 * The text of a file the CLI rewrites and commits (factory/backlog.md, factory/lessons.md, a capability
 * document), or null when it is missing. Exit 3 when it is not a plain file: the rewrite would turn a
 * link's target (e.g. ~/.ssh/id_ed25519) into a plain file in REPO, and the next commit would take it.
 * @param {string} path @param {string} name the path to name in the message, e.g. factory/backlog.md
 * @returns {Promise<string|null>}
 */
export async function readCommittedText(path, name) {
  const bytes = await readPlainBytes(path);
  if (bytes === false) throw new FactoryError(`${name} ${NOT_A_PLAIN_FILE}: make it a plain file in REPO, then run the command again`, 3, { path: name });
  return bytes ? bytes.toString("utf8") : null;
}
