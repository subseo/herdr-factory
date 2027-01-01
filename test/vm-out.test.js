// src/vm-out.js: what comes out of a VM is written by project code: only plain files, below one folder, and not too much.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { writeFiles } from "./helpers/git-repo.js";
import { installMsb } from "./helpers/vm-setup.js";
import { createVm, newVmName, runInVm } from "../src/vm.js";
import { bringOut, unpack } from "../src/vm-out.js";

installMsb();
const temp = () => mkdtempSync(join(tmpdir(), "fx-home-"));
const files = (/** @type {string} */ dir) => readdirSync(dir, { recursive: true }).map(String).filter((f) => !lstatSync(join(dir, f)).isDirectory()).sort();
/** One entry of an archive, with any name and type. @param {string} name @param {string} type @param {string} [body] @param {string} [link] @param {number} [size] */
function entry(name, type, body = "", link = "", size = Buffer.byteLength(body)) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124); h.write("00000001750\0", 136); h.write("        ", 148); h.write(type, 156); h.write(link, 157); h.write("ustar\x0000", 257);
  h.write(`${[...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([h, Buffer.from(body), Buffer.alloc((512 - Buffer.byteLength(body) % 512) % 512)]);
}

test("AC11 out: files arrive with odd and long names, their content and their time", async () => {
  const from = temp(), to = join(temp(), "out"), long = `${"deep folder/".repeat(20)}file.txt`;
  writeFiles(from, { "a.txt": "a", "-rf x": "dash", "line\nbreak": "n", "ünï.txt": "u", [long]: "long", empty: "" });
  writeFileSync(join(from, "bin"), Buffer.from([0, 255, 254, 10, 0]));
  utimesSync(join(from, "a.txt"), 1000, 1000);
  for (const format of ["gnu", "pax"]) {
    execFileSync("tar", [`--format=${format}`, "-cf", join(from, "../x.tar"), "-C", from, "."]);
    assert.equal(await unpack(join(from, "../x.tar"), `${to}-${format}`), null);
    assert.deepEqual(files(`${to}-${format}`), files(from));
    assert.deepEqual(readFileSync(join(`${to}-${format}`, "bin")), Buffer.from([0, 255, 254, 10, 0]));
    assert.equal(lstatSync(join(`${to}-${format}`, "a.txt")).mtimeMs, 1000_000);
  }
});

test("AC11 out: a link, a device, a way out of the folder, a second hard link: nothing of it, and the rest arrives", async () => {
  const dir = temp(), tar = join(dir, "x.tar"), to = join(dir, "out");
  writeFileSync(tar, Buffer.concat([entry("ok.txt", "0", "ok"), entry("link", "2", "", "/etc"), entry("link/passwd", "0", "x"), entry("hard", "1", "", "ok.txt"), entry("dev", "3"), entry("fifo", "6"),
    entry("../up.txt", "0", "x"), entry("/abs.txt", "0", "x"), entry("a/../../b.txt", "0", "x"), entry("ok.txt/below", "0", "x"), entry("ok.txt", "0", "second"), entry("last.txt", "0", "last"), Buffer.alloc(1024)]));
  assert.equal(await unpack(tar, to), null);
  assert.deepEqual(files(to), ["last.txt", "link/passwd", "ok.txt"]);
  assert.equal(lstatSync(join(to, "link")).isDirectory(), true);
  assert.deepEqual(readdirSync(dir).sort(), ["out", "x.tar"]);
});

test("AC11 out: too much, a cut archive or none at all is said and leaves what came before", async () => {
  const dir = temp(), tar = join(dir, "x.tar"), to = join(dir, "out");
  writeFileSync(tar, Buffer.concat([entry("ok.txt", "0", "ok"), entry("big", "0", "", "", 10 ** 9)]));
  assert.match(await unpack(tar, to) ?? "", /cut off/);
  writeFileSync(tar, Buffer.concat([entry("ok.txt", "0", "ok"), entry("two.txt", "0", "x".repeat(2000)), Buffer.alloc(1024)]));
  assert.match(await unpack(tar, `${to}2`, { maxBytes: 1000 }) ?? "", /more than/);
  assert.deepEqual(files(`${to}2`), ["ok.txt"]);
  writeFileSync(tar, Buffer.concat([...Array.from({ length: 5 }, (_, i) => entry(`f${i}`, "0", "x")), Buffer.alloc(1024)]));
  assert.match(await unpack(tar, `${to}3`, { maxFiles: 3 }) ?? "", /more than 3 files/);
  writeFileSync(tar, "no archive at all".repeat(100));
  assert.match(await unpack(tar, `${to}4`) ?? "", /cut off/);
});

test("AC11 out: the screenshots of a glob and the factory's folder come out of a VM", async () => {
  const home = temp(), ctx = fakeCtx({ cwd: home, home }), vm = newVmName("abcd1234"), src = join(home, "src"), objects = join(home, "objects");
  for (const d of [src, objects]) mkdirSync(d);
  await createVm(ctx, { name: vm, from: { image: "x", diskGb: 10 }, cores: 1, memoryGb: 1, minutes: 5, network: "off", src, objects });
  await runInVm(ctx, vm, "mkdir -p /fx/out/ui-1 '/fx/work/ui/test results/a b' && cd /fx/work && echo list > /fx/out/ui-1/list && echo png > 'ui/test results/a b/x.png' && echo t > 'ui/test results/a b/trace.zip' && ln -s /etc/passwd 'ui/test results/l.png' && echo no > other.png", { cwd: "/fx/" });
  const to = join(home, "out");
  assert.equal(await bringOut(ctx, vm, to, { glob: "ui/test results/**/*.png" }), null);
  assert.deepEqual(files(to), ["ui-1/list", "work/ui/test results/a b/x.png"]);
  assert.equal(await bringOut(ctx, vm, `${to}2`, { glob: null }), null);
  assert.equal(await bringOut(ctx, vm, `${to}3`, { glob: "gone/*.png" }), null, "no folder is no error");
  assert.equal(existsSync(`${to}.tar`), false);
  symlinkSync("/etc", join(home, "linked"));
});
