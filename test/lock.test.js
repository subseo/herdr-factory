import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withLock } from "../src/lock.js";
import { ownId } from "../src/process-id.js";

const tmp = () => mkdtempSync(join(tmpdir(), "fx-lock-"));
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const WORKER = fileURLToPath(new URL("./fixtures/lock-worker.mjs", import.meta.url));

/** A process id nobody has now. */
const deadPid = () => spawnSync("true").pid;
/** A lock somebody holds, `ageMs` old. @param {string} lock @param {object|string} owner a text: the `owner` file of an older CLI @param {number} [ageMs] */
function held(lock, owner, ageMs = 0) {
  mkdirSync(lock, { recursive: true });
  if (typeof owner === "string") writeFileSync(join(lock, "owner"), owner);
  else writeFileSync(join(lock, "0123456789abcdef"), JSON.stringify(owner));
  const at = new Date(Date.now() - ageMs);
  utimesSync(lock, at, at);
}

// At the same time: one waits 10 s, one starts hundreds of processes.
describe("withLock", { concurrency: true }, () => {
test("two parallel withLock calls on one folder run one after the other", async () => {
  const lock = join(tmp(), "deep/locks/x.lock");
  /** @type {string[]} */
  const seen = [];
  const work = (/** @type {string} */ name) => withLock(lock, async () => {
    seen.push(`${name} in`);
    await sleep(50);
    seen.push(`${name} out`);
    return name;
  }, "busy");
  assert.deepEqual(await Promise.all([work("a"), work("b")]), ["a", "b"]);
  assert.equal(seen.length, 4);
  assert.equal(seen[0].split(" ")[0], seen[1].split(" ")[0], `not interleaved: ${seen.join(", ")}`);
  assert.equal(existsSync(lock), false);
});

test("withLock frees the lock when fn throws", async () => {
  const dir = tmp(), lock = join(dir, "x.lock");
  await assert.rejects(withLock(lock, async () => { throw new Error("boom"); }, "busy"), /boom/);
  assert.equal(await withLock(lock, async () => 7, "busy"), 7);
  assert.deepEqual(readdirSync(dir), []);
});

test("AC6 a lock of a dead process is taken over at once: of this boot, of an earlier one, and when its process id was given anew", async () => {
  const me = ownId();
  for (const owner of [{ ...me, pid: deadPid() }, { ...me, boot: "another boot" }, { ...me, start: "1" }]) {
    const lock = join(tmp(), "x.lock"), t0 = Date.now();
    held(lock, owner);
    assert.equal(await withLock(lock, async () => "ok", "busy"), "ok");
    assert.ok(Date.now() - t0 < 2_000, JSON.stringify(owner));
    assert.equal(existsSync(lock), false);
  }
});

test("AC6 an owner nobody can judge is left over after 60 s: another process namespace, or the file of an older CLI", async () => {
  for (const owner of [{ ...ownId(), pid: deadPid(), ns: "pid:[1]" }, "crashed"]) {
    const old = join(tmp(), "x.lock"), young = join(tmp(), "x.lock");
    held(old, owner, 61_000);
    assert.equal(await withLock(old, async () => "ok", "busy"), "ok");
    held(young, owner, 20_000);
    let mine = false;
    const got = withLock(young, async () => { mine = true; }, "busy").catch(() => {});
    await sleep(200);
    assert.equal(mine, false);
    held(young, owner, 61_000); // now it is old enough
    await got;
    assert.equal(mine, true);
  }
});

test("AC6 a living holder keeps its lock however long it takes, and the refusal names it", async () => {
  const lock = join(tmp(), "x.lock");
  held(lock, ownId(), 3_600_000);
  await assert.rejects(withLock(lock, async () => {}, "board busy"), new RegExp(`^FactoryError: board busy \\(process ${process.pid} holds it\\)$`));
  assert.deepEqual(readdirSync(lock), ["0123456789abcdef"]);
});

test("AC6 12 processes and a left-over lock: never two inside, and no other error", { timeout: 120_000 }, async () => {
  const round = async () => {
    const dir = tmp(), lock = join(dir, "x.lock"), start = join(dir, "start"), inside = join(dir, "inside");
    mkdirSync(inside); mkdirSync(`${start}.ready`);
    held(lock, { ...ownId(), pid: deadPid() });
    const said = Array.from({ length: 12 }, () => new Promise((/** @type {(text: string) => void} */ done) => {
      const p = spawn(process.execPath, [WORKER, lock, start, inside], { stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { text += d; });
      p.on("close", () => done(text));
    }));
    while (readdirSync(`${start}.ready`).length < 12) await sleep(5);
    writeFileSync(start, "");
    return (await Promise.all(said)).join("");
  };
  for (let i = 0; i < 20; i++) assert.deepEqual(await Promise.all([round(), round(), round()]), ["", "", ""]);
});

test("the owner's file says who holds the lock", async () => {
  const lock = join(tmp(), "x.lock");
  await withLock(lock, async () => {
    const [name, ...more] = readdirSync(lock);
    assert.deepEqual(more, []);
    assert.deepEqual(JSON.parse(readFileSync(join(lock, name), "utf8")), ownId());
  }, "busy");
});
test("a left-over lock that cannot be removed ends in an error after 10 s, not in a loop without end", async () => {
  const lock = join(tmp(), "x.lock");
  mkdirSync(join(lock, "a-folder"), { recursive: true });
  const at = new Date(Date.now() - 120_000), start = Date.now();
  utimesSync(lock, at, at);
  await assert.rejects(withLock(lock, async () => {}, "busy"), (/** @type {Error} */ e) => {
    assert.match(e.message, /^busy: it is left over, but cannot be removed \(E[A-Z]+\): delete the folder /);
    assert.ok(e.message.endsWith(lock));
    return true;
  });
  assert.ok(Date.now() - start < 30_000);
});
});
