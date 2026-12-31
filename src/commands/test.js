// factory test: runs an agent's test command, once or several times, in a slot of the mid or long queue and with that queue's
// time limit for all runs together. For repeated runs and whole suites outside a check: no gate and no merge reads its result.
import { appendFile, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { register } from "../cli.js";
import { reserveLog } from "../check-partial.js";
import { validateConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { writeJsonAtomic } from "../files.js";
import { exitText, jobCommand, loggedRun, secondsSince } from "../job-command.js";
import { slotRank } from "../night.js";
import { runEnv, STEP_ENV } from "../prepare.js";
import { readRepoConfig } from "../queues.js";
import { headSha } from "../repo.js";
import { inSlot } from "../step-slot.js";
import { RAM_FULL, stepTemp } from "../ram-temp.js";
import { testNeededMuch } from "../step-times.js";

const USAGE = "factory test <job> [--task <task>] [--repeat <n>] [--keep-going] [--queue mid|long] -- <command>";

/**
 * Runs the command up to `repeat` times, until the first red run or, with `keepGoing`, to the end. Each run gets what is left of `minutes`.
 * @param {import("../ctx.js").Ctx} ctx @param {string} command
 * @param {{cwd: string, log: string, env: Record<string, string>, temp: import("../ram-temp.js").StepTemp, minutes: number, repeat: number, keepGoing: boolean}} opts
 * @returns {Promise<{runs: {code: number, seconds: number}[], seconds: number, limit: "in"|"after"|null, redOnDisk: boolean}>} `limit`: the time limit
 *   ended the last of `runs` ("in"), or nothing was left of it for another one ("after"); `redOnDisk`: one was red without the RAM
 */
async function runAll(ctx, command, { cwd, log, env, temp, minutes, repeat, keepGoing }) {
  const started = Date.now();
  /** @type {{code: number, seconds: number, tooMuch?: true}[]} */
  const runs = [];
  /** @type {"in"|"after"|null} */
  let limit = null, redOnDisk = false;
  // A run that printed too much ends it: every further one would fill the log as much.
  while (!limit && !runs.at(-1)?.tooMuch && runs.length < repeat && (keepGoing || runs.every((r) => r.code === 0))) {
    const next = runs.length + 1, left = started + minutes * 60_000 - Date.now();
    if (left <= 0) {
      limit = "after";
      await appendFile(log, `\n# time limit: no run ${next}\n`);
      break;
    }
    // Before the run: after a signal nothing more is written, and the log still says which run it was.
    await appendFile(log, `\n# run ${next} of ${repeat}\n`);
    // In RAM the files of many runs would add up. On disk they stay for all runs, as before.
    if (runs.length) await temp.empty();
    const { env: folder, endWhen } = temp.next();
    const { code, seconds, timedOut, tooMuch } = await loggedRun(ctx, command, { cwd, logFile: log, env: { ...env, ...folder }, timeoutMs: left, endWhen });
    runs.push({ code, seconds, ...(tooMuch ? { tooMuch } : {}) });
    if (timedOut) limit = "in";
    // Only in RAM there is something that ends a run.
    if (code !== 0 && !endWhen) redOnDisk = true;
    // The runs that are left go on where there is room.
    if (code !== 0 && keepGoing) await temp.toDisk();
  }
  return { runs, seconds: secondsSince(started), limit, redOnDisk };
}

register("test", {
  summary: "Run a test command once or several times (--repeat) in the job worktree, or with --task in a task worktree, in a slot and with a time limit; log and result in JOB, no gate counts it",
  usage: USAGE,
  options: { task: { type: "string" }, repeat: { type: "string" }, "keep-going": { type: "boolean" }, queue: { type: "string" } },
  async run(ctx, { positionals: [id, ...words], values }) {
    const { task, repeat: times = "1", queue = "mid" } = /** @type {{task?: string, repeat?: string, queue?: string}} */ (values);
    const keepGoing = !!values["keep-going"];
    if (!/^[1-9]\d*$/.test(times)) throw new FactoryError(`--repeat takes a whole number from 1\nusage: ${USAGE}`, 2);
    if (queue !== "mid" && queue !== "long") throw new FactoryError(`--queue takes mid or long\nusage: ${USAGE}`, 2);
    const repeat = Number(times);
    const { repo, board, job, jobDir, dir, command, temp, prefix } = await jobCommand(ctx, { id, task, words, usage: USAGE });
    const config = await readRepoConfig(ctx, repo, "this test run") ?? validateConfig({ version: 1 });
    // Not placeOf: that knows the steps of the config, and this is none of them.
    /** @type {ReturnType<typeof import("../queues.js").placeOf>} */
    const place = { queue, ...config.queues[queue] };
    const { minutes } = place;
    const { n, log, run } = await reserveLog(jobDir, prefix("test"));
    const owner = { job: id, task, project: await realpath(repo).catch(() => repo), rank: slotRank(board, job, ctx.now()),
      work: { run, step: { component: null, kind: "factory test", command }, minutes } };
    /** @type {import("../ram-temp.js").StepTemp|undefined} */
    let inRam;
    const { waitedMs, head, runs, seconds, limit, redOnDisk } = await inSlot(ctx, { place, minFreeGb: config.minFreeGb, owner, log }, async ({ waitedMs }) => {
      // After the wait: a commit may have come meanwhile.
      const head = await headSha(ctx, dir);
      await appendFile(log, `# factory test ${id}${task ? ` --task ${task}` : ""} at ${head}\n$ ${command}\n`);
      inRam = await stepTemp(ctx, { disk: temp, log, on: config.tempInRam, much: () => testNeededMuch(jobDir, command) });
      // The slot's `nextRun` is not called: it starts the time of one run again, and here the limit is for all of them.
      return { waitedMs, head, ...await runAll(ctx, command, { cwd: dir, log, env: { ...STEP_ENV, ...runEnv(run) }, temp: inRam, minutes, repeat, keepGoing }) };
    }).catch(async (e) => {
      await inRam?.end(false);
      throw e;
    });
    const red = runs.filter((r) => r.code !== 0).length, used = await inRam?.end(red > 0), timedOut = limit !== null, ok = !red && !timedOut;
    const data = { n, task: task ?? null, dir, command, repeat, runs, red, seconds, timedOut, queue, waitedMs, head, ok, log, ...used };
    await writeJsonAtomic(`${run}.json`, data);
    const all = `${runs.length} ${runs.length === 1 ? "run" : "runs"}`, time = `${Math.round(seconds)} s`;
    const end = limit ? `time limit (${queue}, ${minutes} min) ${limit} run ${runs.length} of ${repeat}, ${runs.length - red} green: find out what hangs, or repeat less`
      : ok ? `green (${all}, ${time})`
        : keepGoing ? `red (${all}, ${red} red, ${time})`
          : `red (run ${runs.length} of ${repeat}, ${exitText(runs.at(-1))}, ${time})`;
    return { code: ok ? 0 : 1, data, text: [`${basename(run)}: ${end}`, ...(!ok && used?.ramFull && !redOnDisk ? [RAM_FULL] : []), `log: ${log}`].join("\n") };
  },
});
