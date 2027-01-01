// factory live: runs an agent's check script in the job worktree against the real app, one app at
// a time on this machine, and kills everything the script left running. Log and result in JOB.
import { appendFile, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { register } from "../cli.js";
import { inComponent } from "../affected.js";
import { slotRank } from "../night.js";
import { loadJobConfig, validateConfig } from "../config.js";
import { liveInVm } from "../vm-command.js";
import { writeJsonAtomic } from "../files.js";
import { exitText, jobCommand, loggedRun } from "../job-command.js";
import { holderLabel, takeSlot } from "../slots.js";
import { headSha } from "../repo.js";
import { runEnv } from "../prepare.js";
import { tempEnv } from "../temp-folder.js";
import { checkOutputs, reserveLog } from "../check-partial.js";
import { CLEAN_TREE, fingerprint, untrackedStamps, writtenSince } from "../code-state.js";

const USAGE = "factory live <job> [--task <task>] -- <command...>";

register("live", {
  summary: "Run a script against the real app in the job worktree, or with --task in a task worktree (one app at a time); log and result in JOB",
  usage: USAGE,
  options: { task: { type: "string" } },
  async run(ctx, { positionals: [id, ...words], values }) {
    const task = /** @type {string|undefined} */ (values.task);
    const found = await jobCommand(ctx, { id, task, words, usage: USAGE, who: "this live run", isInVm: (main) => main?.live.vm === true });
    const { repo, board, job, jobDir, dir, command, temp, prefix } = found;
    if (found.vm) return liveInVm(ctx, { ...found, vm: found.vm, main: found.main ?? validateConfig({ version: 1 }), task });
    const config = await loadJobConfig(repo, dir);
    // Before the wait: a run that waits is known by its log too.
    const { n, log, run } = await reserveLog(jobDir, prefix("live"));
    // Waiting is told on stderr.
    const slot = await takeSlot(ctx.home, "app", config.maxLive, { job: id, task, project: await realpath(repo).catch(() => repo), rank: slotRank(board, job, ctx.now()),
      work: { run, step: { component: null, kind: "live", command }, minutes: null } },
      { sleep: ctx.sleep,
        onWait: (holders) => ctx.err(`waiting for the app slot (busy: ${holders.map(holderLabel).join(", ")})`) });
    const head = await headSha(ctx, dir);
    // Before the script: what it writes, now or in an earlier run, is not an uncommitted change
    // (factory gate needs clean: true).
    const untrackedBefore = await untrackedStamps(ctx, dir);
    const clean = (await fingerprint(ctx, dir, await checkOutputs(jobDir, dir))) === CLEAN_TREE;
    await appendFile(log, `# factory live ${id}${task ? ` --task ${task}` : ""} at ${head}\n`);
    let result;
    try {
      await appendFile(log, `# app slot ${slot.slot} taken${slot.waitedMs ? ` after ${slot.waitedMs} ms` : ""}\n$ ${command}\n`);
      result = await loggedRun(ctx, command, { cwd: dir, logFile: log, group: true, env: { ...runEnv(run), ...tempEnv(temp) } });
    } finally {
      await slot.release().catch(() => {});
    }
    const { code, seconds } = result, ok = code === 0;
    const left = (await writtenSince(ctx, dir, untrackedBefore)).filter((f) => !inComponent(config, f));
    const data = { n, task: task ?? null, dir, command, code, seconds, head, clean, left, tree: await fingerprint(ctx, dir), ok };
    await writeJsonAtomic(`${run}.json`, data);
    return { code: ok ? 0 : 1, data, text: `${basename(run)}: ${ok ? "green" : `red (${exitText(result)})`} in ${seconds}s\nlog: ${log}` };
  },
});
