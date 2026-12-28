// Which run of herdr this command runs in. All terminals of herdr hang on one process (`herdr-core hold`): when it is another one than
// before, every terminal ended meanwhile, by a reboot, a crash of the desktop session or one of herdr itself.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** `id`: boot id, process id and start ticks, so never the same for two processes; `at`: when it started, epoch ms.
 *  @typedef {{id: string, at: number}} HerdrRun */

const HERDR = "herdr-core";
/** The unit of the start time in /proc/<pid>/stat: USER_HZ is 100 on every Linux architecture Node runs on. */
const TICK_MS = 10;

/**
 * The herdr process above `pid`. Null when there is none, or when nobody can tell: no /proc (macOS), or a sandbox that hides it.
 * @param {string} [proc] tests pass a folder of their own @param {number} [pid] @returns {Promise<HerdrRun|null>}
 */
export async function findHerdrRun(proc = "/proc", pid = process.pid) {
  const read = (/** @type {string[]} */ ...path) => readFile(join(proc, ...path), "utf8");
  try {
    // A bound, not a rule: the parents of a process never come back to it, but /proc is read piece by piece.
    for (let at = pid, i = 0; at > 0 && i < 64; i++) {
      // The name in the brackets can hold spaces and brackets itself: the fields start behind the last one.
      const stat = await read(String(at), "stat");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if ((await read(String(at), "comm")).trim() === HERDR) {
        const boot = (await read("sys/kernel/random/boot_id")).trim(), ticks = Number(fields[19]);
        const btime = Number(/^btime (\d+)$/m.exec(await read("stat"))?.[1]);
        return boot && Number.isFinite(btime) && Number.isFinite(ticks) ? { id: `${boot}:${at}:${ticks}`, at: btime * 1000 + ticks * TICK_MS } : null;
      }
      at = Number(fields[1]);
    }
  } catch { /* no /proc, or a process ended meanwhile */ }
  return null;
}
