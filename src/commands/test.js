// factory test: runs an agent's test command, once or several times, in a slot of the mid or long queue and with that queue's
// time limit for all runs together. For repeated runs and whole suites outside a check: no gate and no merge reads its result.
import { appendFile, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { register } from "../cli.js";
import { reserveLog } from "../check-partial.js";
import { validateConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { writeJsonAtomic } from "../files.js";
import { jobCommand, loggedRun } from "../job-command.js";
import { slotRank } from "../night.js";
import { runEnv, STEP_ENV } from "../prepare.js";
import { headSha } from "../repo.js";
import { inSlot } from "../step-slot.js";
import { RAM_FULL, stepTemp } from "../ram-temp.js";
import { testNeededMuch } from "../step-times.js";
import { repeatedText, runRepeated } from "../repeat.js";
import { testInVms } from "../vm-command.js";
import { isBringable } from "../vm-out.js";
import { isSize } from "../vm-pool.js";

const USAGE = "factory test <job> [--task <task>] [--repeat <n>] [--keep-going] [--queue mid|long] [--size small|medium|large] [--bring <path>]… [--dir <worktree>] -- <command>";

/**
 * Runs the command on this machine. @param {import("../ctx.js").Ctx} ctx @param {string} command
 * @param {{cwd: string, log: string, env: Record<string, string>, temp: import("../ram-temp.js").StepTemp, minutes: number, repeat: number, keepGoing: boolean}} opts
 * @returns {Promise<import("../repeat.js").Repeated & {redOnDisk: boolean}>} `redOnDisk`: one was red without the RAM
 */
async function runAll(ctx, command, { cwd, log, env, temp, minutes, repeat, keepGoing }) {
  let redOnDisk = false;
  const ran = await runRepeated({ log, minutes, repeat, keepGoing }, async ({ n, left }) => {
    // In RAM the files of many runs would add up. On disk they stay for all runs, as before.
    if (n > 1) await temp.empty();
    const { env: folder, endWhen } = temp.next(), ended = await loggedRun(ctx, command, { cwd, logFile: log, env: { ...env, ...folder }, timeoutMs: left, endWhen });
    // Only in RAM there is something that ends a run.
    if (ended.code !== 0 && !endWhen) redOnDisk = true;
    // The runs that are left go on where there is room.
    if (ended.code !== 0 && keepGoing) await temp.toDisk();
    return ended;
  });
  return { ...ran, redOnDisk };
}

register("test", {
  summary: "Run a test command once or several times (--repeat) in the job worktree, or with --task in a task worktree, in a slot and with a time limit; log and result in JOB, no gate counts it",
  usage: USAGE,
  options: { task: { type: "string" }, repeat: { type: "string" }, "keep-going": { type: "boolean" }, queue: { type: "string" },
    size: { type: "string" }, bring: { type: "string", multiple: true }, dir: { type: "string" } },
  async run(ctx, { positionals: [id, ...words], values }) {
    const { task, repeat: times = "1", queue = "mid", size, dir: elsewhere } = /** @type {{task?: string, repeat?: string, queue?: string, size?: string, dir?: string}} */ (values);
    const bring = /** @type {string[]} */ (values.bring ?? []).map((path) => path.replace(/(?<=.)\/+$/, ""));
    const keepGoing = !!values["keep-going"];
    if (!/^[1-9]\d*$/.test(times)) throw new FactoryError(`--repeat takes a whole number from 1\nusage: ${USAGE}`, 2);
    if (queue !== "mid" && queue !== "long") throw new FactoryError(`--queue takes mid or long\nusage: ${USAGE}`, 2);
    if (size !== undefined && !isSize(size)) throw new FactoryError(`--size takes small, medium or large\nusage: ${USAGE}`, 2);
    const outside = bring.find((path) => !isBringable(path));
    if (outside !== undefined) throw new FactoryError(`--bring takes a file or folder below the worktree, not "${outside}"\nusage: ${USAGE}`, 2);
    const repeat = Number(times), found = await jobCommand(ctx, { id, task, words, usage: USAGE, who: "this test run", isInVm: () => true, elsewhere });
    const { repo, board, job, jobDir, dir, command, temp, prefix } = found, config = found.main ?? validateConfig({ version: 1 });
    if (found.vm) return testInVms(ctx, { ...found, vm: found.vm, main: config, task, queue, repeat, keepGoing, size: size ?? null, bring, elsewhere: elsewhere !== undefined });
    if (size !== undefined || bring.length) throw new FactoryError("--size and --bring are for a project whose checks run in VMs (`vm` in factory/project.json): here the command runs in the worktree itself", 2);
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
    const end = repeatedText({ runs, seconds, limit }, { queue, minutes, repeat, keepGoing });
    return { code: ok ? 0 : 1, data, text: [`${basename(run)}: ${end}`, ...(!ok && used?.ramFull && !redOnDisk ? [RAM_FULL] : []), `log: ${log}`].join("\n") };
  },
});
