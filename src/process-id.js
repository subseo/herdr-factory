// Which process holds something, and does it still run? For the locks (src/lock.js) and the slots (src/slots.js).
// A process id alone does not say it: after a restart, or after many processes, another one can have it.
import { readFileSync, readlinkSync } from "node:fs";

/** `start`: its start time in ticks since the boot; `ns`: its process namespace (in a sandbox the ids mean other processes). Null where the
 *  system does not say. @typedef {{pid: number, boot: string|null, ns: string|null, start: string|null}} ProcessId */

/** @template T @param {() => T} read @returns {T|null} */
const orNull = (read) => { try { return read(); } catch { return null; } };

/** Changes with every start of the machine; null where the system does not say. */
export const BOOT = orNull(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) || null;
const NS = orNull(() => readlinkSync("/proc/self/ns/pid"));

/** @param {number} pid @returns {{state: string, start: string}|null} */
const statOf = (pid) => orNull(() => {
  // The name in the brackets can hold spaces and brackets itself: the fields start behind the last one.
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { state: fields[0], start: fields[19] };
});

const OWN = { pid: process.pid, boot: BOOT, ns: NS, start: statOf(process.pid)?.start ?? null };
/** This process. @returns {ProcessId} */
export const ownId = () => ({ ...OWN });

/** Has the process ended? Null: nobody can tell from here. @param {any} id what a file says, so anything @returns {boolean|null} */
export function isGone(id) {
  if (!Number.isInteger(id?.pid) || id.pid <= 0) return null;
  if (id.boot && BOOT && id.boot !== BOOT) return true;
  if ((id.ns ?? null) !== NS) return null;
  try { process.kill(id.pid, 0); }
  catch (e) { if (/** @type {NodeJS.ErrnoException} */ (e).code === "ESRCH") return true; }
  const now = statOf(id.pid);
  return !!now && (now.state === "Z" || (!!id.start && now.start !== id.start));
}
