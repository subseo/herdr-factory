// The RAM folder of one step: when it is used, that it goes, and that nothing about it ends a check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownId } from "../src/process-id.js";
import { ramRoot, readRamOwner, roomOf, stepTemp, sweepRam, whyDisk } from "../src/ram-temp.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/** @param {object} [over] */
const ram = (over = {}) => ({ path: "/dev/shm", type: "tmpfs", options: ["rw", "nosuid"], sizeGb: 30, freeGb: 30, ...over });
/** @param {object} [over] @returns {any} */
const machine = (over = {}) => ({ on: true, much: false, ram: ram(), freeGb: 20, ...over });

test("AC2 whyDisk: each condition alone gives the disk, with its reason; none gives the RAM", () => {
  assert.equal(whyDisk(machine()), null);
  assert.equal(whyDisk(machine({ ram: ram({ freeGb: 4 }), freeGb: 6 })), null, "exactly enough is enough");
  for (const [over, why] of /** @type {[object, RegExp][]} */ ([
    [{ on: false }, /^tempInRam is false in factory\/project\.json$/],
    [{ much: true }, /^one of its last 20 runs needed more than 1 GB$/],
    [{ ram: null }, /^no \/dev\/shm$/],
    [{ ram: ram({ type: "ext4" }) }, /^\/dev\/shm is no RAM$/],
    [{ ram: ram({ options: ["rw", "noexec"] }) }, /^\/dev\/shm runs no programs$/],
    [{ ram: ram({ options: ["ro"] }) }, /^\/dev\/shm is read-only$/],
    [{ ram: ram({ freeGb: 3.99 }) }, /^only 3\.9 GB free in \/dev\/shm$/],
    [{ freeGb: 5.99 }, /^only 5\.9 GB of memory free, 6 GB needed$/],
    [{ freeGb: null }, /^nobody knows how much memory is free$/],
  ])) assert.match(whyDisk(machine(over)) ?? "RAM", why);
});

test("roomOf: with quotas a fifth of /dev/shm is not this user's, which the free room does not show", () => {
  assert.equal(roomOf(ram({ freeGb: 7 })), 7);
  assert.equal(roomOf(ram({ freeGb: 7, options: ["rw", "usrquota"] })), 1);
  assert.equal(roomOf(ram({ freeGb: 5, options: ["rw", "usrquota"] })), 0);
  assert.match(whyDisk(machine({ ram: ram({ freeGb: 9.95, options: ["rw", "usrquota"] }) })) ?? "RAM", /^only 3\.9 GB free in \/dev\/shm$/);
});

/** A machine with a RAM folder that is an ordinary one here. @param {import("node:test").TestContext} t 
 *  @param {{free?: number[], memory?: number[], processes?: any[], du?: (n: number) => number}} [opts] `free`, `memory`: at each look, the last one stays;
 *  `du`: the KB of its nth answer */
function bench(t, { free = [30], memory = [20], processes = [], du } = {}) {
  const base = mkdtempSync(join(tmpdir(), "fx-ram-")), path = join(base, "shm"), disk = join(base, "tmp/mr001/t1"), log = join(base, "log");
  mkdirSync(path);
  mkdirSync(disk, { recursive: true });
  writeFileSync(log, "");
  const c = fakeCtx({ cwd: base, processes, freeGb: () => (memory.length > 1 ? memory.shift() : memory[0]) ?? null,
    ramDir: () => ram({ path, freeGb: free.length > 1 ? free.shift() : free[0] }) });
  const { run } = c;
  let asked = 0;
  if (du) c.run = async (cmd, args, opts) => cmd === "du" ? { code: 0, stdout: `${du(++asked)}\t${args.at(-1)}\n`, stderr: "" } : run(cmd, args, opts);
  /** @type {string[][]} */
  const atExit = [];
  c.removeAtExit = (...paths) => { atExit.push(paths); return () => { atExit.splice(atExit.indexOf(paths), 1); }; };
  const open = (/** @type {object} */ over = {}) => stepTemp(c, { disk, log, on: true, much: async () => false, ...over });
  const root = ramRoot(path);
  t.after(() => { try { chmodSync(root, 0o700); } catch { /* gone */ } });
  return { c, path, disk, root, open, atExit, log: () => readFileSync(log, "utf8"), folders: () => existsSync(root) ? readdirSync(root) : [] };
}

test("the step gets an empty folder of its own; it says whose it is and goes at the end", async (t) => {
  const b = bench(t);
  const one = await b.open(), two = await b.open();
  const { TMPDIR } = one.next().env;
  assert.match(TMPDIR, /\/shm\/factory-\d+\/mr001-t1-[A-Za-z0-9]{6}\/t$/);
  assert.notEqual(TMPDIR, two.next().env.TMPDIR);
  assert.deepEqual(readdirSync(TMPDIR), []);
  assert.equal(statSync(TMPDIR).mode & 0o777, 0o700);
  assert.deepEqual(await readRamOwner(join(TMPDIR, "..")), { process: ownId() });
  assert.match(b.log(), /^\n# temp: RAM$/m);
  assert.deepEqual(b.atExit[0], [TMPDIR, join(TMPDIR, "..")], "a signal takes it too, owner.json last");
  writeFileSync(join(TMPDIR, "big"), Buffer.alloc(3 * 1024 * 1024));
  const { tempGb, ramFull } = await one.end(false);
  assert.ok(tempGb !== undefined && tempGb > 0.002 && tempGb < 0.02, `${tempGb}`);
  assert.equal(ramFull, undefined);
  assert.equal(b.folders().length, 1, "the other one stays");
  await two.end(false);
  assert.deepEqual([b.folders(), b.atExit], [[], []]);
});

test("without the RAM it is the folder on disk, and the log says why", async (t) => {
  const b = bench(t);
  const temp = await b.open({ much: async () => true });
  assert.deepEqual(temp.next().env, { TMPDIR: b.disk });
  assert.equal(await temp.toDisk(), null);
  assert.deepEqual(await temp.end(true), {});
  assert.ok(existsSync(b.disk));
  assert.match(b.log(), /# temp: disk \(one of its last 20 runs needed more than 1 GB\)/);
  assert.deepEqual(b.folders(), []);
});

test("a link in the place of our folder: the disk, and nothing behind the link", async (t) => {
  const b = bench(t), other = join(b.path, "other");
  mkdirSync(other);
  symlinkSync(other, b.root);
  const temp = await b.open();
  assert.deepEqual(temp.next().env, { TMPDIR: b.disk });
  assert.match(b.log(), /# temp: disk \(.*not a real folder/);
  assert.deepEqual(readdirSync(other), []);
});

test("a RAM folder nobody may write to: the disk", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root may write everywhere");
  const b = bench(t);
  chmodSync(b.path, 0o500);
  t.after(() => chmodSync(b.path, 0o700));
  assert.deepEqual((await b.open()).next().env, { TMPDIR: b.disk });
  assert.match(b.log(), /# temp: disk \(.* cannot be made \(EACCES\)\)/);
});

test("AC4 a RAM folder that ran full: the next run works on disk", async (t) => {
  const b = bench(t, { free: [30, 30, 0.1] });
  const temp = await b.open(), { TMPDIR } = temp.next().env;
  assert.deepEqual(await temp.toDisk(), { why: "it needed too much RAM for its temp files", full: true });
  assert.deepEqual(temp.next().env, { TMPDIR: b.disk });
  assert.ok(!existsSync(TMPDIR));
  assert.match(b.log(), /# temp: disk \(it needed too much RAM for its temp files\)/);
  assert.deepEqual(await temp.end(false).then(({ ramFull, movedToDisk }) => ({ ramFull, movedToDisk })), { ramFull: true, movedToDisk: true });
});

test("room enough: the second run keeps the folder of the first", async (t) => {
  const b = bench(t, { free: [30, 30, 0.3] });
  const temp = await b.open(), env = temp.next().env;
  assert.equal(await temp.toDisk(), null);
  assert.deepEqual(temp.next().env, env);
  assert.equal((await temp.end(true)).ramFull, undefined);
});

test("a test that filled the RAM and deleted its files again is noticed all the same", async (t) => {
  // The looks while the step runs come every 2 s: the clock of the test makes them.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const b = bench(t, { free: [30, 30, 0.1, 30] });
  const temp = await b.open();
  t.mock.timers.tick(2000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await temp.toDisk(), { why: "it needed too much RAM for its temp files", full: true });
  await temp.end(true);
});

test("a folder the test left without rights goes too", async (t) => {
  const b = bench(t);
  const temp = await b.open(), dir = join(temp.next().env.TMPDIR, "locked");
  mkdirSync(join(dir, "in"), { recursive: true });
  chmodSync(dir, 0o500);
  await temp.end(true);
  assert.deepEqual(b.folders(), []);
});

test("an owner.json that says nothing is no owner", async (t) => {
  const b = bench(t);
  for (const text of ["", "[]", "null", "{\"run\":1}", "{\"process\":\"1\"}"]) {
    writeFileSync(join(b.disk, "owner.json"), text);
    assert.equal(await readRamOwner(b.disk), null, text);
  }
});

/** Lets the looks of the interval end. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const GB = 1024 ** 2;

test("a step that uses more than 4 GB is ended, with little free memory one that uses more than 1 GB; then the disk", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const { kb, memory, ended } of [{ kb: 4.5 * GB, memory: [20], ended: true }, { kb: 3 * GB, memory: [20], ended: false }, { kb: 3 * GB, memory: [20, 1.5], ended: true }, { kb: 0.5 * GB, memory: [20, 1.5], ended: false }]) {
    const b = bench(t, { free: [30, 30, 25], memory, du: () => kb });
    const temp = await b.open();
    let over = false;
    void temp.next().endWhen?.then(() => { over = true; });
    t.mock.timers.tick(2000);
    await settle();
    assert.equal(over, ended, `${kb} KB, memory ${memory.at(-1)}`);
    assert.equal((await temp.toDisk())?.full, ended ? true : kb > GB ? false : undefined);
    assert.equal(temp.next().endWhen === undefined, kb > GB, "on disk nothing ends it");
    await temp.end(true);
  }
});

test("a green step is no step that ran full, whoever filled the RAM", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const b = bench(t, { free: [30, 30, 0.1] });
  const temp = await b.open();
  t.mock.timers.tick(2000);
  await settle();
  assert.equal((await temp.end(false)).ramFull, undefined);
});

test("empty: the same folder without the files of the run before", async (t) => {
  const b = bench(t), temp = await b.open(), { TMPDIR } = temp.next().env;
  writeFileSync(join(TMPDIR, "x"), "");
  await temp.empty();
  assert.deepEqual([temp.next().env.TMPDIR, readdirSync(TMPDIR)], [TMPDIR, []]);
  await temp.end(false);
});

test("a process that left the step and still works in the folder keeps it, and the log names it", async (t) => {
  /** @type {any[]} */
  const processes = [];
  const b = bench(t, { processes }), temp = await b.open(), { TMPDIR } = temp.next().env;
  processes.push({ pid: 6, run: "/r", command: "x", temp: `${join(TMPDIR, "..")}-other/t` }, { pid: 7, run: "/r", command: "daemon", temp: TMPDIR });
  await temp.end(false);
  assert.ok(existsSync(TMPDIR));
  assert.equal(b.c.slept.length, 4, "one that is just ending gets a moment");
  assert.match(b.log(), /# temp: process 7 still works in .*: the folder goes after it/);
});

test("a folder that cannot go whole still says whose it is", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root may delete everything");
  const b = bench(t), temp = await b.open(), { TMPDIR } = temp.next().env, { run } = b.c;
  // As with a container's files: no chmod helps, and podman is not there (faked).
  b.c.run = async (cmd, args, opts) => cmd === "find" ? { code: 1, stdout: "", stderr: "" } : run(cmd, args, opts);
  mkdirSync(join(TMPDIR, "locked/in"), { recursive: true });
  chmodSync(join(TMPDIR, "locked"), 0o500);
  await temp.end(false);
  chmodSync(join(TMPDIR, "locked"), 0o700);
  assert.deepEqual(await readRamOwner(join(TMPDIR, "..")), { process: ownId() });
  assert.match(b.c.errors.join(), /cannot be deleted \(.*\): it holds memory/);
});

test("a log nobody can write to: the error comes, and no folder stays", async (t) => {
  const b = bench(t);
  await assert.rejects(b.open({ log: join(b.path, "no/log") }), { code: "ENOENT" });
  assert.deepEqual([b.folders(), b.atExit], [[], []]);
});

test("after too much RAM not even a process that works on keeps the folder", async (t) => {
  /** @type {any[]} */
  const processes = [];
  const b = bench(t, { processes, free: [30, 30, 0.1] }), temp = await b.open(), { TMPDIR } = temp.next().env;
  processes.push({ pid: 7, run: "/r", command: "writer", temp: TMPDIR });
  assert.notEqual(await temp.toDisk(), null);
  assert.ok(!existsSync(TMPDIR));
  await temp.end(true);
});

test("a folder that is gone already is no error", async (t) => {
  const b = bench(t), temp = await b.open();
  rmSync(join(temp.next().env.TMPDIR, ".."), { recursive: true });
  assert.equal((await temp.end(false)).tempGb, 0);
});

test("two sweeps of the same dead folders at once: both end, and nothing is left", async (t) => {
  const b = bench(t);
  for (const n of [1, 2, 3, 4]) {
    mkdirSync(join(b.root, `mr001-t${n}-x/t/in`), { recursive: true });
    writeFileSync(join(b.root, `mr001-t${n}-x/owner.json`), JSON.stringify({ process: { pid: 1, boot: "another boot" } }));
  }
  chmodSync(b.root, 0o700);
  await Promise.all([sweepRam(b.c), sweepRam(b.c)]);
  assert.deepEqual(b.folders(), []);
});

test("the 4 GB count also while others give room back", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  // 10 GB at the start; others give back 18, then 7 go: never less room than at the start.
  const b = bench(t, { free: [10, 10, 28, 21], du: () => 7 * GB }), temp = await b.open();
  let over = false;
  void temp.next().endWhen?.then(() => { over = true; });
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(over, false);
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(over, true);
  await temp.end(true);
});

test("looks never overlap", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const b = bench(t, { free: [30, 30, 20] }), temp = await b.open(), { run } = b.c;
  let now = 0, most = 0;
  /** @type {() => void} */
  let go = () => {};
  const wait = new Promise((r) => { go = () => r(undefined); });
  b.c.run = async (cmd, args, opts) => {
    if (cmd !== "du") return run(cmd, args, opts);
    most = Math.max(most, ++now);
    await wait;
    now--;
    return { code: 0, stdout: "1\tx", stderr: "" };
  };
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(2000); await settle(); }
  go();
  await settle();
  assert.equal(most, 1);
  await temp.end(false);
});

test("a red run that left more than 1 GB: the next one gets the disk, else both together could pass 4 GB; the RAM was not full", async (t) => {
  const b = bench(t, { du: () => 2.4 * GB }), temp = await b.open(), { TMPDIR } = temp.next().env;
  assert.deepEqual(await temp.toDisk(), { why: "it left more than 1 GB in RAM", full: false });
  assert.deepEqual([temp.next(), existsSync(TMPDIR)], [{ env: { TMPDIR: b.disk } }, false]);
  assert.match(b.log(), /# temp: disk \(it left more than 1 GB in RAM\)/);
  assert.deepEqual(await temp.end(true), { tempGb: 2.4, movedToDisk: true });
});

test("a signal while the folder is cleaned up still takes it: it is on the list until it is gone", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root may delete everything");
  const b = bench(t), temp = await b.open(), { run } = b.c;
  /** @type {number[]} */
  const listed = [];
  // A folder without rights makes the removal ask for `find`: a look into the middle of it.
  b.c.run = async (cmd, args, opts) => { if (cmd === "find") listed.push(b.atExit.length); return run(cmd, args, opts); };
  mkdirSync(join(temp.next().env.TMPDIR, "locked/in"), { recursive: true });
  chmodSync(join(temp.next().env.TMPDIR, "locked"), 0o500);
  await temp.end(false);
  assert.deepEqual([listed, b.atExit, b.folders()], [[1], [], []]);
});

test("a signal while a process gets its moment to end takes the folder too; one that stays for the process is off the list", async (t) => {
  /** @type {any[]} */
  const processes = [];
  const b = bench(t, { processes }), temp = await b.open();
  processes.push({ pid: 7, run: "/r", command: "daemon", temp: temp.next().env.TMPDIR });
  /** @type {number[]} */
  const listed = [];
  b.c.sleep = async () => { listed.push(b.atExit.length); };
  await temp.end(false);
  assert.deepEqual([listed, b.atExit], [[1, 1, 1, 1], []]);
});

test("empty: a process that still works in the folder keeps its files", async (t) => {
  /** @type {any[]} */
  const processes = [];
  const b = bench(t, { processes }), temp = await b.open(), { TMPDIR } = temp.next().env;
  writeFileSync(join(TMPDIR, "port"), "4000");
  processes.push({ pid: 7, run: "/r", command: "daemon", temp: TMPDIR });
  await temp.empty();
  assert.deepEqual(readdirSync(TMPDIR), ["port"]);
  processes.pop();
  await temp.empty();
  assert.deepEqual(readdirSync(TMPDIR), []);
  await temp.end(false);
});

test("a step that begins takes what a killed check left, without podman: it has its slot already", async (t) => {
  const b = bench(t), dead = join(b.root, "mr001-t9-dead"), { run } = b.c;
  mkdirSync(join(dead, "t/locked/in"), { recursive: true });
  mkdirSync(join(b.root, "mr001-t8-dead/t"), { recursive: true });
  for (const dir of [dead, join(b.root, "mr001-t8-dead")]) writeFileSync(join(dir, "owner.json"), JSON.stringify({ process: { pid: 1, boot: "another boot" } }));
  chmodSync(b.root, 0o700);
  /** @type {string[]} */
  const ran = [];
  // No chmod helps: only podman could still delete it.
  b.c.run = async (cmd, args, opts) => { ran.push([cmd, ...args].join(" ")); return cmd === "find" ? { code: 1, stdout: "", stderr: "" } : run(cmd, args, opts); };
  if (process.getuid?.() !== 0) chmodSync(join(dead, "t/locked"), 0o500);
  const temp = await b.open();
  assert.ok(!b.folders().includes("mr001-t8-dead"));
  assert.deepEqual(ran.filter((r) => r.includes("podman")), []);
  if (process.getuid?.() !== 0) chmodSync(join(dead, "t/locked"), 0o700);
  await temp.end(false);
});
