import { test } from "node:test";
import assert from "node:assert/strict";
import { main, register, VERSION } from "../src/cli.js";
import { FactoryError } from "../src/errors.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const ctx = () => fakeCtx({ cwd: process.cwd() });

test("--help lists the commands and exits 0", async () => {
  const c = ctx();
  assert.equal(await main(["--help"], c), 0);
  assert.match(c.output.join("\n"), /version/);
});

test("--help lists factory test, whose name begins like those the tests register", async () => {
  await import("../src/commands/index.js");
  register("test-hidden", { summary: "only here", usage: "factory test-hidden", run: async () => ({ data: {}, text: "" }) });
  const c = ctx();
  assert.equal(await main(["--help"], c), 0);
  assert.match(c.output.join("\n"), /^ {2}test +Run a test command/m);
  assert.doesNotMatch(c.output.join("\n"), /only here/);
});

test("an unknown command prints usage and exits 2", async () => {
  const c = ctx();
  assert.equal(await main(["nope"], c), 2);
  assert.match(c.errors.join("\n"), /unknown command: nope/);
});

test("version --json prints one JSON object", async () => {
  const c = ctx();
  assert.equal(await main(["version", "--json"], c), 0);
  assert.deepEqual(JSON.parse(c.output.join("")), { version: VERSION });
});

test("a FactoryError's message goes to stderr and its code is the exit code", async () => {
  register("test-attention", { summary: "test", usage: "factory test-attention",
    run: async () => { throw new FactoryError("x", 3); } });
  const c = ctx();
  assert.equal(await main(["test-attention"], c), 3);
  assert.deepEqual(c.errors, ["x"]);
});

test("with --json a FactoryError prints {error}", async () => {
  const c = ctx();
  assert.equal(await main(["test-attention", "--json"], c), 3);
  assert.deepEqual(JSON.parse(c.output.join("")), { error: "x" });
});

test("two-word commands are found", async () => {
  register("test two", { summary: "test", usage: "factory test two <x>",
    run: async (_ctx, { positionals }) => ({ data: { got: positionals }, text: "ok" }) });
  const c = ctx();
  assert.equal(await main(["test", "two", "a", "--json"], c), 0);
  assert.deepEqual(JSON.parse(c.output.join("")), { got: ["a"] });
});

test("a group with --help lists its commands", async () => {
  await import("../src/commands/index.js");
  let c = ctx();
  assert.equal(await main(["design", "--help"], c), 0);
  assert.match(c.output.join("\n"), /factory design render/);
  c = ctx();
  assert.equal(await main(["capability", "--help"], c), 0);
  const out = c.output.join("\n");
  for (const w of ["capability new", "capability add", "capability approve", "capability list"]) assert.match(out, new RegExp(w));
  c = ctx();
  assert.equal(await main(["task"], c), 2);
  const err = c.errors.join("\n");
  assert.match(err, /task start/);
  assert.match(err, /task merge/);
});

test("a command's --help also lists its subcommands, without a doubled usage", async () => {
  await import("../src/commands/index.js");
  let c = ctx();
  assert.equal(await main(["status", "--help"], c), 0);
  assert.match(c.output.join("\n"), /^Usage: factory status /);
  assert.match(c.output.join("\n"), /\n {2}factory status set <job>/);
  c = ctx();
  assert.equal(await main(["log", "--help"], c), 0);
  assert.match(c.output.join("\n"), /factory log on/);
  assert.match(c.output.join("\n"), /factory log off/);
  c = ctx();
  assert.equal(await main(["manager", "--help"], c), 0);
  assert.doesNotMatch(c.output.join("\n"), /usage: /);
  c = ctx();
  assert.equal(await main(["status", "set", "--help"], c), 0);
  assert.match(c.output.join("\n"), /^Usage: factory status set /);
});

test("a group with an unknown subcommand says so first", async () => {
  await import("../src/commands/index.js");
  const c = ctx();
  assert.equal(await main(["job", "foo"], c), 2);
  assert.match(c.errors.join("\n"), /^unknown command: job foo\n\nCommands of factory job:/);
});
