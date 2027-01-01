// factory manager claim: sets managerAddress to this terminal. The manager used to write it into
// board.json by hand, which the board guard denies; here the CLI sets it inside the board lock.
// Run it in the main checkout (the manager's session), not in a job or task worktree.
import { realpath } from "node:fs/promises";
import { basename, sep } from "node:path";
import { register } from "../cli.js";
import { readBoard, updateBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { oneLine } from "../files.js";
import { isActive } from "./job.js";
import { hcList, herdrSpaces, whereIs } from "../herdr.js";
import { cleanedLine, sweepBeside } from "../old-data.js";
import { repoRoot } from "../repo.js";
import { startRelease } from "../release.js";
import { waitsForQuiet } from "../staging.js";
import { goOn } from "../staging-check.js";
import { startWatch } from "../watch-start.js";

const USAGE = "factory manager claim [--takeover] [--harness claude|codex]";

/** @param {string} p */
const real = (p) => realpath(p).catch(() => p);
/** The board's managerAddress, null when unset or not a string. @param {unknown} v */
const addressOf = (v) => typeof v === "string" && v ? v : null;

/** A shell word in single quotes. @param {string} s */
const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * herdr starts a split or tab in the focused terminal's start folder and a new terminal in its
 * space's folder (empty: home), not where a `cd` went: a manager started elsewhere sends the
 * human's next shell into another repo. A folder inside REPO is fine. Best effort: an answer it
 * cannot read gives no warning, and nothing here fails the claim, which is already written.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} address @returns {Promise<string[]>}
 */
async function folderWarnings(ctx, repo, address) {
  try {
    const want = await real(repo);
    const inRepo = async (/** @type {string} */ p) => { const r = await real(p); return r === want || r.startsWith(want + sep); };
    const fix = `herdr-app do space.new ${quoted(JSON.stringify({ name: basename(repo), folder: repo, argv: ["claude"] }))}, type /factory there, then close the old space`;
    /** @type {string[]} */ const warnings = [];
    const start = (await hcList(ctx).catch(() => [])).find((t) => t.address === address)?.cwd;
    if (typeof start === "string" && start && !(await inRepo(start)))
      warnings.push(`this terminal was started in ${oneLine(start)}, not in ${repo}: herdr opens new panes and tabs beside it there. Start the manager in a terminal opened in ${repo}: ${fix}`);
    const space = whereIs((await herdrSpaces(ctx)) ?? [], address)?.space;
    // A remote space's folder is on another machine: nothing to compare here.
    if (space && !space.machine && typeof space.folder === "string") {
      const folder = space.folder || ctx.home;
      if (!(await inRepo(folder)))
        warnings.push(`the herdr space ${oneLine(space.name ?? space.id)} starts new terminals in ${oneLine(folder)}, not in ${repo}: ${fix}`);
    }
    return warnings;
  } catch { return []; }
}

register("manager claim", {
  summary: "Make this terminal the manager: set managerAddress in board.json under the lock",
  usage: USAGE,
  options: { takeover: { type: "boolean" }, harness: { type: "string" } },
  async run(ctx, { positionals, values }) {
    if (positionals.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    // The manager's harness: a codex manager has no band, so factory ask sends it lead questions.
    // factory manager start tells it through FACTORY_MANAGER_HARNESS, so a claim without the flag
    // (the skill's --takeover too) keeps it.
    const started = ctx.env.FACTORY_MANAGER_HARNESS;
    const harness = values.harness ?? (started === "codex" ? "codex" : "claude");
    if (harness !== "claude" && harness !== "codex") throw new FactoryError(`--harness is claude or codex, not ${harness}`, 2);
    const address = ctx.env.HC_TERMINAL_ID;
    if (!address) throw new FactoryError("factory manager claim runs in a herdr terminal: HC_TERMINAL_ID is not set", 2);
    const repo = await repoRoot(ctx);
    const top = await ctx.run("git", ["rev-parse", "--show-toplevel"], { cwd: ctx.cwd });
    if (top.code !== 0 || (await real(top.stdout.trim())) !== (await real(repo)))
      throw new FactoryError("factory manager claim is only for the manager's own terminal in the main checkout: an agent reports to the manager instead", 3);
    const old = addressOf((await readBoard(repo)).managerAddress);
    if (old && old !== address && values.takeover !== true) {
      const live = (await hcList(ctx)).some((t) => t.address === old);
      if (live) throw new FactoryError(`the manager ${old} is live: ask the human, then factory manager claim --takeover`, 3, { old, address });
    }
    // The live check ran outside the lock: a claim that wrote meanwhile was not checked against.
    await updateBoard(repo, (b) => {
      if (addressOf(b.managerAddress) !== old)
        throw new FactoryError("managerAddress changed while claiming: run factory manager claim again", 3, { old, now: b.managerAddress });
      b.managerAddress = address;
      b.managerHarness = harness;
    });
    const warnings = await folderWarnings(ctx, repo, address);
    // After a reboot herdr resumes the leads, not the watch; and jobs may run from before a kit update.
    const now = await readBoard(repo);
    if (now.auto.on || now.jobs.some((j) => isActive(j.stage)) || await loadConfig(repo).then((config) => waitsForQuiet(now, config), () => false)) {
      const noWatch = await startWatch(ctx, repo);
      if (noWatch) warnings.push(noWatch);
    }
    warnings.push(...await goOn(ctx, repo));
    const notReleased = await startRelease(ctx, repo);
    if (notReleased) warnings.push(notReleased);
    const swept = await sweepBeside(ctx, repo);
    warnings.push(...swept.warnings);
    return { data: { old, address, cleaned: swept.cleaned, warnings },
      text: [`managerAddress: ${old ?? "none"} -> ${address}`, ...cleanedLine(swept.cleaned), ...warnings.map((w) => `warning: ${w}`)].join("\n") };
  },
});
