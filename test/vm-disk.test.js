// src/vm-disk.js: what VMs may take of this machine's disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { installMsb } from "./helpers/vm-setup.js";
import { ownId } from "../src/process-id.js";
import { vmHome } from "../src/vm.js";
import { freeForVms, shortOf, startNeeds, whileCopying } from "../src/vm-disk.js";

const msb = installMsb();
/** A machine whose disk holds what was copied: `free` less of it. @param {number} free */
function machine(free) {
  const home = mkdtempSync(join(tmpdir(), "fx-home-")), disk = { free, least: free };
  const ctx = fakeCtx({ cwd: home, home, diskGb: () => disk.free });
  ctx.sleep = () => new Promise((r) => { setTimeout(r, 1); });
  const take = (/** @type {number} */ gb) => { disk.free -= gb; disk.least = Math.min(disk.least, disk.free); };
  /** A VM of somebody at work. @param {string} name @param {object} [more] */
  const vm = (name, more = {}) => { mkdirSync(join(vmHome(ctx), "vms"), { recursive: true }); writeFileSync(join(vmHome(ctx), "vms", `${name}.json`), JSON.stringify({ ...ownId(), ...more })); };
  return { home, ctx, disk, take, vm, copies: () => existsSync(join(vmHome(ctx), "copies")) ? readdirSync(join(vmHome(ctx), "copies")) : [] };
}
/** @param {string} fs @param {() => Promise<void>} fn */
const on = async (fs, fn) => { msb.fileSystem(fs); try { await fn(); } finally { msb.fileSystem("btrfs"); } };

test("disk: what is free is that of the fuller disk, when the VMs have one of their own", async () => {
  const { ctx, home } = machine(0), own = join(home, ".microsandbox");
  ctx.freeDiskGb = async (path) => path === own ? 30 : path === home ? 50 : null;
  assert.equal(await freeForVms(ctx), 50, "it has no folder yet");
  mkdirSync(own);
  assert.equal(await freeForVms(ctx), 30);
  ctx.freeDiskGb = async (path) => path === own ? 300 : 50;
  assert.equal(await freeForVms(ctx), 50, "the disk of the VMs may be a file on the other one");
  ctx.freeDiskGb = async () => null;
  assert.equal(await freeForVms(ctx), null);
});

test("disk: a copy needs room only on the disk of the VMs, the home folder's just stays free", async () => {
  const { ctx, home } = machine(0), own = join(home, ".microsandbox");
  mkdirSync(own);
  ctx.freeDiskGb = async (path) => path === own ? 900 : 40;
  assert.equal(await shortOf(ctx, { stays: 20, copies: 96 }), null);
  ctx.freeDiskGb = async (path) => path === own ? 900 : 19;
  assert.deepEqual(await shortOf(ctx, { stays: 20, copies: 96 }), { ofVms: false, left: 19, need: 20, where: "the disk of your home folder" });
  ctx.freeDiskGb = async (path) => path === own ? 100 : 900;
  assert.deepEqual(await shortOf(ctx, { stays: 20, copies: 96 }), { ofVms: true, left: 100, need: 116, where: "the disk of ~/.microsandbox" });
});

test("disk: a start needs room for its VM and the state it saves, else for what is to stay free and the VM", () => {
  assert.deepEqual([startNeeds(20, 0), startNeeds(20, 48), startNeeds(80, 23)], [{ stays: 20, copies: 0 }, { stays: 10, copies: 96 }, { stays: 80, copies: 23 }]);
});

test("disk: VMs that start side by side never fill it: each waits until one before it has ended", async () => on("ext2/ext3", async () => {
  const m = machine(110);
  const step = async (/** @type {number} */ n) => {
    await whileCopying(m.ctx, { name: `fx-${n}`, gb: async () => 48 }, async () => {
      m.vm(`fx-${n}`);
      for (let i = 0; i < 4; i++) { await m.ctx.sleep(1); m.take(12); }
    });
    await m.ctx.sleep(1);
    m.disk.free += 48;
    m.vm(`fx-${n}`, { left: true });
  };
  await Promise.all([1, 2, 3, 4].map(step));
  assert.ok(m.disk.least >= 10, `${m.disk.least} GB were free at the least`);
  assert.deepEqual([m.disk.free, m.copies()], [110, []]);
}));

test("disk: with no VM that gives its disk back it is an error at once, and nothing is written", async () => on("ext2/ext3", async () => {
  const m = machine(57), copy = (/** @type {boolean} */ holdsVm) => whileCopying(m.ctx, { name: "fx-a", gb: async () => 48, holdsVm }, async () => assert.fail("no room"));
  await assert.rejects(copy(false), (/** @type {any} */ e) => e.code === 3 && /only 57 GB .* need 58 \(10 that stay free, 48 for copies/.test(e.message));
  m.vm("fx-own");
  await assert.rejects(copy(true), /only 57 GB/, "who keeps a VM waits for no other's end: two would wait for each other");
  assert.deepEqual(m.copies(), []);
}));

test("disk: who was killed while it copied or waited holds nobody up", async () => on("ext2/ext3", async () => {
  const m = machine(60), dir = join(vmHome(m.ctx), "copies");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fx-dead.json"), JSON.stringify({ ...ownId(), pid: 2 ** 22 + 1, name: "fx-dead", gb: 48, at: 1, isWriting: true }));
  assert.equal(await whileCopying(m.ctx, { name: "fx-a", gb: async () => 48 }, async () => "made"), "made");
  assert.deepEqual(m.copies(), []);
}));

test("disk: where a copy costs nothing nobody asks for its size or waits", async () => {
  const m = machine(1);
  assert.equal(await whileCopying(m.ctx, { name: "fx-a", gb: async () => assert.fail("not asked") }, async () => 7), 7);
});
