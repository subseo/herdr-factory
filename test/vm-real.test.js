// The driver with the real microsandbox. Only by hand: FACTORY_REAL_MSB=1 pnpm run test test/vm-real.test.js (it loads an image).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { validateConfig } from "../src/config.js";
import { vmFor } from "../src/detect/vm.js";
import { makeRepo } from "./helpers/git-repo.js";
import { createVm, layerKb, listLayers, newVmName, removeLayer, removeVm, runInVm, saveLayer, vmReady } from "../src/vm.js";

test("vm, for real: an image, a command, a layer, a VM from it, and nothing left", { skip: process.env.FACTORY_REAL_MSB !== "1" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-")), src = join(home, "src"), objects = join(home, "objects");
  for (const d of [src, objects]) mkdirSync(d);
  // Lets the fake ctx run the `msb` on PATH.
  process.env.FAKE_MSB = "the real one";
  const ctx = fakeCtx({ cwd: home, home });
  const opts = { cores: 2, memoryGb: 2, minutes: 5, network: /** @type {const} */ ("off"), src, objects };
  const id = "0000beef", one = newVmName(id), two = newVmName(id), three = newVmName(id), four = newVmName(id), [layer, upper, second] = ["1", "2", "3"].map((n) => `fx-${id}-l${n.repeat(10)}`);
  await vmReady(ctx);
  try {
    await createVm(ctx, { name: one, from: { image: "debian:trixie", diskGb: 4 }, ...opts });
    const made = await runInVm(ctx, one, "useradd -m -d /fx/home -u 1000 factory && mkdir -p /fx/work && chown 1000 /fx/work", { root: true, cwd: "/" });
    assert.equal(made.code, 0, made.stderr);
    const r = await runInVm(ctx, one, "echo \"$(id -u) $HOME $X\" > a; cat a; exit 3", { env: { X: "a 'b' $c" } });
    assert.deepEqual([r.code, r.stdout], [3, "1000 /fx/home a 'b' $c\n"]);
    await saveLayer(ctx, one, layer);
    await createVm(ctx, { name: two, from: { layer }, ...opts });
    assert.equal((await runInVm(ctx, two, "cat /proc/sys/kernel/pid_max")).stdout, "32768\n");
    // Also the one that goes on after its layer was saved.
    for (const vm of [one, two]) assert.match((await runInVm(ctx, vm, "grep ' / ' /proc/mounts")).stdout, /ext4 .*nobarrier/);
    assert.equal((await runInVm(ctx, two, "cat a")).stdout, "1000 /fx/home a 'b' $c\n");
    const start = Date.now();
    assert.equal((await runInVm(ctx, two, "sleep 60", { timeoutMs: 1500 })).timedOut, true);
    assert.ok(Date.now() - start < 15_000);
    assert.equal((await runInVm(ctx, two, "for p in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $p; echo; done 2>/dev/null | grep -c '^sleep 60'")).stdout, "0\n", "what ran in the VM has ended too");
    await runInVm(ctx, two, "head -c 30000000 /dev/urandom > big");
    await saveLayer(ctx, two, upper);
    const [low, high] = [await layerKb(ctx, layer), await layerKb(ctx, upper)];
    assert.ok(low && high && high - low > 25_000, `a layer counts those it stands on: ${low} and ${high} kB`);
    // The tools, and later the base: two layers of one VM that goes on.
    await runInVm(ctx, one, "echo later > b");
    await saveLayer(ctx, one, second);
    assert.deepEqual((await listLayers(ctx))?.filter((l) => l.startsWith(`fx-${id}`)).sort(), [layer, upper, second]);
    assert.equal(await removeLayer(ctx, layer), true, "also when another layer came from it");
    await createVm(ctx, { name: three, from: { layer: upper }, ...opts });
    assert.match((await runInVm(ctx, three, "cat a; ls -s big")).stdout, /^1000 [^]*big$/m);
    await createVm(ctx, { name: four, from: { layer: second }, ...opts });
    assert.equal((await runInVm(ctx, four, "cat a b")).stdout, "1000 /fx/home a 'b' $c\nlater\n");
  } finally {
    for (const name of [one, two, three, four]) await removeVm(ctx, name);
    for (const name of [second, upper, layer]) assert.equal(await removeLayer(ctx, name), true);
  }
  assert.deepEqual((await listLayers(ctx))?.filter((l) => l.startsWith(`fx-${id}`)), []);
});

test("vm, for real: containers with what factory vm init writes, also in a VM from a saved disk", { skip: process.env.FACTORY_REAL_MSB !== "1" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-")), src = join(home, "src"), objects = join(home, "objects"), IMAGE = "docker.io/library/alpine:3.22";
  for (const d of [src, objects]) mkdirSync(d);
  process.env.FAKE_MSB = "the real one";
  const ctx = fakeCtx({ cwd: home, home }), repo = await makeRepo("containers", { "compose.yaml": "services: {}\n" });
  const { vm } = await vmFor(ctx, repo, validateConfig({ version: 1, components: { app: { paths: ["**"], test: "docker compose up" } } }));
  const opts = { cores: 2, memoryGb: 4, minutes: 9, network: /** @type {const} */ ("public"), src, objects }, id = "0000beef", one = newVmName(id), two = newVmName(id), layer = `fx-${id}-l3333333333`;
  const run = async (/** @type {string} */ name, /** @type {string} */ command, root = true) => {
    const r = await runInVm(ctx, name, command, { root, cwd: "/", timeoutMs: 5 * 60_000 });
    assert.equal(r.code, 0, `${command}\n${r.stdout.slice(-500)}${r.stderr.slice(-500)}`);
    return r.stdout;
  };
  const start = String(vm.start?.[0]), names = `podman network create n; podman run -d --name a --network n ${IMAGE} sleep 60; podman run --rm --network n ${IMAGE} ping -c1 a; podman rm -f -t0 a; podman network rm n`;
  await vmReady(ctx);
  try {
    await createVm(ctx, { name: one, from: { image: vm.image, diskGb: 10 }, ...opts });
    for (const command of ["useradd -m -d /fx/home -u 1000 factory", ...vm.setup, `env -u CONTAINER_HOST podman pull -q ${IMAGE}`, start]) await run(one, command);
    await saveLayer(ctx, one, layer);
    await createVm(ctx, { name: two, from: { layer }, ...opts });
    await run(two, start);
    for (const name of [one, two]) assert.match(await run(name, names, false), /1 packets received/);
  } finally {
    for (const name of [one, two]) await removeVm(ctx, name);
    assert.equal(await removeLayer(ctx, layer), true);
  }
});
