// Machine-wide slot pools: limit how many checks (or app runs) run at once on one machine.
// A slot is a folder <home>/.cache/factory/slots/<pool>/<i> with an owner.json; renaming a filled
// private folder onto it is the atomic take.
// Each waiter registers in <pool>/.wait/<token>.json and tries only when no live waiter is ahead of it: a lower
// rank first (1 merging, 2 normal, 3 fill job), then fair between projects (the one that holds fewer slots now,
// or as many and whose check started earlier). All waiters must agree on that order, or two step back for each other.
// Older CLIs would put a fill job elsewhere: before 0.31.0 they know no ranks, and 0.31.0 takes the time since the check
// started for its waiting time. So neither may see one: its entry is <token>.fill2.json (0.31.0 wrote and reads
// <token>.fill.json; its own entries are still read here).
import { mkdir, writeFile, readFile, readdir, rm, rename, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { FactoryError } from "./errors.js";
import { isRegularFile, oneLine } from "./files.js";
import { withLock } from "./lock.js";
import { BOOT } from "./process-id.js";

/** What a holder or a waiter does. `run`: the path of its log without `.log`; `minutes`: the time limit; null: none.
 *  @typedef {{run: string, step: {component: string|null, kind: string, command: string}, minutes: number|null}} Work */
/** `since`: when it took the slot; `runSince`: when its run began, later than `since` in the second run of a red step; `work` null: an older
 *  CLI does not say. @typedef {{slot: number, pid: number, job: string, task: string|null, project: string|null, since: string, runSince: string, work: Work|null, boot?: string}} Holder `boot`: the machine's boot id then; missing: an older CLI */
/**
 * `rank`: slotRank in src/night.js; `size`: its project's pool size; `since`: the start of its check, epoch ms with a
 * fraction (two waiters often start in one ms); `queued`: epoch ms, when this wait began; `waited`: ms its check waited before that.
 * `job`, `task`, `work`: for whoever looks at the line; the order never rests on them.
 * @typedef {{pid: number, project: string|null, since: number, queued: number, waited: number, rank: number, size: number,
 *   job: string, task: string|null, work: Work|null, boot: string|null}} Waiter
 */
/** `fill`: it still ranks as a fill job. @typedef {{pid: number, project: string|null, job: string, task: string|null, queued: number, fill: boolean, work: Work|null}} Waiting */
/** A slot that was taken. `nextRun`: another run of the same step begins now; it never fails.
 *  @typedef {{slot: number, waitedMs: number, nextRun: () => Promise<void>, release: () => Promise<void>}} Slot */
/** @typedef {{since: number, rank?: unknown, queued?: unknown, waited?: unknown}} Aged what the rank of a wait entry rests on; other CLIs write entries too, so only `since` is checked */

const NO_OWNER_GRACE_MS = 5_000;
/** After this wait, summed over its steps, a fill job's check counts as a normal one, so it always gets its turn. */
export const FILL_WAITS_MS = 60 * 60_000;

/** @param {unknown} v @returns {number|null} */
const finite = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;

/**
 * The rank that counts now; an entry without a usable one (an older CLI) is normal. An entry without `queued`
 * (0.31.0) waits since its `since`.
 * @param {Aged} w
 */
const rankNow = (w) => w.rank === 1 ? 1
  : w.rank === 3 && (finite(w.waited) ?? 0) + Date.now() - (finite(w.queued) ?? w.since) < FILL_WAITS_MS ? 3 : 2;

/** A rename lost a race with another taker (target taken, source already moved). @param {unknown} e */
const lostRace = (e) => ["ENOENT", "ENOTEMPTY", "EEXIST"].includes(/** @type {NodeJS.ErrnoException} */ (e).code ?? "");

/** @param {string} home @param {string} pool */
const poolDir = (home, pool) => join(home, ".cache", "factory", "slots", pool);

/** Can an entry be of this boot? After a restart its pid may belong to another process, even to this one. @param {string|null|undefined} boot of the entry @param {string|null} now */
const sameBoot = (boot, now) => !boot || !now || boot === now;

/** @param {number} pid @param {string|null} [boot] @returns {boolean} */
function pidAlive(pid, boot) {
  if (!sameBoot(boot, BOOT)) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return /** @type {NodeJS.ErrnoException} */ (e).code !== "ESRCH"; }
}

/** @param {unknown} p @returns {string|null} */
const projectOf = (p) => typeof p === "string" && p ? p : null;

/** A job or task: only a text, because String() of anything else can throw. @param {unknown} v @returns {string|null} */
const textOf = (v) => typeof v === "string" ? v : null;

/** What a file of the slot folder holds; it throws when it cannot be read. Only a regular file is opened: a FIFO would hang every command. @param {string} path */
async function readSlotFile(path) {
  if (!await isRegularFile(path)) throw new Error(`${path} is missing or no regular file`);
  return JSON.parse(await readFile(path, "utf8"));
}

/** The `work` of a file, null when it has none: every CLI on this machine writes there. @param {any} w @returns {Work|null} */
function workOf(w) {
  const step = w?.step;
  if (typeof w?.run !== "string" || typeof step?.kind !== "string" || typeof step.command !== "string") return null;
  return { run: w.run, step: { component: typeof step.component === "string" ? step.component : null, kind: step.kind, command: step.command }, minutes: finite(w.minutes) };
}

/** @param {string} dir @returns {Promise<Omit<Holder, "slot">|null>} */
async function readOwner(dir) {
  try {
    const o = await readSlotFile(join(dir, "owner.json"));
    if (typeof o?.pid !== "number") return null;
    const since = String(o.since ?? "");
    return { pid: o.pid, job: textOf(o.job) ?? "", task: textOf(o.task), project: projectOf(o.project), since,
      runSince: typeof o.runSince === "string" ? o.runSince : since, work: workOf(o.work), ...(textOf(o.boot) ? { boot: o.boot } : {}) };
  } catch { return null; }
}

/**
 * The entries of a pool's waiting line, read one by one: a reader may stop at any of them. One that cannot be read is left out.
 * @param {string} home @param {string} pool
 */
async function* waitEntries(home, pool) {
  const waits = join(poolDir(home, pool), ".wait");
  for (const name of await readdir(waits).catch(() => /** @type {string[]} */ ([]))) {
    const token = /^([0-9a-f]+)(\.fill2?)?\.json$/.exec(name)?.[1];
    if (!token) continue;
    const file = join(waits, name);
    /** @type {{[K in keyof Waiter]?: unknown}|null} */ let entry;
    try { entry = await readSlotFile(file); } catch { continue; }
    if (typeof entry?.pid === "number") yield { token, file, entry, pid: entry.pid, boot: textOf(entry.boot), since: finite(entry.since) };
  }
}

/** How a text names a holder or a waiter: `project-a 051-x/t4` (the project folder only when known). On one line: agents read it while they wait,
 *  and a slot file holds whatever somebody wrote. @param {Pick<Holder, "project"|"job"|"task">} h */
export const holderLabel = (h) => oneLine(`${h.project ? `${basename(h.project)} ` : ""}${h.job}${h.task ? `/${h.task}` : ""}`);

/**
 * True when no other live waiter is ahead of `token`: ahead means a lower rank; with the same rank its project
 * holds fewer live slots, or as many and its check started earlier (then the token decides). Dead waiters' entries are removed.
 * A holder or waiter without project counts as a project of its own.
 * @param {string} home @param {string} pool @param {string} token @param {Waiter} me @param {(pid: number, boot?: string|null) => boolean} alive
 * A waiter whose smaller pool is full cannot use a slot beyond it: it does not hold up a larger one.
 */
async function firstInLine(home, pool, token, me, alive) {
  /** @type {Map<string, number>} */
  const held = new Map();
  const holders = await liveHolders(home, pool, alive);
  for (const h of holders) { const k = h.project ?? `job:${h.job}`; held.set(k, (held.get(k) ?? 0) + 1); }
  const place = (/** @type {string} */ t, /** @type {Aged & {project: string|null}} */ w) =>
    /** @type {const} */ ([rankNow(w), held.get(w.project ?? `token:${t}`) ?? 0, w.since, t]);
  const mine = place(token, me);
  for await (const { token: t, file, entry, pid, boot, since } of waitEntries(home, pool)) {
    if (t === token) continue;
    if (!alive(pid, boot)) { await rm(file, { force: true }); continue; }
    // An entry without a usable time never blocks anyone.
    if (since === null) continue;
    const { size } = entry;
    if (typeof size === "number" && size < me.size && holders.filter((h) => h.slot < size).length >= size) continue;
    const other = place(t, { ...entry, project: projectOf(entry.project), since });
    const differs = other.findIndex((v, i) => v !== mine[i]);
    if (other[differs] < mine[differs]) return false;
  }
  return true;
}

/** @param {string} home @param {string} pool @returns {Promise<Holder[]>} */
export async function slotHolders(home, pool) {
  const dir = poolDir(home, pool);
  const names = (await readdir(dir).catch(() => /** @type {string[]} */ ([]))).filter((n) => /^\d+$/.test(n));
  /** @type {Holder[]} */
  const out = [];
  for (const n of names.sort((a, b) => Number(a) - Number(b))) {
    const o = await readOwner(join(dir, n));
    if (o) out.push({ slot: Number(n), ...o });
  }
  return out;
}

/** The holders whose process still runs. @param {string} home @param {string} pool @param {(pid: number, boot?: string|null) => boolean} [isAlive] @returns {Promise<Holder[]>} */
export const liveHolders = async (home, pool, isAlive = pidAlive) => (await slotHolders(home, pool)).filter((h) => isAlive(h.pid, h.boot));

/**
 * The waiters whose process still runs, in no order. It only looks: the entries of dead ones are for the next taker to remove.
 * @param {string} home @param {string} pool @param {(pid: number, boot?: string|null) => boolean} [isAlive] @returns {Promise<Waiting[]>}
 */
export async function slotWaiters(home, pool, isAlive = pidAlive) {
  /** @type {Waiting[]} */
  const out = [];
  for await (const { entry, pid, boot, since } of waitEntries(home, pool)) {
    // Without a usable time it is in nobody's way (firstInLine), and there is no wait to tell.
    if (since === null || !isAlive(pid, boot)) continue;
    out.push({ pid, project: projectOf(entry.project), job: textOf(entry.job) ?? "", task: textOf(entry.task),
      queued: finite(entry.queued) ?? since, fill: rankNow({ ...entry, since }) === 3, work: workOf(entry.work) });
  }
  return out;
}

/**
 * Take a free slot of the pool, waiting until one is free.
 * @param {string} home @param {string} pool @param {number} size
 * @param {{job: string, task?: string|null, project?: string, rank?: number, since?: number, waited?: number, work?: Work}} owner
 *   `project`: the real path of the main checkout; `rank`: 2 when left out; `since`: epoch ms, the start of the check
 *   (now when left out); `waited`: ms the check already waited for slots before; `work`: what the slot is for
 * @param {{pollMs?: number, sleep?: (ms: number) => Promise<unknown>, onWait?: (holders: Holder[], held: string|null) => void | Promise<void>,
 *   hold?: () => Promise<string|null>, isAlive?: (pid: number) => boolean, boot?: string|null}} [opts]
 *   `sleep`: a command passes ctx.sleep, so its tests never wait; `isAlive` judges holders and waiters of this boot (`boot`: its id);
 *   `hold`: asked when it is this waiter's turn and a slot is free; a text says why it must not start yet, and everyone behind
 *   it waits too. It runs inside the pool's lock, so it must be quick;
 *   `onWait`: called on the first wait, and once more when `hold` gives its first text later (`held`, else null)
 * @returns {Promise<Slot>}
 */
export async function takeSlot(home, pool, size, owner, opts = {}) {
  if (!Number.isInteger(size) || size < 1) throw new FactoryError(`slot pool "${pool}" needs a size of at least 1 (got ${size})`);
  const { pollMs = 2000, sleep = wait, onWait, hold, boot = BOOT } = opts;
  const { isAlive: judge = pidAlive } = opts;
  const isAlive = (/** @type {number} */ pid, /** @type {string|null|undefined} */ of) => sameBoot(of, boot) && judge(pid);
  const dir = poolDir(home, pool);
  const waits = join(dir, ".wait");
  await mkdir(waits, { recursive: true });
  const started = Date.now();
  let told = false, toldHeld = false;
  // This process is alive by definition, whatever opts.isAlive says (tests pass () => false for a dead holder).
  const alive = (/** @type {number} */ pid, /** @type {string|null|undefined} */ of) => (pid === process.pid && sameBoot(of, boot)) || isAlive(pid, of);
  const token = randomBytes(8).toString("hex");
  /** @type {Waiter} */
  const me = { pid: process.pid, project: owner.project ?? null, since: owner.since ?? performance.timeOrigin + performance.now(),
    queued: started, waited: owner.waited ?? 0, rank: owner.rank ?? 2, size,
    job: owner.job, task: owner.task ?? null, work: owner.work ?? null, boot };
  const entry = join(waits, `${token}${me.rank === 3 ? ".fill2" : ""}.json`);
  try {
    // Registered before the first try, so a newcomer never jumps ahead of a waiter. Written aside and
    // renamed: another waiter never reads half an entry.
    await writeFile(join(waits, `.${token}.tmp`), JSON.stringify(me));
    await rename(join(waits, `.${token}.tmp`), entry);
    for (;;) {
      /** @type {string|null} */
      let held = null;
      // One waiter at a time decides and tries: two waiters never both see themselves first.
      const got = await withLock(join(dir, ".lock"), async () => {
        if (!(await firstInLine(home, pool, token, me, alive))) return null;
        if (hold) {
          // A pool that looks full gets no try: a slot let go right after the count would be taken without asking `hold`.
          if ((await liveHolders(home, pool, alive)).filter((h) => h.slot < size).length >= size) return null;
          held = await hold();
          if (held !== null) return null;
        }
        const s = await tryTake(dir, size, owner, boot, isAlive, () => told ? Date.now() - started : 0);
        // The slot is taken: an entry that cannot be removed must not lose it (a dead pid's entry is removed by others).
        if (s) await rm(entry, { force: true }).catch(() => {});
        return s;
      }, `the "${pool}" slot pool stayed locked for 10 s: run the command again`);
      if (got) return got;
      if (!told || (held !== null && !toldHeld)) {
        told = true;
        toldHeld = held !== null;
        await onWait?.(await slotHolders(home, pool), held);
      }
      await sleep(pollMs);
    }
  } finally {
    await rm(join(waits, `.${token}.tmp`), { force: true }).catch(() => {});
    await rm(entry, { force: true }).catch(() => {});
  }
}

/**
 * One try at a free slot of the pool; null when all are taken.
 * @param {string} dir @param {number} size @param {{job: string, task?: string|null, project?: string, work?: Work}} owner
 * @param {string|null} boot the id of this boot
 * @param {(pid: number, boot?: string|null) => boolean} isAlive @param {() => number} waited
 * @returns {Promise<Slot|null>}
 */
async function tryTake(dir, size, owner, boot, isAlive, waited) {
  // The folder is filled in a private place and renamed to the slot: a slot folder always has an owner,
  // and renaming onto an existing (non-empty) slot fails, which is the atomic "taken".
  const tmp = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  try {
    const since = new Date().toISOString();
    const pid = process.pid;
    const mine = { pid, job: owner.job, task: owner.task ?? null, project: owner.project ?? null, since, runSince: since, work: owner.work ?? null, boot };
    await mkdir(tmp);
    await writeFile(join(tmp, "owner.json"), JSON.stringify(mine));
    for (let i = 0; i < size; i++) {
      const slotPath = join(dir, String(i));
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await rename(tmp, slotPath); }
        catch (e) {
          if (!lostRace(e) && /** @type {NodeJS.ErrnoException} */ (e).code !== "ENOTDIR") throw e;
          if (await reclaimIfStale(slotPath, isAlive)) continue;
          break;
        }
        const isMine = async () => {
          const o = await readOwner(slotPath);
          return o?.pid === pid && o.since === since;
        };
        return {
          slot: i,
          waitedMs: waited(),
          nextRun: async () => {
            // Written into the slot folder first, then asked whose it is: a taker moves the folder away with this file in it, so once the
            // slot was ours with the file there, the rename can only reach our own folder. The other way round it could land in the taker's.
            const next = join(slotPath, `.owner-${randomBytes(8).toString("hex")}.tmp`);
            try {
              await writeFile(next, JSON.stringify({ ...mine, runSince: new Date().toISOString() }));
              if (await isMine()) await rename(next, join(slotPath, "owner.json"));
            } catch { /* the time of a run is only shown: no reason to end a check */ }
            await rm(next, { force: true }).catch(() => {});
          },
          release: async () => {
            if (!await isMine()) return;
            // Moved out of the pool first: a folder being emptied never shows up as a slot (and rm cannot hit ENOTEMPTY on it).
            const gone = join(dir, `.rel-${randomBytes(8).toString("hex")}`);
            try { await rename(slotPath, gone); } catch (e) { if (lostRace(e)) return; throw e; }
            await rm(gone, { recursive: true, force: true });
          },
        };
      }
    }
  } finally { await rm(tmp, { recursive: true, force: true }); }
  return null;
}

/**
 * Remove the slot folder when its owner is gone. Moved aside under our token first; if the owner
 * differs afterwards, another taker replaced it in between: put it back (and when that fails, leave
 * it under its stale name rather than delete a folder whose owner may be alive).
 * @param {string} slotPath @param {(pid: number, boot?: string|null) => boolean} isAlive @returns {Promise<boolean>} true when the slot may be free now
 */
async function reclaimIfStale(slotPath, isAlive) {
  const seen = await readOwner(slotPath);
  if (seen) { if (isAlive(seen.pid, seen.boot)) return false; }
  else {
    const age = await stat(slotPath).then((s) => Date.now() - s.mtimeMs, () => null);
    if (age === null) return true; // vanished: retry
    if (age <= NO_OWNER_GRACE_MS) return false;
  }
  const stale = `${slotPath}.stale-${randomBytes(8).toString("hex")}`;
  try { await rename(slotPath, stale); }
  catch (e) { if (lostRace(e)) return true; throw e; }
  const now = await readOwner(stale);
  if (now?.pid === seen?.pid && now?.since === seen?.since) { await rm(stale, { recursive: true, force: true }); return true; }
  await rename(stale, slotPath).catch(() => {});
  return false;
}
