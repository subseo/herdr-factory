// The public docs: every link inside the repo leads somewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOCS = ["README.md", "SECURITY.md", "CONTRIBUTING.md", "docs/manual.md", "docs/concepts.md", "docs/lessons-learned.md", "docs/example-job.md"];
const read = (/** @type {string} */ f) => readFileSync(join(ROOT, f), "utf8");

/** The anchors GitHub makes of the headings (code blocks have none). @param {string} text */
const anchors = (text) => new Set([...text.replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#{1,6} (.+)$/gm)]
  .map((m) => m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").trim().replace(/ /g, "-")));

test("every link between the docs leads to a file and a heading that exist", () => {
  for (const file of DOCS) for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^https?:/.test(target)) continue;
    const [path, anchor] = target.split("#"), to = path ? join(dirname(file), path) : file;
    assert.ok(existsSync(join(ROOT, to)), `${file}: ${target}`);
    if (anchor) assert.ok(anchors(read(to)).has(anchor), `${file}: no heading for ${target}`);
  }
});

test("every file of the repo that the short docs name in code exists", () => {
  for (const file of DOCS.filter((f) => !/manual|example/.test(f)))
    for (const [, path] of read(file).matchAll(/`((?:src|templates|mod|docs)\/[^`\s]*)`/g)) assert.ok(existsSync(join(ROOT, path)), `${file}: ${path}`);
});

test("the README's requirements are those of the manual and package.json", () => {
  const readme = read("README.md");
  assert.ok(readme.includes("Node 22 or newer") && JSON.parse(read("package.json")).engines.node === ">=22");
  assert.ok(readme.includes("git 2.46 or newer") && readme.includes("2.1.211 or newer"));
  assert.ok(readme.split("\n").length < 300, "the README stays short: details go to docs/manual.md");
});
