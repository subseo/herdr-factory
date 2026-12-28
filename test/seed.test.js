import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seed } from "../src/seed.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const ENTRY = [{ dir: "target/debug", lock: "target/debug/.cargo-lock" }];
function worktrees() {
  const base = mkdtempSync(join(tmpdir(), "fx-seed-"));
  const from = join(base, "from"), to = join(base, "to");
  mkdirSync(join(from, "target/debug"), { recursive: true });
  writeFileSync(join(from, "target/debug/.cargo-lock"), "");
  writeFileSync(join(from, "target/debug/app"), "binary");
  mkdirSync(to);
  return { from, to };
}

test("a missing source folder is skipped as missing", async () => {
  const { from, to } = worktrees();
  const r = await seed(fakeCtx({ cwd: from }), from, to, [{ dir: "nope", lock: null }]);
  assert.deepEqual(r, { seeded: [], skipped: [{ dir: "nope", why: "missing" }] });
});

test("an existing target folder is kept", async () => {
  const { from, to } = worktrees();
  mkdirSync(join(to, "target/debug"), { recursive: true });
  const r = await seed(fakeCtx({ cwd: from }), from, to, ENTRY);
  assert.deepEqual(r.skipped, [{ dir: "target/debug", why: "exists" }]);
});

test("a failed copy leaves no half folder and never throws", async () => {
  const { from, to } = worktrees();
  const base = fakeCtx({ cwd: from });
  const ctx = { ...base, run: async (/** @type {string} */ c, /** @type {string[]} */ a, /** @type {any} */ o) => {
    if (c !== "flock") return base.run(c, a, o);
    mkdirSync(join(/** @type {string} */ (a.at(-1)), "half"), { recursive: true }); // cp got halfway, then failed
    return { code: 1, stdout: "", stderr: "cp: failed to clone: Operation not supported" };
  } };
  const r = await seed(ctx, from, to, ENTRY);
  assert.deepEqual(r.skipped, [{ dir: "target/debug", why: "no copy-on-write" }]);
  assert.deepEqual(readdirSync(join(to, "target")), []);
});

test("a real copy either seeds (copy-on-write) or skips cleanly", async () => {
  const { from, to } = worktrees();
  const r = await seed(fakeCtx({ cwd: from }), from, to, ENTRY);
  if (r.seeded.length) assert.ok(existsSync(join(to, "target/debug/app")));
  else {
    assert.deepEqual(r.skipped, [{ dir: "target/debug", why: "no copy-on-write" }]);
    assert.equal(existsSync(join(to, "target/debug")), false);
  }
});
