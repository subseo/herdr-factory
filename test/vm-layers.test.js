// src/vm-layers.js: the snapshots checks start from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "../src/config.js";
import { FactoryError } from "../src/errors.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo } from "./helpers/git-repo.js";
import { installMsb } from "./helpers/vm-setup.js";
import { allLayers, clearLayers, layersOf, dropLayers, keepLayer, layersGb, sweepLayers, useBase, useLayer } from "../src/vm-layers.js";
import { createVm, newVmName, removeVm, runInVm } from "../src/vm.js";

const msb = installMsb();
const PROJECT = { version: 1, vm: { image: "debian:trixie", setup: ["echo tools >> /fx/tools"], diskGb: 20 },
  components: { core: { paths: ["src/**", "package-lock.json"], setup: "echo setup >> /fx/work/setup.log", build: "cat src/a.js >> /fx/work/build.log", test: "true" } } };
/** Without tools, so the layers are the base and the states of jobs. */
const BARE = { ...PROJECT, vm: { image: "debian:trixie", diskGb: 20 } };
/** @param {object} [project] @param {{home?: string, diskGb?: () => number|null}} [opts] */
async function setup(project = PROJECT, { home = mkdtempSync(join(tmpdir(), "fx-home-")), ...opts } = {}) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(project), "src/a.js": "a\n", "package-lock.json": "1\n", ".gitignore": "*.log\n" });
  const ctx = fakeCtx({ cwd: repo, home, ...opts }), log = join(home, "x.log");
  ctx.sleep = () => new Promise((r) => { setTimeout(r, 2); });
  const use = (/** @type {object} */ more = {}, /** @type {object} */ p = project) => {
    const config = validateConfig(p);
    return useLayer(ctx, { repo, config, vm: /** @type {any} */ (config.vm), job: "1", task: null, full: false, log, rank: 2, ...more });
  };
  /** A check of a job or task: a VM from its layer, something built in it, a new layer. @param {string} job @param {string|null} task @param {string} text */
  const check = async (job, task, text) => {
    const from = await use({ job, task }), name = newVmName("abcd1234");
    await createVm(ctx, { name, from: { layer: from.layer.name }, cores: 1, memoryGb: 1, minutes: 5, network: "off", src: home, objects: home });
    await runInVm(ctx, name, `echo ${text} >> built.log`);
    const next = await keepLayer(ctx, { repo, vm: /** @type {any} */ (validateConfig(project).vm), from: from.layer, vmName: name, job, task, setups: from.layer.setups, tree: "t" });
    await removeVm(ctx, name);
    await from.release();
    return next;
  };
  const { file } = layersOf(ctx, repo);
  /** Changes every layer in the list. @param {(item: any) => void} fn */
  const state = (fn) => { const raw = JSON.parse(readFileSync(file, "utf8")); raw.items.forEach(fn); writeFileSync(file, JSON.stringify(raw)); };
  /** The layers with the tools; `layers` are the others. @returns {string[]} */
  const tools = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).items.filter((/** @type {any} */ i) => i.kind === "tools").map((/** @type {any} */ i) => i.name) : [];
  const inLayer = (/** @type {string} */ layer, /** @type {string} */ path) => readFileSync(msb.file("layers", layer, `fx/${path}`), "utf8");
  return { home, repo, ctx, use, check, inLayer, log, tools, state, layers: () => msb.layers().filter((l) => l.startsWith(`fx-${layersOf(ctx, repo).id}-`) && !tools().includes(l)) };
}

test("layers: the base has the tools, main's code, the setups and the builds, and is made once for two at the same time", async () => {
  const s = await setup();
  const [one, two] = await Promise.all([s.use({ job: "1" }), s.use({ job: "2" })]);
  assert.equal(one.layer.name, two.layer.name);
  assert.deepEqual([one.layer.kind, one.layer.base], ["base", one.layer.name]);
  assert.equal(s.inLayer(one.layer.name, "tools"), "tools\n", "once");
  assert.equal(s.inLayer(one.layer.name, "work/setup.log"), "setup\n");
  assert.equal(s.inLayer(one.layer.name, "work/build.log"), "a\n");
  assert.deepEqual([s.layers().length, msb.vms().length], [1, 0]);
  assert.equal(existsSync(msb.file("layers", one.layer.name, "fx/src")), false, "no mount in it");
  assert.match(readFileSync(s.log, "utf8"), /tools/);
});

test("AC3 layers: a task starts from its own, else from its job's, else from the base; --full always from the base", async () => {
  const s = await setup();
  const task = await s.check("1", "t1", "task"), job = await s.check("1", null, "job");
  const names = async (/** @type {object} */ more) => (await s.use(more)).layer;
  assert.equal((await names({ task: "t1" })).name, task.layer.name);
  assert.equal((await names({ task: "t2" })).name, job.layer.name);
  assert.equal((await names({})).name, job.layer.name);
  assert.deepEqual([(await names({ full: true })).kind, (await names({ job: "2" })).kind, (await names({ full: true, task: "t1" })).kind], ["base", "base", "base"]);
  assert.deepEqual([task.layer.kind, job.layer.kind, task.layer.base], ["task", "job", (await names({ full: true })).name]);
  assert.equal(s.inLayer(task.layer.name, "work/built.log"), "task\n");
});

test("AC4 layers: another image, setup, start or lockfile makes a new base, another network does not", async () => {
  const s = await setup(), first = (await s.use()).layer.name;
  assert.equal((await s.use({}, { ...PROJECT, vm: { ...PROJECT.vm, network: "all", user: "root" } })).layer.name, first);
  assert.notEqual((await s.use({}, { ...PROJECT, vm: { ...PROJECT.vm, start: ["true"] } })).layer.name, first, "it ran as root before the base was saved");
  assert.notEqual((await s.use({}, { ...PROJECT, vm: { ...PROJECT.vm, setup: ["true"] } })).layer.name, first);
  assert.equal((await s.use()).layer.name, first, "both stay: two jobs may use them");
  commit(s.repo, { "src/a.js": "b\n" });
  assert.equal((await s.use({ full: true })).layer.name, first, "newer code on main is brought in by the check");
  commit(s.repo, { "package-lock.json": "2\n" });
  assert.notEqual((await s.use({ full: true })).layer.name, first);
  const own = await s.check("1", "t1", "x");
  assert.equal((await s.use({ task: "t1" })).layer.name, own.layer.name);
  assert.equal((await s.use({ task: "t1" }, { ...PROJECT, vm: { ...PROJECT.vm, image: "fedora:43" } })).layer.kind, "base", "its own layer has another system in it");
});

test("AC16 layers: a layer goes when a newer one of the same task is there and nobody uses it any more", async () => {
  const s = await setup(), one = await s.check("1", "t1", "one");
  const two = await s.check("1", "t1", "two");
  assert.ok(s.layers().includes(one.layer.name), "somebody still starts VMs from it");
  await one.release();
  await two.release();
  assert.ok(s.layers().includes(two.layer.name), "the newest stays");
  const next = await s.use({ task: "t1" });
  assert.equal(next.layer.name, two.layer.name);
  await next.release();
  assert.equal(s.inLayer(two.layer.name, "work/built.log"), "one\ntwo\n");
  await dropLayers(s.ctx, s.repo, { job: "1", task: "t1" });
  assert.deepEqual(s.layers(), [two.layer.base]);
  for (const task of ["t1", "t2", null]) await (await s.check("1", task, "x")).release();
  await (await s.check("2", null, "x")).release();
  await dropLayers(s.ctx, s.repo, { job: "1" });
  assert.equal(s.layers().length, 2, "the base and the other job's");
});

test("AC1 layers: what a killed command left goes at the next look: its hold, half a layer, one in no list", async () => {
  const s = await setup(), base = await s.use(), { file } = layersOf(s.ctx, s.repo), dead = { pid: 1, boot: "another boot", ns: null, start: null };
  const state = JSON.parse(readFileSync(file, "utf8")), id = layersOf(s.ctx, s.repo).id;
  for (const name of [`fx-${id}-l0000000001`, `fx-${id}-l0000000002`, "fx-ffffffff-l0000000003"]) await s.ctx.run("msb", ["create", "-q", "--name", name, "x"]).then(() => s.ctx.run("msb", ["snapshot", "create", name, "--sandbox", name, "--name", "one"])).then(() => s.ctx.run("msb", ["rm", "-f", name]));
  state.items.push({ ...state.items[0], name: `fx-${id}-l0000000001`, kind: "task", job: "1", task: "t1", ready: false, users: [{ token: "x", id: dead }] });
  state.building = { key: "whatever", id: dead };
  writeFileSync(file, JSON.stringify(state));
  await sweepLayers(s.ctx, s.repo);
  assert.deepEqual(s.layers(), [base.layer.name]);
  assert.ok(msb.layers().includes("fx-ffffffff-l0000000003"), "another project's stays");
  await s.ctx.run("msb", ["snapshot", "remove", "--all", "fx-ffffffff-l0000000003"]);
});

test("layers: a base whose setup is red says so and leaves nothing; a red build only leaves it colder", async () => {
  const bad = await setup({ ...PROJECT, vm: { ...PROJECT.vm, setup: ["echo no such package >&2; exit 4"] } });
  await assert.rejects(bad.use(), (e) => e instanceof FactoryError && e.code === 3 && /vm\.setup failed \(exit 4\).*no such package/.test(e.message));
  assert.deepEqual([bad.layers(), msb.vms()], [[], []]);
  await assert.rejects(bad.use(), /vm\.setup failed/, "the next one tries again");
  const own = await setup({ ...PROJECT, components: { core: { ...PROJECT.components.core, setup: "exit 5" } } }), held = await own.use();
  assert.deepEqual(held.layer.setups, {}, "the check runs it itself, and is red then");
  const build = await setup({ ...PROJECT, components: { core: { ...PROJECT.components.core, build: "exit 1" } } });
  assert.equal((await build.use()).layer.kind, "base");
});

test("AC16 layers: a layer that takes twice the base's space of this disk starts anew, whatever its own disk says", async () => {
  const s = await setup();
  msb.onDisk(1000);
  await (await s.use()).release();
  msb.onDisk(1900);
  const one = await s.check("1", "t1", "x");
  assert.equal((await s.use({ task: "t1" })).layer.name, one.layer.name);
  msb.onDisk(2100);
  await s.check("1", "t1", "x");
  assert.equal((await s.use({ task: "t1" })).layer.kind, "base");
});

test("layers: an older state goes as soon as nobody uses it, also while the newer one is in use", async () => {
  const s = await setup(BARE), held = [];
  for (const text of ["one", "two", "three"]) held.push(await s.check("1", "t1", text));
  const listed = async () => (await allLayers(s.ctx, s.repo)).map((l) => l.name).sort();
  await held[0].release();
  await held[1].release();
  assert.deepEqual(s.layers(), [held[0].layer.base, held[2].layer.name].sort());
  assert.deepEqual(await listed(), s.layers(), "nothing on the disk is forgotten");
  await held[2].release();
  await dropLayers(s.ctx, s.repo, { job: "1" });
  assert.deepEqual([s.layers(), await listed()], [[held[0].layer.base], [held[0].layer.base]], "and the last one with its job");
});

test("layers: what an older factory made is not used and goes, and a size nobody could measure is measured later", async () => {
  const s = await setup(), { file } = layersOf(s.ctx, s.repo);
  const change = (/** @type {(items: any[]) => void} */ fn) => { const state = JSON.parse(readFileSync(file, "utf8")); fn(state.items); writeFileSync(file, JSON.stringify(state)); };
  msb.onDisk(1000);
  const one = await s.check("1", "t1", "x");
  await one.release();
  change((items) => { for (const i of items) delete i.diskKb; });
  msb.onDisk(1000);
  assert.equal((await s.use({ task: "t1" })).layer.diskKb, 1000);
  change((items) => { for (const i of items) Object.assign(i, { format: undefined, system: "of an older factory", users: [] }); });
  const held = await s.use({ task: "t1" });
  assert.equal(held.layer.kind, "base");
  await held.release();
  assert.deepEqual(s.layers(), [held.layer.name]);
});

test("layers: those in no list go all at once, whichever stands on which", async () => {
  const s = await setup();
  for (const text of ["one", "two", "three", "four"]) await s.check("1", "t1", text);
  assert.equal(s.layers().length, 5);
  writeFileSync(layersOf(s.ctx, s.repo).file, "{");
  await sweepLayers(s.ctx, s.repo);
  assert.deepEqual(s.layers(), []);
});

test("layers: a list msb cannot give removes nothing", async () => {
  const s = await setup(), one = await s.check("1", "t1", "x");
  await one.release();
  msb.fail("^(snapshot )?ls");
  try { await sweepLayers(s.ctx, s.repo); } finally { msb.fail(""); }
  assert.equal((await s.use({ task: "t1" })).layer.name, one.layer.name);
});

test("AC16 layers: a full disk first takes the layers nobody uses, then stops with exit 3", async () => {
  let free = 100;
  const s = await setup(PROJECT, { diskGb: () => free });
  const used = await s.check("1", "t1", "x"), idle = await s.check("1", "t2", "x");
  await idle.release();
  free = 10;
  await assert.rejects(s.use(), (e) => e instanceof FactoryError && e.code === 3 && /10 GB/.test(e.message));
  assert.ok(!s.layers().includes(idle.layer.name) && s.layers().includes(used.layer.name));
  free = 100;
  await s.use();
  assert.equal(git(s.repo, "status", "--porcelain"), "");
});

test("layers: a full disk stops the build of the base with what to do, and nothing is kept", async () => {
  const s = await setup({ ...PROJECT, components: { core: { paths: ["**"], test: "true", setup: "echo no space >&2; exit 1" } } });
  msb.free(10);
  try { await assert.rejects(s.use(), (/** @type {any} */ e) => e.code === 3 && /disk of the VM is full \(20 GB\): raise `vm\.diskGb`/.test(e.message)); }
  finally { msb.free(9_000_000); }
  assert.deepEqual([s.layers(), msb.vms()], [[], []]);
  await (await s.use()).release();
});

test("AC7 layers: every project's count: those of a repo that is gone go, and idle ones of another", async () => {
  const s = await setup(), other = await setup(PROJECT, { home: s.home }), gone = await setup(PROJECT, { home: s.home });
  for (const x of [s, other, gone]) await (await x.check("1", "t1", "x")).release();
  assert.deepEqual([s, other, gone].map((x) => x.layers().length), [2, 2, 2]);
  rmSync(gone.repo, { recursive: true });
  await sweepLayers(s.ctx, s.repo);
  assert.deepEqual([s, other, gone].map((x) => x.layers().length), [2, 2, 0]);
  const { file } = layersOf(other.ctx, other.repo), state = JSON.parse(readFileSync(file, "utf8"));
  for (const i of state.items) i.usedAt = 1;
  writeFileSync(file, JSON.stringify(state));
  await sweepLayers(s.ctx, s.repo);
  assert.deepEqual([s, other].map((x) => x.layers().length), [2, 0]);
});

test("AC7 layers: a full disk takes those of other projects too before it stops, and nothing once there is room", async () => {
  let free = () => 100;
  const s = await setup(PROJECT, { diskGb: () => free() }), other = await setup(PROJECT, { home: s.home });
  for (const x of [s, other]) await (await x.check("1", "t1", "x")).release();
  free = () => 15 + 10 * (2 - other.layers().length);
  await (await s.use()).release();
  assert.deepEqual([s.layers().length, other.layers().length], [1, 1], "the base of the other one stays");
  free = () => 15 + 10 * (1 - other.layers().length);
  await (await s.use()).release();
  assert.deepEqual([s.layers().length, other.layers().length], [1, 0]);
  free = () => 30;
  mkdirSync(join(s.home, ".config/factory"), { recursive: true });
  writeFileSync(join(s.home, ".config/factory/settings.json"), JSON.stringify({ vm: { minFreeDiskGb: 40 } }));
  await assert.rejects(s.use(), /only 30 GB are free on the disk, and checks in VMs need 40.*--vm-free-disk/);
});

test("AC7 layers: the base of another project stays while a layer on it is in use", async () => {
  let free = 100;
  const s = await setup(PROJECT, { diskGb: () => free }), other = await setup(PROJECT, { home: s.home });
  await (await other.check("1", "t1", "x")).release();
  const held = await other.use({ task: "t1" }), { file } = layersOf(other.ctx, other.repo), base = () => JSON.parse(readFileSync(file, "utf8")).items.find((/** @type {any} */ i) => i.kind === "base");
  assert.equal(held.layer.kind, "task");
  free = 5;
  await assert.rejects(s.use(), /only 5 GB are free/);
  assert.ok(!base().old, "its next job need not build a new one on a full disk");
  const state = JSON.parse(readFileSync(file, "utf8"));
  for (const i of state.items) i.usedAt = 1;
  writeFileSync(file, JSON.stringify(state));
  await sweepLayers(s.ctx, s.repo);
  assert.ok(!base().old, "also when it is idle itself");
  await held.release();
});

test("layers: what all of them take of the disk, each part once", async () => {
  const s = await setup();
  msb.onDisk(1000 * 2 ** 20);
  await (await s.use()).release();
  msb.onDisk(1300 * 2 ** 20);
  await (await s.check("1", "t1", "x")).release();
  assert.deepEqual(await layersGb(s.ctx, s.repo), { own: 1300, all: 1300 });
});

test("layers: those an older factory measured count with what they take beyond their base", async () => {
  const s = await setup(BARE);
  msb.onDisk(1000 * 2 ** 20);
  await (await s.use()).release();
  msb.onDisk(1300 * 2 ** 20);
  await (await s.check("1", "t1", "x")).release();
  const { file } = layersOf(s.ctx, s.repo), old = JSON.parse(readFileSync(file, "utf8"));
  for (const i of old.items) delete i.ownKb;
  writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(await layersGb(s.ctx, s.repo), { own: 1300, all: 1300 });
});

test("layers: a task keeps one state, each check takes the one before away", async () => {
  const s = await setup();
  for (const text of ["a", "b", "c"]) await (await s.check("1", "t1", text)).release();
  assert.equal(s.layers().length, 2, "the base and its newest");
  const next = await s.use({ task: "t1" });
  assert.equal(s.inLayer(next.layer.name, "work/built.log"), "a\nb\nc\n");
  await next.release();
});

test("layers: what a state shared with the next one still counts when it is gone", async () => {
  const s = await setup();
  msb.onDisk(1000 * 2 ** 20);
  await (await s.use()).release();
  for (const gb of [1300, 1400]) {
    msb.onDisk(gb * 2 ** 20);
    await (await s.check("1", "t1", "x")).release();
  }
  assert.equal(s.layers().length, 2);
  assert.deepEqual(await layersGb(s.ctx, s.repo), { own: 1400, all: 1400 });
});

test("layers: a disk that writes each copy in full holds every layer whole, and the next copy needs room too", async () => {
  let free = 1000;
  const s = await setup(BARE, { diskGb: () => free });
  msb.fileSystem("ext2/ext3");
  try {
    msb.onDisk(48 * 2 ** 20);
    await (await s.use()).release();
    await (await s.check("1", "t1", "x")).release();
    assert.deepEqual(await layersGb(s.ctx, s.repo), { own: 96, all: 96 });
    free = 112;
    await (await s.use({ task: "t1" })).release();
    free = 111;
    await assert.rejects(s.use({ task: "t1" }), /only 111 GB are free on the disk, and checks in VMs need 112 \(10 that stay free, 102 for copies of the VM's disk and what is written there\)/);
    msb.fileSystem("xfs");
    await (await s.use({ task: "t1" })).release();
  } finally { msb.fileSystem("btrfs"); }
});

test("layers: a state is saved only when its copy has room, and nothing half is left", async () => {
  let free = 1000;
  const s = await setup(PROJECT, { diskGb: () => free }), { ctx, repo } = s;
  // The VM deleted some of what it came with: its file here keeps that.
  msb.onDisk(48 * 2 ** 20);
  const from = await s.use({ task: "t1" }), name = newVmName("abcd1234");
  await createVm(ctx, { name, from: { layer: from.layer.name }, cores: 1, memoryGb: 1, minutes: 5, network: "off", src: s.home, objects: s.home });
  const keep = () => keepLayer(ctx, { repo, vm: /** @type {any} */ (validateConfig(PROJECT).vm), from: from.layer, vmName: name, job: "1", task: "t1", setups: {}, tree: "t" });
  msb.fileSystem("ext2/ext3");
  msb.used(30 * 2 ** 20);
  try {
    free = 57;
    await assert.rejects(keep(), (/** @type {any} */ e) => e.code === 3 && /need 58 \(10 that stay free, 48 for copies/.test(e.message));
    assert.equal(s.layers().length, 1);
    free = 58;
    await (await keep()).release();
    assert.equal(s.layers().length, 2);
  } finally {
    msb.fileSystem("btrfs");
    msb.used(1_000_000);
    await removeVm(ctx, name);
    await from.release();
  }
});

test("layers: for want of room those of settings nobody used for a day go first, also their base", async () => {
  let free = () => 100;
  const s = await setup(BARE, { diskGb: () => free() });
  await (await s.use({}, { ...BARE, vm: { ...BARE.vm, start: ["echo old"] } })).release();
  await (await s.check("1", "t1", "x")).release();
  assert.equal(s.layers().length, 3);
  const { file } = layersOf(s.ctx, s.repo), state = JSON.parse(readFileSync(file, "utf8"));
  state.items[0].usedAt -= 25 * 60 * 60_000;
  writeFileSync(file, JSON.stringify(state));
  free = () => s.layers().length === 3 ? 15 : 25;
  await (await s.use({ task: "t1" })).release();
  assert.deepEqual((await allLayers(s.ctx, s.repo)).map((i) => i.kind), ["base", "task"]);
});

test("layers: for want of room a job with other settings takes main's base last, so the two do not take it from each other each time", async () => {
  let free = () => 100;
  const s = await setup(BARE, { diskGb: () => free() }), other = { ...BARE, vm: { ...BARE.vm, start: ["echo of the branch"] } };
  await (await s.check("1", "t1", "x")).release();
  await (await s.use({ job: "2" }, other)).release();
  const [main, , theirs] = (await allLayers(s.ctx, s.repo)).map((i) => i.name);
  free = () => s.layers().length === 3 ? 15 : 25;
  await (await s.use({ job: "2" }, other)).release();
  assert.deepEqual(s.layers(), [main, theirs].sort(), "the task's state went, not main's base");
});

test("layers: for want of room two jobs with settings of their own keep their bases as long as a task's state makes enough room", async () => {
  let free = () => 100;
  const s = await setup(BARE, { diskGb: () => free() }), of = (/** @type {string} */ job) => ({ ...BARE, vm: { ...BARE.vm, start: [`echo of ${job}`] } });
  await (await s.check("1", "t1", "x")).release();
  for (const job of ["2", "3"]) await (await s.use({ job }, of(job))).release();
  free = () => s.layers().length === 4 ? 15 : 25;
  const from = msb.calls().length;
  for (const job of ["2", "3", "2", "3"]) await (await s.use({ job }, of(job))).release();
  assert.equal(msb.calls().slice(from).filter((a) => a[0] === "create").length, 0);
  assert.deepEqual((await allLayers(s.ctx, s.repo)).map((i) => i.kind), ["base", "base", "base"]);
});

test("layers: the room a start asks for is that of the layer it starts from, also after a bigger one had to go", async () => {
  let free = () => 1000;
  const s = await setup(PROJECT, { diskGb: () => free() });
  msb.fileSystem("ext2/ext3");
  try {
    msb.onDisk(48 * 2 ** 20);
    await (await s.use()).release();
    msb.onDisk(80 * 2 ** 20);
    await (await s.check("1", "t1", "x")).release();
    free = () => s.layers().length === 2 ? 50 : 130;
    const held = await s.use({ task: "t1" });
    assert.equal(held.layer.kind, "base");
    await held.release();
  } finally { msb.fileSystem("btrfs"); }
});

test("layers: nothing is removed when only the disk of the home folder is short", async () => {
  const s = await setup(), own = join(s.home, ".microsandbox");
  await (await s.check("1", "t1", "x")).release();
  mkdirSync(own);
  s.ctx.freeDiskGb = async (path) => path === own ? 900 : 15;
  await assert.rejects(s.use({ task: "t1" }), /only 15 GB are free on the disk of your home folder, and checks in VMs need 20 \(factory/);
  assert.equal(s.layers().length, 2);
});

test("layers: a list that names what the factory has not made for this repo removes none of it", async () => {
  const s = await setup(), { file, id } = layersOf(s.ctx, s.repo);
  await (await s.use()).release();
  const state = JSON.parse(readFileSync(file, "utf8")), names = ["fx-mine", "fx-00000000-l0123456789", `fx-${id}-0123456789`];
  for (const name of names) {
    mkdirSync(join(msb.state, "layers", name));
    state.items.push({ ...state.items[0], name, old: true });
  }
  writeFileSync(file, JSON.stringify(state));
  await sweepLayers(s.ctx, s.repo);
  assert.deepEqual(names.filter((n) => !msb.layers().includes(n)), []);
  for (const name of names) rmSync(join(msb.state, "layers", name), { recursive: true });
});

test("layers: what a state shared goes to one that stays, not to one that goes with it", async () => {
  const s = await setup();
  msb.onDisk(1000 * 2 ** 20);
  await (await s.use()).release();
  msb.onDisk(1300 * 2 ** 20);
  await (await s.check("1", null, "job")).release();
  msb.onDisk(1310 * 2 ** 20);
  for (const task of ["t1", "t2"]) await (await s.check("1", task, "x")).release();
  const { file } = layersOf(s.ctx, s.repo), state = JSON.parse(readFileSync(file, "utf8"));
  for (const i of state.items) if (i.kind === "job" || i.task === "t1") i.old = true;
  writeFileSync(file, JSON.stringify(state));
  await sweepLayers(s.ctx, s.repo);
  assert.deepEqual(await layersGb(s.ctx, s.repo), { own: 1310, all: 1310 });
});

/** The commands of vm.setup and vm.start that ran since a call. @param {number} from */
const ran = (from) => msb.calls().slice(from).map((a) => String(a.at(-1))).filter((c) => /^echo (tools|start)/.test(c)).map((c) => c.split(" ")[1]);
const WITH_START = { ...PROJECT, vm: { ...PROJECT.vm, start: ["echo start >> /fx/started"] } };

test("tools AC1 AC2 AC3: a new base starts from the tools of the last one; only another image, setup or disk installs them again", async () => {
  const s = await setup(WITH_START);
  await (await s.use()).release();
  assert.equal(s.tools().length, 1);
  assert.equal(existsSync(msb.file("layers", s.tools()[0], "fx/started")), false, "no service has run in it");
  commit(s.repo, { "package-lock.json": "2\n" });
  let from = msb.calls().length;
  const next = await s.use();
  assert.deepEqual(ran(from), ["start"]);
  assert.equal(s.inLayer(next.layer.name, "tools"), "tools\n");
  assert.equal(s.inLayer(next.layer.name, "work/build.log"), "a\n");
  assert.equal(next.layer.parent, s.tools()[0]);
  await next.release();
  from = msb.calls().length;
  await (await s.use({}, { ...WITH_START, vm: { ...WITH_START.vm, start: ["echo start again"] } })).release();
  assert.deepEqual([ran(from), s.tools().length], [["start"], 1], "another start needs no other tools");
  for (const vm of [{ setup: ["echo tools two >> /fx/tools"] }, { image: "debian:sid" }, { diskGb: 30 }]) {
    from = msb.calls().length;
    await (await s.use({}, { ...WITH_START, vm: { ...WITH_START.vm, ...vm } })).release();
    assert.deepEqual(ran(from), ["tools", "start"], JSON.stringify(vm));
  }
  assert.equal(s.tools().length, 4, "a job with its own settings takes nobody's tools away");
  const bare = await setup({ ...PROJECT, vm: { image: "debian:trixie", diskGb: 20 } });
  await (await bare.use()).release();
  assert.deepEqual([bare.tools().length, bare.layers().length], [0, 1]);
});

test("tools AC4 AC5: after a week a base nobody waits for installs them again, a check takes the old ones; a release takes none", async () => {
  const s = await setup(), base = (/** @type {object} */ more, /** @type {{fresh?: boolean}} */ opts = {}) => {
    const config = validateConfig(PROJECT);
    return useBase(s.ctx, { repo: s.repo, config, vm: /** @type {any} */ (config.vm), job: "1", task: null, log: s.log, ...more }, opts);
  };
  await (await base({})).release();
  const [first] = s.tools();
  commit(s.repo, { "src/a.js": "b\n" });
  let from = msb.calls().length;
  await (await base({}, { fresh: true })).release();
  assert.deepEqual([ran(from), s.tools()], [[], [first]], "they are young");
  s.state((i) => { i.made = Date.now() - 8 * 24 * 60 * 60_000; });
  commit(s.repo, { "package-lock.json": "2\n" });
  await (await base({})).release();
  assert.deepEqual([ran(from), s.tools()], [[], [first]], "a check waits for no refresh");
  commit(s.repo, { "src/a.js": "c\n" });
  await (await base({}, { fresh: true })).release();
  assert.deepEqual(ran(from), ["tools"]);
  assert.equal(s.tools().length, 1);
  assert.notEqual(s.tools()[0], first);
  assert.equal(msb.layers().includes(first), false);
  s.state((i) => { i.made = Date.now() - 8 * 24 * 60 * 60_000; });
  from = msb.calls().length;
  await (await base({}, { fresh: true })).release();
  assert.deepEqual([ran(from), s.tools().length], [["tools"], 1], "also when main has not moved");
  from = msb.calls().length;
  const release = await base({ job: "release", own: git(s.repo, "rev-parse", "HEAD").trim() });
  assert.deepEqual([ran(from), release.layer.parent, s.tools().length], [["tools"], undefined, 1]);
  await release.release();
});

test("tools AC6: for want of room they go before a base and after the states of jobs; a base is made also when they cannot be kept", async () => {
  let free = () => 100;
  const s = await setup(PROJECT, { diskGb: () => free() });
  await (await s.check("1", "t1", "x")).release();
  free = () => s.layers().length === 2 ? 15 : 25;
  await (await s.use({ job: "2" })).release();
  assert.deepEqual([s.layers().length, s.tools().length], [1, 1], "a task's state was enough");
  free = () => s.tools().length ? 15 : 25;
  await (await s.use({ job: "2" })).release();
  assert.deepEqual([s.layers().length, s.tools().length], [1, 0]);
  assert.equal((await allLayers(s.ctx, s.repo))[0].parent, undefined);

  const full = await setup(PROJECT, { diskGb: () => free() });
  // Enough to start, too little once the tools are in.
  free = () => /\$ echo tools/.test(existsSync(full.log) ? readFileSync(full.log, "utf8") : "") && !/\$ echo setup/.test(readFileSync(full.log, "utf8")) ? 5 : 100;
  await (await full.use()).release();
  assert.deepEqual([full.layers().length, full.tools().length], [1, 0]);
  assert.match(full.ctx.errors.join("\n"), /the tools of the VMs were not kept/);
});

test("tools: they stay as long as a base came from them, and go three days after the last one; what they take is counted once", async () => {
  const s = await setup();
  await (await s.use()).release();
  const old = Date.now() - 4 * 24 * 60 * 60_000;
  s.state((i) => { if (i.kind === "tools") i.usedAt = old; });
  await (await s.use()).release();
  assert.equal(s.tools().length, 1);
  const items = await allLayers(s.ctx, s.repo), [tools, base] = ["tools", "base"].map((kind) => items.find((i) => i.kind === kind));
  assert.equal((tools?.ownKb ?? 0) + (base?.ownKb ?? 0), base?.diskKb);
  s.state((i) => { i.usedAt = old; });
  await sweepLayers(s.ctx, s.repo);
  assert.deepEqual([s.layers().length, s.tools().length], [0, 0]);
});

test("tools: when they go while the base is saved, the base counts all it takes", async () => {
  const s = await setup(), { run } = s.ctx;
  msb.onDisk(7 * 2 ** 20);
  s.ctx.run = async (cmd, args, opts) => {
    const r = await run(cmd, args, opts);
    // The second snapshot is the base's.
    if (args[0] === "snapshot" && args[1] === "create" && s.tools().length && args[2] !== s.tools()[0]) {
      s.ctx.run = run;
      msb.onDisk(10 * 2 ** 20);
      await clearLayers(s.ctx, s.repo);
      assert.deepEqual(s.tools(), []);
    }
    return r;
  };
  await (await s.use()).release();
  assert.deepEqual(await layersGb(s.ctx, s.repo), { own: 10, all: 10 });
});
