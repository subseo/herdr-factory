import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODES_SHOWN, codeCandidates, projectCode } from "../src/project-code.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const codes = join(home, ".config/factory/codes.json");
  /** @param {string} name */
  const repo = (name) => { const p = join(home, "repos", name); mkdirSync(p, { recursive: true }); return p; };
  return { home, codes, repo, ctx: fakeCtx({ cwd: home, home }) };
}

test("codeCandidates: initials first, then the fallbacks", () => {
  assert.equal(codeCandidates("holiday-manager")[0], "hm");
  assert.equal(codeCandidates("demo-vault")[0], "dv");
  assert.equal(codeCandidates("TrailerHub-V2")[0], "tv");
  assert.equal(codeCandidates("sourdough")[0], "so");
  assert.equal(codeCandidates("Ä-b")[0], "ab");
  const list = codeCandidates("holiday-manager");
  assert.deepEqual(list.slice(1, 4), ["ho", "hl", "hi"]);
  assert.ok(list.includes("h0") && list.includes("h9") && list.includes("a0"));
  assert.ok(list.indexOf("h0") < list.indexOf("a0"));
  assert.equal(new Set(list).size, list.length);
  for (const c of list) assert.match(c, /^[a-z0-9]{2}$/);
  for (const name of ["x", "", "---"]) for (const c of codeCandidates(name)) assert.match(c, /^[a-z0-9]{2}$/);
});

test("codeCandidates: never two digits, so a coded name never looks like an old one (lead-12051)", () => {
  for (const name of ["12-monkeys", "2048", "9", "1-2-3", "4x4"]) {
    const list = codeCandidates(name);
    assert.ok(list.length > 0, name);
    for (const c of list) assert.doesNotMatch(c, /^\d\d$/, `${name}: ${c}`);
  }
});

test("projectCode: stable, distinct per repo, symlink shares", async () => {
  const s = setup();
  const a = s.repo("holiday-manager");
  const code = await projectCode(s.ctx, a);
  assert.equal(code, "hm");
  assert.equal(await projectCode(s.ctx, a), "hm");
  const b = s.repo("harness-mars");
  const other = await projectCode(s.ctx, b);
  assert.notEqual(other, "hm");
  assert.match(other, /^[a-z0-9]{2}$/);
  const link = join(s.home, "link");
  symlinkSync(a, link);
  assert.equal(await projectCode(s.ctx, link), "hm");
});

test("projectCode: unknown keys stay", async () => {
  const s = setup();
  mkdirSync(join(s.home, ".config/factory"), { recursive: true });
  writeFileSync(s.codes, JSON.stringify({ "/gone": "zz", "/other": "yy" }));
  await projectCode(s.ctx, s.repo("sourdough"));
  const data = JSON.parse(readFileSync(s.codes, "utf8"));
  assert.equal(data["/gone"], "zz");
  assert.equal(data["/other"], "yy");
});

test("projectCode: a code another repo holds is skipped", async () => {
  const s = setup();
  mkdirSync(join(s.home, ".config/factory"), { recursive: true });
  writeFileSync(s.codes, JSON.stringify({ "/other": "so" }));
  assert.equal(await projectCode(s.ctx, s.repo("sourdough")), "su");
});

for (const [name, text] of [["an array", "[]"], ["not JSON", "{oops"], ["a bad value", '{"/x": "TOOLONG"}'],
  ["two repos with one code", '{"/x": "hm", "/y": "hm"}']]) {
  test(`projectCode: codes.json that is ${name} rejects with exit 1`, async () => {
    const s = setup();
    mkdirSync(join(s.home, ".config/factory"), { recursive: true });
    writeFileSync(s.codes, text);
    await assert.rejects(projectCode(s.ctx, s.repo("sourdough")), (/** @type {any} */ e) => {
      assert.equal(e.code, 1);
      assert.ok(e.message.includes(CODES_SHOWN));
      assert.match(e.message, /fix or delete it/);
      return true;
    });
  });
}

test("projectCode: two folders with the same name get different codes", async () => {
  const s = setup();
  const a = join(s.home, "a/app");
  const b = join(s.home, "b/app");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  const ca = await projectCode(s.ctx, a);
  const cb = await projectCode(s.ctx, b);
  assert.notEqual(ca, cb);
  assert.equal(await projectCode(s.ctx, a), ca);
  const data = JSON.parse(readFileSync(s.codes, "utf8"));
  assert.equal(Object.keys(data).length, 2);
  assert.equal(data[a], ca);
  assert.equal(data[b], cb);
});

const rootSkip = process.getuid?.() === 0 ? "chmod 0o500 does not stop root" : false;

/** @param {any} e */
const sandboxed = (e) => {
  assert.equal(e.code, 3);
  assert.match(e.message, /cannot be written in this sandbox \((EROFS|EACCES|EPERM)\): rerun it with escalated permissions$/);
  return true;
};

test("projectCode: a lock folder it cannot write is exit 3 with the escalation hint", { skip: rootSkip }, async () => {
  const s = setup();
  const dir = join(s.home, ".cache/factory/locks");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(projectCode(s.ctx, s.repo("sourdough")), sandboxed);
    assert.equal(existsSync(s.codes), false);
  } finally { chmodSync(dir, 0o700); }
});

test("projectCode: a codes.json folder it cannot write is exit 3 with the escalation hint", { skip: rootSkip }, async () => {
  const s = setup();
  const dir = join(s.home, ".config/factory");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(projectCode(s.ctx, s.repo("sourdough")), sandboxed);
  } finally { chmodSync(dir, 0o700); }
  assert.equal(existsSync(s.codes), false);
});

test("projectCode: a known code is read without the lock, also when nothing can be written", { skip: rootSkip }, async () => {
  const s = setup();
  const repo = s.repo("sourdough");
  assert.equal(await projectCode(s.ctx, repo), "so");
  const dir = join(s.home, ".cache/factory/locks");
  chmodSync(dir, 0o500);
  try { assert.equal(await projectCode(s.ctx, repo), "so"); } finally { chmodSync(dir, 0o700); }
});
