import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustDir } from "../src/pi-trust.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/** A temp home, a ctx and the trust.json path in it. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const path = join(home, ".pi/agent/trust.json");
  /** @param {string} text */
  const write = (text) => { mkdirSync(join(home, ".pi/agent"), { recursive: true }); writeFileSync(path, text); };
  const read = () => readFileSync(path, "utf8");
  return { home, path, write, read, ctx: fakeCtx({ cwd: home, home }) };
}

/** @param {() => Promise<unknown>} fn @param {number} code @param {string|RegExp} message */
async function rejects(fn, code, message) {
  await assert.rejects(fn, (/** @type {any} */ e) => {
    assert.equal(e.code, code);
    if (typeof message === "string") assert.equal(e.message, message); else assert.match(e.message, message);
    return true;
  });
}

const WT = "/srv/wt";
const JOB_WT = `${WT}/factory-001-demo`;

test("AC15: no trust.json and no ~/.pi: the file gets exactly the worktree", async () => {
  const s = setup();
  assert.equal(await trustDir(s.ctx, JOB_WT), true);
  assert.deepEqual(JSON.parse(s.read()), { [JOB_WT]: true });
});

test("AC15: other entries stay unchanged, the worktree is added", async () => {
  const s = setup();
  s.write(JSON.stringify({ "/home/u/other": true, "/srv/x": false }));
  assert.equal(await trustDir(s.ctx, JOB_WT), true);
  assert.deepEqual(JSON.parse(s.read()), { "/home/u/other": true, "/srv/x": false, [JOB_WT]: true });
});

test("AC15: the worktree itself or a parent already true: byte-equal, nothing written", async () => {
  for (const text of [`{"${JOB_WT}": true}`, `{ "${WT}":true }`, `{"/": true}`]) {
    const s = setup();
    s.write(text);
    assert.equal(await trustDir(s.ctx, JOB_WT), false);
    assert.equal(s.read(), text);
  }
});

test("AC15: a sibling with a common prefix is not a parent", async () => {
  const s = setup();
  s.write(JSON.stringify({ [`${WT}/factory-001`]: true }));
  assert.equal(await trustDir(s.ctx, JOB_WT), true);
  assert.deepEqual(JSON.parse(s.read()), { [`${WT}/factory-001`]: true, [JOB_WT]: true });
});

test("AC15: only the exact path is ever written, never a parent", async () => {
  const s = setup();
  await trustDir(s.ctx, JOB_WT);
  await trustDir(s.ctx, `${WT}/factory-001-demo-t1-api`);
  assert.deepEqual(Object.keys(JSON.parse(s.read())), [JOB_WT, `${WT}/factory-001-demo-t1-api`]);
});

test("AC15: two parallel calls for different worktrees both end up in the file", async () => {
  const s = setup();
  const dirs = ["/srv/wt/factory-001-a", "/srv/wt/factory-002-b", "/srv/wt/factory-003-c", "/srv/wt/factory-004-d"];
  await Promise.all(dirs.map((d) => trustDir(s.ctx, d)));
  assert.deepEqual(Object.keys(JSON.parse(s.read())).sort(), dirs);
  assert.ok(!existsSync(join(s.home, ".cache/factory/locks/pi-trust.lock")), "the lock is freed");
});

test("AC16: false for the worktree is refused, the file stays byte-equal", async () => {
  const s = setup();
  const text = `{"${JOB_WT}": false}`;
  s.write(text);
  await rejects(() => trustDir(s.ctx, JOB_WT), 3,
    `~/.pi/agent/trust.json says false for ${JOB_WT}: the factory does not change your decision; remove that entry or use a claude preset`);
  assert.equal(s.read(), text);
});

test("AC16: the nearest entry decides: a false parent refuses, a true worktree under it wins", async () => {
  const s = setup();
  s.write(JSON.stringify({ [WT]: false }));
  await rejects(() => trustDir(s.ctx, JOB_WT), 3, new RegExp(`^~/\\.pi/agent/trust\\.json says false for ${WT}: `));
  const text = JSON.stringify({ [WT]: false, [JOB_WT]: true });
  s.write(text);
  assert.equal(await trustDir(s.ctx, JOB_WT), false);
  assert.equal(s.read(), text);
});

test("AC16: invalid JSON: exit 1, byte-equal", async () => {
  const s = setup();
  s.write('{"a":');
  await rejects(() => trustDir(s.ctx, JOB_WT), 1, /^~\/\.pi\/agent\/trust\.json is not valid JSON \(.+\): fix it, then run this again$/);
  assert.equal(s.read(), '{"a":');
});

test("AC16: not a map of paths to booleans: exit 1, byte-equal", async () => {
  for (const text of ["[1]", '{"/x": "yes"}', "null", "true", '{"/x": 1}']) {
    const s = setup();
    s.write(text);
    await rejects(() => trustDir(s.ctx, JOB_WT), 1,
      "~/.pi/agent/trust.json is not a map of paths to true or false: fix it, then run this again");
    assert.equal(s.read(), text);
  }
});
