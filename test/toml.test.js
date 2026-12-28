import { test } from "node:test";
import assert from "node:assert/strict";
import { tomlString } from "../src/toml.js";

test("tomlString escapes quotes, backslashes and the named control characters", () => {
  assert.equal(tomlString('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(tomlString("x\ny\tz\r\b\f"), '"x\\ny\\tz\\r\\b\\f"');
  assert.equal(tomlString('"""'), '"\\"\\"\\""');
});

test("tomlString writes other control characters as \\uXXXX and keeps non-ASCII", () => {
  assert.equal(tomlString("\u0001\u007f\u001b"), '"\\u0001\\u007F\\u001B"');
  assert.equal(tomlString("ü€ 🙂"), '"ü€ 🙂"');
});

test("tomlString round-trips through JSON.parse (a basic string with these escapes is valid JSON)", () => {
  const s = `You lead. Run $(rm -rf ~) "q" 'p'; echo $HOME\n"""\\\t\u0000\u0007\u007fü`;
  assert.equal(JSON.parse(tomlString(s)), s);
});
