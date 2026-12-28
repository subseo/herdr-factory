import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockedAt, copyPlainFile, oneLine, readPlainBytes, readPlainText } from "../src/files.js";

test("readPlainBytes checks the opened file: plain → bytes, missing → null, link, hard link, folder or FIFO → false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-plain-"));
  writeFileSync(join(dir, "f"), "x");
  writeFileSync(join(dir, "h"), "secret");
  linkSync(join(dir, "h"), join(dir, "h2"));
  symlinkSync(join(dir, "f"), join(dir, "link"));
  mkdirSync(join(dir, "folder"));
  execFileSync("mkfifo", [join(dir, "fifo")]);
  assert.equal((await readPlainBytes(join(dir, "f")))?.toString(), "x");
  assert.equal(await readPlainBytes(join(dir, "missing")), null);
  for (const name of ["h", "link", "folder", "fifo"]) {
    assert.equal(await readPlainBytes(join(dir, name)), false, name);
    assert.equal(await readPlainText(join(dir, name)), null, name);
  }
  assert.equal(await readPlainText(join(dir, "f")), "x");
});

test("copyPlainFile copies only a plain file and never writes through an existing destination", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-plain-"));
  writeFileSync(join(dir, "f"), "x");
  symlinkSync(join(dir, "f"), join(dir, "link"));
  assert.equal(await copyPlainFile(join(dir, "f"), join(dir, "copy")), true);
  assert.equal(readFileSync(join(dir, "copy"), "utf8"), "x");
  assert.equal(await copyPlainFile(join(dir, "link"), join(dir, "copy2")), false);
  await assert.rejects(copyPlainFile(join(dir, "f"), join(dir, "copy")), /EEXIST/);
});

test("blockedAt: the first thing below root that is no real folder, the path itself included; missing ones are fine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-blocked-"));
  mkdirSync(join(dir, "real/deep"), { recursive: true });
  writeFileSync(join(dir, "real/file"), "x");
  symlinkSync(join(dir, "real"), join(dir, "link"));
  symlinkSync("nowhere", join(dir, "real/dangling"));
  // The root is the caller's: also when it is a link.
  for (const [root, path, want] of [["", "real/deep", null], ["", "missing/deep", null], ["", "real/deep/missing", null], ["real", "real", null],
    ["", "link", "link"], ["", "link/deep", "link"], ["", "real/file", "real/file"], ["", "real/dangling/x", "real/dangling"], ["link", "link/deep", null]])
    assert.equal(await blockedAt(join(dir, root ?? ""), join(dir, path ?? "")), want && join(dir, want), `${root} ${path}`);
});

test("oneLine leaves nothing that starts a line or steers the terminal", () => {
  assert.equal(oneLine("a\r\nb\u001b[31m\u009bc\u2028d\u2029\u2028e ü–…"), "a b [31m c d e ü–…");
});
