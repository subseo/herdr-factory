// The results of factory test and factory live when they run in microVMs (src/vm-test.js runs the command).
import { appendFile, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { inComponent } from "./affected.js";
import { ownChanges } from "./based-on.js";
import { checkOutputs, reserveLog } from "./check-partial.js";
import { CLEAN_TREE, fingerprint } from "./code-state.js";
import { loadJobConfig } from "./config.js";
import { oneLine, someOf, writeJsonAtomic } from "./files.js";
import { exitText } from "./job-command.js";
import { slotRank } from "./night.js";
import { repeatedText } from "./repeat.js";
import { workingChanges } from "./repo.js";
import { vmReady } from "./vm.js";
import { readCode } from "./vm-code.js";
import { sweepLayers } from "./vm-layers.js";
import { bringBack } from "./vm-out.js";
import { longest } from "./vm-limits.js";
import { commandInVms } from "./vm-test.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** What jobCommand found, with REPO's config or the defaults.
 *  @typedef {Omit<Awaited<ReturnType<typeof import("./job-command.js").jobCommand>>, "main"|"vm"|"temp"> & {main: import("./config.js").ProjectConfig, vm: import("./config.js").VmSettings, task?: string}} Found */

/** A live run has no limit of its own; its VM needs one. */
const LIVE_MINUTES = 12 * 60;

/**
 * Runs the command of a job or task on the code its worktree has now. @param {Ctx} ctx @param {Found} found
 * @param {{kind: "test"|"live", minutes: number, repeat?: number, keepGoing?: boolean, size?: import("./config.js").Size|null, bring?: string[], elsewhere?: boolean}} how
 */
async function run(ctx, { repo, board, job, jobDir, dir, small, command, prefix, main, vm, task }, { kind, minutes, repeat = 1, keepGoing = false, size = null, bring = [], elsewhere = false }) {
  const since = performance.timeOrigin + performance.now();
  await vmReady(ctx);
  await sweepLayers(ctx, repo);
  const { code, read } = await readCode(ctx, dir, { branch: job.branch, mainBranch: main.mainBranch }, async () => {
    const config = await loadJobConfig(repo, dir), outputs = new Set([...await checkOutputs(jobDir, dir)].filter((f) => !inComponent(config, f)));
    return { config, clean: await fingerprint(ctx, dir, outputs) === CLEAN_TREE, tree: await fingerprint(ctx, dir),
      changed: task && !small ? await workingChanges(ctx, dir, job.branch) : await ownChanges(ctx, dir, job, main.mainBranch) };
  });
  try {
    const { n, log, run } = await reserveLog(jobDir, prefix(kind)), { config, changed, clean, tree } = read;
    await appendFile(log, `# factory ${kind} ${job.id}${task ? ` --task ${task}` : ""} at ${code.head}\n$ ${command}\n`);
    const owner = { job: job.id, task: task ?? null, project: await realpath(repo).catch(() => repo), rank: slotRank(board, job, ctx.now()), since,
      work: { run, step: { component: null, kind: kind === "test" ? "factory test" : "live", command }, minutes: kind === "test" ? minutes : null } };
    const { brought: folder, ...ran } = await commandInVms(ctx, { repo, config, main, vm, code, changed, owner, log, command, minutes, clock: kind === "test" ? longest(minutes) : minutes, repeat, keepGoing, elsewhere, size, quick: repeat === 1, bring });
    const { brought, problems } = folder ? await bringBack(folder, dir, bring) : { brought: [], problems: [] };
    for (const p of problems) ctx.err(`--bring: ${p}`);
    return { n, log, run, clean, tree, head: code.head, brought, ran };
  } finally { await code.dispose(); }
}

/**
 * factory test. @param {Ctx} ctx
 * @param {Found & {queue: "mid"|"long", repeat: number, keepGoing: boolean, size: import("./config.js").Size|null, bring: string[], elsewhere: boolean}} found
 */
export async function testInVms(ctx, { queue, repeat, keepGoing, size, bring, elsewhere, ...found }) {
  const { minutes } = found.main.queues[queue], { n, log, run: path, head, brought, ran } = await run(ctx, found, { kind: "test", minutes, repeat, keepGoing, size, bring, elsewhere });
  const { runs, seconds, limit, ...where } = ran, red = runs.filter((r) => r.code !== 0).length, timedOut = limit !== null, ok = !red && !timedOut;
  const data = { n, place: "vm", task: found.task ?? null, dir: found.dir, command: found.command, repeat, runs, red, seconds, timedOut, queue, ...where, head, ok, log, ...(bring.length ? { brought } : {}) };
  await writeJsonAtomic(`${path}.json`, data);
  return { code: ok ? 0 : 1, data, text: [`${basename(path)}: ${repeatedText({ runs, seconds, limit }, { queue, minutes, repeat, keepGoing })}`,
    ...(brought.length ? [`brought: ${someOf(brought.map(oneLine), 20)}`] : []), `log: ${log}`].join("\n") };
}

/** factory live, when main's project.json says `live.vm`. @param {Ctx} ctx @param {Found} found */
export async function liveInVm(ctx, found) {
  const { n, log, run: path, head, clean, tree, ran: { runs: [result], ...ran } } = await run(ctx, found, { kind: "live", minutes: LIVE_MINUTES }), { code, seconds } = result, ok = code === 0;
  const data = { n, place: "vm", task: found.task ?? null, dir: found.dir, command: found.command, code, seconds, layer: ran.layer, head, clean, left: [], tree, ok };
  await writeJsonAtomic(`${path}.json`, data);
  return { code: ok ? 0 : 1, data, text: `${basename(path)}: ${ok ? "green" : `red (${exitText(result)})`} in ${seconds}s\nlog: ${log}` };
}
