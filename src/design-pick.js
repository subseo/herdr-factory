// The human's pick in the design check (factory approve | rework … --design <v|none>): the checks
// against JOB/design/ and the chosen.* files (the lead's input). approve.js records the pick on the
// board (designPick, what factory go checks) and sends the lead its message.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { ARTBOARD, DESIGN_VALUE, hasCurrentRender, irregularFiles, listArtboards } from "./design.js";
import { FactoryError } from "./errors.js";
import { NOT_A_PLAIN_FILE, copyPlainFile, readPlainText, writeTextAtomic } from "./files.js";

export const DESIGN_CHECK = "design check";

/** chosen.md for a waived design. */
export const WAIVED = "Picked: none (the human waived the design)\n";

/**
 * The --design value, or null when it was not given; exit 2 when it is neither none nor a letter.
 * @param {unknown} value @returns {string|null}
 */
export function designValue(value) {
  if (value === undefined) return null;
  if (typeof value === "string" && (value === "none" || ARTBOARD.test(value))) return value;
  throw new FactoryError(DESIGN_VALUE, 2);
}

/** `<A|B>` @param {string[]} letters */
const choice = (letters) => `<${letters.join("|")}>`;

/**
 * The refusal for approve or rework without --design on a job in the design check.
 * @param {string} dir the design dir @param {string} id @param {"approve"|"rework"} command
 * @returns {Promise<FactoryError>}
 */
export async function noPickError(dir, id, command) {
  const letters = await listArtboards(dir);
  if (command === "rework")
    return new FactoryError(`${id} waits for the design check: pick with factory rework ${id} <file> --design ${choice([...letters, "none"])}; `
      + "a change request goes to the designer as JOB/design/notes-<n>.md", 3);
  if (!letters.length)
    return new FactoryError(`${id} waits for the design check and JOB/design/ has no artboards yet: run the designer first `
      + `(factory approve ${id} --design none only on the human's explicit word)`, 3);
  return new FactoryError(`${id} waits for the design check: pick one: factory approve ${id} --design ${choice(letters)} `
    + "(none only on the human's explicit word)", 3);
}

/**
 * Exit 3 unless v is an artboard with a current render (v.html, v.md, v.png as regular files and
 * a render.json entry that is ok and matches v.html's sha256).
 * @param {string} dir @param {string} id @param {string} v an artboard letter
 * @param {string} pick the command a new pick runs, up to `--design` (e.g. `factory approve <id>`)
 */
export async function assertPickable(dir, id, v, pick) {
  const letters = await listArtboards(dir);
  if (!letters.includes(v)) throw new FactoryError(`${id} has no artboard ${v}: pick one: ${pick} --design ${choice(letters)}`, 3);
  // Before any hash or read: a symlink could point anywhere, a FIFO would block.
  const [irregular] = await irregularFiles(dir, ["html", "md", "png"].map((ext) => `${v}.${ext}`));
  if (irregular)
    throw new FactoryError(`${id}: ${irregular} is not a plain file: the designer writes ${v} again, then factory design render ${id}`, 3);
  if (!(await hasCurrentRender(dir, v)))
    throw new FactoryError(`${id}: ${v} has no current render: render ${v} again: factory design render ${id}`, 3);
}

/**
 * Writes the pick: v's HTML and PNG as chosen.html and chosen.png, then chosen.md (`Picked: v`
 * and v.md). An old chosen.html and chosen.png are removed first and the copies never replace a
 * file, so a pick never writes through an old symlink; chosen.md's rename replaces a link.
 * `none` removes chosen.html and chosen.png and writes only chosen.md.
 * @param {string} dir @param {string} v a checked letter (assertPickable) or "none"
 */
export async function writePick(dir, v) {
  for (const f of ["chosen.html", "chosen.png"]) await rm(join(dir, f), { force: true });
  if (v === "none") {
    await writeTextAtomic(join(dir, "chosen.md"), WAIVED);
    return;
  }
  // assertPickable checked the paths; the copies check the opened files again, so a link swapped in since is refused.
  const notPlain = (/** @type {string} */ f) => new FactoryError(`${f} ${NOT_A_PLAIN_FILE}: the designer writes ${v} again, then factory design render`, 3);
  for (const ext of ["html", "png"])
    if (!(await copyPlainFile(join(dir, `${v}.${ext}`), join(dir, `chosen.${ext}`)))) throw notPlain(`${v}.${ext}`);
  const md = await readPlainText(join(dir, `${v}.md`));
  if (md === null) throw notPlain(`${v}.md`);
  await writeTextAtomic(join(dir, "chosen.md"), `Picked: ${v}\n\n${md}`);
}
