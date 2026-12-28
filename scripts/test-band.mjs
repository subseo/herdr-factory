// Checks the factory band plugin (templates/claude/plugins/factory-band) with Claude Code itself:
// renders a copy with the kit values into a temp folder (its tests included, which projects never
// get), then runs `claude plugin validate` and `claude plugin test` on it. Without `claude` on PATH
// it says so and exits 0: the band cannot be checked on such a machine.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { validateConfig } from "../src/config.js";
import { render, templateVars, TEMPLATES_DIR } from "../src/kit/render.js";

const SOURCE = join(TEMPLATES_DIR, "claude/plugins/factory-band");

if (spawnSync("claude", ["--version"], { encoding: "utf8" }).status !== 0) {
  console.log("skipped: claude not on PATH, the factory band cannot be checked on this machine");
  process.exit(0);
}

/** @param {string} dir @returns {string[]} */
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);

const root = mkdtempSync(join(tmpdir(), "fx-band-check-"));
const dir = join(root, "factory-band");
const vars = templateVars(validateConfig({ version: 1 }), "0.0.0-check", dir);
for (const src of walk(SOURCE)) {
  const rel = relative(SOURCE, src);
  // What the engine lays beside a plugin it loaded is no part of the plugin.
  if (rel.startsWith(".claude-plugin/types/")) continue;
  const to = join(dir, rel === "gitignore" ? ".gitignore" : rel);
  mkdirSync(dirname(to), { recursive: true });
  // Tests are not rendered for projects (they never get them); render them anyway to catch `{{`.
  if (/\.(tsx?|json|d\.ts)$/.test(rel)) writeFileSync(to, render(readFileSync(src, "utf8"), vars));
  else cpSync(src, to);
}

let status = 0;
for (const args of [["plugin", "validate", dir], ["plugin", "test", dir]]) {
  console.log(`$ claude ${args.slice(0, 2).join(" ")} <rendered band>`);
  const r = spawnSync("claude", args, { stdio: "inherit" });
  if (r.status !== 0) { status = r.status ?? 1; break; }
}
rmSync(root, { recursive: true, force: true });
process.exit(status);
