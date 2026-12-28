// The pi program (pi.dev) and its pi-code package. Every call runs in the home folder, so
// pi manages the user-level install, never a repo's .pi/ settings.
/** @typedef {import("./ctx.js").Ctx} Ctx */

// pi-code is a third-party npm package (https://github.com/ilovepixelart/pi-code): the factory
// installs a known version, never whatever is latest.
export const PI_CODE_VERSION = "1.10.3";
export const PI_CODE_SPEC = `npm:pi-code@${PI_CODE_VERSION}`;
export const PI_INSTALL_HINT = "install it with curl -fsSL https://pi.dev/install.sh | sh (see https://pi.dev)";

/** @param {Ctx} ctx @param {string[]} args */
export const runPi = (ctx, args) => ctx.run("pi", args, { cwd: ctx.home });

/** @param {Ctx} ctx @returns {Promise<boolean>} */
export async function hasPi(ctx) { return (await runPi(ctx, ["--version"])).code === 0; }

// A whole word `pi-code`, optionally `npm:` before and `@<version>` after; not `pi-code-extra`.
const PI_CODE_RE = /(?<![\w@/:.-])(npm:)?pi-code(?:@(\S+))?(?![\w.-])/;

/** @param {string} listOutput */
export const listsPiCode = (listOutput) => PI_CODE_RE.test(listOutput);

/** The pi-code version `pi list` shows, null if it shows none or no pi-code. @param {string} listOutput @returns {string|null} */
export const piCodeVersion = (listOutput) => listOutput.match(PI_CODE_RE)?.[2] ?? null;

/**
 * The pi-code source as `pi list` shows it (`npm:pi-code@1.10.3`, `npm:pi-code`), so
 * `pi remove` names the same source; PI_CODE_SPEC when the listing has no npm source.
 * @param {string} listOutput
 */
export function piCodeSource(listOutput) {
  const m = listOutput.match(PI_CODE_RE);
  return m?.[1] ? m[0] : PI_CODE_SPEC;
}

/** `pi list` output, or null when pi list fails. @param {Ctx} ctx @returns {Promise<string|null>} */
export async function piList(ctx) {
  const r = await runPi(ctx, ["list"]);
  return r.code === 0 ? r.stdout : null;
}
