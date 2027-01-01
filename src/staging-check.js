// The program that checks the staging branch as a whole whenever that is due (checkDue in src/staging.js). Like the runner it is no model, one per repo, in a terminal of
// its own; it ends when nothing is due. What it finds goes on the board: a check that was cut off left nothing there, so the next command that looks starts it again.
import { readBoard, updateBoard } from "./board.js";
import { settleCaps } from "./cap-done.js";
import { checkCommit } from "./commit-check.js";
import { loadConfig, loadJobConfig } from "./config.js";
import { componentsFor } from "./affected.js";
import { oneLine, someOf } from "./files.js";
import { advanceMergeQueue } from "./merge-queue.js";
import { ownId } from "./process-id.js";
import { startProgram } from "./program.js";
import { isOpen, releaseLine } from "./release-state.js";
import { stopRelease } from "./release.js";
import { mainSha } from "./repo.js";
import { change, checkDue, isChecking, isStaging, noteGreen, noteRed, queueClosed, redSteps, sameCode, stagingOf, suspects } from "./staging.js";
import { tellManager } from "./tell-manager.js";
import { keepMaps } from "./test-map.js";
import { stepName } from "./time-spent.js";
import { keepCounts } from "./ui-count.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */

export const STAGING_FOLDER = "factory/staging";
const COMMAND = "factory staging check";

/**
 * Starts the program when a check is due and none runs. Everything that looks at staging calls it, so a check comes back after a reboot.
 * @param {Ctx} ctx @param {string} repo @param {{again?: boolean}} [opts] `again`: also when the last one could not run: the human or the manager wants it
 * @returns {Promise<string|null>} a warning
 */
export async function startStagingCheck(ctx, repo, { again = false } = {}) {
  try {
    // Without a readable project.json nobody knows whether there is a staging branch, and every command that needs the file says so.
    const config = await loadConfig(repo).catch(() => null), board = await readBoard(repo), staging = stagingOf(board);
    if (!config || !checkDue(board, config) || isChecking(staging) || (staging.failed && !again)) return null;
    await startProgram(ctx, repo, { name: "staging", argv: ["factory", "staging", "run"], runs: async () => isChecking(stagingOf(await readBoard(repo))) });
    return null;
  } catch (e) { return `the check of staging did not start (${oneLine(e instanceof Error ? e.message : String(e))}): run ${COMMAND}`; }
}

/**
 * The look of the watch and of a manager that starts: what a program did not get to that was killed between its green check and what follows, then the check that is due.
 * @param {Ctx} ctx @param {string} repo @returns {Promise<string[]>} warnings
 */
export async function goOn(ctx, repo) {
  /** @type {string[]} */
  const warnings = [];
  try {
    const config = await loadConfig(repo).catch(() => null);
    if (!config || !isStaging(config)) return [];
    if (!isChecking(stagingOf(await readBoard(repo)))) {
      await settleCaps(ctx, repo, { tell: true });
      await advanceMergeQueue(ctx, repo, warnings);
    }
  } catch (e) { warnings.push(`the merge queue did not go on: ${oneLine(e instanceof Error ? e.message : String(e))}`); }
  const notChecked = await startStagingCheck(ctx, repo);
  return notChecked ? [...warnings, notChecked] : warnings;
}

/** @param {Ctx} ctx @param {string} repo @param {import("./board.js").Red["steps"]} steps @param {string} sha @param {string} log */
async function redText(ctx, repo, steps, sha, log) {
  const config = await loadConfig(repo), names = new Set(steps.map((st) => st.component));
  const touches = (/** @type {string[]} */ files) => names.has(null) || componentsFor(config, files).some((c) => names.has(c));
  const jobs = await suspects(ctx, repo, stagingOf(await readBoard(repo)), sha, touches, steps), named = jobs.map(({ job, left }) => left.length ? `${job} (its check left out ${left.join(", ")})` : job);
  return `${config.mainBranch} is red at ${sha.slice(0, 7)}: ${someOf(steps.map(stepName), 5)}. Log: ${log}. `
    + `${jobs.length ? `Merges since the last green check that touch it: ${someOf(named, 10)}. ` : ""}Only a repair merges now: factory job new --repair --diagnose "<what is red>" (one repair for a step, whatever is wrong in it), `
    + `or ${COMMAND} when it was chance`;
}

/** @typedef {{sha: string, check: string, ok: boolean, red: string[]}} Ran */

/** One check, and what follows from it. @param {Ctx} ctx @param {string} repo @param {string} sha @param {number|undefined} n the wish it answers @returns {Promise<Ran>} */
async function checkNow(ctx, repo, sha, n) {
  const data = await checkCommit(ctx, { repo, name: "staging", folder: STAGING_FOLDER, sha, command: COMMAND }), check = `check-${data.n}`, steps = redSteps(data), at = ctx.now().toISOString();
  if (data.ok && !data.clean) throw new Error(`its steps changed files of the worktree, so it says nothing about ${sha.slice(0, 7)}: log ${data.log}`);
  const before = await readBoard(repo), config = await loadConfig(repo);
  if (!data.ok) {
    const { red, warnings } = await noteRed(ctx, repo, { sha, at, check, steps, n });
    for (const w of warnings) ctx.err(w);
    await advanceMergeQueue(ctx, repo);
    // The very code somebody is about to bring out.
    const { release } = await readBoard(repo);
    const stopped = isOpen(release) && await sameCode(ctx, repo, release.sha, sha) ? await stopRelease(ctx, repo, `${config.mainBranch} is red at its commit (${check})`) : null;
    const news = [...red ? [await redText(ctx, repo, steps, sha, data.log)] : [], ...stopped ? [stopped.stopped ? releaseLine(stopped.release) : "", ...stopped.warnings].filter(Boolean) : []];
    if (news.length) await tellManager(ctx, repo, news.join(". "));
    return { sha, check, ok: false, red: steps.map(stepName) };
  }
  await noteGreen(ctx, repo, { sha, check, n });
  const folder = `${repo}/${STAGING_FOLDER}`, kept = [await keepMaps(repo, folder, sha), await keepCounts(repo, folder, sha, Object.keys((await loadJobConfig(repo, repo)).components))].flat();
  for (const line of kept) ctx.err(line);
  const { done } = await settleCaps(ctx, repo), /** @type {string[]} */ warnings = [], next = await advanceMergeQueue(ctx, repo, warnings);
  for (const w of warnings) ctx.err(w);
  // Only what the manager waited for: a green check nobody waited for is no news.
  if (queueClosed(before, config) || done.length) await tellManager(ctx, repo, [`${config.mainBranch} is green at ${sha.slice(0, 7)} (${check})`, ...done.map((id) => `capability ${id} done`), ...next ? [`${next} merges next`] : []].join("; "));
  return { sha, check, ok: true, red: [] };
}

/**
 * Checks until nothing is due. @param {Ctx} ctx @param {string} repo
 * @returns {Promise<{already: true}|{ran: Ran[], failed: string|null}>} `already`: another one runs
 */
export async function runStaging(ctx, repo) {
  const config = await loadConfig(repo), since = ctx.now().toISOString();
  let claimed = false;
  await updateBoard(repo, (b) => change(b, (s) => {
    claimed = !isChecking(s);
    if (claimed) Object.assign(s, { running: { id: ownId(), sha: null, since }, failed: null });
  }));
  if (!claimed) return { already: true };
  /** @type {Ran[]} */
  const ran = [];
  let last = "";
  try {
    for (;;) {
      /** @type {number|undefined} */
      let n;
      let due = false;
      // Whoever asks after this starts a new one.
      await updateBoard(repo, (b) => {
        due = checkDue(b, config) !== null;
        change(b, (s) => {
          n = s.wanted?.n;
          if (!due) s.running = null;
        });
      });
      if (!due) return { ran, failed: null };
      const sha = await mainSha(ctx, repo, config.mainBranch), { green } = stagingOf(await readBoard(repo)), round = `${sha} ${n}`;
      if (round === last) throw new Error(`a check of ${sha.slice(0, 7)} is still due after it was checked`);
      last = round;
      if (green && await sameCode(ctx, repo, green.sha, sha)) {
        await noteGreen(ctx, repo, { sha, check: green.check, n });
        await settleCaps(ctx, repo, { tell: true });
        await advanceMergeQueue(ctx, repo);
        continue;
      }
      await updateBoard(repo, (b) => change(b, (s) => { if (s.running) s.running.sha = sha; }));
      ran.push(await checkNow(ctx, repo, sha, n));
    }
  } catch (e) {
    const why = oneLine(e instanceof Error ? e.message : String(e)).slice(0, 500);
    await updateBoard(repo, (b) => change(b, (s) => { s.failed = { why, at: ctx.now().toISOString() }; }));
    await tellManager(ctx, repo, `the check of ${config.mainBranch} could not run: ${why}. ${COMMAND} starts it again`);
    return { ran, failed: why };
  } finally {
    await updateBoard(repo, (b) => change(b, (s) => { if (/** @type {any} */ (s.running?.id)?.pid === process.pid) s.running = null; }));
  }
}
