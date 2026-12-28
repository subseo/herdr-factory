import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { componentKeys, sameKeys } from "../src/component-keys.js";
import { validateConfig } from "../src/config.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { git, makeRepo, writeFiles } from "./helpers/git-repo.js";

const config = validateConfig({ version: 1, components: { core: { paths: ["src/**"] }, ui: { paths: ["ui/**"] } }, ignore: ["**/*.md"] });
const FILES = { "src/a.ts": "a\n", "ui/b.css": "b\n", "docs/x.md": "x\n", "other.txt": "o\n" };

/** The keys before and after `change` runs in a fresh repo. @param {(dir: string) => void} change */
async function around(change) {
  const dir = await makeRepo("my repo", FILES);
  const ctx = fakeCtx({ cwd: dir });
  const before = await componentKeys(ctx, config, dir);
  change(dir);
  return { before, after: await componentKeys(ctx, config, dir) };
}

test("one 64-hex key per component", async () => {
  const { before } = await around(() => {});
  assert.deepEqual(Object.keys(before), ["core", "ui"]);
  for (const k of Object.values(before)) assert.match(k, /^[0-9a-f]{64}$/);
});

test("an uncommitted edit changes only its component's key", async () => {
  const { before, after } = await around((dir) => writeFiles(dir, { "src/a.ts": "edited\n" }));
  assert.notEqual(after.core, before.core);
  assert.equal(after.ui, before.ui);
});

test("an untracked file counts", async () => {
  const { before, after } = await around((dir) => writeFiles(dir, { "ui/c.css": "c\n" }));
  assert.notEqual(after.ui, before.ui);
  assert.equal(after.core, before.core);
});

test("a deleted file counts", async () => {
  const { before, after } = await around((dir) => rmSync(join(dir, "src/a.ts")));
  assert.notEqual(after.core, before.core);
  assert.equal(after.ui, before.ui);
});

test("a file in no component changes every key", async () => {
  const { before, after } = await around((dir) => writeFiles(dir, { "other.txt": "edited\n" }));
  assert.notEqual(after.core, before.core);
  assert.notEqual(after.ui, before.ui);
});

test("an ignored file changes no key", async () => {
  const { before, after } = await around((dir) => writeFiles(dir, { "docs/x.md": "edited\n" }));
  assert.deepEqual(after, before);
});

test("the same state in two worktrees gives the same keys", async () => {
  const dir = await makeRepo("my repo", FILES);
  const other = join(mkdtempSync(join(tmpdir(), "fx-wt-")), "other wt");
  git(dir, "worktree", "add", "-q", "--detach", other);
  const ctx = fakeCtx({ cwd: dir });
  assert.deepEqual(await componentKeys(ctx, config, other), await componentKeys(ctx, config, dir));
});

test("an uncommitted symlink, also one to a folder, keys like the same symlink committed", async () => {
  const dir = await makeRepo("my repo", FILES);
  const ctx = fakeCtx({ cwd: dir });
  symlinkSync("../ui", join(dir, "src/to-ui"));
  symlinkSync("a.ts", join(dir, "src/to-a"));
  const uncommitted = await componentKeys(ctx, config, dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "links");
  assert.deepEqual(await componentKeys(ctx, config, dir), uncommitted);
});

test("a file git cannot read gives its component a new key every time, and never throws", { skip: process.getuid?.() === 0 && "root reads every file" }, async () => {
  const dir = await makeRepo("my repo", FILES);
  const ctx = fakeCtx({ cwd: dir });
  writeFiles(dir, { "src/secret.txt": "s\n", "src/b.ts": "b\n" });
  chmodSync(join(dir, "src/secret.txt"), 0o000);
  try {
    const first = await componentKeys(ctx, config, dir);
    const second = await componentKeys(ctx, config, dir);
    assert.notEqual(second.core, first.core);
    assert.equal(second.ui, first.ui);
  } finally { chmodSync(join(dir, "src/secret.txt"), 0o644); }
});

test("a directory git status lists (a nested repo) gives its component a new key every time", async () => {
  const dir = await makeRepo("my repo", FILES);
  const nested = join(dir, "src/nested");
  writeFiles(nested, { "f.ts": "n\n" });
  git(nested, "init", "-q");
  git(nested, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "n");
  const ctx = fakeCtx({ cwd: dir });
  const first = await componentKeys(ctx, config, dir);
  const second = await componentKeys(ctx, config, dir);
  assert.notEqual(second.core, first.core);
  assert.equal(second.ui, first.ui);
});

test("sameKeys: only what every look has alike", () => {
  assert.deepEqual(sameKeys([{ core: "a", ui: "b" }]), { core: "a", ui: "b" });
  assert.deepEqual(sameKeys([{ core: "a", ui: "b", web: "c" }, { core: "a", ui: "x", web: "c" }, { core: "a", ui: "b" }]), { core: "a" });
  assert.deepEqual([sameKeys([{}, { core: "a" }]), sameKeys([{ core: "a" }, {}])], [{}, {}]);
});

test("no keys when git cannot list the folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-nogit-"));
  assert.deepEqual(await componentKeys(fakeCtx({ cwd: dir }), config, dir), {});
});
