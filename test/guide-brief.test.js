import { test } from "node:test";
import assert from "node:assert/strict";
import { briefPages, biggestSections, chooseEntries, PAGE, parseGuide } from "../src/guide-brief.js";
import { toTracked } from "../src/later.js";

const G = "architecture.md";
const GUIDE = `# Architecture

What it is.

## Stack
Node 24.

## Patterns
- **Types:** \`src/types.ts\` holds the wire types.
  Add a field here first.

  A second paragraph of the same item.
- **Api:** one handler per file in \`src/api/\`.
- No file here, a short rule.

### Panel
See \`ui/panel.tsx\`:
\`\`\`ts
# no heading
- no item
\`\`\`

| a | b |
|---|---|
| 1 | 2 |

## UI tests
Mock the backend.
`;
const TRACKED = ["src/types.ts", "src/api/a.ts", "src/api/b.ts", "ui/panel.tsx", "README.md"];
const choose = (/** @type {string[]} */ files, ui = false, text = GUIDE) =>
  chooseEntries(parseGuide(G, text), { files, tracked: toTracked([...TRACKED, ...files.filter((f) => !f.includes("*"))]), ui });
const firsts = (/** @type {{first: number}[]} */ es) => es.map((e) => e.first);
const TALK = { title: "001-x", command: "factory brief 001-x" };

test("a guide becomes entries with their lines and headings; a code block and indented lines belong to theirs", () => {
  const es = parseGuide(G, GUIDE);
  assert.deepEqual(es.map((e) => [e.first, e.last, e.section, e.heading]), [
    [3, 3, "Architecture", "Architecture"], [6, 6, "Stack", "Stack"], [9, 12, "Patterns", "Patterns"], [13, 13, "Patterns", "Patterns"],
    [14, 14, "Patterns", "Patterns"], [17, 21, "Patterns", "Panel"], [23, 25, "Patterns", "Panel"], [28, 28, "UI tests", "UI tests"]]);
  const lines = GUIDE.split("\n");
  for (const e of es) assert.equal(e.text, lines.slice(e.first - 1, e.last).join("\n"));
});

test("AC1 an entry that names a file of the task is whole, also by a glob, a folder or a file that is new; the others are titles", () => {
  assert.deepEqual(firsts(choose(["src/types.ts"]).whole), [9]);
  assert.deepEqual(firsts(choose(["src/api/*"]).whole), [13]);
  assert.deepEqual(firsts(choose(["src/api/new.ts"]).whole), [13]);
  const r = choose(["src/types.ts"]);
  assert.deepEqual([firsts(r.always), firsts(r.titles)], [[6], [13, 3, 14, 17, 23, 28]], "about the same folder first");
  const text = briefPages(r, TALK).join("\n");
  assert.ok(text.includes("\narchitecture.md:14 - No file here, a short rule.\n"), text);
  assert.ok(text.includes("\narchitecture.md:9-12 (Patterns)\n- **Types:** `src/types.ts` holds the wire types.\n  Add a field here first.\n"), text);
  assert.ok(text.includes("\narchitecture.md:17-21 See `ui/panel.tsx`:"), text);
});

test("AC2 entries of a component's guide about files elsewhere become one line per heading; a rule without a file keeps its title", () => {
  const text = "# Component: ui\n- `ui/panel.tsx` a\n- `README.md` b\n- Never block the UI.\n- `ui/panel.tsx` c\n\n## More\n- `README.md` d\n";
  const r = chooseEntries(parseGuide("components/ui.md", text), { files: ["src/types.ts"], tracked: toTracked(TRACKED), ui: false });
  assert.deepEqual([firsts(r.titles), r.elsewhere], [[4], [
    { guide: "components/ui.md", heading: "Component: ui", first: 2, last: 5, count: 3 }, { guide: "components/ui.md", heading: "More", first: 8, last: 8, count: 1 }]]);
  const page = briefPages(r, TALK).join("\n");
  assert.ok(page.includes("\ncomponents/ui.md:4 - Never block the UI.\n\n## About files elsewhere\n\ncomponents/ui.md:2-5 Component: ui (3 entries)\ncomponents/ui.md:8 More (1 entry)\n"), page);
  assert.deepEqual(chooseEntries(parseGuide("components/ui.md", text), { files: ["ui/new.tsx"], tracked: toTracked([...TRACKED, "ui/new.tsx"]), ui: false }).elsewhere[0],
    { guide: "components/ui.md", heading: "Component: ui", first: 3, last: 3, count: 1 }, "the same folder is near");
});

test("UI files bring the UI sections", () => {
  assert.deepEqual(firsts(choose(["ui/panel.tsx"], true).always), [6, 28]);
  assert.deepEqual(firsts(choose(["ui/panel.tsx"], false).always), [6]);
});

test("AC2 the more of its own files the task changes, the earlier", () => {
  const text = "- all of `src/`\n- `src/types.ts` and `src/api/a.ts`\n- `src/types.ts`\n";
  assert.deepEqual(firsts(choose(["src/types.ts"], false, text).whole), [3, 2, 1]);
});

test("AC2 no page is too long, and all pages hold every entry once", () => {
  const rows = Array.from({ length: 400 }, (_, i) => `- E${i}. ${i % 3 ? "Something" : "`src/types.ts`"} ${"word ".repeat(i % 90)}end`);
  const pages = briefPages(choose(["src/types.ts"], false, rows.join("\n")), TALK);
  assert.ok(pages.length > 1);
  for (const [i, p] of pages.entries()) {
    assert.ok(p.length <= PAGE, `${p.length}`);
    assert.match(p.split("\n")[0], /^Run this command alone/);
    assert.match(p, new RegExp(`Page ${i + 1} of ${pages.length}`));
    assert.equal(p.includes(`factory brief 001-x --page ${i + 2}`), i + 1 < pages.length);
  }
  const all = pages.join("\n");
  for (let i = 0; i < 400; i++) assert.equal(all.split(`E${i}. `).length, 2, `E${i}`);
});

test("AC3 an entry longer than a page is split, and nothing of it is lost", () => {
  const words = Array.from({ length: 12_000 }, (_, i) => `w${i}`);
  for (const text of [`- \`src/types.ts\` ${words.join(" ")}`, `- \`src/types.ts\`\n  ${words.join("\n  ")}`]) {
    const pages = briefPages(choose(["src/types.ts"], false, text), TALK);
    assert.ok(pages.every((p) => p.length <= PAGE), pages.map((p) => p.length).join());
    const found = new Set(pages.join("\n").match(/\bw\d+\b/g));
    assert.equal(words.filter((w) => !found.has(w)).length, 0);
  }
});

test("odd Markdown: an open code block, CRLF, tabs, control characters", () => {
  const es = parseGuide(G, "## A\r\n- one \u001b[2J`src/types.ts`\r\n\tmore\r\n\r\n~~~\r\n## no heading\r\n- no item\r\n");
  assert.deepEqual(es.map((e) => [e.first, e.last, e.section]), [[2, 3, "A"], [5, 5, "A"], [7, 7, "no heading"]], "a code block that never ends is none");
  assert.equal(es[0].text, "- one [2J`src/types.ts`\n\tmore");
  assert.deepEqual(parseGuide(G, ""), []);
  assert.deepEqual(parseGuide(G, "# Only\n\n## Headings\n"), []);
});

test("inline code with three backticks opens no code block, and a long heading takes no time", () => {
  assert.deepEqual(parseGuide(G, "```x``` is inline\n## B\ntext\n```\ncode\n```\n").map((e) => [e.first, e.last, e.section]), [[1, 1, ""], [3, 6, "B"]]);
  const start = Date.now();
  parseGuide(G, `# a${" ".repeat(300_000)}x\n${"```js\n".repeat(20_000)}${"`".repeat(200_000)}x`);
  assert.ok(Date.now() - start < 1500, `${Date.now() - start} ms`);
});

test("AC1 a component's guide may name its folders and globs from its own folder", () => {
  const files = ["app/src/files/a.tsx", "ui/e2e/start-one.spec.ts", "other/src/files/b.ts"], tracked = toTracked(files);
  const choice = (/** @type {string} */ text, /** @type {string} */ file) =>
    chooseEntries(parseGuide("components/app.md", text), { files: [file], tracked, ui: false, own: { "components/app.md": files.slice(0, 2) } });
  assert.deepEqual(firsts(choice("- `src/files/` owns it\n", files[0]).whole), [1]);
  assert.deepEqual(firsts(choice("- `e2e/start*.spec.ts` covers it\n", files[1]).whole), [1]);
  assert.deepEqual(firsts(choice("- `src/files/` owns it\n", files[2]).whole), [], "not the same folder of another component");
  assert.deepEqual(firsts(chooseEntries(parseGuide(G, "- `src/files/`\n"), { files: [files[0]], tracked, ui: false }).whole), []);
});

test("rows of asterisks and a file named late in a long entry", () => {
  const start = Date.now(), many = toTracked(Array.from({ length: 3000 }, (_, i) => `crates/adapter-claude-code/src/export/own_terminal/file${i}.rs`));
  for (const word of [`${"*".repeat(40)}/`, `${"**/".repeat(20)}x`, `${"a*".repeat(30)}/x`, `x${":1".repeat(100_000)}`, `src/${".".repeat(100_000)}x`])
    chooseEntries(parseGuide(G, `- ${word}\n`), { files: ["src/a.ts"], tracked: many, ui: false });
  assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`);
  assert.deepEqual(firsts(choose(["src/types.ts"], false, `- ${"word ".repeat(6000)}\`src/types.ts\`\n`).whole), [1]);
});

test("AC3 a line without spaces is cut without losing a character", () => {
  const word = Array.from({ length: 9000 }, (_, i) => String(i).padStart(5, "0")).join("");
  const pages = briefPages(choose(["src/types.ts"], false, `- \`src/types.ts\` ${word}`), TALK);
  assert.equal(pages.join("\n").match(/^\d{50,}$|(?<=types\.ts` )\d+$/gm)?.join(""), word);
});

test("nothing to show, and a very long command, still give a page", () => {
  assert.equal(briefPages({ always: [], whole: [], titles: [], elsewhere: [] }, TALK).length, 1);
  const long = Array.from({ length: 3000 }, (_, i) => `src/${i}.ts`).join(" ");
  const pages = briefPages(choose(["src/types.ts"], false, "- `src/types.ts` word word\n".repeat(3000)), { title: "001-x", command: `factory brief 001-x --files ${long}` });
  assert.ok(pages.every((p) => p.length <= PAGE));
  assert.match(pages[0], /the same command with --page 2/);
});

test("the biggest sections of a guide", () => {
  assert.deepEqual(biggestSections("# T\nx\n## Small\na\n## Ü\n```\n## no\n```\nüü\n"), [{ name: "Ü", bytes: 25 }, { name: "Small", bytes: 11 }]);
});
