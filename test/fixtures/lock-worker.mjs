// One of many processes that want the same lock: waits for the start file, takes the lock, and says when somebody else is inside too.
// argv: lock folder, start file, folder in which only the holder's file may be
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../../src/lock.js";

const [, , lock, start, inside] = process.argv;
writeFileSync(join(`${start}.ready`, String(process.pid)), "");
while (!existsSync(start)) await new Promise((r) => setTimeout(r, 1));
try {
  await withLock(lock, async () => {
    const mine = join(inside, String(process.pid));
    writeFileSync(mine, "");
    await new Promise((r) => setTimeout(r, 2));
    if (readdirSync(inside).length > 1) process.stdout.write("two holders\n");
    rmSync(mine);
  }, "busy");
} catch (e) { process.stdout.write(`${/** @type {Error} */ (e).message}\n`); }
