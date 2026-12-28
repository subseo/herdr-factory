import { test } from "node:test";
import assert from "node:assert/strict";
import { herdrDo } from "../src/herdr.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

test("a rename right after hc run is retried until the window has the new space", async () => {
  let calls = 0;
  const ctx = fakeCtx({ cwd: "/tmp", responses: { "herdr-app": { do: () => (++calls < 3
    ? { code: 1, stdout: "", stderr: "space.rename: no space sp1" } : { code: 0, stdout: "{\"ok\":true}", stderr: "" }) } } });
  assert.equal(await herdrDo(ctx, "space.rename", { id: "sp1", name: "001-x" }, { tries: 5 }), null);
  assert.equal(calls, 3);
  assert.deepEqual(ctx.slept, [300, 300], "the waits go through ctx.sleep");
});

test("it gives up after its tries and returns the last error", async () => {
  const ctx = fakeCtx({ cwd: "/tmp", responses: { "herdr-app": { do: { code: 1, stdout: "", stderr: "nope" } } } });
  assert.equal(await herdrDo(ctx, "tab.rename", { id: "tb1", name: "lead" }, { tries: 2, delayMs: 1 }), "herdr-app do tab.rename: nope");
});
