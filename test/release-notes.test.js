// The release notes made from CHANGELOG.md (scripts/release-notes.mjs), and the check that the
// version in package.json has notes in the agreed form.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { releaseNotes } from "../scripts/release-notes.mjs";

const OLD = "## 0.44.0 – 2026-12-28\n\nOld form.\n\n- a line\n";
/** @param {string} body @param {string} [head] */
const log = (body, head = "## 0.45.0 – 2026-12-30") => `# Changelog\n\nIntro.\n\n${head}\n\n${body}\n\n${OLD}`;
const GOOD = `Reviews start sooner,
because they no longer wait.

### Before you update

- Run \`factory update\`
  in each project.

### New

- \`factory x\` shows y.
  - a detail
    in two lines

\`\`\`sh
factory x
  --long
\`\`\`

### Fixed

- A lock stayed.`;

test("the notes hold the version's text without hard line breaks, how to update and what changed", () => {
  const notes = releaseNotes(log(GOOD), "0.45.0");
  assert.match(notes, /^Reviews start sooner, because they no longer wait\.\n\n### Before you update\n\n- Run `factory update` in each project\.\n/);
  assert.match(notes, /- `factory x` shows y\.\n {2}- a detail in two lines\n/);
  assert.match(notes, /```sh\nfactory x\n {2}--long\n```/, "code keeps its lines");
  assert.match(notes, /pnpm add -g github:subseo\/herdr-factory#v0\.45\.0/);
  assert.match(notes, /compare\/v0\.44\.0\.\.\.v0\.45\.0/);
  assert.doesNotMatch(notes, /Old form|Intro/);
});

/** @type {[string, string, RegExp][]} */
const BAD = [
  ["no section for the version", log(GOOD, "## 0.46.0 – 2026-12-30"), /no section.*0\.45\.0/],
  ["no date", log(GOOD, "## 0.45.0"), /date/],
  ["no summary", log("### New\n\n- x"), /summary/],
  ["a list as summary", log("- x\n\n### New\n\n- x"), /summary/],
  ["no heading", log("Only text."), /heading/],
  ["an unknown heading", log("Text.\n\n### Misc\n\n- x"), /Misc/],
  ["a heading twice", log("Text.\n\n### New\n\n- x\n\n### New\n\n- y"), /New.*twice/],
  ["headings in another order", log("Text.\n\n### Fixed\n\n- x\n\n### New\n\n- y"), /order/],
  ["an empty heading", log("Text.\n\n### New\n\n### Fixed\n\n- x"), /New.*empty/],
];
for (const [name, text, message] of BAD) {
  test(`refused: ${name}`, () => assert.throws(() => releaseNotes(text, "0.45.0"), message));
}

test("the version in package.json has notes in this form", () => {
  /** @param {string} path */
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const { version } = JSON.parse(read("package.json"));
  // 0.44.0 and older were written before the form was agreed.
  if (version === "0.44.0") assert.match(read("CHANGELOG.md"), /^## 0\.44\.0 – /m);
  else assert.ok(releaseNotes(read("CHANGELOG.md"), version));
});
