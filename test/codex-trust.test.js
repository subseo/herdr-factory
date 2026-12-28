import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_TRUST_SHOWN, codexConfigPath, codexTrust, trustCodexProject } from "../src/codex-trust.js";
import { tomlString } from "../src/toml.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/** A temp home, a ctx, a repo path with a space and a quote, and the config path. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const repo = join(home, 'my "repo"');
  const path = join(home, ".codex/config.toml");
  /** @param {string} text */
  const write = (text) => { mkdirSync(join(home, ".codex"), { recursive: true }); writeFileSync(path, text); };
  const read = () => readFileSync(path, "utf8");
  const table = `[projects.${tomlString(repo)}]\ntrust_level = "trusted"\n`;
  return { home, repo, path, write, read, table, ctx: fakeCtx({ cwd: home, home }) };
}

/** @param {Promise<unknown>} p @param {number} code @param {RegExp} message */
const rejects = (p, code, message) => assert.rejects(p, (/** @type {any} */ e) => {
  assert.equal(e.code, code);
  assert.match(e.message, message);
  return true;
});

test("codexConfigPath and the shown name", () => {
  const s = setup();
  assert.equal(codexConfigPath(s.ctx), s.path);
  assert.equal(CODEX_TRUST_SHOWN, "~/.codex/config.toml");
});

test("no file: it is created with the repo's table", async () => {
  const s = setup();
  assert.equal(await trustCodexProject(s.ctx, s.repo), true);
  assert.equal(s.read(), s.table);
});

test("appends after a file without a trailing newline and keeps every byte", async () => {
  const s = setup();
  s.write("[tui]\nx = 1");
  assert.equal(await trustCodexProject(s.ctx, s.repo), true);
  assert.equal(s.read(), `[tui]\nx = 1\n\n${s.table}`);
});

test("a CRLF file gets the table with CRLF line ends", async () => {
  const s = setup();
  s.write("[tui]\r\nx = 1\r\n");
  await trustCodexProject(s.ctx, s.repo);
  assert.equal(s.read(), `[tui]\r\nx = 1\r\n\r\n${s.table.replaceAll("\n", "\r\n")}`);
});

test("already trusted with a basic or a literal string key: nothing changes", async () => {
  for (const key of [tomlString("/srv/a b"), "'/srv/a b'"]) {
    const s = setup();
    const text = `[tui]\nx = 1\n\n[projects.${key}]\ntrust_level = "trusted"\n\n[other]\ny = 2\n`;
    s.write(text);
    assert.equal(await trustCodexProject(s.ctx, "/srv/a b"), false);
    assert.equal(s.read(), text);
    assert.equal(await codexTrust(s.ctx, "/srv/a b"), "trusted");
  }
});

test("another repo's table does not count", async () => {
  const s = setup();
  s.write(`[projects."/srv/other"]\ntrust_level = "trusted"\n`);
  assert.equal(await codexTrust(s.ctx, s.repo), "missing");
  assert.equal(await trustCodexProject(s.ctx, s.repo), true);
  assert.equal(s.read(), `[projects."/srv/other"]\ntrust_level = "trusted"\n\n${s.table}`);
});

test("another trust level refuses and keeps the file", async () => {
  const s = setup();
  const text = `[projects.${tomlString(s.repo)}]\ntrust_level = "untrusted"\n`;
  s.write(text);
  await rejects(trustCodexProject(s.ctx, s.repo), 3, /~\/\.codex\/config\.toml says untrusted for .*my "repo"/);
  assert.equal(s.read(), text);
  assert.equal(await codexTrust(s.ctx, s.repo), "untrusted");
});

test("the table without a trust_level refuses: the factory does not edit inside a table", async () => {
  const s = setup();
  const text = `[projects.${tomlString(s.repo)}]\nfoo = 1\n`;
  s.write(text);
  await rejects(trustCodexProject(s.ctx, s.repo), 1, /in a form the factory does not read: write it as a \[projects\."…"\] table/);
  assert.equal(s.read(), text);
});

test("the repo named in a form it can't read (a dotted key): exit 1, file unchanged", async () => {
  const s = setup();
  const text = `projects.${tomlString(s.repo)}.trust_level = "trusted"\n`;
  s.write(text);
  await rejects(trustCodexProject(s.ctx, s.repo), 1, /in a form the factory does not read: write it as a \[projects\."…"\] table/);
  assert.equal(s.read(), text);
});

test("two parallel calls add one table", async () => {
  const s = setup();
  s.write("[tui]\n");
  await Promise.all([trustCodexProject(s.ctx, s.repo), trustCodexProject(s.ctx, s.repo)]);
  assert.equal(s.read().split(`[projects.${tomlString(s.repo)}]`).length - 1, 1);
});

test("codexTrust is missing without a file and never writes", async () => {
  const s = setup();
  assert.equal(await codexTrust(s.ctx, s.repo), "missing");
  assert.equal(existsSync(s.path), false);
});

test("the file keeps its mode, a new file is private, and a symlinked config stays a symlink", async () => {
  const s = setup();
  await trustCodexProject(s.ctx, s.repo);
  assert.equal(statSync(s.path).mode & 0o777, 0o600);
  const t = setup();
  const real = join(t.home, "dotfiles-config.toml");
  writeFileSync(real, "[tui]\n");
  chmodSync(real, 0o640);
  mkdirSync(join(t.home, ".codex"));
  symlinkSync(real, t.path);
  await trustCodexProject(t.ctx, t.repo);
  assert.equal(readFileSync(real, "utf8"), `[tui]\n\n${t.table}`);
  assert.equal(statSync(real).mode & 0o777, 0o640);
});

test("review: a trusted sibling or subfolder whose path starts with the repo's is not the repo", async () => {
  const s = setup();
  s.write(`[projects.${tomlString(s.repo + "-old")}]\ntrust_level = "trusted"\n\n[projects.${tomlString(join(s.repo, "web"))}]\ntrust_level = "untrusted"\n`);
  assert.equal(await codexTrust(s.ctx, s.repo), "missing");
  assert.equal(await trustCodexProject(s.ctx, s.repo), true);
  assert.ok(s.read().endsWith(s.table));
});

test("review: a root projects = {…} inline table is unreadable: no append that would break the file", async () => {
  const s = setup();
  const text = `projects = { "/elsewhere" = { trust_level = "trusted" } }\n`;
  s.write(text);
  await rejects(trustCodexProject(s.ctx, s.repo), 1, /as a \[projects\."…"\] table with trust_level = "trusted"/);
  assert.equal(s.read(), text);
});

const isRoot = process.getuid?.() === 0;
const rootSkip = isRoot ? "chmod 0o500 does not stop root" : false;

/** A read-only lock folder under the home. @param {string} home */
function lockDirReadOnly(home) {
  const dir = join(home, ".cache/factory/locks");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  return dir;
}

test("trusted repo: no lock, no write", { skip: rootSkip }, async () => {
  const s = setup();
  s.write(s.table);
  const dir = lockDirReadOnly(s.home);
  try {
    assert.equal(await trustCodexProject(s.ctx, s.repo), false);
    assert.equal(s.read(), s.table);
  } finally { chmodSync(dir, 0o700); }
});

test("EROFS on the lock while appending: exit 3", { skip: rootSkip }, async () => {
  const s = setup();
  s.write("[tui]\nx = 1\n");
  const dir = lockDirReadOnly(s.home);
  try {
    await rejects(trustCodexProject(s.ctx, s.repo), 3, /rerun it with escalated permissions/);
    assert.equal(s.read(), "[tui]\nx = 1\n");
  } finally { chmodSync(dir, 0o700); }
});
