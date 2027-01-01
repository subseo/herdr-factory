// The design render in a microVM: from the base layer, with the code of REPO and the artboards in it.
import { join, relative } from "node:path";
import { useBase, sweepLayers, layersOf } from "./vm-layers.js";
import { runInVm, vmReady, GUEST } from "./vm.js";
import { shWord } from "./send.js";
import { readCode } from "./vm-code.js";
import { guestEnv } from "./vm-guest.js";
import { bringBack, bringOut } from "./vm-out.js";
import { takeRoom } from "./vm-pool.js";
import { inVm } from "./vm-run.js";
import { withSpace } from "./vm-limits.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** Renders one artboard: writes `png` when it can. @typedef {(env: Record<string, string>, png: string) => Promise<import("./ctx.js").RunResult & {why?: string}>} Render */

/**
 * @template T @param {Ctx} ctx
 * @param {{repo: string, config: import("./config.js").ProjectConfig, vm: import("./config.js").VmSettings, job: string, dir: string, command: string, log: string}} what
 *   `dir`: JOB/design, checked by the caller; `log`: exists
 * @param {(render: Render) => Promise<T>} fn @returns {Promise<T>}
 */
export async function renderInVm(ctx, { repo, config, vm, job, dir, command, log }, fn) {
  await vmReady(ctx);
  await sweepLayers(ctx, repo);
  const { minutes } = config.queues.mid, inRepo = (/** @type {string} */ path) => relative(repo, path), there = join(GUEST.work, inRepo(dir));
  const { code } = await readCode(ctx, repo, { branch: config.mainBranch, mainBranch: config.mainBranch }, async () => null);
  try {
    const held = await useBase(ctx, { repo, config, vm, job, task: null, log });
    try {
      const owner = { project: repo, job, task: null, rank: 2, since: Date.now(), work: { run: log.replace(/\.log$/, ""), step: { component: null, kind: "design render", command }, minutes } };
      const room = await takeRoom(ctx, { size: "medium", orSmall: true, quick: true, owner });
      try {
        return await inVm(ctx, { id: layersOf(ctx, repo).id, layer: held.layer.name, room, minutes: 24 * 60, vm, code, log, files: [{ from: dir, to: there }] }, (name) => fn(async (env, png) => {
          // The last render's is there too: a command that writes none must not pass with it.
          await runInVm(ctx, name, `rm -f ${shWord(join(there, relative(dir, png)))}`, { root: true });
          const r = await withSpace(ctx, undefined, (endWhen) => runInVm(ctx, name, command, { endWhen, logFile: log, root: vm.user === "root", timeoutMs: minutes * 60_000,
            env: { ...guestEnv(ctx, vm), ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.startsWith(`${dir}/`) ? there + value.slice(dir.length) : value])) } }), log);
          const out = join(code.folder, `out-${relative(dir, png)}`), missing = await bringOut(ctx, name, out, { glob: null, paths: [inRepo(png)] });
          if (missing) ctx.err(`the picture did not come out of the VM: ${missing}`);
          else await bringBack(out, repo, [inRepo(png)]);
          return r.timedOut ? { ...r, why: `stopped after ${minutes} min` } : r;
        }));
      } finally { await room.release(); }
    } finally { await held.release(); }
  } finally { await code.dispose(); }
}
