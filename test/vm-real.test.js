// The driver with the real microsandbox. Only by hand: FACTORY_REAL_MSB=1 pnpm run test test/vm-real.test.js (it loads an image).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { createVm, listLayers, newVmName, removeLayer, removeVm, runInVm, saveLayer, vmReady } from "../src/vm.js";

test("vm, for real: an image, a command, a layer, a VM from it, and nothing left", { skip: process.env.FACTORY_REAL_MSB !== "1" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-")), src = join(home, "src"), objects = join(home, "objects");
  for (const d of [src, objects]) mkdirSync(d);
  // Lets the fake ctx run the `msb` on PATH.
  process.env.FAKE_MSB = "the real one";
  const ctx = fakeCtx({ cwd: home, home });
  const opts = { cores: 2, memoryGb: 2, minutes: 5, network: /** @type {const} */ ("off"), src, objects };
  const one = newVmName("realtest"), two = newVmName("realtest"), layer = `${one}-layer`;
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
  } finally {
    for (const name of [one, two]) await removeVm(ctx, name);
    await removeLayer(ctx, layer);
  }
  assert.ok(!(await listLayers(ctx)).includes(layer));
});
