// Prints the notes of a GitHub release from the version's section in CHANGELOG.md, and refuses a
// section that is not in the agreed form. CHANGELOG.md is the only source: it goes through review
// and the pre-push hook, text typed on GitHub does not.
//
//   node scripts/release-notes.mjs [version]     (default: the version in package.json)
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const REPO = "subseo/herdr-factory";
const HEADINGS = ["Before you update", "New", "Changed", "Fixed", "Security"];

/** GitHub shows every line break of a release as one, so a wrapped sentence becomes one line. @param {string} text */
function unwrap(text) {
  /** @type {string[]} */
  const out = [];
  let code = false;
  for (const line of text.split("\n")) {
    const fence = /^\s*```/.test(line);
    const last = out.at(-1) ?? "";
    const starts = /^\s*([-*] |\d+\. |#|\||>|$)/.test(line);
    if (code || fence || starts || !last.trim() || /^\s*(#|```)/.test(last)) out.push(line);
    else out[out.length - 1] = `${last} ${line.trim()}`;
    if (fence) code = !code;
  }
  return out.join("\n");
}

/** @param {string} changelog @param {string} version @returns {string} */
export function releaseNotes(changelog, version) {
  const sections = changelog.split(/^## /m).slice(1);
  const at = sections.findIndex((s) => s.split(/\s/, 1)[0] === version);
  /** @param {string} why @returns {never} */
  const bad = (why) => { throw new Error(`CHANGELOG.md, ${version}: ${why}`); };
  if (at < 0) bad(`there is no section "## ${version} – YYYY-MM-DD"`);
  const [title, ...lines] = sections[at].split("\n");
  if (!/^\S+ – \d{4}-\d{2}-\d{2}$/.test(title)) bad("the title needs a date, as in \"## 1.2.3 – 2026-12-31\"");
  const body = lines.join("\n").trim();
  const [summary, ...parts] = body.split(/^### /m);
  if (!/^[^\s#-]/.test(summary)) bad("start with a summary: one or two sentences on what gets better for the user");
  if (!parts.length) bad(`put the changes under a heading: ${HEADINGS.join(", ")}`);
  let before = -1;
  /** @type {Set<string>} */
  const seen = new Set();
  for (const part of parts) {
    const name = part.split("\n", 1)[0].trim();
    const place = HEADINGS.indexOf(name);
    if (place < 0) bad(`unknown heading "${name}", use ${HEADINGS.join(", ")}`);
    if (seen.has(name)) bad(`the heading "${name}" is there twice`);
    if (place < before) bad(`wrong order of headings, use ${HEADINGS.join(", ")}`);
    if (!part.slice(part.indexOf("\n") + 1).trim() || !part.includes("\n")) bad(`the heading "${name}" is empty`);
    seen.add(name);
    before = place;
  }
  const previous = sections[at + 1]?.split(/\s/, 1)[0];
  return `${unwrap(body)}

### How to update

\`\`\`sh
pnpm remove -g herdr-factory
pnpm add -g github:${REPO}#v${version}
\`\`\`

Then run \`factory update\` in each project and \`factory mod install\` once per machine ([manual](https://github.com/${REPO}/blob/v${version}/docs/manual.md#customizing-and-updating)).
${previous ? `\n**All changes:** https://github.com/${REPO}/compare/v${previous}...v${version}\n` : ""}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  /** @param {string} path */
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  try {
    process.stdout.write(releaseNotes(read("CHANGELOG.md"), process.argv[2] ?? JSON.parse(read("package.json")).version));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
