import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { applyKit } from "../src/kit/apply.js";
import { makeRepo } from "./helpers/git-repo.js";

test("the kit's templates are found when the CLI is installed under a path with a space and an umlaut", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "fx-")), "Jürgen dev");
  for (const d of ["src", "templates"]) cpSync(new URL(`../${d}`, import.meta.url), join(root, d), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", version: "0.1.0" }));
  const { kitFiles, TEMPLATES_DIR } = await import(pathToFileURL(join(root, "src/kit/render.js")).href);
  assert.equal(TEMPLATES_DIR, join(root, "templates"));
  assert.ok((await kitFiles(TEMPLATES_DIR)).length > 5);
});

test("an empty or missing kit never removes the managed files", async () => {
  const repo = await makeRepo("r", { "factory/kit.lock.json": JSON.stringify({ kitVersion: "0.1.0", files: { "factory/README.md": "x" } }) });
  const empty = mkdtempSync(join(tmpdir(), "fx-empty-"));
  mkdirSync(join(empty, "claude"));
  await assert.rejects(applyKit(/** @type {any} */ (null), repo, { templatesDir: empty, vars: { kitVersion: "0.1.0" } }), /no kit templates in/);
});
