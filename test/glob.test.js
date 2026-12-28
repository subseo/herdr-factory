import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesAny, globToRegExp } from "../src/glob.js";

test("** crosses folders", () => {
  assert.equal(matchesAny("ui/src/a.svelte", ["ui/**"]), true);
  assert.equal(matchesAny("ui/a/b/c.ts", ["ui/**/*.ts"]), true);
  assert.equal(matchesAny("ui/c.ts", ["ui/**/*.ts"]), true);
});
test("a folder glob does not match a file with the same prefix", () => {
  assert.equal(matchesAny("ui.txt", ["ui/**"]), false);
});
test("* and ? stay inside one folder", () => {
  assert.equal(matchesAny("src/a/b.ts", ["src/*.ts"]), false);
  assert.equal(matchesAny("src/b.ts", ["src/*.ts"]), true);
  assert.equal(matchesAny("src/ab.ts", ["src/?.ts"]), false);
});
test("plain paths and regex characters match literally", () => {
  assert.equal(matchesAny("a+b (1).md", ["a+b (1).md"]), true);
  assert.equal(globToRegExp("a.md").test("aXmd"), false);
});
test("a trailing-name glob like ui/src/RateLimit* works", () => {
  assert.equal(matchesAny("ui/src/RateLimitForm.svelte", ["ui/src/RateLimit*"]), true);
});
test("a glob is compiled once: the same glob gives the same RegExp", () => {
  assert.equal(globToRegExp("src/**/*.ts"), globToRegExp("src/**/*.ts"));
  assert.equal(globToRegExp("src/**/*.ts").flags, "");
});
