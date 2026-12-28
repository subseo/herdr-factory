// A stand-in for design.render in tests: node fake-render.mjs <html> <png> <width> <height>.
// Appends its argv (one JSON line) to the file in FAKE_RENDER_LOG, then writes a small PNG to <png>.
// The artboard's HTML steers it: FAIL prints "chromium not found" and exits 1, NOPNG writes no PNG,
// EMPTYPNG writes an empty one, NOISY first prints 25 numbered lines, SYMLINKPNG writes the PNG in
// another temp folder and links <png> to it, DIRPNG makes <png> a folder.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_RENDER_LOG) appendFileSync(process.env.FAKE_RENDER_LOG, JSON.stringify(args) + "\n");
const [html, png] = args;
const text = readFileSync(html, "utf8");
if (text.includes("NOISY")) for (let i = 1; i <= 25; i++) console.log(`line ${i}`);
if (text.includes("FAIL")) {
  console.error("chromium not found");
  process.exit(1);
}
if (text.includes("NOPNG")) process.exit(0);
if (text.includes("DIRPNG")) {
  mkdirSync(png);
  process.exit(0);
}
if (text.includes("SYMLINKPNG")) {
  const real = join(mkdtempSync(join(tmpdir(), "fx-png-")), "real.png");
  writeFileSync(real, `PNG of ${html}`);
  symlinkSync(real, png);
  process.exit(0);
}
writeFileSync(png, text.includes("EMPTYPNG") ? "" : `PNG of ${html}`);
console.log(`wrote ${png}`);
