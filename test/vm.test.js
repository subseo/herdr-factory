// src/vm.js: the only module that calls msb.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { installMsb } from "./helpers/vm-setup.js";
import { createVm, freeForVms, listLayers, removeLayer, removeVm, runInVm, saveLayer, sweepVms, vmHome, vmReady, newVmName } from "../src/vm.js";

const msb = installMsb();
const setup = () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-")), src = join(home, "src"), objects = join(home, "objects");
  mkdirSync(src);
  mkdirSync(objects);
  return { ctx: fakeCtx({ cwd: home, home }), home, opts: { cores: 2, memoryGb: 4, minutes: 30, network: /** @type {const} */ ("public"), src, objects } };
};
const image = { image: "debian:trixie", diskGb: 20 };

test("vm: the tool is ready with a version that was tried, else exit 3 and what to do", async () => {
  const { ctx } = setup();
  await vmReady(ctx);
  for (const version of ["0.7.9", "0.9.0", "1.0.0", "x"]) {
    process.env.FAKE_MSB_VERSION = version;
    await assert.rejects(vmReady(ctx), (/** @type {any} */ e) => e.code === 3 && /microsandbox 0\.8/.test(e.message));
  }
  delete process.env.FAKE_MSB_VERSION;
  await assert.rejects(vmReady(fakeCtx({ cwd: ctx.cwd, machine: { kvm: false } })), (/** @type {any} */ e) => e.code === 3 && /\/dev\/kvm/.test(e.message));
  const none = fakeCtx({ cwd: ctx.cwd });
  none.run = async () => ({ code: 127, stdout: "", stderr: "ENOENT" });
  await assert.rejects(vmReady(none), (/** @type {any} */ e) => e.code === 3 && /is not installed/.test(e.message));
});

test("vm: a command arrives as it is, with only the environment it is given, its exit code and its output in the log", async () => {
  const { ctx, home, opts } = setup(), name = newVmName("abcd1234"), log = join(home, "x.log");
  await createVm(ctx, { name, from: image, ...opts });
  process.env.FX_HOST_SECRET = "s3cret";
  const command = "mkdir -p /fx/work && printf '%s|' \"it's\" \"a  b\" '$HOME' \"$GIVEN\" \"line\ntwo\" \"$FX_HOST_SECRET\"; exit 7";
  const r = await runInVm(ctx, name, command, { cwd: "/fx/", env: { GIVEN: "x 'y' $z" }, logFile: log });
  assert.equal(r.code, 7);
  assert.equal(r.stdout, "it's|a  b|$HOME|x 'y' $z|line\ntwo||");
  assert.equal(readFileSync(log, "utf8"), r.stdout);
  await removeVm(ctx, name);
  assert.deepEqual(msb.vms(), []);
});

test("vm: a step is the user factory with its own home, root only when asked", async () => {
  const { ctx, opts } = setup(), name = newVmName("abcd1234");
  await createVm(ctx, { name, from: image, ...opts });
  assert.match((await runInVm(ctx, name, "echo $FAKE_MSB_USER $HOME", { cwd: "/fx/" })).stdout, /^1000 .*\/fx\/home$/m);
  assert.match((await runInVm(ctx, name, "echo $FAKE_MSB_USER", { cwd: "/fx/", root: true })).stdout, /^root$/m);
  await removeVm(ctx, name);
});

test("vm: a layer holds the disk, a VM starts from it, and it goes", async () => {
  const { ctx, opts } = setup(), one = newVmName("abcd1234"), two = newVmName("abcd1234");
  assert.notEqual(one, two);
  await createVm(ctx, { name: one, from: image, ...opts });
  await runInVm(ctx, one, "mkdir -p /fx/work && echo warm > /fx/work/built", { cwd: "/fx/" });
  await saveLayer(ctx, one, "fx-abcd1234-l0123456789");
  await removeVm(ctx, one);
  await createVm(ctx, { name: two, from: { layer: "fx-abcd1234-l0123456789" }, ...opts });
  assert.equal((await runInVm(ctx, two, "cat built")).stdout, "warm\n");
  assert.deepEqual(await listLayers(ctx), ["fx-abcd1234-l0123456789"]);
  assert.equal(await removeLayer(ctx, "fx-abcd1234-l0123456789"), true);
  assert.equal(await removeLayer(ctx, "fx-abcd1234-l0123456789"), true, "gone is gone");
  await removeVm(ctx, two);
});

test("vm: a layer goes also when a newer one was made from it, and the newer one still starts", async () => {
  const { ctx, opts } = setup(), [one, two, three] = [1, 2, 3].map(() => newVmName("abcd1234")), [low, high] = ["fx-abcd1234-laaaaaaaaaa", "fx-abcd1234-lbbbbbbbbbb"];
  await createVm(ctx, { name: one, from: image, ...opts });
  await runInVm(ctx, one, "mkdir -p /fx/work && echo warm > /fx/work/built", { cwd: "/fx/" });
  await saveLayer(ctx, one, low);
  await createVm(ctx, { name: two, from: { layer: low }, ...opts });
  await saveLayer(ctx, two, high);
  assert.equal(await removeLayer(ctx, low), true);
  assert.deepEqual(await listLayers(ctx), [high]);
  await createVm(ctx, { name: three, from: { layer: high }, ...opts });
  assert.equal((await runInVm(ctx, three, "cat built")).stdout, "warm\n");
  for (const name of [one, two, three]) await removeVm(ctx, name);
  await removeLayer(ctx, high);
});

test("vm: what is free is that of the fuller disk, when the VMs have one of their own", async () => {
  const { ctx, home } = setup(), own = join(home, ".microsandbox");
  ctx.freeDiskGb = async (path) => path === own ? 30 : path === home ? 50 : null;
  assert.equal(await freeForVms(ctx), 50, "it has no folder yet");
  mkdirSync(own);
  assert.equal(await freeForVms(ctx), 30);
  ctx.freeDiskGb = async (path) => path === own ? 300 : 50;
  assert.equal(await freeForVms(ctx), 50, "the disk of the VMs may be a file on the other one");
  ctx.freeDiskGb = async () => null;
  assert.equal(await freeForVms(ctx), null);
});

test("vm: writes do not wait for this machine's disk, only a layer is on it before it is saved", async () => {
  const { ctx, opts } = setup(), name = newVmName("abcd1234"), from = msb.calls().length;
  await createVm(ctx, { name, from: image, ...opts });
  await saveLayer(ctx, name, "fx-abcd1234-lsync");
  const said = msb.calls().slice(from).map((c) => c[0] === "snapshot" ? "save" : /remount,(\w+)(.*; sync)?/.exec(String(c.at(-1)))).flatMap((m) => m === null ? [] : m === "save" ? m : `${m[1]}${m[2] ? " sync" : ""}`);
  assert.deepEqual(said, ["nobarrier", "barrier sync", "save", "nobarrier"]);
  await removeVm(ctx, name);
  await removeLayer(ctx, "fx-abcd1234-lsync");
});

test("vm: cores, memory, age and network are options of the start, below the priority of all VMs", async () => {
  const { ctx, opts } = setup();
  for (const [network, option] of /** @type {const} */ ([["public", "public"], ["all", "all"], ["off", "none"]])) {
    const name = newVmName("abcd1234");
    await createVm(ctx, { name, from: image, ...opts, network });
    const call = msb.calls().findLast((c) => c[0] === "create") ?? [], after = (/** @type {string} */ o) => call[call.indexOf(o) + 1];
    assert.deepEqual([after("-c"), after("-m"), after("--max-duration"), after("--net"), after("--root-disk")], ["2", "4G", "30m", option, "flat:20G"]);
    await removeVm(ctx, name);
  }
  const all = msb.calls(), next = all[all.findLastIndex((c) => c[0] === "create") + 1];
  assert.ok(next.includes("root") && /echo 32768 > \$f/.test(String(next.at(-1))), "before anything runs there: msb gives a VM 4096 process numbers");
  const start = ctx.calls.findLast((c) => c.cmd === "systemd-run");
  assert.ok(start?.args.includes("--slice=factoryvms.slice"));
});

test("vm: a VM that cannot start says why, and leaves nothing", async () => {
  const { ctx, home, opts } = setup();
  await assert.rejects(createVm(ctx, { name: newVmName("abcd1234"), from: { layer: "fx-gone" }, ...opts }), /snapshot not found: fx-gone/);
  assert.deepEqual(msb.vms(), []);
  assert.equal(existsSync(join(home, ".cache/factory/vm/vms")) && (await sweepVms(ctx)).gone.length, 0);
});

test("vm: the sweep removes the VMs of a factory that has ended, no other", async () => {
  const { ctx, home, opts } = setup(), mine = newVmName("abcd1234"), dead = newVmName("abcd1234"), foreign = "somebodys";
  for (const name of [mine, dead]) await createVm(ctx, { name, from: image, ...opts });
  await ctx.run("msb", ["create", "-q", "--name", foreign, "alpine"]);
  writeFileSync(join(home, ".cache/factory/vm/vms", `${dead}.json`), JSON.stringify({ pid: 1, boot: "another boot", ns: null, start: null }));
  assert.deepEqual(await sweepVms(ctx), { gone: [dead], left: [] });
  assert.deepEqual(msb.vms().sort(), [mine, foreign].sort());
  await removeVm(ctx, mine);
});

test("vm: a sweep msb does not answer forgets no VM, and says that it is not done", async () => {
  const { ctx, home, opts } = setup(), name = newVmName("abcd1234"), owner = join(home, ".cache/factory/vm/vms", `${name}.json`);
  await createVm(ctx, { name, from: image, ...opts });
  writeFileSync(owner, JSON.stringify({ pid: 1, boot: "another boot", ns: null, start: null, room: "r1" }));
  for (const call of ["^ls", "^rm"]) {
    msb.fail(call);
    assert.deepEqual(await sweepVms(ctx), { gone: [], left: call === "^ls" ? null : [{ name, room: "r1" }] }, call);
    assert.ok(existsSync(owner), call);
  }
  msb.fail("");
  assert.equal(await listLayers(ctx).then(Array.isArray), true);
  assert.deepEqual([await sweepVms(ctx), existsSync(owner), msb.vms().includes(name)], [{ gone: [name], left: [] }, false, false]);
});

test("vm: a VM whose command was killed while it started is not forgotten", async () => {
  const { ctx, home } = setup(), dir = join(home, ".cache/factory/vm/vms"), dead = JSON.stringify({ pid: 1, boot: "another boot", ns: null, start: null });
  mkdirSync(dir, { recursive: true });
  const [young, old] = ["a", "b"].map((c) => join(dir, `fx-abcd1234-${c.repeat(10)}.json`));
  for (const file of [young, old]) writeFileSync(file, dead);
  utimesSync(old, 1, 1);
  assert.deepEqual((await sweepVms(ctx)).left, [{ name: "fx-abcd1234-aaaaaaaaaa", room: null }]);
  assert.deepEqual([existsSync(young), existsSync(old)], [true, false], "its VM may still come");
});

test("vm: the sweep and the list know only names the factory gives", async () => {
  const { ctx, opts } = setup();
  await createVm(ctx, { name: "fx-demo", from: image, ...opts });
  await saveLayer(ctx, "fx-demo", "fx-mine");
  rmSync(join(vmHome(ctx), "vms/fx-demo.json"));
  const meta = join(msb.state, "vms/fx-demo/meta.json");
  writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), at: "2026-01-01T00:00:00Z" }));
  assert.deepEqual([await listLayers(ctx), (await sweepVms(ctx)).gone, msb.vms().includes("fx-demo")], [[], [], true]);
  await removeVm(ctx, "fx-demo");
  await removeLayer(ctx, "fx-mine");
});

test("vm: why a VM did not start is msb's reason, not its hint", async () => {
  const { ctx, opts } = setup(), { run } = ctx;
  ctx.run = async (cmd, args, o) => cmd === "systemd-run" ? { code: 1, stdout: "", stderr: "error: failed to start \"x\"\n  → other: init failed: No space left on device (os error 28)\n  → run `msb logs --source system x` for full diagnostics\n" } : run(cmd, args, o);
  await assert.rejects(createVm(ctx, { name: newVmName("abcd1234"), from: image, ...opts }), /^FactoryError: the VM did not start: other: init failed: No space left on device \(os error 28\) – run factory doctor$/);
});
