// Which command runs only the tests that failed in an e2e step: the step's own command with Playwright's --last-failed. It decides when
// a red step turns green, so there is one only when one Playwright run starts for sure, gets the flag, and lists every test that has not
// passed. When in doubt there is none: the human can still write one into factory/project.json (docs/manual.md, "Rerun only what failed").
// So this is a list of what is known to work, not of what is known to go wrong.
// A check during a job uses it by itself. It cannot see a test that is red only because of what another one left behind, and green alone:
// that is why a --full check, the one factory merge needs, always repeats the whole step.
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { stepKey } from "./affected.js";
import { readPlainBytes } from "./files.js";

/** @typedef {import("./affected.js").Step} Step */

/** For a second run: a test that is red twice has a trace, also when the project makes none in the first run, which costs time. */
export const TRACE = "--trace retain-on-failure";
/** The second run of a step without a `rerun` of its own: only what failed. @param {Player} player @param {string} [lists] the options of the first run */
export const redOnly = (player, lists) => player.add([lists, "--last-failed", TRACE].filter(Boolean).join(" "));
/** Words a shell takes as they are, one space apart. */
const PLAIN = /^[\w@%+=:,./-]+(?: +[\w@%+=:,./-]+)*$/;
const PLAYS = /\bplaywright\s+test\b/;
/**
 * Options that leave the list whole. Others cut the run short (--max-failures, --debug, --global-timeout: a test that is interrupted is not
 * listed), run another set of tests (--config) or make a run without tests green (--pass-with-no-tests, --shard, --only-changed, --test-list).
 */
const SAFE = new Set(["--project", "--workers", "-j", "--grep", "-g", "--grep-invert", "-G", "--reporter", "--retries", "--timeout", "--trace",
  "--headed", "--quiet", "--fully-parallel", "--forbid-only", "--output"]);
/** The same for a config, also in a comment: telling one from code for sure takes a parser. With readFile its settings may stand in another file. */
const UNSAFE = /\b(?:maxFailures|globalTimeout|shard|readFile(?:Sync)?)\b/;
const EXTENSIONS = ["ts", "js", "mts", "mjs", "cts", "cjs"];
/** Packages a config may import: none of them holds settings of its own. */
export const PACKAGES = ["@playwright/test", "@playwright/test/reporter", "playwright", "playwright/test", "dotenv"];
/** What may stand before `playwright test` in a script: it runs in the same folder and gets all options. */
const STARTER = /^(?:(?:[A-Za-z_]\w*=[\w@%+:,./-]*|cross-env|npx|pnpm\s+exec|xvfb-run|-a)\s+)*$/;

/**
 * Lines of a shell file that may change what the last line starts: other arguments (shift, set with more than options, a function has its own),
 * another folder, or another shell file, which can do all of it or start Playwright too.
 */
const CHANGES = [/^\s*shift\b/, /(?:^|[;&|('"]|\b(?:then|do|else)\s)\s*set\s+(?!(?:[-+]\w+(?:\s+(?:pipefail|errexit|nounset|xtrace))?\s*)+(?:$|[;&|)'"]))/, /^\s*(?:function\s|[\w-]+\s*\(\s*\))/,
  /^\s*\(/, /(?:^|[\s;&|(])(?:cd|pushd|-C|--chdir|--cwd|--dir|--prefix)(?:[\s=]|$)/, /(?:^|[\s;&|(])(?:source|\.)\s/, /\.sh\b|(?:^|[\s;&|("'])\.\/\w/];

/** Why there is no offer; thrown, so each check below is one line. */
class NoOffer extends Error {}

/** @param {string} path relative to the repo */
function inRepo(path) {
  const p = normalize(path);
  if (isAbsolute(p) || p === ".." || p.startsWith("../")) throw new NoOffer(`${path} is outside the repo`);
  return p;
}

/** A file's text, null when it is missing. A link is not followed. @param {string} repo @param {string} path */
async function textOf(repo, path) {
  const bytes = await readPlainBytes(join(repo, path)).catch(() => /** @type {const} */ (false));
  if (bytes === false) throw new NoOffer(`${path} cannot be read`);
  return bytes ? bytes.toString("utf8") : null;
}

/** @param {string} repo @param {string} path @returns {Promise<any>} any: JSON of any shape; null when there is none */
async function jsonOf(repo, path) {
  try { return JSON.parse(/** @type {string} */ (await textOf(repo, path))); } catch { return null; }
}

/** @param {string[]} words what Playwright gets */
function checkOptions(words) {
  const other = words.find((w) => w.startsWith("-") && !SAFE.has(w.split("=")[0]));
  if (other) throw new NoOffer(`with ${other.split("=")[0]} a rerun could miss tests`);
}

/**
 * The parts of `[cd <dir> && ]pnpm|npm [--dir <dir>] [run] <script> …`, `… exec playwright test …` or `npx playwright test …`.
 * @param {string} command
 * @returns {{folder: string, script: string|null, args: string[], glue: string}} `script` null: the command starts Playwright itself; `args`: what it gets;
 *   `glue`: what stands between the command and an option for Playwright
 */
function partsOf(command) {
  const [, cd = "", rest] = /** @type {RegExpExecArray} */ (/^(?:cd (\S+) && )?([^]*)$/.exec(command));
  if (!PLAIN.test(rest) || (cd && !PLAIN.test(cd))) throw new NoOffer("the step is more than one plain command");
  const [pm, ...words] = rest.split(/ +/);
  if (!["pnpm", "npm", "npx"].includes(pm)) throw new NoOffer("only pnpm, npm and npx are known here");
  let dir = "";
  if (pm !== "npx") {
    const own = /^--(?:dir|prefix)=(.+)$/.exec(words[0] ?? "");
    if (own) { dir = own[1]; words.shift(); }
    else if (["--dir", "-C", "--prefix"].includes(words[0])) [, dir = ""] = words.splice(0, 2);
  }
  const folder = inRepo(cd && isAbsolute(dir) ? dir : join(cd, dir));
  let glue = " ";
  if (pm === "npm") {
    // An option before the first "--" is npm's own, also behind the script: -w and --prefix there run the script of another folder.
    const dashes = words.indexOf("--");
    const own = words.slice(0, dashes < 0 ? undefined : dashes).find((w) => w.startsWith("-"));
    if (own) throw new NoOffer(`npm takes "${own}" for itself there`);
    // It takes the first "--" away and hands on what follows; pnpm and npx hand everything on.
    if (dashes < 0) glue = " -- ";
    else words.splice(dashes, 1);
  }
  if (pm === "npm" && words[0] === "exec" && dir) throw new NoOffer(`npm exec does not run in "${dir}"`);
  const isDirect = pm === "npx" || words[0] === "exec" || (pm === "pnpm" && words[0] === "playwright");
  if (isDirect) {
    if (words[0] === "exec") words.shift();
    if (words[0] !== "playwright" || words[1] !== "test") throw new NoOffer(`"${words[0] ?? pm}" is not known here`);
    return { folder, script: null, args: words.slice(2), glue };
  }
  if (words[0] === "run") words.shift();
  else if (pm === "npm") throw new NoOffer(`"${words[0] ?? pm}" is not known here`);
  if (!words.length) throw new NoOffer("the step names no script");
  if (words[0].startsWith("-")) throw new NoOffer(`"${words[0]}" is not known here`);
  return { folder, script: words[0], args: words.slice(1), glue };
}

/** Does `text` start Playwright, by itself or through another script of package.json it names? @param {Record<string, unknown>} scripts @param {unknown} text @param {string[]} seen */
function startsPlaywright(scripts, text, seen) {
  if (typeof text !== "string") return false;
  if (PLAYS.test(text)) return true;
  for (const word of text.match(/[\w:.@/-]+/g) ?? []) {
    if (seen.includes(word) || !Object.hasOwn(scripts, word)) continue;
    seen.push(word);
    if (startsPlaywright(scripts, scripts[word], seen)) return true;
  }
  return false;
}

/** A shell file that starts Playwright only with exec, and hands its arguments on. @param {string} repo @param {string} path @returns {Promise<string>} its other lines */
async function checkShellFile(repo, path) {
  const body = await textOf(repo, path);
  if (body === null) throw new NoOffer(`${path} cannot be read`);
  const code = body.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)), starts = code.filter((l) => PLAYS.test(l));
  if (!starts.length) throw new NoOffer(`${path} does not start "playwright test" itself`);
  for (const line of starts) {
    // exec ends the shell: however many of these lines there are, only one of them runs. What comes from a variable or in quotes could be any option.
    // One list of words, "${name[@]}", may stand before it (project-a's unshare …).
    const m = /^\s*exec\s+(?:"\$\{\w+\[@\]\}"\s+)?([^;&|#]*)\bplaywright\s+test((?:\s+[\w@%+=:,./-]+)*)\s+"\$@"\s*$/.exec(line);
    if (!m || !STARTER.test(m[1])) throw new NoOffer(`${path} must start Playwright with exec, plain options and "$@" on every line that does`);
    checkOptions(m[2].trim().split(/\s+/));
  }
  const others = code.filter((l) => !starts.includes(l));
  if (others.some((l) => CHANGES.some((c) => c.test(l))))
    throw new NoOffer(`${path} changes its arguments or its folder before Playwright starts, or runs another shell file`);
  return others.join("\n");
}

/** The script starts Playwright exactly once, as its last command, or is a shell file that does.
 * @param {string} repo @param {string} folder @param {Record<string, unknown>} scripts @param {string} name */
async function checkScript(repo, folder, scripts, name) {
  const text = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
  if (typeof text !== "string") throw new NoOffer(`${join(folder, "package.json")} has no script "${name}"`);
  const moreThanOnce = () => new NoOffer(`the script ${name} starts Playwright more than once`);
  if ([`pre${name}`, `post${name}`].some((hook) => Object.hasOwn(scripts, hook) && startsPlaywright(scripts, scripts[hook], [name]))) throw moreThanOnce();
  const file = /^(?:(?:bash|sh)\s+([\w./-]+)|(\.\/[\w./-]+))$/.exec(text.trim());
  if (file) {
    if (startsPlaywright(scripts, await checkShellFile(repo, inRepo(join(folder, file[1] ?? file[2]))), [name])) throw moreThanOnce();
    return;
  }
  if (!PLAYS.test(text)) throw new NoOffer(`the script ${name} does not start "playwright test" itself`);
  const before = text.split("&&"), last = /** @type {string} */ (before.pop()).trim();
  if (PLAYS.test(last) && startsPlaywright(scripts, before.join("&&"), [name])) throw moreThanOnce();
  // What a package manager hands on goes to the end of the script.
  const m = /^([^]*?)\bplaywright\s+test((?:\s+[\w@%+=:,./-]+)*)$/.exec(last);
  if (!m) throw new NoOffer(`Playwright is not the last command of the script ${name}`);
  if (/(?:^|[\s;&|("'])(?:cd|pushd)\s/.test(text)) throw new NoOffer(`the script ${name} changes its folder before Playwright starts`);
  if (!STARTER.test(m[1])) throw new NoOffer(`what stands before "playwright test" in the script ${name} is not known here`);
  checkOptions(m[2].trim().split(/\s+/));
}

/** The files `import … from "<name>"` can mean: a .js there is often a .ts on disk. @param {string} path */
export const filesOf = (path) => [path, ...EXTENSIONS.flatMap((e) => [`${path}.${e}`, join(path, `index.${e}`)]), path.replace(/\.([mc]?)js$/, ".$1ts")];

/** The config in this folder and what it imports have none of UNSAFE. @param {string} repo @param {string} folder */
async function checkConfig(repo, folder) {
  const todo = EXTENSIONS.map((e) => join(folder, `playwright.config.${e}`)), configs = todo.length;
  for (let i = 0; i < todo.length; i++) {
    const path = todo[i], text = await textOf(repo, path);
    if (text === null) continue;
    const word = UNSAFE.exec(text);
    if (word) throw new NoOffer(`${path} has ${word[0]}: a rerun could miss tests`);
    if (path.endsWith(".json")) continue;
    if (/\b(?:require|import)\s*\(\s*(?!(?:"[^"\n]+"|'[^'\n]+')\s*\))/.test(text)) throw new NoOffer(`${path} imports a file whose name is not written there`);
    for (const [, name] of text.matchAll(/\b(?:from|import|require\s*\(|import\s*\()\s*["']([^"'\n]+)["']/g)) {
      if (isBuiltin(name) || PACKAGES.includes(name)) continue;
      const found = [];
      if (/^\.\.?(?:\/|$)/.test(name)) {
        inRepo(join(dirname(path), name));
        // All of them: base.ts and base.js can both be there, and which one counts is Playwright's choice.
        for (const f of filesOf(join(dirname(path), name))) if (await textOf(repo, f).catch(() => null) !== null) found.push(f);
      }
      if (!found.length || todo.length > configs + 50) throw new NoOffer(`${path} imports "${name}", which is not read here`);
      todo.push(...found.filter((f) => !todo.includes(f)));
    }
  }
}

/** Playwright lists tests that never ran only from 1.63 on. @param {unknown} version `^1.66.0` or `1.66.0` */
function listsAll(version) {
  const m = /^(?:[\^~]|>=)?\s*(\d+)\.(\d+)(?:\.[\w.+-]+)?$/.exec(String(version).trim());
  return m !== null && (Number(m[1]) > 1 || (m[1] === "1" && Number(m[2]) >= 63));
}

/** How a step hands options to its one Playwright run. `add`: its command with them; `packages`: what package.json there takes from outside the repo.
 *  @typedef {{add: (options: string) => string, packages: string[], why?: undefined}} Player */

/** The command that runs only what failed in the step `e2e`, or why there is none. Never throws.
 *  @param {string} repo @param {string} e2e @returns {Promise<{command: string, why?: undefined}|{why: string, command?: undefined}>} */
export async function lastFailed(repo, e2e) {
  const player = await playwrightRun(repo, e2e);
  return player.why === undefined ? { command: player.add("--last-failed") } : { why: player.why };
}

/**
 * How the step `e2e` hands an option to Playwright, or why nobody can tell. Reads package.json, the script it names and the Playwright config
 * with its imports in `repo`. Never throws.
 * @param {string} repo @param {string} e2e @returns {Promise<Player|{why: string, add?: undefined, packages?: undefined}>}
 */
export async function playwrightRun(repo, e2e) {
  try {
    const command = e2e.trim();
    const { folder, script, args, glue } = partsOf(command);
    checkOptions(args);
    const file = join(folder, "package.json"), pkg = await jsonOf(repo, file);
    if (typeof pkg !== "object" || pkg === null) throw new NoOffer(`${file} cannot be read`);
    const version = pkg.devDependencies?.["@playwright/test"] ?? pkg.dependencies?.["@playwright/test"];
    if (typeof version !== "string") throw new NoOffer(`${file} has no @playwright/test`);
    // The lowest version package.json allows is enough; else the one that is installed.
    if (!listsAll(version) && !listsAll((await jsonOf(repo, join(folder, "node_modules/@playwright/test/package.json")))?.version))
      throw new NoOffer("Playwright 1.63 or newer is needed: an older one does not list tests that never ran");
    const scripts = Object(pkg.scripts);
    if (script !== null) await checkScript(repo, folder, scripts, script);
    else if (Object.hasOwn(scripts, "playwright")) throw new NoOffer(`${file} has a script called playwright`);
    await checkConfig(repo, folder);
    return { add: (options) => `${command}${glue}${options}`, packages: [pkg.dependencies, pkg.devDependencies].flatMap((d) => Object.entries(Object(d)))
      .filter(([, version]) => !/^(?:workspace|link|file|portal):/.test(String(version))).map(([name]) => name) };
  } catch (e) {
    return { why: e instanceof NoOffer ? e.message : `the step cannot be read (${/** @type {Error} */ (e).message})` };
  }
}

/**
 * The steps of a check with what repeats a red one: the command in factory/project.json, for an e2e step without one the command that fits,
 * and in a --full check the whole step (`why`), also for a step that keeps the project's `rerun`: its command may need the folder for the
 * list. Reads the checked worktree. Never throws.
 * @param {string} dir the checked worktree @param {import("./config.js").ProjectConfig} config @param {Step[]} steps from stepsFor @param {boolean} full
 * @returns {Promise<{steps: Step[], why: Map<string, string>, players: Map<string, Player>}>} by stepKey: `why` the whole step runs again although
 *   nobody turned that on; `players`: the e2e steps that are one Playwright run
 */
export async function withReruns(dir, config, steps, full) {
  /** @type {Map<string, string>} */
  const why = new Map();
  /** @type {Map<string, Player>} */
  const players = new Map();
  /** @type {Step[]} */
  const out = [];
  for (const step of steps) {
    const { component, kind, command } = step;
    const run = component !== null && kind === "e2e" ? await playwrightRun(dir, command) : null;
    if (run?.why === undefined && run) players.set(stepKey(step), run);
    const own = component !== null && (kind === "test" || kind === "e2e") ? config.components[component].rerun?.[kind] : null;
    // null: turned off, or a step that never has one. A test step has only what the project sets.
    const none = own === null || (own === undefined && kind !== "e2e");
    /** @type {{command?: string, why?: string}} */
    const found = none ? {} : full ? { command: own, why: "a --full check repeats everything" } : own !== undefined ? { command: own }
      : run?.why === undefined ? { command: run ? redOnly(run) : undefined } : { why: run.why };
    if (found.why !== undefined) why.set(stepKey(step), found.why);
    out.push(found.command === undefined ? step : { ...step, rerun: found.command });
  }
  return { steps: out, why, players };
}
