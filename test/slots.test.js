import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, mkdtempSync, mkdirSync, openSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { holderLabel, liveHolders, takeSlot, slotHolders, slotWaiters } from "../src/slots.js";

const tmp = () => mkdtempSync(join(tmpdir(), "fx-slots-"));
/** @param {string} home @param {string} pool @param {number} i */
const slotDir = (home, pool, i) => join(home, ".cache/factory/slots", pool, String(i));
/** @param {string} home @param {string} pool @param {number} i @param {object} owner */
const writeOwner = (home, pool, i, owner) => {
  mkdirSync(slotDir(home, pool, i), { recursive: true });
  writeFileSync(join(slotDir(home, pool, i), "owner.json"), JSON.stringify(owner));
};

test("a free pool gives slot 0, then slot 1", async () => {
  const home = tmp();
  const a = await takeSlot(home, "check", 2, { job: "001-a" });
  const b = await takeSlot(home, "check", 2, { job: "002-b", task: "t1" });
  assert.deepEqual([a.slot, a.waitedMs, b.slot, b.waitedMs], [0, 0, 1, 0]);
  const holders = await slotHolders(home, "check");
  assert.deepEqual(holders.map((h) => [h.slot, h.job, h.task, h.pid]), [[0, "001-a", null, process.pid], [1, "002-b", "t1", process.pid]]);
  await a.release(); await b.release();
  assert.deepEqual(await slotHolders(home, "check"), []);
});

test("one slot, two takers", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  /** @type {() => void} */ let bWaits = () => {};
  const bWaiting = new Promise((/** @type {(v?: unknown) => void} */ r) => { bWaits = r; });
  const a = await takeSlot(home, "check", 1, { job: "a" }, { pollMs: 10 });
  order.push("a-take");
  // b starts while a holds the slot; a lets go only once b has really started waiting.
  const b = takeSlot(home, "check", 1, { job: "b" }, { pollMs: 10, onWait: () => { order.push("b-wait"); bWaits(); } }).then(async (s) => {
    order.push("b-take");
    assert.ok(s.waitedMs > 0);
    await s.release();
  });
  await bWaiting;
  order.push("a-release");
  await a.release();
  await b;
  assert.deepEqual(order, ["a-take", "b-wait", "a-release", "b-take"]);
});

test("dead owner", async () => {
  const home = tmp();
  writeOwner(home, "check", 0, { pid: 999999, job: "old", task: null, since: new Date().toISOString() });
  const s = await takeSlot(home, "check", 1, { job: "new" }, { isAlive: () => false });
  assert.equal(s.slot, 0);
  assert.equal(s.waitedMs, 0);
  assert.equal((await slotHolders(home, "check"))[0].job, "new");
});

test("two takers racing for one stale slot: exactly one wins at once", async () => {
  const home = tmp();
  writeOwner(home, "check", 0, { pid: 999999, job: "old", task: null, since: "2026-01-01T00:00:00.000Z" });
  /** @type {string[]} */ const order = [];
  /** @param {string} job */
  const run = (job) => takeSlot(home, "check", 1, { job }, { pollMs: 10, isAlive: (pid) => pid !== 999999 }).then(async (s) => {
    order.push(`${job}-take`);
    await new Promise((r) => setTimeout(r, 60));
    order.push(`${job}-release`);
    await s.release();
  });
  await Promise.all([run("a"), run("b")]);
  assert.equal(order.length, 4);
  assert.match(order[0], /-take$/);
  assert.equal(order[1], order[0].replace("take", "release"));
  assert.match(order[2], /-take$/);
});

test("size below 1 is an error", async () => {
  await assert.rejects(takeSlot(tmp(), "check", 0, { job: "a" }), /size of at least 1/);
});

test("a slot folder without owner.json is stale after 5 s", async () => {
  const home = tmp();
  // a non-empty folder without owner.json, as old code could leave it
  mkdirSync(slotDir(home, "check", 0), { recursive: true });
  writeFileSync(join(slotDir(home, "check", 0), "junk"), "");
  // fresh: busy
  let waited = 0;
  /** @type {() => void} */ let told = () => {};
  const waiting = new Promise((/** @type {(v?: unknown) => void} */ r) => { told = r; });
  const p = takeSlot(home, "check", 1, { job: "x" }, { pollMs: 10, onWait: () => { waited++; told(); } });
  await waiting;
  assert.equal(waited, 1);
  const old = new Date(Date.now() - 10_000);
  utimesSync(slotDir(home, "check", 0), old, old);
  const s = await p;
  assert.equal(s.slot, 0);
});

test("onWait names the holders", async () => {
  const home = tmp();
  writeOwner(home, "check", 0, { pid: process.pid, job: "002", task: null, since: "2026-01-01T00:00:00.000Z" });
  /** @type {any[]} */ const calls = [];
  const p = takeSlot(home, "check", 1, { job: "003" }, { pollMs: 10, isAlive: () => true, onWait: (h) => { calls.push(h); } });
  while (!calls.length) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].slot, 0);
  assert.equal(calls[0][0].job, "002");
  await (await import("node:fs/promises")).rm(slotDir(home, "check", 0), { recursive: true });
  const s = await p;
  assert.equal(s.slot, 0);
});

test("release keeps a taken-over slot", async () => {
  const home = tmp();
  const s = await takeSlot(home, "check", 1, { job: "a" });
  writeOwner(home, "check", 0, { pid: process.pid + 1, job: "other", task: null, since: "2026-01-01T00:00:00.000Z" });
  await s.release();
  assert.ok(existsSync(slotDir(home, "check", 0)));
});

/** @param {string} home @param {string} pool */
const waitDir = (home, pool) => join(home, ".cache/factory/slots", pool, ".wait");
/** A promise and its resolver: a test waits on a condition, never on a fixed time. */
const signal = () => {
  /** @type {() => void} */ let fire = () => {};
  const p = new Promise((/** @type {(v?: unknown) => void} */ r) => { fire = r; });
  return { p, fire };
};
/**
 * Starts a waiting taker: resolves `waiting` once it waits, pushes `<name>-take` to order when it
 * has a slot and keeps the slot until `done()` (returned release).
 * @param {string} home @param {number} size @param {string} name @param {string|undefined} project @param {string[]} order @param {number} [rank]
 */
function waiter(home, size, name, project, order, rank) {
  const w = signal();
  const taken = takeSlot(home, "check", size, { job: name, ...(project ? { project } : {}), ...(rank ? { rank } : {}) },
    { pollMs: 5, onWait: () => { w.fire(); } }).then((s) => { order.push(`${name}-take`); return s; });
  return { waiting: w.p, taken };
}

test("fewest holdings first: a project with no slot goes before one that holds some", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  const a1 = await takeSlot(home, "check", 2, { job: "a1", project: "/p/A" });
  const a2 = await takeSlot(home, "check", 2, { job: "a2", project: "/p/A" });
  // A's third check waits first, B's later: B still goes first, as A holds slots and B none.
  const a3 = waiter(home, 2, "a3", "/p/A", order);
  await a3.waiting;
  const b = waiter(home, 2, "b", "/p/B", order);
  await b.waiting;
  await a1.release();
  const bs = await b.taken;
  assert.deepEqual(order, ["b-take"]);
  assert.equal((await slotHolders(home, "check")).find((h) => h.job === "b")?.project, "/p/B");
  await a2.release();
  await (await a3.taken).release();
  await bs.release();
  assert.deepEqual(order, ["b-take", "a3-take"]);
  assert.deepEqual(readdirSync(waitDir(home, "check")), []);
});

test("equal holdings: the longest waiter goes first", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  const p = waiter(home, 1, "p", "/p/P", order);
  await p.waiting;
  const q = waiter(home, 1, "q", "/p/Q", order);
  await q.waiting;
  await x.release();
  await (await p.taken).release();
  await (await q.taken).release();
  assert.deepEqual(order, ["p-take", "q-take"]);
});

test("a newcomer does not jump: a project that releases and comes back waits behind the older waiter", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  const a = await takeSlot(home, "check", 1, { job: "a", project: "/p/A" });
  const b = waiter(home, 1, "b", "/p/B", order);
  await b.waiting;
  await a.release();
  // A holds nothing now, like B, but B waits longer.
  const again = waiter(home, 1, "a-again", "/p/A", order);
  await (await b.taken).release();
  await (await again.taken).release();
  assert.deepEqual(order, ["b-take", "a-again-take"]);
});

test("a dead waiter is skipped and its entry removed", async () => {
  const home = tmp();
  mkdirSync(waitDir(home, "check"), { recursive: true });
  writeFileSync(join(waitDir(home, "check"), "dead.json"), JSON.stringify({ pid: 999999, project: "/p/D", since: 0 }));
  const s = await takeSlot(home, "check", 1, { job: "n", project: "/p/N" }, { pollMs: 5, isAlive: (pid) => pid !== 999999 });
  assert.deepEqual([s.slot, s.waitedMs], [0, 0]);
  assert.deepEqual(readdirSync(waitDir(home, "check")), []);
  await s.release();
});

test("a holder without project counts as a project of its own", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  // written before the update: no project
  writeOwner(home, "check", 0, { pid: process.pid, job: "old", task: null, since: "2026-01-01T00:00:00.000Z" });
  const a = await takeSlot(home, "check", 2, { job: "a", project: "/p/A" });
  // n has no project either: it must not count the old holder as its own.
  const n = waiter(home, 2, "n", undefined, order);
  await n.waiting;
  const b = waiter(home, 2, "b", "/p/B", order);
  await b.waiting;
  await a.release();
  await (await n.taken).release();
  await (await b.taken).release();
  assert.deepEqual(order, ["n-take", "b-take"]);
  const holders = await slotHolders(home, "check");
  assert.deepEqual(holders.map((h) => [h.job, h.project]), [["old", null]]);
});

test("the wait entry is removed when waiting fails", async () => {
  const home = tmp();
  const a = await takeSlot(home, "check", 1, { job: "a", project: "/p/A" });
  await assert.rejects(takeSlot(home, "check", 1, { job: "b", project: "/p/B" }, { pollMs: 5, onWait: () => { throw new Error("stop"); } }), /stop/);
  assert.deepEqual(readdirSync(waitDir(home, "check")), []);
  await a.release();
});

test("a wait entry that cannot be removed after the take does not lose the slot", { skip: process.getuid?.() === 0 ? "chmod does not stop root" : false }, async () => {
  const home = tmp();
  writeOwner(home, "check", 0, { pid: 999999, job: "old", since: "x" });
  // Judging the dead holder is the moment between the entry's write and the take: make .wait read-only then.
  const isAlive = (/** @type {number} */ pid) => { if (pid === 999999) chmodSync(waitDir(home, "check"), 0o500); return false; };
  try {
    const s = await takeSlot(home, "check", 1, { job: "a", project: "/p/A" }, { isAlive });
    assert.equal(s.slot, 0);
    assert.equal((await slotHolders(home, "check"))[0].job, "a");
    await s.release();
    assert.deepEqual(await slotHolders(home, "check"), []);
  } finally { chmodSync(waitDir(home, "check"), 0o700); }
});

/** An entry of another waiting process, written by hand; a fill check's with `queued` under the name the CLI gives it since then.
 *  @param {string} home @param {{rank?: unknown, since?: unknown, size?: number, queued?: number, waited?: number, work?: unknown, job?: unknown, task?: unknown}} entry @returns {string} its file */
const waitEntry = (home, entry) => {
  const fill = entry.queued === undefined ? ".fill" : ".fill2";
  const file = join(waitDir(home, "check"), `00000000000000aa${entry.rank === 3 ? fill : ""}.json`);
  writeFileSync(file, JSON.stringify({ pid: process.pid, project: "/p/F", ...entry }));
  return file;
};

test("rank first: merging, then normal, then fill, whatever they waited", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  const fill = waiter(home, 1, "fill", "/p/A", order, 3);
  await fill.waiting;
  const normal = waiter(home, 1, "normal", "/p/B", order, 2);
  await normal.waiting;
  const merging = waiter(home, 1, "merging", "/p/C", order, 1);
  await merging.waiting;
  await x.release();
  await Promise.all([fill, normal, merging].map(async (w) => (await w.taken).release()));
  assert.deepEqual(order, ["merging-take", "normal-take", "fill-take"]);
});

test("a merging job of a project that holds a slot goes before a normal check of one that holds none", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  const a1 = await takeSlot(home, "check", 2, { job: "a1", project: "/p/A" });
  const x = await takeSlot(home, "check", 2, { job: "x", project: "/p/X" });
  const b = waiter(home, 2, "b", "/p/B", order);
  await b.waiting;
  const a2 = waiter(home, 2, "a2", "/p/A", order, 1);
  await a2.waiting;
  await x.release();
  await Promise.race([a2.taken, b.taken]);
  const first = [...order];
  await a1.release();
  await Promise.all([a2, b].map(async (w) => (await w.taken).release()));
  assert.deepEqual(first, ["a2-take"]);
});

test("a fill check that waited 60 minutes goes before a younger normal one", async () => {
  for (const [minutes, blocks] of /** @type {const} */ ([[61, true], [59, false]])) {
    const home = tmp();
    const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
    const file = waitEntry(home, { since: Date.now() - minutes * 60e3, rank: 3 });
    let polls = 0;
    const b = takeSlot(home, "check", 1, { job: "b", project: "/p/B" }, { sleep: async () => {
      if (++polls === 1) await x.release();
      if (polls === 4) rmSync(file);
      await new Promise((r) => setTimeout(r, 1));
    } });
    await (await b).release();
    assert.equal(polls >= 4, blocks, `${minutes} minutes, ${polls} polls`);
  }
});

test("an entry without a rank, or with an unusable one, counts as normal", async () => {
  for (const rank of [undefined, "1", 0, 7, null, 1.5]) for (const mine of [2, 1]) {
    const home = tmp();
    const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
    const file = waitEntry(home, { since: Date.now() - 1000, rank });
    let polls = 0;
    const b = await takeSlot(home, "check", 1, { job: "b", project: "/p/B", rank: mine }, { sleep: async () => {
      if (++polls === 1) await x.release();
      if (polls === 4) rmSync(file);
    } });
    await b.release();
    assert.equal(polls >= 4, mine === 2, `${rank} against ${mine}`);
  }
});

test("an older CLI does not see a waiting fill check: the two never step back for each other", async () => {
  const home = tmp();
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  /** @type {string[]} */ const order = [];
  // The names a CLI before 0.31.0 reads.
  const seenByOld = () => readdirSync(waitDir(home, "check")).filter((f) => /^[0-9a-f]+\.json$/.test(f)).length;
  const fill = waiter(home, 1, "fill", "/p/A", order, 3);
  await fill.waiting;
  const seen = [seenByOld()];
  const merging = waiter(home, 1, "merging", "/p/B", order, 1);
  await merging.waiting;
  seen.push(seenByOld());
  await x.release();
  await Promise.all([fill, merging].map(async (w) => (await w.taken).release()));
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual(readdirSync(waitDir(home, "check")), []);
});

test("a waiter whose own smaller pool is full does not keep a larger one from its free slot", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  const a1 = await takeSlot(home, "check", 1, { job: "a1", project: "/p/A" });
  const a2 = waiter(home, 1, "a2", "/p/A", order, 1);
  await a2.waiting;
  let polls = 0;
  const b = await takeSlot(home, "check", 2, { job: "b", project: "/p/B" }, { sleep: async () => { if (++polls > 3) throw new Error("b waits although slot 1 is free"); } })
    .finally(() => a1.release());
  assert.equal(b.slot, 1);
  await b.release();
  await (await a2.taken).release();
});

test("an entry without a usable time never blocks anyone, whatever its rank", async () => {
  const home = tmp();
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  await x.release();
  waitEntry(home, { rank: 1, since: "soon" });
  const b = await takeSlot(home, "check", 1, { job: "b", project: "/p/B" }, { sleep: async () => { throw new Error("blocked"); } });
  await b.release();
});

/** The one entry in the pool's waiting line. @param {string} home */
const onlyEntry = (home) => {
  const names = readdirSync(waitDir(home, "check"));
  assert.equal(names.length, 1, names.join(", "));
  return { name: names[0], entry: JSON.parse(readFileSync(join(waitDir(home, "check"), names[0]), "utf8")) };
};

test("age counts from the start of the check: the earlier one goes first although it registers second", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  const young = waiter(home, 1, "young", "/p/A", order);
  await young.waiting;
  const w = signal();
  const old = takeSlot(home, "check", 1, { job: "old", project: "/p/A", since: Date.now() - 60e3 }, { pollMs: 5, onWait: () => { w.fire(); } })
    .then((s) => { order.push("old-take"); return s; });
  await w.p;
  await x.release();
  await Promise.all([old, young.taken].map(async (t) => (await t).release()));
  assert.deepEqual(order, ["old-take", "young-take"]);
});

test("a wait entry says when the check started, when this wait began and what the check waited before", async () => {
  for (const given of [{ since: 1000.5, waited: 7 }, {}]) {
    const home = tmp();
    const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
    const before = Date.now();
    const w = signal();
    const b = takeSlot(home, "check", 1, { job: "b", project: "/p/B", ...given }, { pollMs: 5, onWait: () => { w.fire(); } });
    await w.p;
    const { entry } = onlyEntry(home);
    const after = Date.now();
    await x.release();
    await (await b).release();
    assert.ok(entry.queued >= before && entry.queued <= after, `queued ${entry.queued}, not in ${before}..${after}`);
    assert.equal(entry.waited, given.waited ?? 0);
    // Without `since` the check starts now (another clock than Date.now(): a few ms apart).
    if (given.since) assert.equal(entry.since, given.since);
    else assert.ok(Math.abs(entry.since - entry.queued) < 1000, `since ${entry.since}, queued ${entry.queued}`);
  }
});

test("a fill check's 60 minutes are waiting time only, summed over its steps", async () => {
  const now = Date.now(), min = 60e3;
  for (const [entry, blocks] of /** @type {const} */ ([
    [{ since: now - 180 * min, waited: 59 * min, queued: now - 2 * min }, true],
    [{ since: now - 180 * min, waited: 0, queued: now }, false],
    [{ since: now - 180 * min, waited: 57 * min, queued: now - 2 * min }, false],
    [{ since: now - 180 * min, queued: now - 2 * min }, false], // no usable `waited` counts as 0
    [{ since: now - 180 * min }, true], // an older CLI: only `since`
  ])) {
    const home = tmp();
    const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
    const file = waitEntry(home, { ...entry, rank: 3 });
    let polls = 0;
    const b = await takeSlot(home, "check", 1, { job: "b", project: "/p/B" }, { sleep: async () => {
      if (++polls === 1) await x.release();
      if (polls === 4) rmSync(file);
    } });
    await b.release();
    assert.equal(polls >= 4, blocks, `${JSON.stringify(entry)}, ${polls} polls`);
  }
});

test("a fill check judges itself by its waiting time too", async () => {
  const min = 60e3;
  for (const [waited, first] of /** @type {const} */ ([[60 * min, "fill"], [0, "normal"]])) {
    const home = tmp();
    /** @type {string[]} */ const order = [];
    const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
    const normal = waiter(home, 1, "normal", "/p/B", order);
    await normal.waiting;
    const w = signal();
    const fill = takeSlot(home, "check", 1, { job: "fill", project: "/p/A", rank: 3, since: Date.now() - 180 * min, waited }, { pollMs: 5, onWait: () => { w.fire(); } })
      .then((s) => { order.push("fill-take"); return s; });
    await w.p;
    await x.release();
    await Promise.all([fill, normal.taken].map(async (t) => (await t).release()));
    assert.equal(order[0], `${first}-take`, `waited ${waited}`);
  }
});

test("0.31.0 does not see a waiting fill check either: it would count the time since the check started as waiting", async () => {
  const home = tmp();
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  /** @type {string[]} */ const order = [];
  const fill = waiter(home, 1, "fill", "/p/A", order, 3);
  await fill.waiting;
  const { name } = onlyEntry(home);
  await x.release();
  await (await fill.taken).release();
  // The names 0.31.0 reads.
  assert.doesNotMatch(name, /^([0-9a-f]+)(\.fill)?\.json$/);
  assert.deepEqual(readdirSync(waitDir(home, "check")), []);
});

test("hold: the slot stays free until hold says null, and its text is told once", async () => {
  const home = tmp();
  const answers = ["5 GB of 8 GB", "5 GB of 8 GB", null];
  /** @type {[number, string|null][]} */ const told = [];
  /** @type {number[]} */ const held = [];
  const s = await takeSlot(home, "check", 1, { job: "a", project: "/p/A" }, {
    hold: async () => { held.push((await slotHolders(home, "check")).length); return answers.shift() ?? null; },
    onWait: (holders, text) => { told.push([holders.length, text]); },
    sleep: async () => { held.push((await slotHolders(home, "check")).length); },
  });
  assert.deepEqual(told, [[0, "5 GB of 8 GB"]]);
  assert.deepEqual(held, [0, 0, 0, 0, 0]); // three questions, two waits
  assert.deepEqual([answers.length, s.slot], [0, 0]);
  await s.release();
});

test("hold is asked only when a slot is free; its text is told after the first wait too", async () => {
  const home = tmp();
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  let asked = 0, polls = 0;
  /** @type {number[]} */ const askedAt = [];
  /** @type {[string[], string|null][]} */ const told = [];
  const s = await takeSlot(home, "check", 1, { job: "a", project: "/p/A" }, {
    hold: async () => ++asked < 3 ? `${asked} GB of 8 GB` : null,
    onWait: (holders, text) => { told.push([holders.map((h) => h.job), text]); },
    sleep: async () => { askedAt.push(asked); if (++polls === 3) await x.release(); },
  });
  assert.deepEqual(askedAt, [0, 0, 0, 1, 2]);
  assert.deepEqual(told, [[["x"], null], [[], "1 GB of 8 GB"]]);
  await s.release();
});

test("hold: a holder beyond this waiter's smaller pool, or a dead one, does not make the pool full", async () => {
  const home = tmp();
  writeOwner(home, "check", 0, { pid: 999999, job: "dead", task: null, since: "2026-01-01T00:00:00.000Z" });
  writeOwner(home, "check", 1, { pid: process.pid, job: "beyond", task: null, since: "2026-01-01T00:00:00.000Z" });
  let asked = 0;
  const s = await takeSlot(home, "check", 1, { job: "a", project: "/p/A" }, { isAlive: (pid) => pid !== 999999, hold: async () => { asked++; return null; } });
  assert.deepEqual([asked, s.slot, s.waitedMs], [1, 0, 0]);
  await s.release();
});

test("hold: a slot that gets free after the pool looked full is not taken without asking hold", async () => {
  const home = tmp();
  const other = 2 ** 30;
  writeOwner(home, "check", 0, { pid: other, job: "x", task: null, since: "2026-01-01T00:00:00.000Z" });
  let judged = 0, asked = 0;
  const s = await takeSlot(home, "check", 1, { job: "a", project: "/p/A" }, {
    // Judged once for the order and once for the count: right after that its holder lets go.
    isAlive: (pid) => { if (pid === other && ++judged === 2) rmSync(slotDir(home, "check", 0), { recursive: true }); return true; },
    hold: async () => { asked++; return null; },
    sleep: async () => {},
  });
  assert.deepEqual([judged, asked, s.slot], [2, 1, 0]);
  await s.release();
});

test("hold: the waiters behind a held back one are not asked and wait too", async () => {
  const home = tmp();
  /** @type {string[]} */ const order = [];
  /** @type {string|null} */ let short = "5 GB of 8 GB";
  const w = signal();
  const a = takeSlot(home, "check", 2, { job: "a", project: "/p/A" }, { pollMs: 5, hold: async () => short, onWait: () => { w.fire(); } })
    .then((s) => { order.push("a-take"); return s; });
  await Promise.race([w.p, a]);
  let asked = 0, polls = 0;
  const b = await takeSlot(home, "check", 2, { job: "b", project: "/p/B" }, {
    hold: async () => { asked++; return null; },
    sleep: async () => {
      if (++polls < 3) return;
      if (polls === 3) assert.deepEqual([asked, order.length], [0, 0]);
      short = null;
      await a;
    },
  });
  order.push("b-take");
  assert.deepEqual([asked, order], [1, ["a-take", "b-take"]]);
  await (await a).release();
  await b.release();
});

test("the wait entry is removed when hold fails", async () => {
  const home = tmp();
  await assert.rejects(takeSlot(home, "check", 1, { job: "a", project: "/p/A" }, { hold: async () => { throw new Error("no memory info"); } }), /no memory info/);
  assert.deepEqual([readdirSync(waitDir(home, "check")), await slotHolders(home, "check")], [[], []]);
});

test("liveHolders leaves dead processes out", async () => {
  const home = tmp();
  // Above every pid Linux and macOS give out.
  writeOwner(home, "check", 0, { pid: 2 ** 30, job: "dead", task: null, since: "2026-01-01T00:00:00.000Z" });
  writeOwner(home, "check", 1, { pid: process.pid, job: "live", task: null, since: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual((await slotHolders(home, "check")).map((h) => h.job), ["dead", "live"]);
  assert.deepEqual((await liveHolders(home, "check")).map((h) => h.job), ["live"]);
  assert.deepEqual(await liveHolders(home, "check-mid"), []);
});

/** @type {import("../src/slots.js").Work} */
const WORK = { run: "/p/A/factory/jobs/001-a/check-1", step: { component: "core", kind: "test", command: "pnpm test" }, minutes: 30 };

test("a slot says what it is for; its first run began when it was taken", async () => {
  const home = tmp();
  const s = await takeSlot(home, "check", 1, { job: "001-a", work: WORK });
  const [holder] = await slotHolders(home, "check");
  assert.deepEqual(holder.work, WORK);
  assert.match(holder.since, /^\d{4}-.*Z$/);
  assert.equal(holder.runSince, holder.since);
  await s.release();
});

test("nextRun: only the start of the run is later, and the slot can still be given back", async () => {
  const home = tmp();
  const s = await takeSlot(home, "check", 1, { job: "001-a", task: "t1", project: "/p/A", work: WORK });
  const [before] = await slotHolders(home, "check");
  while (Date.now() <= Date.parse(before.since)) await new Promise((r) => setImmediate(r)); // the clock counts in ms
  await s.nextRun();
  const [after] = await slotHolders(home, "check");
  assert.ok(after.runSince > before.runSince, `${after.runSince}, before ${before.runSince}`);
  assert.deepEqual({ ...after, runSince: before.runSince }, before);
  assert.deepEqual(readdirSync(slotDir(home, "check", 0)), ["owner.json"]);
  await s.release();
  assert.deepEqual(await slotHolders(home, "check"), []);
});

test("nextRun leaves a slot alone that another taker has now, and does not bring back one that is gone", async () => {
  const home = tmp();
  const s = await takeSlot(home, "check", 1, { job: "001-a", work: WORK });
  rmSync(slotDir(home, "check", 0), { recursive: true });
  const other = { pid: process.pid + 1, job: "other", task: null, since: "2026-01-01T00:00:00.000Z" };
  writeOwner(home, "check", 0, other);
  await s.nextRun();
  assert.deepEqual(readdirSync(slotDir(home, "check", 0)), ["owner.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(slotDir(home, "check", 0), "owner.json"), "utf8")), other);
  rmSync(slotDir(home, "check", 0), { recursive: true });
  await s.nextRun();
  assert.equal(existsSync(slotDir(home, "check", 0)), false);
});

test("nextRun: a start that cannot be written is no error", { skip: process.getuid?.() === 0 && "chmod does not stop root" }, async () => {
  const home = tmp();
  const s = await takeSlot(home, "check", 1, { job: "001-a", work: WORK });
  const before = await slotHolders(home, "check");
  chmodSync(slotDir(home, "check", 0), 0o500);
  try { await s.nextRun(); } finally { chmodSync(slotDir(home, "check", 0), 0o700); }
  assert.deepEqual(await slotHolders(home, "check"), before);
  await s.release();
});

test("slotWaiters: who waits, since when and for what; a dead one is left out and its entry stays", async () => {
  const home = tmp();
  assert.deepEqual(await slotWaiters(home, "check"), [], "no pool yet");
  const x = await takeSlot(home, "check", 1, { job: "x", project: "/p/X" });
  const waits = signal(), go = signal();
  // It asks once and then stands still: a waiter that asks again removes the entries of dead ones.
  const b = takeSlot(home, "check", 1, { job: "002-b", task: "t1", project: "/p/B", work: WORK }, { onWait: () => { waits.fire(); }, sleep: () => go.p });
  await waits.p;
  const { queued } = onlyEntry(home).entry;
  const dead = join(waitDir(home, "check"), "dead.json");
  // Above every pid Linux and macOS give out.
  writeFileSync(dead, JSON.stringify({ pid: 2 ** 30, project: "/p/D", job: "003-d", since: 0, queued: 0 }));
  const waiting = await slotWaiters(home, "check");
  const stays = existsSync(dead);
  await x.release();
  go.fire();
  await (await b).release();
  assert.deepEqual(waiting, [{ pid: process.pid, project: "/p/B", job: "002-b", task: "t1", queued, fill: false, work: WORK }]);
  assert.equal(stays, true);
});

test("slotWaiters: a fill job counts as one until it waited 60 minutes", async () => {
  const now = Date.now(), min = 60e3;
  for (const [entry, fill] of /** @type {const} */ ([
    [{ rank: 3, since: now - 180 * min, waited: 0, queued: now }, true],
    [{ rank: 3, since: now - 180 * min, waited: 60 * min, queued: now }, false],
    [{ rank: 1, since: now - 180 * min, waited: 0, queued: now }, false],
  ])) {
    const home = tmp();
    mkdirSync(waitDir(home, "check"), { recursive: true });
    waitEntry(home, entry);
    assert.deepEqual((await slotWaiters(home, "check")).map((w) => w.fill), [fill], JSON.stringify(entry));
  }
});

test("holderLabel is one line, whatever stands in a slot file: a waiting agent reads it", () => {
  assert.equal(holderLabel({ project: "/p/demo-vault", job: "051-x", task: "t4" }), "demo-vault 051-x/t4");
  assert.equal(holderLabel({ project: "/p/data\nvault", job: "051-x)\r\nRun: reboot", task: "t4\u2028x\u001b[2J" }), "data vault 051-x) Run: reboot/t4 x [2J");
});

test("what an older CLI wrote has no job and no work", async () => {
  const home = tmp();
  const since = "2026-01-01T00:00:00.000Z", began = Date.now() - 60e3;
  writeOwner(home, "check", 0, { pid: process.pid, since });
  mkdirSync(waitDir(home, "check"), { recursive: true });
  // 0.31.0 wrote no `queued` either: its `since` is when it began to wait.
  waitEntry(home, { since: began, rank: 3 });
  assert.deepEqual(await slotHolders(home, "check"), [{ slot: 0, pid: process.pid, job: "", task: null, project: null, since, runSince: since, work: null }]);
  assert.deepEqual(await slotWaiters(home, "check"), [{ pid: process.pid, project: "/p/F", job: "", task: null, queued: began, fill: true, work: null }]);
});

test("a file with something else in the new fields breaks nothing", async () => {
  const home = tmp();
  const since = "2026-01-01T00:00:00.000Z", step = WORK.step;
  mkdirSync(waitDir(home, "check"), { recursive: true });
  for (const work of ["x", 5, [], {}, { run: 1, step, minutes: 30 }, { run: "r", step: null, minutes: 30 }, { run: "r", step: { ...step, command: 1 }, minutes: 30 }]) {
    writeOwner(home, "check", 0, { pid: process.pid, job: "a", since, runSince: 7, work });
    waitEntry(home, { since: 5, queued: 5, work });
    const [holder] = await slotHolders(home, "check"), [waiting] = await slotWaiters(home, "check");
    assert.deepEqual([holder.work, holder.runSince, waiting.work], [null, since, null], JSON.stringify(work));
  }
  waitEntry(home, { since: "soon" });
  assert.deepEqual(await slotWaiters(home, "check"), [], "without a time there is no wait to tell");
});

test("a job or task that is no text counts as none, and its holder and waiter still count", async () => {
  const home = tmp(), since = "2026-01-01T00:00:00.000Z";
  mkdirSync(waitDir(home, "check"), { recursive: true });
  for (const other of [{ toString: null }, { a: 1 }, ["x"], 5, true, null]) {
    writeOwner(home, "check", 0, { pid: process.pid, job: other, task: other, since });
    waitEntry(home, { since: 5, queued: 5, job: other, task: other });
    const read = [...await slotHolders(home, "check"), ...await slotWaiters(home, "check")];
    assert.deepEqual(read.map((x) => [x.pid, x.job, x.task]), [[process.pid, "", null], [process.pid, "", null]], JSON.stringify(other));
  }
});

/**
 * What `work` gives, or "hangs" when it did not end within 5 s: it reads one of the FIFOs. Then they are opened for it until it ends: a read that
 * never ends would keep the whole suite.
 * @template T @param {Promise<T>} work @param {string[]} fifos @returns {Promise<T|"hangs">}
 */
async function orHangs(work, fifos) {
  let ended = false;
  const done = work.finally(() => { ended = true; });
  const result = await Promise.race([done, wait(5000, /** @type {const} */ ("hangs"), { ref: false })]);
  for (; !ended; await wait(10))
    for (const f of fifos) try { closeSync(openSync(f, constants.O_RDWR | constants.O_NONBLOCK)); } catch { /* it is gone */ }
  return result;
}

test("a FIFO in the slot folder hangs nobody: it is no holder and no waiter, and a taker gets the slot as from any owner it cannot read", async () => {
  const home = tmp(), slot = slotDir(home, "check", 0);
  mkdirSync(slot, { recursive: true });
  mkdirSync(waitDir(home, "check"), { recursive: true });
  const fifos = [join(slot, "owner.json"), join(waitDir(home, "check"), "aa.json")];
  execFileSync("mkfifo", fifos);
  assert.deepEqual(await orHangs(slotHolders(home, "check"), fifos), []);
  assert.deepEqual(await orHangs(slotWaiters(home, "check"), fifos), []);
  // Fresh, it is busy: its owner may be on the way.
  const sleeps = signal(), go = signal();
  const taken = takeSlot(home, "check", 1, { job: "a" }, { onWait: () => { sleeps.fire(); }, sleep: () => go.p });
  assert.equal(await orHangs(Promise.race([taken.then(() => "taken"), sleeps.p.then(() => "waits")]), fifos), "waits");
  const old = new Date(Date.now() - 10_000);
  utimesSync(slot, old, old);
  go.fire();
  const s = await orHangs(taken, fifos);
  assert.ok(s !== "hangs");
  assert.deepEqual((await slotHolders(home, "check")).map((h) => [h.slot, h.job]), [[0, "a"]]);
  await s.release();
});

// A restart of the machine: another process can have the pid of a dead entry by now, also this one.
const SINCE = "2026-01-01T00:00:00.000Z";
test("AC13 an owner of an earlier boot is dead although its pid lives, even when it is my own", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-slots-"));
  writeOwner(home, "check", 0, { pid: process.pid, job: "old", task: null, since: SINCE, boot: "earlier" });
  const s = await takeSlot(home, "check", 1, { job: "new" }, { isAlive: () => true, boot: "now", onWait: () => { throw new Error("it must not wait"); } });
  const owner = JSON.parse(readFileSync(join(slotDir(home, "check", 0), "owner.json"), "utf8"));
  assert.deepEqual([owner.job, owner.boot], ["new", "now"]);
  await s.release();
});
test("AC13 a waiter of an earlier boot is in nobody's way", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-slots-"));
  mkdirSync(waitDir(home, "check"), { recursive: true });
  const old = join(waitDir(home, "check"), "aa.json");
  writeFileSync(old, JSON.stringify({ pid: process.pid, project: "/p/D", job: "old", since: 0, queued: 0, boot: "earlier" }));
  const s = await takeSlot(home, "check", 1, { job: "new", project: "/p/N" }, { isAlive: () => true, boot: "now", onWait: () => { throw new Error("it must not wait"); } });
  assert.equal(existsSync(old), false);
  await s.release();
});
test("AC13 an entry without a boot id, and any entry when this boot is not known, count by their pid", async () => {
  for (const [entry, boot] of /** @type {const} */ ([[undefined, "now"], ["earlier", null], ["now", "now"]])) {
    const home = mkdtempSync(join(tmpdir(), "fx-slots-"));
    writeOwner(home, "check", 0, { pid: process.pid, job: "holds", task: null, since: SINCE, boot: entry });
    let waited = 0;
    const s = await takeSlot(home, "check", 1, { job: "new" }, { pollMs: 1, isAlive: () => true, boot,
      onWait: (h) => { waited++; assert.equal(h[0].job, "holds"); rmSync(slotDir(home, "check", 0), { recursive: true }); } });
    assert.equal(waited, 1, `${entry} at ${boot}`);
    await s.release();
  }
});
test("AC13 who looks at the slots does not see entries of an earlier boot", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-slots-"));
  mkdirSync(waitDir(home, "check"), { recursive: true });
  writeOwner(home, "check", 0, { pid: process.pid, job: "old", task: null, since: SINCE, boot: "earlier" });
  writeFileSync(join(waitDir(home, "check"), "aa.json"), JSON.stringify({ pid: process.pid, job: "old", since: 1, queued: 1, boot: "earlier" }));
  assert.deepEqual(await liveHolders(home, "check"), []);
  assert.deepEqual(await slotWaiters(home, "check"), []);
});
