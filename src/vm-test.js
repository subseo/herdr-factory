// One command in microVMs, outside a check: factory test, and factory live when the human turned that on. First the build of what the job or task
// changed, whose disk stays as its layer, so the next run compiles only what is new; then each run in a VM of its own.
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { componentsFor } from "./affected.js";
import { oneLine } from "./files.js";
import { runRepeated } from "./repeat.js";
import { inVm, SPARE_MINUTES, buildSteps, minutesOf, runBefore, staleSetups } from "./vm-run.js";
import { setupKeys, vmRun } from "./vm-guest.js";
import { keepLayer, layersOf, useLayer } from "./vm-layers.js";
import { takeRoom } from "./vm-pool.js";
import { bringOut } from "./vm-out.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/**
 * `main`: REPO's config; `changed`: the files the job or task changed; `minutes`: for all runs together; `size`: null: medium, or small when that is free
 * sooner; `quick`: first in line, for a single run; `bring`: paths of the repo to bring out after the last run
 * @typedef {{repo: string, config: ProjectConfig, main: ProjectConfig, vm: import("./config.js").VmSettings, code: import("./vm-code.js").CodeState, changed: string[],
 *   owner: import("./vm-pool.js").Owner, log: string, command: string, minutes: number, clock: number, repeat: number, keepGoing: boolean, elsewhere: boolean,
 *   size: import("./config.js").Size|null, quick: boolean, bring: string[]}} Command
 */

/**
 * @param {Ctx} ctx @param {Command} what
 * @returns {Promise<import("./repeat.js").Repeated & {waitedMs: number, layer: string, size: string, cores: number, brought: string|null}>} `brought`: the folder
 *   with what came out, null: nothing was asked for, or it did not come
 */
export async function commandInVms(ctx, { repo, config, main, vm, code, changed, owner, log, command, minutes, clock, repeat, keepGoing, elsewhere, size, quick, bring }) {
  const id = layersOf(ctx, repo).id, { job, task, rank, since } = owner;
  const held = await useLayer(ctx, { repo, config, vm, job, task, full: false, log, rank, since });
  let next = held;
  try {
    const keys = setupKeys(config, await code.files()), setups = staleSetups(config, held.layer.setups, keys);
    const steps = held.layer.tree === code.tree && !setups.length ? [] : [...setups, ...buildSteps(config, componentsFor(config, changed))];
    const before = minutesOf(main, steps), room = await takeRoom(ctx, { size: size ?? "medium", orSmall: size === null, quick, owner, minutes: before + clock + 2 * SPARE_MINUTES,
      onWait: (holders) => ctx.err(`waiting for a VM (${holders.length} run)`) });
    try {
      const at = { id, room, vm, code, log };
      if (steps.length) next = await inVm(ctx, { ...at, layer: held.layer.name, minutes: before, network: vm.network === "off" ? "public" : vm.network }, async (name) => {
        const { whole, setups } = await runBefore(ctx, { name, cores: room.cores, vm, main, code, log, keys, setups: held.layer.setups }, steps, async (step, ended) => {
          // The command says itself what is wrong: with a red build it is most likely red too, and that may be what is asked for.
          if (ended.code !== 0) ctx.err(`${oneLine(String(step.component))} ${step.kind} is red before the command runs (exit ${ended.code}): log ${log}`);
        });
        // What a red build compiled, or code somebody only tries, serves this command only.
        return keepLayer(ctx, { repo, vm, from: held.layer, vmName: name, job, task, setups, tree: code.tree, passing: !whole || elsewhere });
      });
      /** @type {string|null} */
      let brought = null;
      // Both limits are for all runs together: the CPU time, and the clock.
      let used = 0;
      const ran = await runRepeated({ log, minutes: clock, repeat, keepGoing }, ({ n, left, isLast }) => inVm(ctx, { ...at, layer: next.layer.name, minutes: clock }, async (name) => {
        // Its memory is not taken yet, as little as that of the VM before it was.
        await room.nextRun();
        const { last: _, ...ended } = await vmRun(ctx, name, command, { log, label: null, vm,
          limit: { cores: room.cores, minutes: Math.max(minutes - used / 60 / room.cores, 0), clockMs: left, ...(repeat > 1 ? { together: minutes } : {}) } });
        used += ended.cpuSeconds ?? 0;
        if (bring.length && isLast(ended)) {
          brought = join(code.folder, `out-${n}`);
          const missing = await bringOut(ctx, name, brought, { glob: null, paths: bring });
          if (missing) await appendFile(log, `# ${missing}\n`);
          if (missing) ctx.err(`--bring: ${missing}`);
        }
        return ended;
      }));
      return { ...ran, waitedMs: room.waitedMs, layer: held.layer.kind, size: room.size, cores: room.cores, brought };
    } finally { await room.release(); }
  } finally {
    if (next !== held) await next.release();
    await held.release();
  }
}
