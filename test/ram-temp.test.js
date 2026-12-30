// The RAM folder of one step: when it is used, that it goes, and that nothing about it ends a check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownId } from "../src/process-id.js";
import { ramRoot, readRamOwner, stepTemp, whyDisk } from "../src/ram-temp.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/** @param {object} [over] */
const ram = (over = {}) => ({ path: "/dev/shm", type: "tmpfs", options: ["rw", "nosuid"], freeGb: 30, ...over });
/** @param {object} [over] @returns {any} */
const machine = (over = {}) => ({ on: true, much: false, ram: ram(), freeGb: 20, minFreeGb: 8, ...over });

test("AC2 whyDisk: each condition alone gives the disk, with its reason; none gives the RAM", () => {
  assert.equal(whyDisk(machine()), null);
  assert.equal(whyDisk(machine({ ram: ram({ freeGb: 4 }), freeGb: 12 })), null, "exactly enough is enough");
  for (const [over, why] of /** @type {[object, RegExp][]} */ ([
    [{ on: false }, /^tempInRam is false in factory\/project\.json$/],
    [{ much: true }, /^one of its last 20 runs needed more than 1 GB$/],
    [{ ram: null }, /^no \/dev\/shm$/],
    [{ ram: ram({ type: "ext4" }) }, /^\/dev\/shm is no RAM$/],
    [{ ram: ram({ options: ["rw", "noexec"] }) }, /^\/dev\/shm runs no programs$/],
    [{ ram: ram({ options: ["ro"] }) }, /^\/dev\/shm is read-only$/],
    [{ ram: ram({ freeGb: 3.99 }) }, /^only 3\.9 GB free in \/dev\/shm$/],
    [{ freeGb: 11.99 }, /^only 11\.9 GB of memory free, 12 GB needed$/],
    [{ freeGb: null }, /^nobody knows how much memory is free$/],
  ])) assert.match(whyDisk(machine(over)) ?? "RAM", why);
});

/** A machine with a RAM folder that is an ordinary one here. @param {import("node:test").TestContext} t @param {{free?: number[]}} [opts] `free`: at each look, the last one stays */
function bench(t, { free = [30] } = {}) {
  const base = mkdtempSync(join(tmpdir(), "fx-ram-")), path = join(base, "shm"), disk = join(base, "tmp/mr001/t1"), log = join(base, "log");
  mkdirSync(path);
  mkdirSync(disk, { recursive: true });
  writeFileSync(log, "");
  const c = fakeCtx({ cwd: base, freeGb: 20, ramDir: () => ram({ path, freeGb: free.length > 1 ? free.shift() : free[0] }) });
  const open = (/** @type {object} */ over = {}) => stepTemp(c, { disk, run: "/r/check-1", log, minFreeGb: 8, on: true, much: async () => false, ...over });
  const root = ramRoot(path);
  t.after(() => { try { chmodSync(root, 0o700); } catch { /* gone */ } });
  return { c, path, disk, root, open, log: () => readFileSync(log, "utf8"), folders: () => existsSync(root) ? readdirSync(root) : [] };
}

test("the step gets an empty folder of its own; it says whose it is and goes at the end", async (t) => {
  const b = bench(t);
  const one = await b.open(), two = await b.open();
  const { TMPDIR } = one.env();
  assert.match(TMPDIR, /\/shm\/factory-\d+\/mr001-t1-[A-Za-z0-9]{6}\/t$/);
  assert.notEqual(TMPDIR, two.env().TMPDIR);
  assert.deepEqual(readdirSync(TMPDIR), []);
  assert.equal(statSync(TMPDIR).mode & 0o777, 0o700);
  assert.deepEqual(await readRamOwner(join(TMPDIR, "..")), { process: ownId(), run: "/r/check-1" });
  assert.match(b.log(), /^\n# temp: RAM$/m);
  writeFileSync(join(TMPDIR, "big"), Buffer.alloc(3 * 1024 * 1024));
  const { tempGb, ramFull } = await one.end();
  assert.ok(tempGb !== undefined && tempGb > 0.002 && tempGb < 0.02, `${tempGb}`);
  assert.equal(ramFull, undefined);
  assert.equal(b.folders().length, 1, "the other one stays");
  await two.end();
  assert.deepEqual(b.folders(), []);
});

test("without the RAM it is the folder on disk, and the log says why", async (t) => {
  const b = bench(t);
  const temp = await b.open({ much: async () => true });
  assert.deepEqual(temp.env(), { TMPDIR: b.disk });
  assert.equal(await temp.leaveFull(), null);
  assert.deepEqual(await temp.end(), {});
  assert.ok(existsSync(b.disk));
  assert.match(b.log(), /# temp: disk \(one of its last 20 runs needed more than 1 GB\)/);
  assert.deepEqual(b.folders(), []);
});

test("a link in the place of our folder: the disk, and nothing behind the link", async (t) => {
  const b = bench(t), other = join(b.path, "other");
  mkdirSync(other);
  symlinkSync(other, b.root);
  const temp = await b.open();
  assert.deepEqual(temp.env(), { TMPDIR: b.disk });
  assert.match(b.log(), /# temp: disk \(.*not a real folder/);
  assert.deepEqual(readdirSync(other), []);
});

test("a RAM folder nobody may write to: the disk", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root may write everywhere");
  const b = bench(t);
  chmodSync(b.path, 0o500);
  t.after(() => chmodSync(b.path, 0o700));
  assert.deepEqual((await b.open()).env(), { TMPDIR: b.disk });
  assert.match(b.log(), /# temp: disk \(.* cannot be made \(EACCES\)\)/);
});

test("AC4 a RAM folder that ran full: the next run works on disk", async (t) => {
  const b = bench(t, { free: [30, 0.1] });
  const temp = await b.open(), { TMPDIR } = temp.env();
  assert.equal(await temp.leaveFull(), "the RAM folder was full");
  assert.deepEqual(temp.env(), { TMPDIR: b.disk });
  assert.ok(!existsSync(TMPDIR));
  assert.match(b.log(), /# temp: disk \(the RAM folder was full\)/);
  assert.equal((await temp.end()).ramFull, true);
});

test("room enough: the second run keeps the folder of the first", async (t) => {
  const b = bench(t, { free: [30, 0.3] });
  const temp = await b.open(), env = temp.env();
  assert.equal(await temp.leaveFull(), null);
  assert.deepEqual(temp.env(), env);
  assert.equal((await temp.end()).ramFull, undefined);
});

test("a test that filled the RAM and deleted its files again is noticed all the same", async (t) => {
  // The looks while the step runs come every 2 s: the clock of the test makes them.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const b = bench(t, { free: [30, 0.1, 30] });
  const temp = await b.open();
  t.mock.timers.tick(2000);
  await new Promise((r) => setImmediate(r));
  assert.equal(await temp.leaveFull(), "the RAM folder was full");
  await temp.end();
});

test("a folder the test left without rights goes too", async (t) => {
  const b = bench(t);
  const temp = await b.open(), dir = join(temp.env().TMPDIR, "locked");
  mkdirSync(join(dir, "in"), { recursive: true });
  chmodSync(dir, 0o500);
  await temp.end();
  assert.deepEqual(b.folders(), []);
});

test("an owner.json that says nothing is no owner", async (t) => {
  const b = bench(t);
  for (const text of ["", "[]", "null", "{\"run\":1}", "{\"run\":\"a\\nb\",\"process\":{}}"]) {
    writeFileSync(join(b.disk, "owner.json"), text);
    assert.equal(await readRamOwner(b.disk), null, text);
  }
});
