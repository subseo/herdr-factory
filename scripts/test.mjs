// Runs the test suite with TMPDIR set to one fresh folder and removes it afterwards: every test
// makes git repos with os.tmpdir(), and without this they pile up in /tmp (a tmpfs runs out of inodes).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "herdr-factory-test-"));
const args = process.argv.slice(2);
const r = spawnSync(process.execPath, ["--test", ...(args.length ? args : ["test/**/*.test.js"])],
  { stdio: "inherit", env: { ...process.env, TMPDIR: dir } });
rmSync(dir, { recursive: true, force: true });
process.exit(r.status ?? 1);
